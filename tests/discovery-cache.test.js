const test = require('node:test');
const assert = require('node:assert/strict');
const { app, getNearbyMerchants, clearDiscoveryCache, resetMerchantCampaigns } = require('../app');

// Tests must never reach real providers, even when .env configures keys: Google is the default
// discovery provider and Groq the default ranker, so each test starts without those (and the other
// AI/research) keys. Tests that need a provider set a fake key and mock fetch.
const isolatedProviderEnv = ['GOOGLE_PLACES_API_KEY', 'PLACES_PROVIDER', 'GROQ_API_KEY', 'OPENAI_API_KEY', 'TAVILY_API_KEY'];
const originalProviderEnv = {};
isolatedProviderEnv.forEach(function(key) { originalProviderEnv[key] = process.env[key]; });
test.beforeEach(function() {
  isolatedProviderEnv.forEach(function(key) { delete process.env[key]; });
});
test.after(function() {
  isolatedProviderEnv.forEach(function(key) {
    if (originalProviderEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalProviderEnv[key];
  });
});

const realFetch = global.fetch;
const location = { latitude: 1.4501, longitude: 103.8201 };
let server;
let base;

test.before(async function() {
  server = await new Promise(function(resolve) {
    const instance = app.listen(0, '127.0.0.1', function() { resolve(instance); });
  });
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(function() { server.close(); });
test.beforeEach(function() {
  clearDiscoveryCache();
  resetMerchantCampaigns();
  process.env.GOOGLE_PLACES_API_KEY = 'test-key';
  global.fetch = realFetch;
});
test.afterEach(function() {
  global.fetch = realFetch;
});

// A Google Places (New) result. Distances are always computed locally from coordinates.
function place(id) {
  return { id: id, displayName: { text: 'Merchant ' + id, languageCode: 'en' }, primaryType: 'restaurant',
    types: ['restaurant', 'food', 'point_of_interest', 'establishment'],
    formattedAddress: 'Canberra, Singapore', location: { latitude: 1.4502, longitude: 103.8202 } };
}

function searchRequest(url, init) {
  const target = String(url);
  if (target === 'https://places.googleapis.com/v1/places:searchNearby') {
    const body = JSON.parse(init.body);
    return { mode: 'nearby', query: 'food', radius: body.locationRestriction.circle.radius };
  }
  assert.equal(target, 'https://places.googleapis.com/v1/places:searchText');
  return { mode: 'text', query: JSON.parse(init.body).textQuery, radius: null };
}

// Serves Google results per query (a Nearby Search is the 'food' query) and records every query.
function mockPlaces(resultsByQuery) {
  const queries = [];
  global.fetch = async function(url, init) {
    const request = searchRequest(url, init);
    queries.push(request.query);
    const places = resultsByQuery[request.query] || resultsByQuery.food || [];
    return { ok: true, status: 200, json: async function() { return places.length ? { places: places } : {}; } };
  };
  return queries;
}

function visitor() {
  let cookie = '';
  return { async request(path, body) {
    const response = await realFetch(base + path, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'manual',
      headers: { Cookie: cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const header = response.headers.get('set-cookie');
    if (header) cookie = header.split(';')[0];
    return { status: response.status, html: await response.text() };
  } };
}

function merchantId(html) {
  const match = html.match(/data-merchant-id="([^"]+)"/);
  return match ? match[1] : null;
}

test('first discovery misses and second same-location/query discovery hits', async function() {
  const queries = mockPlaces({ food: [place('a')] });
  const first = await getNearbyMerchants(location, 'jia', '');
  const second = await getNearbyMerchants(location, 'darren', 'anything');
  assert.equal(first.source, 'google');
  assert.equal(second.merchants[0].id, first.merchants[0].id);
  assert.deepEqual(queries, ['food']);
});

test('nearby coordinates share a bucket but receive their own distance values', async function() {
  const queries = mockPlaces({ food: [place('a')] });
  const first = await getNearbyMerchants(location, 'jia', '');
  const second = await getNearbyMerchants({ latitude: 1.4502, longitude: 103.8202 }, 'darren', '');
  assert.equal(queries.length, 1);
  assert.ok(first.merchants[0].distanceMetres > 0, 'the first visitor gets their own distance');
  assert.equal(second.merchants[0].distanceMetres, 0, 'the second visitor stands on the merchant');
  assert.ok(first.merchants[0].distanceMetres > second.merchants[0].distanceMetres);
});

test('materially different locations use separate cache entries', async function() {
  const queries = mockPlaces({ food: [place('a')] });
  await getNearbyMerchants(location, 'jia', '');
  await getNearbyMerchants({ latitude: 1.3526, longitude: 103.9448 }, 'darren', '');
  assert.deepEqual(queries, ['food', 'food']);
});

test('different cravings at one location use separate query entries', async function() {
  const five = ['a', 'b', 'c', 'd', 'e'].map(function(id) { return place(id); });
  const queries = mockPlaces({ bread: five, sushi: five });
  await getNearbyMerchants(location, 'jia', 'bread');
  await getNearbyMerchants(location, 'darren', 'sushi');
  await getNearbyMerchants(location, 'jia', 'bread');
  assert.deepEqual(queries, ['bread', 'sushi']);
});

test('a cache entry expires after 15 minutes and refreshes once', async function() {
  const queries = mockPlaces({ food: [place('a')] });
  const originalNow = Date.now;
  let now = 1000000;
  Date.now = function() { return now; };
  try {
    await getNearbyMerchants(location, 'jia', '');
    now += 15 * 60 * 1000 - 1;
    await getNearbyMerchants(location, 'darren', '');
    assert.equal(queries.length, 1);
    now += 1;
    await getNearbyMerchants(location, 'jia', '');
    assert.equal(queries.length, 2);
  } finally {
    Date.now = originalNow;
  }
});

test('cached nested merchant data cannot be mutated by another caller', async function() {
  const queries = mockPlaces({ food: [place('a')] });
  const first = await getNearbyMerchants(location, 'jia', '');
  first.merchants[0].coordinates.latitude = 0;
  first.merchants[0].dietary.push('invented');
  first.merchants[0].merchantName = 'Changed';
  const second = await getNearbyMerchants(location, 'darren', '');
  assert.equal(queries.length, 1);
  assert.equal(second.merchants[0].coordinates.latitude, 1.4502);
  assert.deepEqual(second.merchants[0].dietary, []);
  assert.equal(second.merchants[0].merchantName, 'Merchant a');
});

test('two sessions share discovery but keep shown and rejected state independent', async function() {
  const queries = mockPlaces({ food: [place('a'), place('b')] });
  const jia = visitor();
  const darren = visitor();
  await jia.request('/smart-match/location', location);
  await darren.request('/smart-match/location', location);
  const first = merchantId((await jia.request('/smart-match/result')).html);
  assert.equal(first, 'google-a');
  await jia.request('/recommendation/reject', { merchantId: first, reason: 'not-in-mood' });
  const second = merchantId((await jia.request('/smart-match/result')).html);
  assert.equal(second, 'google-b');
  assert.equal(merchantId((await darren.request('/smart-match/result')).html), first);
  assert.equal(queries.length, 1, 'Not for me and the second session must not call Google again');
});

test('craving-specific and broad fallback searches are cached independently', async function() {
  const queries = mockPlaces({ bread: [place('bread')], food: [place('food')] });
  await getNearbyMerchants(location, 'jia', 'bread');
  await getNearbyMerchants(location, 'darren', 'bread');
  assert.deepEqual(queries, ['bread', 'food']);
});

test('lazy cleanup removes expired entries without evicting a still-valid query', async function() {
  const five = ['a', 'b', 'c', 'd', 'e'].map(function(id) { return place(id); });
  const queries = mockPlaces({ bread: five, sushi: five });
  const originalNow = Date.now;
  let now = 1000000;
  Date.now = function() { return now; };
  try {
    await getNearbyMerchants(location, 'jia', 'bread');
    now += 5 * 60 * 1000;
    await getNearbyMerchants(location, 'jia', 'sushi');
    now += 10 * 60 * 1000;
    await getNearbyMerchants(location, 'darren', 'sushi');
    assert.deepEqual(queries, ['bread', 'sushi']);
    await getNearbyMerchants(location, 'darren', 'bread');
    assert.deepEqual(queries, ['bread', 'sushi', 'bread']);
  } finally {
    Date.now = originalNow;
  }
});

// ---------------------------------------------------------------------------
// Search radius is part of the cache identity
// ---------------------------------------------------------------------------
// A Nearby Search result set is only valid for the radius it was searched with: a short walking limit
// returns nothing beyond that limit, so its result set can never answer a later, wider request.

// A fixture merchant placed at a real offset north of `location`, so the distance the app computes
// from its coordinates matches the distance the mocked provider filters on. ~0.001 degrees of
// latitude is ~111 m near Singapore.
function placeAtMetres(id, metres) {
  const result = place(id);
  result.location = { latitude: location.latitude + metres / 111320, longitude: location.longitude };
  result.metres = metres;
  return result;
}

// Records the radius sent with each Nearby Search, and answers from a distance-aware fixture so a
// too-narrow search genuinely cannot see the far merchant.
function mockPlacesByRadius(placesWithDistance) {
  const calls = [];
  global.fetch = async function(url, init) {
    const request = searchRequest(url, init);
    calls.push({ radius: request.radius, query: request.query, mode: request.mode });
    const places = placesWithDistance.filter(function(p) { return request.radius === null || p.metres <= request.radius; })
      .map(function(p) { const copy = Object.assign({}, p); delete copy.metres; return copy; });
    return { ok: true, status: 200, json: async function() { return places.length ? { places: places } : {}; } };
  };
  return calls;
}

test('a wider walking limit cannot be answered from a narrower cached search', async function() {
  const near = placeAtMetres('near', 300);
  const far = placeAtMetres('far', 900);
  const calls = mockPlacesByRadius([near, far]);

  // 5 minutes = 400 m: the far merchant is outside the radius and is never returned.
  const short = await getNearbyMerchants(location, 'jia', '', 5);
  assert.equal(calls.length, 1, 'the first search must reach the provider');
  assert.equal(calls[0].radius, 400, 'the searched radius is the 400 m walking limit');
  assert.deepEqual(short.merchants.map(function(m) { return m.id; }), ['google-near'],
    'only the near merchant is within a 5 minute walk');

  // 15 minutes = 1200 m: this must NOT be served from the 400 m entry, which never saw the far one.
  const wide = await getNearbyMerchants(location, 'darren', '', 15);
  assert.equal(calls.length, 2, 'a materially wider request must search again, not reuse the narrow entry');
  assert.equal(calls[1].radius, 1200, 'the second searched radius is the 1200 m walking limit');
  const wideIds = wide.merchants.map(function(m) { return m.id; });
  assert.ok(wideIds.includes('google-near'), 'the wider search still includes the near merchant');
  assert.ok(wideIds.includes('google-far'),
    'the wider search must find the merchant the narrow search could never have returned');
});

test('repeating a search at the same walking limit still hits the cache', async function() {
  const calls = mockPlacesByRadius([placeAtMetres('near', 300)]);
  const first = await getNearbyMerchants(location, 'jia', '', 10);
  const second = await getNearbyMerchants(location, 'darren', '', 10);
  assert.equal(calls.length, 1, 'an identical repeat request must be served from the cache');
  assert.deepEqual(second.merchants.map(function(m) { return m.id; }),
    first.merchants.map(function(m) { return m.id; }));
});

test('radius is part of the key for the broad Nearby fallback too, not just the craving query', async function() {
  const calls = mockPlacesByRadius([placeAtMetres('near', 300), placeAtMetres('far', 900)]);
  await getNearbyMerchants(location, 'jia', 'laksa', 5);
  const nearbyRadii = calls.filter(function(c) { return c.mode === 'nearby'; }).map(function(c) { return c.radius; });
  assert.deepEqual(nearbyRadii, [400], 'the broad fallback searched exactly the 400 m limit');

  const before = calls.length;
  await getNearbyMerchants(location, 'darren', 'laksa', 15);
  const newNearby = calls.slice(before).filter(function(c) { return c.mode === 'nearby'; });
  assert.equal(newNearby.length, 1, 'the wider fallback must not reuse the narrow Nearby entry');
  assert.equal(newNearby[0].radius, 1200);
});
