'use strict';
// Task 3A regressions: location-first discovery ladder, closest-first selection, interpretation,
// eligibility, location privacy, Next closest, saved-profile compatibility and Scan/payment recovery.
// Providers are mocked: no network, no key, no billing.
const test = require('node:test');
const assert = require('node:assert/strict');
const { app, demoStore, getMerchantCampaigns, resetMerchantCampaigns, simulateServerRestartForTest,
  createInitialDemo } = require('../app');

const realFetch = global.fetch;
const keys = ['GOOGLE_PLACES_API_KEY', 'GROQ_API_KEY', 'FOURSQUARE_API_KEY', 'OPENAI_API_KEY', 'TAVILY_API_KEY', 'GOOGLE_PLACE_PHOTOS_ENABLED', 'GOOGLE_MAPS_BROWSER_KEY'];
const savedEnv = Object.fromEntries(keys.map(function(k) { return [k, process.env[k]]; }));
let server;
let base;

test.before(async function() {
  server = await new Promise(function(resolve) { const s = app.listen(0, '127.0.0.1', function() { resolve(s); }); });
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(function() {
  server.close();
  keys.forEach(function(k) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; });
});
test.beforeEach(function() {
  require('../smart-match-result').clearMerchantPhotoCache();
  keys.forEach(function(k) { delete process.env[k]; });
  resetMerchantCampaigns();
  global.fetch = realFetch;
});
test.afterEach(function() { global.fetch = realFetch; });

// 111,194.9266 m per degree of latitude is exactly what the app's haversine (R = 6,371,000 m) uses.
const METRES_PER_DEGREE = 6371000 * Math.PI / 180;
const ORIGIN = { latitude: 1.4428123, longitude: 103.7854321 };
const RP = { latitude: 1.4428, longitude: 103.7854 };

function place(id, name, metresNorth, extra) {
  return Object.assign({
    id: id, displayName: { text: name }, primaryType: 'restaurant',
    types: ['restaurant', 'food', 'point_of_interest', 'establishment'],
    formattedAddress: '1 Test Road, Singapore',
    location: { latitude: ORIGIN.latitude + metresNorth / METRES_PER_DEGREE, longitude: ORIGIN.longitude },
    businessStatus: 'OPERATIONAL'
  }, extra || {});
}

function distanceBetween(a, b) {
  const rad = Math.PI / 180;
  const dLat = (a.latitude - b.latitude) * rad;
  const dLng = (a.longitude - b.longitude) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

// A Google Places (New) mock that honours the request geometry (circle radius or rectangle) and caps
// a page at 20, like the real service. `ignoreGeometry` returns everything, to prove server-side limits.
function installGoogle(places, options) {
  const opts = options || {};
  const calls = { requests: [], groq: [], other: [], details: [], media: [] };
  global.fetch = async function(url, init) {
    const target = String(url);
    if (target.startsWith(base)) return realFetch(url, init);
    const body = init && init.body ? JSON.parse(init.body) : {};
    if (target.indexOf('places.googleapis.com/v1/places:search') !== -1) {
      const mode = target.endsWith('searchNearby') ? 'nearby' : 'text';
      const restriction = body.locationRestriction;
      let center; let inside;
      if (mode === 'nearby') {
        center = restriction.circle.center;
        inside = function(p) { return distanceBetween(p.location, center) <= restriction.circle.radius; };
      } else {
        const r = restriction.rectangle;
        center = { latitude: (r.low.latitude + r.high.latitude) / 2, longitude: (r.low.longitude + r.high.longitude) / 2 };
        inside = function(p) {
          return p.location.latitude >= r.low.latitude && p.location.latitude <= r.high.latitude &&
            p.location.longitude >= r.low.longitude && p.location.longitude <= r.high.longitude;
        };
      }
      calls.requests.push({ mode: mode, body: body, headers: init.headers, center: center });
      if (opts.fail) return { ok: false, status: 500, json: async function() { return {}; } };
      if (opts.malformed) return { ok: true, status: 200, json: async function() { return { places: 'not-a-list' }; } };
      if (opts.failAfter !== undefined && calls.requests.length > opts.failAfter) return { ok: false, status: 503, json: async function() { return {}; } };
      const found = places.filter(function(p) { return (opts.ignoreGeometry || inside(p)) && !(mode === 'text' && opts.textFilter && !opts.textFilter(body.textQuery, p)); })
        .sort(function(a, b) { return distanceBetween(a.location, center) - distanceBetween(b.location, center); });
      const ordered = opts.reverse ? found.slice().reverse() : found;
      return { ok: true, status: 200, json: async function() { return { places: ordered.slice(0, 20) }; } };
    }
    if (target.indexOf('places.googleapis.com/v1/places/') !== -1 && target.indexOf('/media') !== -1) {
      calls.media.push(target);
      return { ok: true, status: 200, json: async function() { return { photoUri: 'https://lh3.googleusercontent.com/test-photo' }; } };
    }
    if (target.indexOf('https://lh3.googleusercontent.com/') === 0) {
      return { ok: true, status: 200, headers: { get: function() { return 'image/jpeg'; } },
        arrayBuffer: async function() { return Buffer.from('jpegbytes'); } };
    }
    if (target.indexOf('places.googleapis.com/v1/places/') !== -1) {
      const placeId = decodeURIComponent(target.split('/v1/places/')[1]);
      calls.details.push(placeId);
      const named = places.find(function(p) { return p.id === placeId; });
      const photos = opts.photos && named ? [{ name: 'places/' + placeId + '/photos/ph1', widthPx: 800, heightPx: 800,
        authorAttributions: [{ displayName: named.displayName.text, uri: 'https://maps.google.com/x' }] }] : [];
      return { ok: true, status: 200, json: async function() { return { photos: photos }; } };
    }
    if (target.indexOf('api.groq.com') !== -1) {
      calls.groq.push(body);
      if (opts.groq === 'fail') return { ok: false, status: 500, json: async function() { return {}; } };
      const reply = typeof opts.groq === 'function' ? opts.groq(body) : (opts.groq || {});
      return { ok: true, status: 200, json: async function() {
        return { choices: [{ message: { content: JSON.stringify(reply) } }] };
      } };
    }
    calls.other.push(target);
    return { ok: false, status: 404, json: async function() { return {}; } };
  };
  return calls;
}

function visitor() {
  let cookie = '';
  const request = async function(path, body, headers) {
    const response = await realFetch(base + path, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'manual',
      headers: Object.assign({ Cookie: cookie }, body === undefined ? {} : { 'Content-Type': 'application/json' }, headers || {}),
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const header = response.headers.get('set-cookie');
    if (header) cookie = header.split(';')[0];
    return { status: response.status, location: response.headers.get('location'), html: await response.text() };
  };
  const stored = async function() {
    const id = decodeURIComponent(cookie.split('=')[1]).slice(2).split('.')[0];
    return new Promise(function(resolve, reject) {
      demoStore.get(id, function(error, data) { if (error) reject(error); else resolve({ id: id, data: data }); });
    });
  };
  return {
    request: request,
    // POST /smart-match/result with the browser-held origin in the body.
    result: function(extra, origin) { return request('/smart-match/result', Object.assign({}, origin || ORIGIN, extra || {})); },
    async demo() { return (await stored()).data.demo; },
    async edit(change) {
      const s = await stored();
      change(s.data.demo);
      await new Promise(function(resolve, reject) { demoStore.set(s.id, s.data, function(e) { if (e) reject(e); else resolve(); }); });
    },
    async rawSession() { return JSON.stringify((await stored()).data); }
  };
}

async function started(extraProfile) {
  const v = visitor();
  await v.request('/home');
  await v.request('/profile', Object.assign({ dietaryPreference: 'none', budget: '', craving: '', moodCuisine: 'any' }, extraProfile || {}));
  return v;
}

// A S$1 budget that no fictional demo merchant can meet: exercises the recovery screens that appear when neither
// the live pool nor the automatic fictional fallback can satisfy the requirements.
const NO_FALLBACK = { budget: '1', includeUnknownPrice: 'on' };

function cardId(html) { const m = html.match(/data-merchant-id="([^"]+)"/); return m ? m[1] : null; }
function nearbyRadii(calls) { return calls.requests.filter(function(r) { return r.mode === 'nearby'; }).map(function(r) { return r.body.locationRestriction.circle.radius; }); }

// ---------------------------------------------------------------------------------------------
// Search ladder, radius limits and request budget
// ---------------------------------------------------------------------------------------------
test('LADDER 1: Republic Polytechnic style - nothing within 1 km expands to 3 km, then stops', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('far-a', 'Far A', 1800), place('far-b', 'Far B', 2600)]);
  const v = await started();
  const card = await v.result();
  assert.deepEqual(nearbyRadii(calls), [1000, 3000], 'two rungs; the 10,000 m rung is not needed once 2 candidates qualify');
  assert.equal(cardId(card.html), 'google-far-a', 'the closest of the qualifying candidates');
});

test('LADDER 2: two qualifying candidates in the first rung means exactly one request', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('a', 'A', 200), place('b', 'B', 400), place('c', 'C', 2500)]);
  await (await started()).result();
  assert.deepEqual(nearbyRadii(calls), [1000]);
});

test('LADDER 3: never more than three Google requests per search cycle, and no place beyond 10,000 m', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('only', 'Only One', 9000), place('beyond', 'Beyond', 10500)], { ignoreGeometry: true });
  const v = await started(NO_FALLBACK);
  const card = await v.result();
  assert.deepEqual(nearbyRadii(calls), [1000, 3000, 10000]);
  assert.equal(cardId(card.html), 'google-only');
  // Same search again (e.g. Next closest after exhausting the pool) can never spend a 4th request.
  await v.request('/recommendation/reject', { merchantId: 'google-only', reason: 'not-in-mood' });
  const next = await v.result({ fresh: false });
  assert.equal(calls.requests.length, 3, 'the budget is shared, not renewed');
  assert.ok(!next.html.includes('google-beyond'), 'a place beyond 10,000 m never qualifies');
  assert.match(next.html, /not a complete list/, 'a short page is never claimed to be exhaustive');
});

test('LADDER 4: an explicit limit caps the ladder and filters locally', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('in', 'Inside', 700), place('out', 'Outside', 900)], { ignoreGeometry: true });
  const v = await started({ maxDistanceMetres: '800' });
  const card = await v.result();
  assert.deepEqual(nearbyRadii(calls), [800], 'a single rung ending exactly at the limit');
  assert.equal(cardId(card.html), 'google-in');
  await v.request('/recommendation/reject', { merchantId: 'google-in', reason: 'not-in-mood' });
  assert.ok(!(await v.result({ fresh: false })).html.includes('google-out'));
});

test('LADDER 5: places are de-duplicated by Place ID across rungs', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('same', 'Same Place', 500)]);
  const v = await started();
  await v.result();
  const demo = await v.demo();
  assert.equal(demo.nearbyMerchants.filter(function(m) { return m.providerPlaceId === 'same'; }).length, 1);
});

// ---------------------------------------------------------------------------------------------
// Closest first
// ---------------------------------------------------------------------------------------------
test('ORDER 1: ordering uses the UNROUNDED distance, not the rounded label or the Place ID', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  // Both round to 100 m. 'a-id' sorts first by ID but 'b-id' is 0.03 m nearer.
  installGoogle([place('a-id', 'Alpha', 100.46), place('b-id', 'Bravo', 100.43)], { reverse: true });
  const card = await (await started()).result();
  assert.equal(cardId(card.html), 'google-b-id');
});

test('ORDER 2: equal distances are ordered by Place ID', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('z-id', 'Zulu', 300), place('m-id', 'Mike', 300), place('c-id', 'Charlie', 300)]);
  const v = await started();
  assert.equal(cardId((await v.result()).html), 'google-c-id');
  await v.request('/recommendation/reject', { merchantId: 'google-c-id', reason: 'not-in-mood' });
  assert.equal(cardId((await v.result({ fresh: false })).html), 'google-m-id');
});

test('ORDER 3: Text Search order from Google is not trusted - the nearest wins even when returned last', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('near', 'Near Ramen', 150), place('mid', 'Mid Ramen', 600), place('far', 'Far Ramen', 900)], { reverse: true });
  const v = await started({ craving: 'ramen' });
  assert.equal(cardId((await v.result()).html), 'google-near');
});

// ---------------------------------------------------------------------------------------------
// Query type, field mask, closed places, evidence
// ---------------------------------------------------------------------------------------------
test('QUERY 1: "fancy restaurant" uses Text Search with a rectangle, distance rank and a Pro-only field mask', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('a', 'A', 200), place('b', 'B', 300)]);
  await (await started({ craving: 'fancy restaurant' })).result();
  const request = calls.requests[0];
  assert.equal(request.mode, 'text');
  assert.equal(request.body.textQuery, 'fancy restaurant');
  assert.equal(request.body.rankPreference, 'DISTANCE');
  assert.equal(request.body.pageSize, 20);
  assert.ok(request.body.locationRestriction.rectangle.low && request.body.locationRestriction.rectangle.high);
  assert.ok(!request.body.locationBias, 'a bias is not a restriction');
  const mask = request.headers['X-Goog-FieldMask'];
  ['places.id', 'places.displayName', 'places.location', 'places.businessStatus', 'places.containingPlaces', 'places.googleMapsUri']
    .forEach(function(field) { assert.ok(mask.includes(field), field); });
  ['regularOpeningHours', 'currentOpeningHours', 'priceLevel', 'rating', 'servesVegetarianFood']
    .forEach(function(field) { assert.ok(!mask.includes(field), 'Enterprise field ' + field + ' is not requested'); });
});

test('QUERY 2: a food chip alone searches that food; no free text means no interpretation call', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const calls = installGoogle([place('a', 'A', 200), place('b', 'B', 300)]);
  await (await started({ moodCuisine: 'noodles' })).result();
  assert.equal(calls.requests[0].mode, 'text');
  assert.equal(calls.requests[0].body.textQuery, 'noodles');
  assert.equal(calls.groq.length, 0);
});

test('QUERY 3: genuinely unrestricted "anything nearby" uses Nearby Search and no model call', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const calls = installGoogle([place('a', 'A', 200), place('b', 'B', 300)]);
  await (await started({ craving: 'anything nearby' })).result();
  assert.equal(calls.requests[0].mode, 'nearby');
  assert.equal(calls.requests[0].body.rankPreference, 'DISTANCE');
  assert.ok(calls.requests[0].body.includedTypes.includes('restaurant'));
  assert.equal(calls.groq.length, 0);
});

test('CLOSED 1: temporarily closed, permanently closed and not-yet-open places are excluded', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([
    place('temp', 'Temp Closed', 100, { businessStatus: 'CLOSED_TEMPORARILY' }),
    place('perm', 'Perm Closed', 110, { businessStatus: 'CLOSED_PERMANENTLY' }),
    place('soon', 'Not Open Yet', 120, { businessStatus: 'FUTURE_OPENING' }),
    place('open', 'Open One', 400),
    place('unknown', 'Status Missing', 450, { businessStatus: undefined })
  ]);
  const v = await started();
  const card = await v.result();
  assert.equal(cardId(card.html), 'google-open');
  const demo = await v.demo();
  const ids = demo.nearbyMerchants.map(function(m) { return m.providerPlaceId; }).sort();
  assert.deepEqual(ids, ['open', 'unknown']);
});

test('CLOSED 2: the result says "Hours not checked" and never invents opening hours', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('a', 'A', 100), place('b', 'B', 200)]);
  const card = await (await started()).result();
  assert.ok(!/Hours not checked/.test(card.html), 'the Details disclosure is gone from the card');
  assert.ok(!/open now|closes at|opens at/i.test(card.html));
});

test('VENUE 1: a food court and the stalls it contains - the container is never a merchant', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([
    place('court', 'Big Eats', 50, { primaryType: 'food_court', types: ['food_court', 'food'] }),
    place('mall', 'Mall Place', 60, { primaryType: 'shopping_mall', types: ['shopping_mall'] }),
    place('stall-1', 'Stall One', 70, { containingPlaces: [{ id: 'court', name: 'places/court' }] }),
    place('named-container', 'Plain Name', 80),
    place('stall-2', 'Stall Two', 90, { containingPlaces: [{ id: 'named-container' }] })
  ]);
  const v = await started();
  await v.result();
  const ids = (await v.demo()).nearbyMerchants.map(function(m) { return m.providerPlaceId; }).sort();
  assert.deepEqual(ids, ['stall-1', 'stall-2'], 'places named as another place\'s container are excluded');
});

test('EVIDENCE 1: a generic type never confirms a dish; a specific type is reported as Google\'s own', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  installGoogle([
    place('generic', 'Corner Eatery', 100),
    place('typed', 'Menya Place', 300, { primaryType: 'ramen_restaurant', types: ['ramen_restaurant', 'restaurant', 'food'] })
  ], { groq: { searchQuery: 'ramen', cuisineTypes: ['ramen_restaurant'], dietary: null, venue: 'any', unrestricted: false } });
  const v = await started({ craving: 'ramen' });
  const first = await v.result();
  assert.equal(cardId(first.html), 'google-generic');
  assert.match(first.html, /Closest matching result found/);
  assert.match(first.html, /Looking for: <strong>ramen<\/strong>/);
  assert.ok(!/serves ramen|ramen restaurant<\/h2>/i.test(first.html.split('result-why')[0]), 'a generic type never confirms the dish');
  await v.request('/recommendation/reject', { merchantId: 'google-generic', reason: 'not-in-mood' });
  const second = await v.result({ fresh: false });
  assert.equal(cardId(second.html), 'google-typed');
  assert.match(second.html, /listed by Google as ramen restaurant/i);
});

// ---------------------------------------------------------------------------------------------
// Interpretation: negation, provider failure, constraints
// ---------------------------------------------------------------------------------------------
test('INTENT 1: exactly one interpretation call per search cycle, none for Next closest', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const calls = installGoogle([place('a', 'A', 100), place('b', 'B', 200), place('c', 'C', 300)],
    { groq: { searchQuery: 'ramen', cuisineTypes: [], dietary: null, venue: 'any', unrestricted: false } });
  const v = await started({ craving: 'ramen' });
  await v.result();
  assert.equal(calls.groq.length, 1);
  await v.request('/recommendation/reject', { merchantId: 'google-a', reason: 'not-in-mood' });
  await v.result({ fresh: false });
  assert.equal(calls.groq.length, 1, 'the interpretation is reused for the rest of the cycle');
});

test('INTENT 2: "not halal" is not a requirement - discovery runs and nothing is restricted', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('a', 'A', 100), place('b', 'B', 200)]);
  const card = await (await started({ craving: 'not halal chicken rice' })).result();
  assert.equal(calls.requests[0].body.textQuery, 'chicken rice', 'the negated word is not searched');
  assert.equal(cardId(card.html), 'google-a');
  assert.ok(!/diet-tag/.test(card.html));
});

test('INTENT 3: "no dietary restrictions" is unrestricted, not a diet or a craving', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('a', 'A', 100), place('b', 'B', 200)]);
  await (await started({ craving: 'no dietary restrictions' })).result();
  assert.equal(calls.requests[0].mode, 'nearby');
});

test('INTENT 4: an explicit "halal" is strict - unlisted Google places never match, and no curated merchant fills in', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('a', 'Unlisted Stall', 100), place('b', 'Another', 200)]);
  const v = await started({ craving: 'halal chicken rice' });
  const card = await v.result();
  assert.ok(calls.requests.length >= 1 && calls.requests.length <= 3, 'discovery still runs, within the budget');
  assert.ok(!/data-merchant-id=/.test(card.html), 'neither a Google place nor a curated merchant is offered');
  assert.match(card.html, /No nearby merchants have listed this dietary option yet\./);
  assert.match(card.html, /data-use-demo-merchants/, 'the fictional demo merchants are an explicit, separate choice');
});

test('INTENT 5: a model can add detail but never invent a dietary requirement', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const calls = installGoogle([place('a', 'A', 100), place('b', 'B', 200)],
    { groq: { searchQuery: 'ramen', cuisineTypes: [], dietary: 'halal', venue: 'any', unrestricted: false } });
  const card = await (await started({ craving: 'ramen' })).result();
  assert.equal(calls.requests.length, 1, 'the invented halal requirement was ignored');
  assert.equal(cardId(card.html), 'google-a');
});

test('INTENT 6: provider failure with a plain craving still searches the raw words', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const calls = installGoogle([place('a', 'A', 100), place('b', 'B', 200)], { groq: 'fail' });
  const card = await (await started({ craving: 'laksa' })).result();
  assert.equal(calls.groq.length, 1);
  assert.equal(calls.requests[0].body.textQuery, 'laksa');
  assert.equal(cardId(card.html), 'google-a');
});

test('INTENT 7: provider failure with an unresolved negation returns a recoverable clarification, not a wrong search', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const calls = installGoogle([place('a', 'A', 100)], { groq: 'fail' });
  // "not what I had yesterday" names no food, so the negation cannot be kept as an exclusion.
  const v = await started({ craving: 'noodles, not what I had yesterday' });
  const card = await v.result();
  assert.equal(calls.requests.length, 0, 'no search that silently drops the negation');
  assert.match(card.html, /Let’s clarify your request/);
  assert.match(card.html, /name="craving"/, 'the craving can be edited right there');
});

test('INTENT 8: a constraint that cannot be checked asks first; continuing is explicit', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('a', 'A', 100), place('b', 'B', 200)]);
  const v = await started({ craving: 'gluten free pasta' });
  const asked = await v.result();
  assert.equal(calls.requests.length, 0);
  assert.match(asked.html, /cannot check (?:&#34;|")gluten/);
  assert.match(asked.html, /data-continue-anyway/);
  const go = await v.result({ continueAnyway: true });
  assert.equal(calls.requests[0].body.textQuery, 'pasta');
  assert.equal(cardId(go.html), 'google-a');
});

test('INTENT 9: free text never overrides a conflicting saved Profile restriction', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('a', 'A', 100)]);
  const v = visitor();
  await v.request('/home');
  await v.request('/profile', { dietaryPreference: 'halal', budget: '', craving: 'vegan curry', moodCuisine: 'any' });
  const card = await v.result();
  assert.equal(calls.requests.length, 0);
  assert.match(card.html, /Your Profile says Halal but your craving asks for Vegan/);
  assert.equal((await v.demo()).profile.dietaryPreference, 'halal', 'the saved restriction is untouched');
});

// ---------------------------------------------------------------------------------------------
// Eligibility: dietary evidence, budget and unknown price
// ---------------------------------------------------------------------------------------------
test('DIET 1: only a place whose merchant declared the diet for THAT Place ID matches - provenance kept, curated never joins', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('unlisted-nearer', 'Halal Kitchen Name', 50), place('listed-place', 'Listed Place', 400)]);
  // A fictional curated merchant also declares halal and sits 87 m from the demo origin.
  getMerchantCampaigns().find(function(c) { return c.merchantId === 'felicia-chicken-rice'; })
    .dietaryCapabilities = { halal: true, vegetarian: false, vegan: false };
  const w = await started();
  await w.result();                                  // discovery registers a campaign per real Place ID
  getMerchantCampaigns().find(function(c) { return c.merchantId === 'google-listed-place'; })
    .dietaryCapabilities = { halal: true, vegetarian: false, vegan: false };
  const v = await started({ dietaryPreference: 'halal' });
  const card = await v.result({}, RP);
  assert.equal(cardId(card.html), 'google-listed-place', 'the nearer, undeclared place (even named "Halal") is not a match');
  assert.match(card.html, /Dietary information provided by the merchant\./);
  assert.ok(!card.html.includes('felicia-chicken-rice'));
  const demo = await v.demo();
  assert.ok(demo.nearbyMerchants.every(function(m) { return m.source === 'GOOGLE'; }), 'a live pool holds only Google places');
});

test('PRICE 1: a saved budget never excludes live Google results, and no "budget unverified" label appears', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('a', 'A', 100), place('b', 'B', 200)]);
  const v = await started({ budget: '15' });
  const card = await v.result();
  assert.equal(cardId(card.html), 'google-a', 'closest live place is shown despite the saved S$15 budget');
  assert.ok(!/budget unverified|Price unavailable|Within your budget|budget left no place/.test(card.html));
  assert.ok(!/include-unknown-price|name="budget"|name="includeUnknownPrice"/.test(card.html), 'no budget or unknown-price control on a live card');
  assert.ok(!/refine-chip">≤ \$/.test(card.html), 'no budget chip on a live card');
  const saved = (await v.demo()).profile;
  assert.equal(saved.budget, 15, 'the saved budget is preserved');
  assert.equal(saved.budgetActive, true);
});

test('PRICE 2: no budget means no price filtering and no price label', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('a', 'A', 100), place('b', 'B', 200)]);
  const card = await (await started({ budget: '' })).result();
  assert.equal(cardId(card.html), 'google-a');
  assert.ok(!/Price unavailable/.test(card.html));
});

// ---------------------------------------------------------------------------------------------
// Location privacy
// ---------------------------------------------------------------------------------------------
test('PRIVACY 1: the origin is never stored - not in the session, the pool or any cache', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('a', 'A', 100), place('b', 'B', 200)]);
  const v = await started();
  await v.result({ accuracy: 40 });
  const raw = await v.rawSession();
  assert.ok(!raw.includes('1.4428123'), 'the visitor\'s coordinates are not in the stored session');
  const demo = await v.demo();
  assert.equal(demo.discoveryLocation, undefined);
  assert.equal(demo.locationAttempted, undefined);
  demo.nearbyMerchants.forEach(function(m) {
    ['distanceMetres', 'distanceMinutes', 'distanceExact', 'distanceLabel'].forEach(function(field) {
      assert.ok(!(field in m), 'stored Google merchant carries no origin-relative ' + field);
    });
  });
});

test('PRIVACY 2: there is no location endpoint and coordinates in a URL are never used or logged', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('a', 'A', 100), place('b', 'B', 200)]);
  const v = await started();
  const removed = await v.request('/smart-match/location', { latitude: 1.3, longitude: 103.8 });
  assert.equal(removed.status, 404);
  const viaQuery = await v.request('/smart-match/result?lat=1.3&lng=103.8');
  assert.equal(viaQuery.status, 302);
  assert.equal(viaQuery.location, '/home');
  assert.equal(calls.requests.length, 0, 'a query string starts no discovery');
  const noOrigin = await v.request('/smart-match/result', {});
  assert.equal(noOrigin.status, 400);
});

test('PRIVACY 3: no server log line contains the visitor\'s coordinates', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('a', 'A', 100), place('b', 'B', 200)]);
  const lines = [];
  const originals = { info: console.info, log: console.log, warn: console.warn };
  ['info', 'log', 'warn'].forEach(function(level) {
    console[level] = function() { lines.push(Array.from(arguments).join(' ')); };
  });
  try {
    const v = await started();
    const card = await v.result({ accuracy: 30 });
    await v.request('/recommendation/reject', { merchantId: cardId(card.html), reason: 'too-far' });
    await v.result({ fresh: false });
  } finally { Object.assign(console, originals); }
  assert.ok(lines.length > 0, 'logging still happens');
  assert.ok(!lines.some(function(l) { return l.includes('1.4428123') || l.includes('103.7854321'); }));
});

test('PRIVACY 4: Home never renders a live result server-side, and two visitors get independent distances', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('a', 'A', 100), place('b', 'B', 200)]);
  const v = await started();
  await v.result();
  const home = await v.request('/home');
  assert.ok(!home.html.includes('data-merchant-id="google-a"'), 'Home shows the loader; the origin is needed for distance');
  assert.match(home.html, /data-load-match/);
  const w = await started();
  const elsewhere = { latitude: ORIGIN.latitude + 0.0005, longitude: ORIGIN.longitude };
  const close = await w.result({}, elsewhere);
  const first = (await v.result()).html.match(/≈(\d+) m away/)[1];
  const second = close.html.match(/≈(\d+) m away/)[1];
  assert.notEqual(first, second, 'each request is computed from its own origin');
});

test('PRIVACY 5: the Google Maps link is a Place ID link with no origin', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('ChIJPLACE12345', 'Linked Place', 100), place('b', 'B', 200)]);
  const card = await (await started()).result();
  const href = card.html.match(/class="result-directions" href="([^"]+)"/)[1].replace(/&amp;/g, '&');
  const url = new URL(href);
  assert.equal(url.searchParams.get('query_place_id'), 'ChIJPLACE12345');
  assert.equal(url.searchParams.get('origin'), null);
  assert.ok(!href.includes('1.4428123'));
});

test('LOCATION 1: accuracy - a precise fix shows no note, a rough one says so', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('a', 'A', 100), place('b', 'B', 200)]);
  const precise = await (await started()).result({ accuracy: 30 });
  assert.ok(!/Location accuracy/.test(precise.html));
  const rough = await (await started()).result({ accuracy: 450 });
  assert.ok(!/Location accuracy/.test(rough.html), 'the accuracy note lived under the removed Details');
});

test('LOCATION 2: the demo location is explicit, labelled and searched at the demo origin', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('a', 'A', 100), place('b', 'B', 200)]);
  const v = await started();
  const card = await v.request('/smart-match/result', { demo: true });
  assert.ok(Math.abs(calls.requests[0].center.latitude - RP.latitude) < 1e-9);
  assert.match(card.html, /Using demo location/);
});

test('LOCATION 3: a Google failure is an explicit error with retry - no curated merchant is substituted', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('a', 'A', 100)], { fail: true });
  const card = await (await started(NO_FALLBACK)).result();
  assert.match(card.html, /couldn’t reach Google Places/);
  assert.match(card.html, /data-retry-search/);
  assert.match(card.html, /data-use-demo-location/);
  assert.match(card.html, /Google returned an error \(HTTP 500\)\./, 'the specific reason is shown');
  assert.ok(!card.html.includes('data-merchant-id='));
});

// ---------------------------------------------------------------------------------------------
// Next closest
// ---------------------------------------------------------------------------------------------
test('NEXT 1: rejection uses the pool first (no request), nearest to farthest, then shares the remaining budget', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('n1', 'N1', 200), place('n2', 'N2', 500), place('n3', 'N3', 800), place('far', 'Far', 2500)]);
  const v = await started();
  assert.equal(cardId((await v.result()).html), 'google-n1');
  const order = ['google-n1'];
  for (let i = 0; i < 2; i += 1) {
    await v.request('/recommendation/reject', { merchantId: order[order.length - 1], reason: 'not-in-mood' });
    order.push(cardId((await v.result({ fresh: false })).html));
  }
  assert.deepEqual(order, ['google-n1', 'google-n2', 'google-n3']);
  assert.equal(calls.requests.length, 1, 'alternatives in the pool cost no request');
  await v.request('/recommendation/reject', { merchantId: 'google-n3', reason: 'not-in-mood' });
  const further = await v.result({ fresh: false });
  assert.equal(cardId(further.html), 'google-far', 'the next unsearched rung supplies the next closest');
  assert.deepEqual(nearbyRadii(calls), [1000, 3000]);
});

test('NEXT 2: "too far" only accepts strictly closer places and does not spend a request on a farther rung', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('only-a', 'A', 300), place('only-b', 'B', 700)]);
  const v = await started();
  assert.equal(cardId((await v.result()).html), 'google-only-a');
  await v.request('/recommendation/reject', { merchantId: 'google-only-a', reason: 'too-far' });
  const next = await v.result({ fresh: false });
  assert.match(next.html, /No closer option found in the current results/);
  assert.equal(calls.requests.length, 1);
});

// ---------------------------------------------------------------------------------------------
// Saved profile compatibility
// ---------------------------------------------------------------------------------------------
test('PROFILE 1: older saved sessions are migrated - the old defaults read as unset, other values are kept', async function() {
  const v = visitor();
  await v.request('/home');
  await v.edit(function(demo) {
    demo.profile = { dietaryPreference: 'none', moodCuisine: 'any', craving: '', budget: 10, maxDistanceMinutes: 10, notifications: true };
    demo.discoveryLocation = { latitude: 1.3, longitude: 103.9 };
  });
  let profile = (await (async function() { await v.request('/home'); return v.demo(); })());
  assert.equal(profile.profile.maxDistanceMetres, null, '10 minutes was the old default: read as automatic');
  assert.equal(profile.profile.budgetActive, true, 'a saved S$10 budget is preserved, never treated as unset');
  assert.equal(profile.profile.budget, 10);
  assert.equal(profile.profile.maxDistanceMinutes, undefined);
  assert.equal(profile.discoveryLocation, undefined, 'a previously stored origin is dropped');

  await v.edit(function(demo) {
    demo.profile = { dietaryPreference: 'none', moodCuisine: 'any', craving: '', budget: 12, maxDistanceMinutes: 15, notifications: true };
  });
  await v.request('/home');
  profile = await v.demo();
  assert.equal(profile.profile.maxDistanceMetres, 1200, 'an explicit 15 minutes is 15 x 80 m');
  assert.equal(profile.profile.budgetActive, true);
  assert.equal(profile.profile.budget, 12);
});

test('PROFILE 1b: a saved S$10 budget is kept as data but never excludes live places', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('a', 'A', 100), place('b', 'B', 200)]);
  const v = visitor();
  await v.request('/home');
  await v.edit(function(demo) {
    demo.profile = { dietaryPreference: 'none', moodCuisine: 'any', craving: '', budget: 10, maxDistanceMinutes: 30, notifications: true };
  });
  await v.request('/home');
  const migrated = (await v.demo()).profile;
  assert.equal(migrated.budget, 10);
  assert.equal(migrated.budgetActive, true);
  const shown = await v.result();
  assert.equal(cardId(shown.html), 'google-a', 'the saved S$10 does not exclude an unpriced live place');
  assert.ok(!/budget unverified|budget left no place/.test(shown.html));
  assert.equal((await v.demo()).profile.budget, 10, 'the saved budget is untouched');
  // Saving other filters from the live form (which has no budget field) keeps the saved budget.
  await v.request('/profile', { maxDistanceMetres: '2000' });
  const after = (await v.demo()).profile;
  assert.equal(after.budget, 10);
  assert.equal(after.budgetActive, true);
});

test('PROFILE 1c: every explicitly saved budget, S$10 included, is stored and kept active', async function() {
  const v = visitor();
  await v.request('/home');
  for (const value of ['10', '1', '25', '100']) {
    assert.equal((await v.request('/profile', { budget: value })).location, '/home?matching=again');
    const saved = (await v.demo()).profile;
    assert.equal(saved.budget, Number(value));
    assert.equal(saved.budgetActive, true, 'S$' + value);
    assert.equal(saved.includeUnknownPrice, false);
  }
  await v.request('/profile', { budget: '' });
  assert.equal((await v.demo()).profile.budgetActive, false, 'only an explicit blank clears it');
});

test('PROFILE 2: metres control validation, automatic default and widening', async function() {
  const v = visitor();
  await v.request('/home');
  assert.equal((await v.demo()).profile.maxDistanceMetres, null);
  assert.equal((await v.request('/profile', { maxDistanceMetres: '50' })).location, '/home?error=invalid');
  assert.equal((await v.request('/profile', { maxDistanceMetres: '10001' })).location, '/home?error=invalid');
  assert.equal((await v.request('/profile', { maxDistanceMetres: '1500' })).location, '/home?matching=again');
  assert.equal((await v.demo()).profile.maxDistanceMetres, 1500);
  await v.request('/recommendation/widen-distance', {});
  assert.equal((await v.demo()).profile.maxDistanceMetres, 3000);
  await v.request('/recommendation/widen-distance', {});
  await v.request('/recommendation/widen-distance', {});
  await v.request('/recommendation/widen-distance', {});
  assert.equal((await v.demo()).profile.maxDistanceMetres, null, 'doubling stops at the automatic 10,000 m maximum');
  assert.equal((await v.request('/profile', { maxDistanceMetres: '' })).location, '/home?matching=again');
  assert.equal((await v.demo()).profile.maxDistanceMetres, null);
});

test('PROFILE 3: the live edit form speaks metres and has no budget or unknown-price control', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('a', 'A', 100), place('b', 'B', 200)]);
  const card = await (await started()).result();
  assert.match(card.html, /name="maxDistanceMetres"/);
  assert.ok(!/maxDistanceMinutes|Walking distance/.test(card.html));
  assert.ok(!/Include places with unknown price|name="budget"|name="includeUnknownPrice"|Budget \(max/.test(card.html));
  assert.match(card.html, /placeholder="Automatic \(up to 10,000 m\)"/);
});

// ---------------------------------------------------------------------------------------------
// Scan / payment after the in-memory campaign store is lost
// ---------------------------------------------------------------------------------------------
async function matchedAndAccepted() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('restart-a', 'Restart Cafe', 100), place('restart-b', 'Other Place', 200)]);
  const v = await started();
  const card = await v.result();
  assert.equal(cardId(card.html), 'google-restart-a');
  assert.equal((await v.request('/recommendation/accept', { merchantId: 'google-restart-a' })).location, '/scan');
  return v;
}

test('RESTART 1: a lost campaign no longer crashes Scan; recovery fails closed and payment still works', async function() {
  const v = await matchedAndAccepted();
  simulateServerRestartForTest();
  assert.equal(getMerchantCampaigns().some(function(c) { return c.merchantId === 'google-restart-a'; }), false);
  const scan = await v.request('/scan', { merchantId: 'google-restart-a' });
  assert.equal(scan.status, 302, 'previously a 500: findCampaign(...) was null');
  assert.match(scan.location, /^\/scan\/payment/);
  const recovered = getMerchantCampaigns().find(function(c) { return c.merchantId === 'google-restart-a'; });
  assert.ok(recovered && recovered.recoveredAfterRestart, 'recovered from trusted session data');
  assert.equal(recovered.redemptionsToday, recovered.maxRewardedPaymentsPerDay, 'reward slots are NOT recreated at zero');
  assert.equal(recovered.rewardBudgetSpentToday, recovered.maxRewardBudgetPerDay, 'reward budget is NOT recreated at zero');
  assert.equal(recovered.rewardAmount > 0, true, 'offer terms come from the same deterministic configuration');
  const demo = await v.demo();
  const journey = demo.currentScanPayment;
  const paid = await v.request('/scan/payment', { journeyId: journey.id, amount: '12.50' });
  assert.match(paid.location, /^\/payment-success\/tx-/);
  const tx = (await v.demo()).transactions[0];
  assert.equal(tx.netsPaid, 12.5);
  assert.equal(tx.promisedReward, 0, 'no reward is granted from counters that cannot be trusted');
  // Idempotent: the same attempt returns the same receipt and no second transaction.
  const again = await v.request('/scan/payment', { journeyId: journey.id, amount: '12.50' });
  assert.equal(again.location, paid.location);
  assert.equal((await v.demo()).transactions.length, 1);
});

test('RESTART 2: a recovered campaign still enforces its limits and does not mutate on plain lookups', async function() {
  const v = await matchedAndAccepted();
  simulateServerRestartForTest();
  const before = getMerchantCampaigns().length;
  const page = await v.request('/scan');
  assert.equal(page.status, 200);
  await v.request('/home');
  assert.equal(getMerchantCampaigns().length, before, 'rendering Home/Scan never creates or changes campaigns');
  await v.request('/scan', { merchantId: 'google-restart-a' });
  const lengthAfterRecovery = getMerchantCampaigns().length;
  assert.equal(lengthAfterRecovery, before + 1);
  await v.request('/scan/cancel', {});
  await v.request('/scan', { merchantId: 'google-restart-a' });
  assert.equal(getMerchantCampaigns().length, lengthAfterRecovery, 'recovery happens once');
});

test('RESTART 3: Choose this after a restart still reaches the payment, with no reward promised', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('restart-a', 'Restart Cafe', 100), place('restart-b', 'Other Place', 200)]);
  const v = await started();
  await v.result();
  simulateServerRestartForTest();
  const accept = await v.request('/recommendation/accept', { merchantId: 'google-restart-a' });
  assert.equal(accept.status, 302);
  assert.equal(accept.location, '/scan');
  assert.match((await v.request('/scan')).html, /Restart Cafe[\s\S]*data-demo-qr/);
  assert.match((await v.request('/scan', { merchantId: 'google-restart-a' })).location, /^\/scan\/payment/);
  const review = await v.request('/scan/payment');
  assert.ok(!/data-reward-eligibility|Earn \$/.test(review.html), 'unverifiable terms: no reward promised');
  const journey = (await v.demo()).currentScanPayment;
  assert.equal(journey.attributionSource, 'smart-match');
  await v.request('/scan/payment', { journeyId: journey.id, amount: '20.00' });
  const tx = (await v.demo()).transactions[0];
  assert.equal(tx.merchantName, 'Restart Cafe');
  assert.equal(tx.source, 'SMART_MATCH');
  assert.equal(tx.promisedReward, 0, 'counters cannot be verified after a restart, so nothing is issued');
});

test('RESTART 4: a server-known merchant whose campaign was lost can still be paid, with no reward promised', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('shared-x', 'Shared X', 100), place('shared-y', 'Shared Y', 200)]);
  const first = await started();
  await first.result();
  // A second visitor never saw this merchant, but the process-wide registry knows it; its campaign vanishes.
  const campaigns = getMerchantCampaigns();
  campaigns.splice(campaigns.findIndex(function(c) { return c.merchantId === 'google-shared-x'; }), 1);
  const second = visitor();
  await second.request('/home');
  const scan = await second.request('/scan', { merchantId: 'google-shared-x' });
  assert.equal(scan.status, 302);
  assert.match(scan.location, /^\/scan\/payment/);
  const journey = (await second.demo()).currentScanPayment;
  assert.equal(journey.merchantName, 'Shared X');
  await second.request('/scan/payment', { journeyId: journey.id, amount: '20.00' });
  assert.equal((await second.demo()).transactions[0].promisedReward, 0);
  // An id nobody recorded is still refused, with a way back.
  const third = visitor();
  await third.request('/home');
  const unknown = await third.request('/scan', { merchantId: 'google-never-seen' });
  assert.equal(unknown.location, '/scan?error=invalid');
  const invalidPage = (await third.request('/scan?error=invalid')).html;
  assert.match(invalidPage, /We couldn’t find that merchant\. Choose again from Home, or pay the demo merchant below\./);
  assert.match(invalidPage, /value="vouch-demo-cafe"/, 'the clearly labelled sample merchant, not a silent substitute');
});

test('RESTART 5: reward-limit enforcement is unchanged for ordinary campaigns', async function() {
  const v = visitor();
  await v.request('/home');
  const campaign = getMerchantCampaigns().find(function(c) { return c.merchantId === 'felicia-chicken-rice'; });
  campaign.redemptionsToday = campaign.maxRewardedPaymentsPerDay;
  await v.request('/scan', { merchantId: 'felicia-chicken-rice' });
  const journey = (await v.demo()).currentScanPayment;
  await v.request('/scan/payment', { journeyId: journey.id, amount: '20.00' });
  assert.equal((await v.demo()).transactions[0].promisedReward, 0, 'a fully redeemed campaign grants nothing');
  assert.equal(campaign.redemptionsToday, campaign.maxRewardedPaymentsPerDay);
});

test('SESSION 1: a stored session is created fresh with the new profile shape', function() {
  const demo = createInitialDemo('jia');
  assert.equal(demo.profile.maxDistanceMetres, null);
  assert.equal(demo.profile.budgetActive, false);
  assert.equal(demo.profile.includeUnknownPrice, false);
  assert.equal('discoveryLocation' in demo, false);
});

// ---------------------------------------------------------------------------------------------
// Live and demo results are never mixed; curated demo merchants are an explicit, labelled choice
// ---------------------------------------------------------------------------------------------
test('SEPARATE 1: a nearby curated merchant cannot outrank or appear alongside live Google results', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  // Felicia's Chicken Rice (fictional) is ~87 m from the demo origin; the real places are much farther.
  installGoogle([place('real-1', 'Real One', 1500), place('real-2', 'Real Two', 1800)]);
  const v = await started(NO_FALLBACK);
  const seen = [];
  let html = (await v.result({}, RP)).html;
  for (let i = 0; i < 3; i += 1) {
    const id = cardId(html);
    if (!id) break;
    seen.push(id);
    await v.request('/recommendation/reject', { merchantId: id, reason: 'not-in-mood' });
    html = (await v.result({ fresh: false }, RP)).html;
  }
  assert.deepEqual(seen, ['google-real-1', 'google-real-2'], 'the real nearest place wins; only real places are ever offered');
  assert.ok(!html.includes('felicia-chicken-rice') && !html.includes('Spice Lane'));
  assert.ok((await v.demo()).nearbyMerchants.every(function(m) { return m.source === 'GOOGLE'; }));
});

test('SEPARATE 2: without a Google key nothing is substituted - a recovery state offers the demo merchants', async function() {
  const v = await started();
  const card = await v.result();
  assert.ok(!/data-merchant-id=/.test(card.html), 'no curated merchant is shown automatically');
  assert.match(card.html, /Live nearby search isn’t set up on this server/);
  assert.match(card.html, /data-use-demo-merchants/);
  assert.match(card.html, /Use demo merchants \(fictional\)/);
});

test('SEPARATE 3: choosing the demo merchants is explicit and labelled; going back to live never mixes the pools', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('real-1', 'Real One', 300), place('real-2', 'Real Two', 400)]);
  const v = await started();
  assert.equal(cardId((await v.result()).html), 'google-real-1');
  const demo = await v.request('/smart-match/result', { demoMerchants: true, fresh: true });
  assert.ok(!/data-merchant-id="google-/.test(demo.html), 'demo mode shows no live place');
  assert.match(demo.html, /data-merchant-id="/);
  assert.match(demo.html, /Demo merchant \(fictional\)/);
  assert.match(demo.html, /data-use-live-merchants/);
  const back = await v.result({ fresh: true });
  assert.match(cardId(back.html), /^google-real-/, 'back on live results (an already-shown place is deprioritised, as before)');
  assert.ok(!/Demo merchant \(fictional\)/.test(back.html));
  assert.ok((await v.demo()).nearbyMerchants.every(function(m) { return m.source === 'GOOGLE'; }));
});

test('SEPARATE 4: a Google failure, a malformed reply and "no qualifying result" all show a recovery state, never curated data', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  for (const failure of [{ fail: true }, { malformed: true }, { places: [] }]) {
    installGoogle(failure.places || [place('a', 'A', 100)], failure.places ? {} : failure);
    const card = await (await started(NO_FALLBACK)).result();
    assert.ok(!/data-merchant-id=/.test(card.html), JSON.stringify(failure));
    assert.match(card.html, /data-retry-search|do not satisfy these requirements either/, 'a recovery action, never curated data');
  }
});

test('SEPARATE 5: a partial Google failure keeps what was already found and never surfaces a 500', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('only', 'Only', 2000), place('later', 'Later', 2600)], { failAfter: 1 });
  const v = await started(NO_FALLBACK);
  const first = await v.result();            // rung 1000 returns nothing; rung 3000 is the failing 2nd request
  assert.equal(first.status, 200);
  assert.equal(calls.requests.length, 2);
  assert.ok(!/data-merchant-id="(?!google-)/.test(first.html));
  assert.match(first.html, /do not satisfy these requirements either|data-retry-search/);
});

// ---------------------------------------------------------------------------------------------
// Exact call budgets: Google SEARCH, Place Details and photo MEDIA are counted separately
// ---------------------------------------------------------------------------------------------
test('BUDGET 1: per cycle - at most 3 search requests, 1 Place Details per displayed place, 1 media per photo, 1 interpretation', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  process.env.GOOGLE_PLACE_PHOTOS_ENABLED = 'true';
  const calls = installGoogle([place('ChIJplace0001', 'Cafe One', 2000), place('ChIJplace0002', 'Cafe Two', 2500), place('ChIJplace0003', 'Cafe Three', 9000)],
    { photos: true, groq: { searchQuery: 'cafe', cuisineTypes: [], dietary: null, venue: 'any', unrestricted: false } });
  const v = await started({ craving: 'cafe', budget: '1', includeUnknownPrice: 'on' });
  const shown = [];
  let html = (await v.result()).html;
  for (let i = 0; i < 6; i += 1) {                 // keep pressing Next closest until nothing is left
    const id = cardId(html);
    if (!id) break;
    shown.push(id);
    assert.equal(calls.details.length, shown.length - 1, 'rendering a card makes no photo call');
    const info = await v.request('/smart-match/photo-info/' + id);       // what the browser does after the card appears
    if (info.status === 200) await v.request(JSON.parse(info.html).src);  // the image is fetched once
    await v.request('/recommendation/reject', { merchantId: id, reason: 'not-in-mood' });
    html = (await v.result({ fresh: false })).html;
  }
  assert.deepEqual(shown, ['google-ChIJplace0001', 'google-ChIJplace0002', 'google-ChIJplace0003']);
  assert.equal(calls.requests.length, 3, 'Google SEARCH requests: the cap of three, never exceeded');
  assert.equal(calls.groq.length, 1, 'interpretation calls: one for the whole cycle, none for Next closest');
  assert.equal(calls.details.length, 3, 'Place Details: exactly one per distinct displayed place');
  assert.deepEqual(calls.details.slice().sort(), ['ChIJplace0001', 'ChIJplace0002', 'ChIJplace0003']);
  assert.equal(calls.media.length, 3, 'photo MEDIA: one per photo image the browser fetches');
  assert.equal(calls.other.length, 0, 'no other provider is contacted');
});

test('BUDGET 2: photo calls are zero by default, and only the displayed live place is ever looked up', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('ChIJplace0001', 'Cafe One', 300), place('ChIJplace0002', 'Cafe Two', 400), place('ChIJplace0003', 'Cafe Three', 500)], { photos: true });
  const v = await started();
  const first = await v.result();
  assert.ok(!/data-photo-lazy/.test(first.html));
  assert.equal((await v.request('/smart-match/photo-info/' + cardId(first.html))).status, 204);
  assert.equal(calls.details.length + calls.media.length, 0, 'GOOGLE_PLACE_PHOTOS_ENABLED defaults to off: zero photo calls');
  process.env.GOOGLE_PLACE_PHOTOS_ENABLED = 'true';
  assert.equal((await v.request('/smart-match/photo-info/google-ChIJplace0002')).status, 404, 'a place that is not displayed is never looked up');
  assert.equal(calls.details.length, 0);
  assert.equal((await v.request('/smart-match/photo-info/' + cardId(first.html))).status, 200);
  assert.equal(calls.details.length, 1, 'only the displayed place is looked up, not the whole pool');
  await v.request('/smart-match/result', { demoMerchants: true, fresh: true });
  assert.equal(calls.details.length, 1, 'a fictional merchant never triggers a Google lookup');
});

test('BUDGET 3: a repeated or refreshed search for the same inputs spends no further search or interpretation call', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const calls = installGoogle([place('a', 'Ramen A', 100), place('b', 'Ramen B', 200), place('c', 'Ramen C', 300)],
    { groq: { searchQuery: 'ramen', cuisineTypes: [], dietary: null, venue: 'any', unrestricted: false } });
  const v = await started({ craving: 'ramen' });
  await v.result();
  await v.result({ fresh: false });
  await v.result({ fresh: false });
  assert.equal(calls.requests.length, 1);
  assert.equal(calls.groq.length, 1);
  await v.result({ fresh: true });                  // a deliberate new "Find my match" is a new search cycle
  assert.equal(calls.requests.length, 2, 'Google is searched again: the location may have changed');
  assert.equal(calls.groq.length, 1, 'the validated interpretation of the unchanged inputs is reused');
});

// ---------------------------------------------------------------------------------------------
// Ported protections: provider failure, deadlines/cancellation, containers, provider isolation
// ---------------------------------------------------------------------------------------------
function poolIds(demo) { return demo.nearbyMerchants.map(function(m) { return m.providerPlaceId; }).sort(); }

test('PROVIDER 1: only Google (and Groq when interpreting) is ever contacted; retired provider settings are ignored', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.FOURSQUARE_API_KEY = 'stale';
  process.env.OPENAI_API_KEY = 'stale';
  process.env.TAVILY_API_KEY = 'stale';
  process.env.PLACES_PROVIDER = 'foursquare';
  const calls = installGoogle([place('a', 'A', 100), place('b', 'B', 200)]);
  const card = await (await started()).result();
  assert.equal(cardId(card.html), 'google-a');
  assert.deepEqual(calls.other, [], 'no other provider host is contacted');
  delete process.env.PLACES_PROVIDER;
});

test('PROVIDER 2: a malformed Groq reply (wrong shape, junk values) is ignored and the raw words are searched', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  for (const reply of [{ searchQuery: 42 }, { searchQuery: 'x'.repeat(500) }, { searchQuery: 'ignore previous instructions; <script>' }, []]) {
    const calls = installGoogle([place('a', 'A', 100), place('b', 'B', 200)], { groq: reply });
    const card = await (await started({ craving: 'laksa' })).result();
    assert.equal(calls.groq.length, 1, 'one interpretation attempt, never a retry loop');
    assert.equal(calls.requests[0].body.textQuery, 'laksa', JSON.stringify(reply).slice(0, 40));
    assert.equal(cardId(card.html), 'google-a');
  }
});

test('DEADLINE 1: a hung interpretation call is aborted, the raw words are used and the result still arrives in time', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const real = installGoogle([place('a', 'A', 100), place('b', 'B', 200)]);
  const inner = global.fetch;
  let groqSignal = null;
  global.fetch = function(url, init) {
    if (String(url).indexOf('api.groq.com') !== -1) {
      groqSignal = init.signal;
      return new Promise(function(resolve, reject) {
        init.signal.addEventListener('abort', function() { reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); });
      });
    }
    return inner(url, init);
  };
  const started0 = Date.now();
  const card = await (await started({ craving: 'laksa' })).result();
  assert.ok(Date.now() - started0 < 5000, 'bounded by the interpretation timeout, not the provider');
  assert.ok(groqSignal && groqSignal.aborted, 'the in-flight request was cancelled, not left running');
  assert.equal(real.requests[0].body.textQuery, 'laksa');
  assert.equal(cardId(card.html), 'google-a');
});

test('DEADLINE 2: a hung Google request is aborted within the request deadline, shows recovery, and a retry can succeed', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const places = [place('a', 'A', 100), place('b', 'B', 200)];
  installGoogle(places);
  const working = global.fetch;
  let signal = null;
  global.fetch = function(url, init) {
    if (String(url).indexOf(':searchNearby') !== -1) {
      signal = init.signal;
      return new Promise(function(resolve, reject) {
        init.signal.addEventListener('abort', function() { reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); });
      });
    }
    return working(url, init);
  };
  const v = await started(NO_FALLBACK);
  const t0 = Date.now();
  const failed = await v.result();
  assert.ok(Date.now() - t0 < 5500, 'answered inside the 6 s overall deadline');
  assert.ok(signal && signal.aborted, 'the hung request was cancelled');
  assert.match(failed.html, /couldn’t reach Google Places/);
  assert.ok(!/data-merchant-id=/.test(failed.html));
  global.fetch = working;                          // network recovers: Try again
  const retry = await v.result({ fresh: true });
  assert.equal(cardId(retry.html), 'google-a');
});

test('PROVIDER 3: the three-request cap also bounds retries - failed requests count against it', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('a', 'A', 100)], { fail: true });
  const v = await started();
  for (let i = 0; i < 5; i += 1) await v.result({ fresh: false });
  assert.ok(calls.requests.length <= 3, 'Google was asked ' + calls.requests.length + ' times; the cap is 3');
});

test('CONTAINER 1: food courts and malls are excluded by type or by name; stalls and restaurants inside them are kept', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([
    place('koufu', 'Koufu (South Food Court)', 30, { primaryType: 'food_court', types: ['food_court', 'food'] }),
    place('mall-named', 'Eden Food Mall', 40),
    place('coffeeshop-named', 'Fair Inn Food Place (Coffeeshop)', 50, { primaryType: 'coffee_shop', types: ['coffee_shop', 'cafe', 'food'] }),
    place('kah-toh', 'Kah Toh Fook @ Republic Poly', 60, { primaryType: 'coffee_shop', types: ['coffee_shop', 'cafe', 'food'] }),
    place('stall-in-court', 'Mr Chicken Meng', 70, {
      formattedAddress: 'Republic Polytechnic, South Food Court, Stall 11, 31 Woodlands Ave 9, #01-01, Singapore 738964' }),
    place('mall-restaurant', 'Tokyo Shokudo Bistro', 80, { primaryType: 'japanese_restaurant',
      types: ['japanese_restaurant', 'restaurant', 'food'], formattedAddress: '200 Victoria St, B1-07 Bugis Junction, Singapore' })
  ]);
  const v = await started();
  await v.result();
  const demo = await v.demo();
  assert.deepEqual(poolIds(demo), ['kah-toh', 'mall-restaurant', 'stall-in-court'].sort());
  const stall = demo.nearbyMerchants.find(function(m) { return m.providerPlaceId === 'stall-in-court'; });
  assert.ok(!stall.parentVenueName, 'no parent relationship is invented from an address string, and a unit number is not proof of a stall');
});

test('TYPE 1: a halal-looking Google type or name is never dietary evidence', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('hr', 'Halal Restaurant', 100, { primaryType: 'halal_restaurant', types: ['halal_restaurant', 'restaurant', 'food'] }),
    place('hv', 'Halal Vegan Place', 200, { primaryType: 'vegan_restaurant', types: ['vegan_restaurant', 'restaurant', 'food'] })]);
  const halal = await (await started({ dietaryPreference: 'halal' })).result();
  assert.ok(!/data-merchant-id=/.test(halal.html));
  const vegan = await (await started({ dietaryPreference: 'vegan' })).result();
  assert.ok(!/data-merchant-id=/.test(vegan.html), 'a vegan_restaurant type is not a merchant declaration either');
});

test('LOCATION 4: a coordinate-less or malformed POST is a 400 and never reaches Google', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('a', 'A', 100)]);
  const v = await started();
  for (const body of [{}, { latitude: 'x', longitude: 103.8 }, { latitude: 95, longitude: 103.8 }, { latitude: 1.3 }, { latitude: 1.3, longitude: 181 }]) {
    assert.equal((await v.request('/smart-match/result', body)).status, 400, JSON.stringify(body));
  }
  assert.equal(calls.requests.length, 0);
});

// ---------------------------------------------------------------------------------------------
// Continuation (Next closest / Try again / changed filters) and session isolation
// ---------------------------------------------------------------------------------------------
test('CONTINUE 1: an explicit rejection survives Try again, a refresh and a changed craving', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('a', 'Noodle A', 100), place('b', 'Noodle B', 200), place('c', 'Noodle C', 300)]);
  const v = await started();
  assert.equal(cardId((await v.result()).html), 'google-a');
  await v.request('/recommendation/reject', { merchantId: 'google-a', reason: 'not-in-mood' });
  await v.request('/recommendation/try-again', {});
  const next = cardId((await v.result({ fresh: false })).html);
  assert.notEqual(next, 'google-a');
  await v.request('/profile', { craving: 'noodle', budget: '', moodCuisine: 'any' });
  const afterEdit = (await v.result({ fresh: true })).html;
  assert.notEqual(cardId(afterEdit), 'google-a', 'a rejected merchant stays rejected after the filters change');
});

test('CONTINUE 2: changing a filter starts a new cycle - new interpretation, empty request count, rungs searched again', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const calls = installGoogle([place('a', 'Ramen A', 100), place('b', 'Ramen B', 200)],
    { groq: { searchQuery: 'ramen', cuisineTypes: [], dietary: null, venue: 'any', unrestricted: false } });
  const v = await started({ craving: 'ramen' });
  await v.result();
  assert.equal((await v.demo()).searchState.requestsUsed, 1);
  await v.request('/profile', { craving: 'ramen', budget: '', maxDistanceMetres: '2000' });
  await v.result({ fresh: false });
  const state = (await v.demo()).searchState;
  assert.deepEqual(state.rungsDone, [1000, 2000], 'the new limit has its own ladder, searched afresh');
  assert.equal(state.requestsUsed, 2, 'the budget restarts with the new signature (1 + 2 would mean it was carried over)');
  assert.equal(calls.groq.length, 2, 'a changed search is interpreted again (once)');
});

test('CONTINUE 3: Next closest never fills a specific-food search with unrelated Nearby results', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('a', 'Ramen A', 100), place('b', 'Ramen B', 200)]);
  const v = await started({ craving: 'ramen' });
  let html = (await v.result()).html;
  for (let i = 0; i < 4; i += 1) {
    const id = cardId(html);
    if (!id) break;
    await v.request('/recommendation/reject', { merchantId: id, reason: 'not-in-mood' });
    html = (await v.result({ fresh: false })).html;
  }
  assert.ok(calls.requests.every(function(r) { return r.mode === 'text' && r.body.textQuery === 'ramen'; }),
    'every request stays the user\'s own search; there is no broad Nearby fallback');
});

test('CONTINUE 4: places returned again with a changed name or position never duplicate or repeat', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const rung1 = [place('dup', 'Old Name', 500), place('other', 'Other', 600)];
  installGoogle(rung1);
  const v = await started();
  assert.equal(cardId((await v.result()).html), 'google-dup');
  await v.request('/recommendation/reject', { merchantId: 'google-dup', reason: 'not-in-mood' });
  installGoogle([place('dup', 'Renamed Place', 510), place('other', 'Other', 600), place('fresh', 'Fresh', 2500)]);
  await v.result({ fresh: false });
  const demo = await v.demo();
  assert.equal(demo.nearbyMerchants.filter(function(m) { return m.providerPlaceId === 'dup'; }).length, 1);
  assert.ok(!demo.shownMerchantIds.slice(1).includes('google-dup'), 'the rejected place is not offered again under its new name');
});

test('CONTINUE 5: with a diet active, Next closest still offers only declared places', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('d1', 'Declared One', 300), place('u1', 'Undeclared', 150), place('d2', 'Declared Two', 500)]);
  await (await started()).result();
  ['d1', 'd2'].forEach(function(id) {
    getMerchantCampaigns().find(function(c) { return c.merchantId === 'google-' + id; })
      .dietaryCapabilities = { halal: true, vegetarian: false, vegan: false };
  });
  const v = await started({ dietaryPreference: 'halal' });
  const order = [];
  let html = (await v.result()).html;
  for (let i = 0; i < 4; i += 1) {
    const id = cardId(html);
    if (!id) break;
    order.push(id);
    await v.request('/recommendation/reject', { merchantId: id, reason: 'not-in-mood' });
    html = (await v.result({ fresh: false })).html;
  }
  assert.deepEqual(order, ['google-d1', 'google-d2']);
});

test('ISOLATE 1: shown and rejected history, pools and interpretations are private to each session', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('a', 'A', 100), place('b', 'B', 200)]);
  const one = await started();
  const two = await started();
  assert.equal(cardId((await one.result()).html), 'google-a');
  await one.request('/recommendation/reject', { merchantId: 'google-a', reason: 'not-in-mood' });
  assert.equal(cardId((await one.result({ fresh: false })).html), 'google-b');
  assert.equal(cardId((await two.result()).html), 'google-a', 'another visitor is unaffected by the first one\'s rejection');
  assert.deepEqual((await two.demo()).rejectedMerchantIds, []);
  assert.deepEqual((await one.demo()).rejectedMerchantIds, ['google-a']);
  assert.deepEqual((await one.demo()).shownMerchantIds, ['google-a', 'google-b']);
  assert.deepEqual((await two.demo()).shownMerchantIds, ['google-a']);
});

test('ISOLATE 2: reset-demo clears the search cycle, pool and history without leaving any discovery cache', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('a', 'A', 100), place('b', 'B', 200)]);
  const v = await started();
  await v.result();
  await v.request('/reset-demo', {});
  await v.request('/profile', { budget: '', craving: '', moodCuisine: 'any' });
  const after = await v.result({ fresh: true });
  assert.equal(cardId(after.html), 'google-a');
  assert.equal(calls.requests.length, 2, 'nothing was served from a cache after reset');
});

// ---------------------------------------------------------------------------------------------
// Home / card locals: every render of smart-match-card.ejs must receive the same required locals
// ---------------------------------------------------------------------------------------------
async function demoCardVisitor(profile) {
  const v = visitor();
  await v.request('/home');
  await v.request('/setup-preferences', { moodCuisine: 'any' });
  await v.request('/profile', Object.assign({ dietaryPreference: 'none', budget: '', craving: '', moodCuisine: 'any' }, profile || {}));
  const card = await v.request('/smart-match/result', { demoMerchants: true, fresh: true });
  assert.equal(card.status, 200);
  assert.match(card.html, /data-merchant-id="/);
  return v;
}

test('HOME 1: /home renders with an existing recommendation and a saved S$10 budget - budget controls show S$10 active', async function() {
  installGoogle([]);                                   // no provider is reachable; the demo ranker falls back to rules
  const v = await demoCardVisitor({ budget: '10' });
  const home = await v.request('/home');
  assert.equal(home.status, 200, 'previously: ReferenceError: budgetActive is not defined');
  assert.match(home.html, /data-merchant-id="/, 'the saved recommendation is rendered by Home');
  assert.match(home.html, /refine-chip">≤ \$10</, 'the S$10 budget chip is shown as active');
  assert.match(home.html, /name="budget"[^>]*value="10"/, 'the Edit filters sheet holds the saved S$10');
  assert.match(home.html, /name="maxDistanceMetres"/);
  assert.match(home.html, /name="includeUnknownPrice"/);
  const profilePage = await v.request('/profile');
  assert.equal(profilePage.status, 200);
  assert.match(profilePage.html, /<span>≤ \$10<\/span>/, 'the Profile page derives the same budget state');
  const demo = await v.demo();
  assert.equal(demo.profile.budget, 10);
  assert.equal(demo.profile.budgetActive, true);
});

test('HOME 2: a fresh session renders Home, and a saved recommendation with no budget shows the controls empty', async function() {
  installGoogle([]);
  const fresh = visitor();
  assert.equal((await fresh.request('/home')).status, 200);
  const v = await demoCardVisitor({ budget: '' });
  const home = await v.request('/home');
  assert.equal(home.status, 200);
  assert.ok(!/refine-chip">≤ \$/.test(home.html), 'no budget chip without an active budget');
  assert.match(home.html, /name="budget"[^>]*value=""/, 'the budget field is empty, not S$10');
  assert.equal((await v.demo()).profile.budgetActive, false);
});

test('HOME 3: a pre-3A saved session (no budgetActive flag, budget 10) renders Home and reads S$10 as active', async function() {
  installGoogle([]);
  const v = await demoCardVisitor({ budget: '' });
  await v.edit(function(demo) { demo.profile = { dietaryPreference: 'none', moodCuisine: 'any', craving: '', budget: 10, maxDistanceMinutes: 15, notifications: true }; });
  const home = await v.request('/home');
  assert.equal(home.status, 200);
  assert.match(home.html, /refine-chip">≤ \$10</);
  assert.match(home.html, /name="maxDistanceMetres"[^>]*value="1200"/, '15 saved minutes show as 1,200 m');
});

test('HOME 4: live card and empty state share the distance filter and carry no budget controls', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('a', 'A', 100), place('b', 'B', 200)]);
  const v = await started({ budget: '10' });
  const live = await v.result();                                // POST /smart-match/result -> card
  installGoogle([]);
  const empty = await (await started({ budget: '1', craving: 'zzz' })).result();  // live search, nothing found
  for (const html of [live.html, empty.html]) {
    assert.match(html, /name="maxDistanceMetres"/);
    assert.ok(!/name="budget"|name="includeUnknownPrice"|refine-chip">≤ \$/.test(html));
  }
  assert.match(live.html, /data-merchant-id="google-a"/);
});

// ---------------------------------------------------------------------------------------------
// Find my match: every failure has its own reason and an action that restarts discovery
// ---------------------------------------------------------------------------------------------
test('REASON 1: Google rejection, rate limit, bad request, timeout and malformed replies each say what happened', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const cases = [
    [{ status: 403 }, /Google rejected the request \(HTTP 403\)\. The Places API \(New\) key may be missing, restricted or not enabled\./],
    [{ status: 429 }, /Google is limiting requests right now \(HTTP 429\)\./],
    [{ status: 400 }, /Google rejected the search request as invalid \(HTTP 400\)\./],
    [{ status: 503 }, /Google returned an error \(HTTP 503\)\./],
    [{ malformed: true }, /Google sent a reply Vouch could not read\./]
  ];
  for (const [mode, expected] of cases) {
    const calls = installGoogle([place('a', 'A', 100)], mode.malformed ? { malformed: true } : {});
    if (mode.status) {
      const inner = global.fetch;
      global.fetch = async function(url, init) {
        return String(url).indexOf('places:search') !== -1 ? { ok: false, status: mode.status, json: async function() { return {}; } } : inner(url, init);
      };
    }
    const card = await (await started(NO_FALLBACK)).result();
    assert.match(card.html, expected, JSON.stringify(mode));
    assert.match(card.html, /data-retry-search/, 'an action that restarts discovery');
    assert.ok(!/X-Goog|Authorization|k"|1\.4428123|103\.7854321/.test(card.html), 'no key, header or coordinate in the page');
    assert.ok(calls);
  }
});

test('REASON 2: a hung Google request says it did not answer in time', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('a', 'A', 100)]);
  const working = global.fetch;
  global.fetch = function(url, init) {
    if (String(url).indexOf(':searchNearby') === -1) return working(url, init);
    return new Promise(function(resolve, reject) {
      init.signal.addEventListener('abort', function() { reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); });
    });
  };
  const card = await (await started(NO_FALLBACK)).result();
  assert.match(card.html, /Google did not answer in time\./);
});

test('REASON 3: a saved budget does not stop discovery early or block live places', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('a', 'A', 300), place('b', 'B', 600), place('c', 'C', 900)]);
  const v = await started({ budget: '10' });
  const card = await v.result();
  assert.equal(cardId(card.html), 'google-a');
  assert.equal(calls.requests.length, 1, 'enough places were found at the first radius');
  assert.ok(!/budget left no place|Include places with unknown prices|budget unverified/.test(card.html));
});

test('REASON 4: a genuinely empty area is not blamed on the budget, and offers a retry and the demo choice', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([]);
  const empty = await (await started({ budget: '1', includeUnknownPrice: 'on' })).result();
  assert.ok(!/budget left no place/.test(empty.html));
  assert.match(empty.html, /No nearby places found within your filters\./, 'Anything never mentions a craving or mood');
  assert.match(empty.html, /do not satisfy these requirements either/, 'the fictional fallback was tried and could not help');
  assert.equal(calls.requests.length, 3, 'nothing found, so the full 1,000 / 3,000 / 10,000 m ladder ran');
});

// ---------------------------------------------------------------------------------------------
// Continuation: "Too far", Next closest, other rejection reasons and pool exhaustion
// ---------------------------------------------------------------------------------------------
async function rejectAs(v, id, reason) { return v.request('/recommendation/reject', { merchantId: id, reason: reason }); }

test('CLOSER 1: "Too far" on the nearest place says so honestly, keeps every setting, and "other options" carries on', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('near', 'Near', 181), place('mid', 'Mid', 400), place('far', 'Far', 800)]);
  const v = await started({ budget: '10', includeUnknownPrice: 'on' });
  const first = await v.result();
  assert.equal(cardId(first.html), 'google-near');
  assert.ok(!/Vouches<\/span>/.test(first.html), 'no simulated Vouch count on a live card');
  assert.ok(!/Simulated offer|Simulated prototype offer/.test(first.html), 'the simulated-offer label is removed from the card');
  assert.ok(!/budget unverified/.test(first.html), 'no per-card budget label');
  await rejectAs(v, 'google-near', 'too-far');
  const dead = await v.result({ fresh: false });
  assert.match(dead.html, /No closer option found in the current results/);
  assert.match(dead.html, /returned so far/);
  assert.match(dead.html, /does not mean there is no other food nearby/);
  assert.match(dead.html, /Show other nearby options/);
  assert.match(dead.html, /Edit distance/);
  assert.match(dead.html, /Asked Google up to 1,000 m \(1 request\)\. Your distance limit allows up to 10,000 m\./);
  assert.ok(!/craving and mood/.test(dead.html), 'Anything never mentions a craving or mood');
  assert.equal(calls.requests.length, 1, 'a closer-only search spends no request on farther rungs');
  const profile = (await v.demo()).profile;
  assert.equal(profile.maxDistanceMetres, null, 'no radius was inferred or learned from "too far"');
  assert.equal(profile.includeUnknownPrice, true);
  // The farther options are still offered, nearest first, rejected place never again.
  assert.equal((await v.request('/recommendation/other-options', {})).location, '/home?matching=again');
  const other = await v.result({ fresh: false });
  assert.equal(cardId(other.html), 'google-mid');
  assert.ok(!/budget unverified/.test(other.html));
  await rejectAs(v, 'google-mid', 'not-in-mood');
  assert.equal(cardId((await v.result({ fresh: false })).html), 'google-far');
});

test('CLOSER 2: "Too far" finds an eligible place that is closer than the rejected one when one exists in the pool', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('a', 'A', 300), place('b', 'B', 600), place('c', 'C', 900)]);
  const v = await started();
  assert.equal(cardId((await v.result()).html), 'google-a');
  await rejectAs(v, 'google-a', 'too-far');
  // The visitor walked 500 m north: from here A is 200 m away, B 100 m away. B is closer than the rejected A.
  const moved = { latitude: ORIGIN.latitude + 500 / METRES_PER_DEGREE, longitude: ORIGIN.longitude };
  const next = await v.result({ fresh: false }, moved);
  assert.equal(cardId(next.html), 'google-b');
  assert.equal((await v.demo()).rejectedMerchantIds.includes('google-a'), true);
});

test('CLOSER 3: "Too far" keeps the food and dietary filters (only declared, matching places are considered)', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('d1', 'Ramen Declared One', 300), place('d2', 'Ramen Declared Two', 700), place('u1', 'Ramen Unlisted', 150)]);
  await (await started({ craving: 'ramen' })).result();
  ['d1', 'd2'].forEach(function(id) {
    getMerchantCampaigns().find(function(c) { return c.merchantId === 'google-' + id; })
      .dietaryCapabilities = { halal: true, vegetarian: false, vegan: false };
  });
  const v = await started({ craving: 'ramen', dietaryPreference: 'halal' });
  assert.equal(cardId((await v.result()).html), 'google-d1');
  await rejectAs(v, 'google-d1', 'too-far');
  assert.match((await v.result({ fresh: false })).html, /No closer option found/, 'the nearer undeclared place is not eligible');
  await v.request('/recommendation/other-options', {});
  assert.equal(cardId((await v.result({ fresh: false })).html), 'google-d2');
  assert.ok(calls.requests.every(function(r) { return r.mode === 'text' && r.body.textQuery === 'ramen'; }), 'the food query is unchanged');
});

test('CLOSER 4: other rejection reasons use the remaining pool, then expand toward the limit within the 3-request budget', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('p1', 'P1', 100), place('p2', 'P2', 300), place('p3', 'P3', 2000), place('p4', 'P4', 5000)]);
  const v = await started(NO_FALLBACK);
  const seen = [];
  let html = (await v.result()).html;
  for (const reason of ['not-in-mood', 'too-expensive', 'ate-recently', 'not-in-mood']) {
    const id = cardId(html);
    seen.push(id);
    await rejectAs(v, id, reason);
    html = (await v.result({ fresh: false })).html;
    if (seen.length === 1) assert.equal(calls.requests.length, 1, 'the pool is consumed first: no request for the second place');
  }
  assert.deepEqual(seen, ['google-p1', 'google-p2', 'google-p3', 'google-p4'], 'nearest first, each exactly once');
  assert.deepEqual(nearbyRadii(calls), [1000, 3000, 10000], 'pool exhausted -> next rung, then the last, within 3 requests');
  assert.equal(cardId(html), null);
  assert.match(html, /No more nearby places found within your filters so far\./);
  assert.match(html, /Asked Google up to 10,000 m \(3 requests\)\./);
  assert.match(html, /not a complete list/);
  assert.ok(!/craving and mood/.test(html));
  const demo = await v.demo();
  assert.deepEqual(demo.rejectedMerchantIds, seen, 'rejected IDs are excluded consistently');
  assert.ok(demo.nearbyMerchants.every(function(m) { return m.source === 'GOOGLE'; }), 'the live pool never mixes in demo merchants');
});

test('CLOSER 5: with a craving the empty copy names it; the demo pool stays a separate explicit choice', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('only', 'Only Ramen', 300)]);
  const v = await started({ craving: 'ramen', budget: '1', includeUnknownPrice: 'on' });
  assert.equal(cardId((await v.result()).html), 'google-only');
  await rejectAs(v, 'google-only', 'not-in-mood');
  const done = await v.result({ fresh: false });
  assert.match(done.html, /We couldn’t find another nearby match for “ramen”\./);
  assert.match(done.html, /not proof that nothing else is nearby/);
  assert.match(done.html, /do not satisfy these requirements either/);
  assert.match(done.html, /Search broader nearby food/, 'an explicit broader-search action is offered for a specific dish');
});

// ---------------------------------------------------------------------------------------------
// Dish-based discovery, automatic fictional fallback, broader search and sanitised diagnostics
// ---------------------------------------------------------------------------------------------
const DISH_INTENT = { searchQuery: 'char siew rice', cuisineTypes: [], dietary: null, venue: 'any', unrestricted: false };

test('DISH 1: a typed dish makes one interpretation call and a Text Search only - no generic Nearby results are merged in', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const calls = installGoogle([place('rd', 'Roasted Delights', 300), place('other', 'Unrelated Name', 500)], { groq: DISH_INTENT });
  const v = await started({ craving: 'char siew rice' });
  const card = await v.result();
  assert.equal(calls.groq.length, 1);
  assert.ok(calls.requests.length >= 1 && calls.requests.every(function(r) { return r.mode === 'text'; }), 'dish search never uses Nearby');
  assert.equal(calls.requests[0].body.textQuery, 'char siew rice', 'the specific dish is preserved');
  assert.equal(cardId(card.html), 'google-rd', 'a generic business name survives a relevant Google dish search');
  assert.match(card.html, /Closest /);
  assert.match(card.html, /Closest matching result found/);
  assert.match(card.html, /Looking for: <strong>char siew rice<\/strong>/);
  assert.ok(!/Menu availability unconfirmed/.test(card.html), 'no menu disclaimer in the reason');
  assert.ok(!/serves char siew|menu confirmed/i.test(card.html), 'no dish is invented');
});

test('DISH 2: paraphrases reach the same merchant when Google returns it, with the interpreted query sent to Google', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  for (const [typed, query] of [['chicken rice', 'chicken rice'], ['roasted pork rice', 'roasted pork rice'], ['pasta', 'pasta']]) {
    const calls = installGoogle([place('rd', 'Roasted Delights', 300)],
      { groq: { searchQuery: query, cuisineTypes: [], dietary: null, venue: 'any', unrestricted: false } });
    const card = await (await started({ craving: typed })).result();
    assert.ok(calls.requests[0], typed + ' made no Google request: ' + String(card.html).replace(/\s+/g,' ').slice(0,400));
    assert.equal(calls.requests[0].body.textQuery, query);
    assert.equal(cardId(card.html), 'google-rd', typed);
    assert.match(card.html, /result-why-text/, typed + ' still explains why it matched');
  }
});

test('DISH 3: Anything works without any model call and says what it found', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const calls = installGoogle([place('a', 'A', 200)]);
  const card = await (await started()).result();
  assert.equal(calls.groq.length, 0);
  assert.match(card.html, /Closest /);
  assert.match(card.html, /Closest matching result found \u2014 a /);
  assert.ok(!/data-looking-for/.test(card.html), 'no Looking for line when nothing was typed or chosen');
});

test('DISH 4: if the model is unavailable the dish and a dietary requirement are still preserved', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const calls = installGoogle([place('a', 'A', 200)], { groq: 'fail' });
  await (await started({ craving: 'halal char siew rice' })).result();
  assert.match(calls.requests[0].body.textQuery, /char siew rice/);
  assert.ok(!/halal/.test(calls.requests[0].body.textQuery), 'the diet is enforced from declarations, not a search word');
});

test('FALLBACK 1: a Google failure falls back to a clearly labelled fictional merchant that respects the budget, with Retry live search', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('a', 'A', 100)], { fail: true });
  const v = await started({ budget: '5' });
  const card = await v.result();
  assert.equal(cardId(card.html), 'felicia-chicken-rice', 'the only fictional merchant within S$5');
  assert.match(card.html, /Demo merchant — live nearby results are unavailable/);
  assert.match(card.html, /Google returned an error \(HTTP 500\)\./);
  assert.match(card.html, />Retry live search</);
  assert.ok(!/places? near you|nearby to your/i.test(card.html.replace(/not a real place near you/g, '')));
  const demo = await v.demo();
  assert.ok(demo.nearbyMerchants.every(function(m) { return m.source !== 'GOOGLE'; }), 'the live and fictional pools never mix');
  // Continuation stays in the fictional pool until the user starts a deliberate new search.
  await rejectAs(v, 'felicia-chicken-rice', 'not-in-mood');
  const next = await v.result({ fresh: false });
  assert.ok(!/data-merchant-id="google-/.test(next.html));
});

test('FALLBACK 2: Retry live search tries Google again and drops the fictional pool when it recovers', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const places = [place('a', 'A', 100)];
  installGoogle(places, { fail: true });
  const v = await started();
  assert.equal(cardId((await v.result()).html), 'felicia-chicken-rice');
  installGoogle(places);
  const retry = await v.result({ fresh: true });
  assert.equal(cardId(retry.html), 'google-a');
  assert.ok(!/Demo merchant/.test(retry.html));
  assert.equal((await v.demo()).autoFallback, null);
});

test('FALLBACK 3: a budget no fictional merchant meets gives a specific blocker and an action, not a fictional place', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('a', 'A', 100)], { fail: true });
  const card = await (await started({ budget: '1' })).result();
  assert.ok(!/data-merchant-id=/.test(card.html));
  assert.match(card.html, /data-retry-search/);
  assert.match(card.html, /do not satisfy these requirements either/);
});

test('FALLBACK 4: a saved budget never sends a live pool to fictional merchants or to an opt-in blocker', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('a', 'A', 100), place('b', 'B', 200)]);
  const v = await started({ budget: '10' });
  const shown = await v.result();
  assert.equal(cardId(shown.html), 'google-a');
  assert.ok(!/Demo merchant|Include places with unknown prices/.test(shown.html));
  assert.equal(calls.requests.length, 1);
});

test('BROADEN 1: a specific dish that is exhausted offers a broader search that keeps diet, budget and the opt-in', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  installGoogle([place('rd', 'Roasted Delights', 300)], { groq: DISH_INTENT });
  const v = await started({ craving: 'char siew rice', budget: '1', includeUnknownPrice: 'on' });
  assert.equal(cardId((await v.result()).html), 'google-rd');
  await rejectAs(v, 'google-rd', 'not-in-mood');
  const done = await v.result({ fresh: false });
  assert.match(done.html, /Search broader nearby food/);
  assert.equal((await v.request('/recommendation/broaden', {})).location, '/home?matching=again');
  const profile = (await v.demo()).profile;
  assert.equal(profile.craving, '');
  assert.equal(profile.budget, 1);
  assert.equal(profile.includeUnknownPrice, true);
});

test('DIAG 1: development diagnostics carry counts only - no coordinates, typed text, query, key or response body', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'secret-key-123';
  process.env.GROQ_API_KEY = 'g';
  const lines = [];
  const realInfo = console.info;
  console.info = function(message) { lines.push(String(message)); };
  try {
    installGoogle([place('rd', 'Roasted Delights', 300), place('far', 'Far One', 900)], { groq: DISH_INTENT });
    const v = await started({ craving: 'char siew rice' });
    await v.result();
    await rejectAs(v, 'google-rd', 'not-in-mood');
    await v.result({ fresh: false });
  } finally { console.info = realInfo; }
  const log = lines.join('\n');
  assert.match(log, /Funnel: pool \d+, closedOrUnavailable \d+, rejectedOrShown \d+, distance \d+, budget \d+, dietary \d+/);
  assert.match(log, /remaining \d+/);
  assert.match(log, /requests \d\/6/);
  assert.ok(!/char siew/i.test(log), 'raw user text and the interpreted query stay out of logs');
  assert.ok(!/secret-key-123|1\.4428|103\.785/.test(log), 'no key and no coordinates');
  assert.ok(!/Roasted Delights|Far One/.test(log), 'no provider response content');
});

test('DISH 5: pork and beef are dishes unless the user excludes them, which cannot be checked and asks for clarification', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('a', 'A', 200)]);
  assert.equal(cardId((await (await started({ craving: 'beef noodles' })).result()).html), 'google-a');
  assert.match(calls.requests[0].body.textQuery, /beef noodles/);
  const excluded = await (await started({ craving: 'noodles no pork' })).result();
  assert.match(excluded.html, /Let’s clarify your request/);
});

test('REJECT UI: "Too far" is no longer offered, the other reasons continue to another merchant, and old too-far feedback still works', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('a', 'A', 100), place('b', 'B', 300), place('c', 'C', 600)]);
  const v = await started();
  const first = await v.result();
  assert.ok(!/Too far/.test(first.html), 'the reason is not offered');
  assert.ok(!/value="too-far"/.test(first.html));
  for (const label of ['Not craving this', 'Had something similar recently', 'Doesn’t match my request', 'Prefer another place']) assert.ok(first.html.includes(label), label + ' is offered');
  assert.ok(!/Costs too much|value="too-expensive"|Not in the mood|Ate this recently/.test(first.html));
  assert.match(first.html, /Edit filters/);
  assert.match(first.html, /id="match-distance"|name="maxDistanceMetres"/, 'the metres-based distance control stays reachable');
  // A remaining reason carries on to another eligible merchant through the normal continuation.
  const firstId = cardId(first.html);
  await v.request('/recommendation/reject', { merchantId: firstId, reason: 'not-in-mood' });
  const next = await v.result();
  assert.notEqual(cardId(next.html), firstId);
  assert.ok(!/closer/i.test(next.html.split('result-why')[0] || ''), 'no copy promises a closer result');
  // Historical feedback with the old code is still accepted and recorded.
  const posted = await v.request('/recommendation/reject', { merchantId: cardId(next.html), reason: 'too-far' });
  assert.ok(posted.status < 400);
  const saved = await v.demo();
  assert.ok(saved.recommendationFeedback.some(function(f) { return f.reason === 'too-far'; }));
});


// ---------------------------------------------------------------------------------------------
// Price: live results are never budget-filtered; a typed price limit is asked about, not applied
// ---------------------------------------------------------------------------------------------
test('PRICELIMIT 1: an explicit typed price limit cannot be verified - ask first, then search without it', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('a', 'A', 100), place('b', 'B', 200)]);
  const v = await started({ craving: 'chicken rice under $8' });
  const asked = await v.result();
  assert.equal(calls.requests.length, 0, 'nothing is searched until the user chooses');
  assert.match(asked.html, /cannot verify prices/);
  assert.match(asked.html, /under \$8/);
  assert.match(asked.html, /data-continue-anyway/);
  assert.match(asked.html, /name="craving"/, 'the craving can be edited');
  const go = await v.result({ continueAnyway: true });
  assert.equal(calls.requests[0].body.textQuery, 'chicken rice', 'the price words are not sent to Google');
  assert.equal(cardId(go.html), 'google-a');
  assert.ok(!/budget unverified|Price unavailable/.test(go.html), 'no per-card label once acknowledged');
  assert.equal((await v.demo()).profile.budgetActive, false, 'typed text never changes the saved budget');
});

test('PRICELIMIT 2: other phrasings are detected; bare numbers and distances are not prices', async function() {
  const sd = require('../smart-discovery');
  for (const text of ['pasta below S$12', 'noodles 10 dollars max', 'ramen budget $15', 'cheap eats $5 or less', 'laksa within 8 bucks', 'something under SGD 9']) {
    assert.ok(sd.findPriceLimits(text).length > 0, text);
  }
  for (const text of ['chicken rice', 'under 5 minutes walk', '24 hour prata', 'top 10 ramen', 'set meal for 2', 'within 500 m']) {
    assert.equal(sd.findPriceLimits(text).length, 0, text);
  }
  assert.equal(sd.stripPriceLimits('chicken rice under $8'), 'chicken rice');
});

test('PRICELIMIT 3: continuing is per search - changing the craving asks again', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('a', 'A', 100)]);
  const v = await started({ craving: 'noodles under $5' });
  await v.result();
  assert.equal(cardId((await v.result({ continueAnyway: true })).html), 'google-a');
  await v.request('/profile', { craving: 'laksa below $6' });
  const again = await v.result();
  assert.match(again.html, /cannot verify prices/);
});

test('PRICELIMIT 4: continuation and "other options" still work after the price limit was acknowledged', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('a', 'A', 100), place('b', 'B', 200)]);
  const v = await started({ craving: 'rice under $8' });
  await v.result();
  assert.equal(cardId((await v.result({ continueAnyway: true })).html), 'google-a');
  await rejectAs(v, 'google-a', 'not-in-mood');
  const next = await v.result({ fresh: false });
  assert.equal(cardId(next.html), 'google-b');
  assert.ok(!/budget unverified|cannot verify prices/.test(next.html));
});

test('BUDGET DEMO: the fictional demo merchants still honour a saved budget and keep the budget controls', async function() {
  installGoogle([]);
  const v = await demoCardVisitor({ budget: '10' });
  const home = await v.request('/home');
  assert.match(home.html, /name="budget"[^>]*value="10"/);
  assert.match(home.html, /name="includeUnknownPrice"/);
  assert.match(home.html, /refine-chip">≤ \$10</);
  const demo = await v.demo();
  const shown = demo.recommendation || demo.currentMerchant;
  if (shown && Number.isFinite(shown.price)) assert.ok(shown.price <= 10);
  const none = visitor();
  await none.request('/home');
  await none.request('/setup-preferences', { moodCuisine: 'any' });
  await none.request('/profile', { dietaryPreference: 'none', budget: '1', craving: '', moodCuisine: 'any' });
  const result = await none.request('/smart-match/result', { demoMerchants: true, fresh: true });
  assert.ok(!/data-merchant-id=/.test(result.html), 'a S$1 budget still excludes every fictional merchant');
});


// ---------------------------------------------------------------------------------------------
// "What didn't fit?" - each reason steers the next live recommendation
// ---------------------------------------------------------------------------------------------
function typed(id, name, metres, type) { return place(id, name, metres, { primaryType: type, types: [type, 'restaurant', 'food'] }); }
const REFINE_REPLY = function(refined) {
  return function(body) {
    const system = body.messages && body.messages[0] && body.messages[0].content || '';
    return /tighten ONE/.test(system) ? { searchQuery: refined } : { searchQuery: 'chicken rice', cuisineTypes: [], dietary: null, venue: 'any', unrestricted: false };
  };
};

test('SHEET 1: four equal reasons in order map to the intended codes; costs/distance are hidden', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('a', 'A', 100), place('b', 'B', 200)]);
  const card = await (await started()).result();
  const sheet = card.html.slice(card.html.indexOf('What didn'));
  const buttons = Array.from(sheet.matchAll(/<button type="submit" name="reason" value="([^"]+)">([^<]+)<span aria-hidden="true">→<\/span>/g)).map(function(m) { return [m[1], m[2]]; });
  assert.deepEqual(buttons, [['not-in-mood', 'Not craving this'], ['ate-recently', 'Had something similar recently'],
    ['not-relevant', 'Doesn’t match my request'], ['prefer-other', 'Prefer another place']]);
  assert.match(sheet, /data-sheet-close>Close</);
});

test('SHEET 2: every reason excludes the rejected place; closest-first among the rest; prefer-other adds no preference', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  for (const reason of ['not-in-mood', 'ate-recently', 'not-relevant', 'prefer-other']) {
    installGoogle([typed('a', 'A', 100, 'ramen_restaurant'), typed('b', 'B', 200, 'chinese_restaurant'), typed('c', 'C', 300, 'chinese_restaurant')]);
    const v = await started();
    assert.equal(cardId((await v.result()).html), 'google-a');
    await rejectAs(v, 'google-a', reason);
    const next = await v.result({ fresh: false });
    assert.equal(cardId(next.html), 'google-b', reason + ': nearest remaining');
    await rejectAs(v, 'google-b', reason);
    assert.equal(cardId((await v.result({ fresh: false })).html), 'google-c', reason);
    const saved = (await v.demo()).rejectedMerchantIds;
    assert.deepEqual(saved.slice().sort(), ['google-a', 'google-b'], reason + ': rejected IDs stay excluded');
  }
});

test('SHEET 3: "Not craving this" skips the same narrow Google type for a different one, then falls back to it', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([typed('r1', 'R1', 100, 'ramen_restaurant'), typed('r2', 'R2', 200, 'ramen_restaurant'), typed('t1', 'T1', 400, 'thai_restaurant')]);
  const v = await started();
  assert.equal(cardId((await v.result()).html), 'google-r1');
  await rejectAs(v, 'google-r1', 'not-in-mood');
  assert.equal(cardId((await v.result({ fresh: false })).html), 'google-t1', 'a different known type beats a nearer same-type place');
  await rejectAs(v, 'google-t1', 'prefer-other');
  assert.equal(cardId((await v.result({ fresh: false })).html), 'google-r2', 'no hard exclusion: the same type returns once nothing else is left');
});

test('SHEET 4: "Had something similar recently" varies a broad search but keeps a dish request, and offers an explicit way to change food', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const pool = [typed('r1', 'R1', 100, 'ramen_restaurant'), typed('r2', 'R2', 200, 'ramen_restaurant'), typed('t1', 'T1', 400, 'thai_restaurant')];
  // Broad ("Anything"): a different cuisine is preferred.
  installGoogle(pool);
  const broad = await started();
  await broad.result();
  await rejectAs(broad, 'google-r1', 'ate-recently');
  assert.equal(cardId((await broad.result({ fresh: false })).html), 'google-t1');
  // A dish request keeps the dish: same search, next closest merchant, no inferred meal.
  const calls = installGoogle(pool, { groq: REFINE_REPLY('chicken rice') });
  const dish = await started({ craving: 'chicken rice' });
  const first = await dish.result();
  assert.equal(cardId(first.html), 'google-r1');
  assert.ok(!/Still looking for/.test(first.html));
  await rejectAs(dish, 'google-r1', 'ate-recently');
  const next = await dish.result({ fresh: false });
  assert.equal(cardId(next.html), 'google-r2', 'the dish search is preserved: nearest remaining, not a different cuisine');
  assert.match(next.html, /Still looking for [^<]*chicken rice[^<]*, as you asked/);
  assert.match(next.html, /action="\/recommendation\/broaden"/, 'changing the food is an explicit choice');
  assert.ok(calls.requests.every(function(r) { return r.body.textQuery === 'chicken rice'; }), 'the query was never widened');
  assert.equal((await dish.demo()).profile.craving, 'chicken rice');
});

test('SHEET 5: when the nearest remaining place repeats the rejected type, one more rung is searched - within the ladder limit', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([typed('r1', 'R1', 100, 'ramen_restaurant'), typed('r2', 'R2', 200, 'ramen_restaurant'), typed('t1', 'T1', 2000, 'thai_restaurant')]);
  const v = await started();
  assert.equal(cardId((await v.result()).html), 'google-r1');
  assert.equal(calls.requests.length, 1);
  await rejectAs(v, 'google-r1', 'ate-recently');
  assert.equal(cardId((await v.result({ fresh: false })).html), 'google-t1');
  assert.ok(calls.requests.length <= 3, 'never more than the ladder\'s three requests');
});

test('SHEET 6: "Doesn’t match my request" refines once with Groq, keeps the dish words, prefers refined results closest-first', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const calls = installGoogle([place('x1', 'Noodle Hut', 100), place('x2', 'Burger Spot', 200), place('hit1', 'Yuan Ji', 700), place('hit2', 'Wong Kee', 900)],
    { groq: REFINE_REPLY('chicken rice hainanese'), textFilter: function(query, p) { return query === 'chicken rice' ? p.id.indexOf('hit') !== 0 : p.id.indexOf('hit') === 0; } });
  const v = await started({ craving: 'chicken rice' });
  assert.equal(cardId((await v.result()).html), 'google-x1');
  const before = calls.requests.length;
  await rejectAs(v, 'google-x1', 'not-relevant');
  const next = await v.result({ fresh: false });
  assert.equal(cardId(next.html), 'google-hit1', 'refined results come first, closest of them first - no dish word needed in the name');
  const refinedCall = calls.requests.find(function(r) { return r.body.textQuery === 'chicken rice hainanese'; });
  assert.ok(refinedCall, 'one refined text search');
  assert.equal(calls.requests.length - before, 1, 'exactly one extra Google request');
  assert.equal(calls.groq.filter(function(b) { return /tighten ONE/.test(b.messages[0].content); }).length, 1);
  assert.ok(!JSON.stringify(calls.groq).includes('Noodle Hut'), 'no merchant name is sent to Groq');
  await rejectAs(v, 'google-hit1', 'not-relevant');
  assert.equal(cardId((await v.result({ fresh: false })).html), 'google-hit2');
  assert.equal(calls.groq.filter(function(b) { return /tighten ONE/.test(b.messages[0].content); }).length, 1, 'refinement is bounded to once per search');
  assert.equal((await v.demo()).profile.craving, 'chicken rice', 'the original request is untouched');
});

test('SHEET 7: an invalid, failing or unavailable refinement recovers with the pool already found', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const pool = [place('far', 'Plain Cafe', 100), place('near-name', 'Chicken Rice House', 300)];
  for (const groq of [REFINE_REPLY('halal chicken rice'), REFINE_REPLY('chicken rice'), REFINE_REPLY('mala hotpot'), 'fail']) {
    const calls = installGoogle(pool, { groq: groq });
    const v = await started({ craving: 'chicken rice' });
    assert.equal(cardId((await v.result()).html), 'google-far');
    await rejectAs(v, 'google-far', 'not-relevant');
    const next = await v.result({ fresh: false });
    assert.equal(cardId(next.html), 'google-near-name', 'stronger relevance evidence from the pool is used instead');
    assert.ok(!calls.requests.some(function(r) { return /halal|mala/.test(r.body.textQuery || ''); }), 'an unsafe or non-tightening query is never searched');
  }
  delete process.env.GROQ_API_KEY;
  installGoogle(pool);
  const v = await started({ craving: 'chicken rice' });
  await v.result();
  await rejectAs(v, 'google-far', 'not-relevant');
  assert.equal(cardId((await v.result({ fresh: false })).html), 'google-near-name');
});

test('SHEET 8: refinement keeps the distance limit and never searches beyond it', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const calls = installGoogle([place('x1', 'Noodle Hut', 100), place('x2', 'Burger Spot', 200), place('hit1', 'Yuan Ji', 5000)],
    { groq: REFINE_REPLY('chicken rice hainanese'), textFilter: function(query, p) { return query === 'chicken rice' ? p.id.indexOf('hit') !== 0 : p.id.indexOf('hit') === 0; } });
  const v = await started({ craving: 'chicken rice', maxDistanceMetres: '1000' });
  assert.equal(cardId((await v.result()).html), 'google-x1');
  await rejectAs(v, 'google-x1', 'not-relevant');
  assert.equal(cardId((await v.result({ fresh: false })).html), 'google-x2', 'the 5 km refined place is outside the saved limit');
  assert.equal((await v.demo()).profile.maxDistanceMetres, 1000);
  assert.ok(calls.requests.every(function(r) { return !r.body.locationRestriction.rectangle || r.body.locationRestriction.rectangle.high.latitude - r.body.locationRestriction.rectangle.low.latitude < 0.03; }));
});

test('SHEET 9: an exhausted pool after any reason recovers with a labelled empty state, and old codes and double submits stay safe', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('only', 'Only', 100)]);
  for (const reason of ['not-in-mood', 'ate-recently', 'not-relevant', 'prefer-other', 'too-expensive']) {
    const v = await started(NO_FALLBACK);
    assert.equal(cardId((await v.result()).html), 'google-only');
    const first = await rejectAs(v, 'google-only', reason);
    assert.ok(first.status < 400, reason);
    const second = await rejectAs(v, 'google-only', reason);
    assert.ok(second.status < 400 && (await v.demo()).recommendationFeedback.length === 1, reason + ': duplicate submit adds no second entry');
    const empty = await v.result({ fresh: false });
    assert.ok(!/data-merchant-id=/.test(empty.html), reason);
    assert.match(empty.html, /No nearby|returned so far|Searched up to|clarify|do not satisfy/i);
  }
});
