'use strict';
// Task 8: broader craving interpretation with closest-first results. Query families, the shared 6-request
// discovery budget, cross-family nearest-first selection, mixed qualities, exclusions on every path, ambiguity,
// refinement that changes eligibility but never order, and honest coverage wording.
// Providers are mocked: no network, no key, no billing.
const test = require('node:test');
const assert = require('node:assert/strict');
const { app, demoStore, getMerchantCampaigns, resetMerchantCampaigns } = require('../app');
const discovery = require('../smart-discovery');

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
  keys.forEach(function(k) { delete process.env[k]; });
  resetMerchantCampaigns();
  global.fetch = realFetch;
});
test.afterEach(function() { global.fetch = realFetch; });

const METRES_PER_DEGREE = 6371000 * Math.PI / 180;
const ORIGIN = { latitude: 1.4428123, longitude: 103.7854321 };

function place(id, name, metresNorth, extra) {
  return Object.assign({
    id: id, displayName: { text: name }, primaryType: 'restaurant',
    types: ['restaurant', 'food', 'point_of_interest', 'establishment'],
    formattedAddress: '1 Test Road, Singapore',
    location: { latitude: ORIGIN.latitude + metresNorth / METRES_PER_DEGREE, longitude: ORIGIN.longitude },
    businessStatus: 'OPERATIONAL'
  }, extra || {});
}
function typed(id, name, metres, type) { return place(id, name, metres, { primaryType: type, types: [type, 'restaurant', 'food'] }); }

function distanceBetween(a, b) {
  const rad = Math.PI / 180;
  const dLat = (a.latitude - b.latitude) * rad;
  const dLng = (a.longitude - b.longitude) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

// Google Places (New) and Groq mocks. `textFilter(query, place)` decides what a Text Search query returns;
// `failWhen(request, index)` fails chosen requests (HTTP 503); `groq` is an object, a function(body) or 'fail'.
function installGoogle(places, options) {
  const opts = options || {};
  const calls = { requests: [], groq: [], other: [] };
  global.fetch = async function(url, init) {
    const target = String(url);
    if (target.startsWith(base)) return realFetch(url, init);
    const body = init && init.body ? JSON.parse(init.body) : {};
    if (target.indexOf('places.googleapis.com/v1/places:search') !== -1) {
      const mode = target.endsWith('searchNearby') ? 'nearby' : 'text';
      const restriction = body.locationRestriction;
      let center; let inside; let radius;
      if (mode === 'nearby') {
        center = restriction.circle.center; radius = restriction.circle.radius;
        inside = function(p) { return distanceBetween(p.location, center) <= radius; };
      } else {
        const r = restriction.rectangle;
        center = { latitude: (r.low.latitude + r.high.latitude) / 2, longitude: (r.low.longitude + r.high.longitude) / 2 };
        radius = Math.round((r.high.latitude - r.low.latitude) / 2 * 111320);
        inside = function(p) {
          return p.location.latitude >= r.low.latitude && p.location.latitude <= r.high.latitude &&
            p.location.longitude >= r.low.longitude && p.location.longitude <= r.high.longitude;
        };
      }
      const request = { mode: mode, body: body, radius: radius, query: body.textQuery || null };
      calls.requests.push(request);
      if (opts.failWhen && opts.failWhen(request, calls.requests.length - 1)) return { ok: false, status: 503, json: async function() { return {}; } };
      const found = places.filter(function(p) { return inside(p) && !(mode === 'text' && opts.textFilter && !opts.textFilter(body.textQuery, p)); })
        .sort(function(a, b) { return distanceBetween(a.location, center) - distanceBetween(b.location, center); });
      return { ok: true, status: 200, json: async function() { return { places: found.slice(0, 20) }; } };
    }
    if (target.indexOf('api.groq.com') !== -1) {
      calls.groq.push(body);
      const reply = typeof opts.groq === 'function' ? opts.groq(body) : opts.groq;
      if (reply === 'fail' || reply === undefined) return { ok: false, status: 500, json: async function() { return {}; } };
      return { ok: true, status: 200, json: async function() { return { choices: [{ message: { content: JSON.stringify(reply) } }] }; } };
    }
    calls.other.push(target);
    return { ok: false, status: 404, json: async function() { return {}; } };
  };
  return calls;
}

function isTighten(body) { return /tighten ONE/.test(body.messages[0].content); }
function interpretations(calls) { return calls.groq.filter(function(b) { return !isTighten(b); }); }

function visitor() {
  let cookie = '';
  const request = async function(path, body) {
    const response = await realFetch(base + path, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'manual',
      headers: Object.assign({ Cookie: cookie }, body === undefined ? {} : { 'Content-Type': 'application/json' }),
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const header = response.headers.get('set-cookie');
    if (header) cookie = header.split(';')[0];
    return { status: response.status, location: response.headers.get('location'), html: await response.text() };
  };
  const stored = async function() {
    const id = decodeURIComponent(cookie.split('=')[1]).slice(2).split('.')[0];
    return new Promise(function(resolve, reject) { demoStore.get(id, function(error, data) { if (error) reject(error); else resolve(data); }); });
  };
  return {
    request: request,
    result: function(extra) { return request('/smart-match/result', Object.assign({}, ORIGIN, extra || {})); },
    async demo() { return (await stored()).demo; }
  };
}

async function started(extraProfile) {
  const v = visitor();
  await v.request('/home');
  await v.request('/profile', Object.assign({ dietaryPreference: 'none', budget: '', craving: '', moodCuisine: 'any' }, extraProfile || {}));
  return v;
}
async function rejectAs(v, id, reason) { return v.request('/recommendation/reject', { merchantId: id, reason: reason }); }
function cardId(html) { const m = html.match(/data-merchant-id="([^"]+)"/); return m ? m[1] : null; }
function text(html) { return html.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, '\'').replace(/\s+/g, ' '); }

const LIGHT_FILLING = { queries: [
  { q: 'poke bowl', covers: ['light', 'filling'] },
  { q: 'sliced fish soup', covers: ['light', 'filling'] },
  { q: 'grain bowl', covers: ['light', 'filling'] }
], dishes: [], qualities: ['light', 'filling'], exclusions: [], label: 'light but filling meal', clarify: null,
  cuisineTypes: [], dietary: null, venue: 'any', unrestricted: false, confidence: 0.99 };

// ---------------------------------------------------------------------------------------------
// Schedule and request budget
// ---------------------------------------------------------------------------------------------
test('SCHEDULE 1: every plan fits 6 requests and ends at the selected maximum', function() {
  assert.deepEqual(discovery.planSchedule(10000, 3), [1000, 10000], 'three families: nearby radius, then straight to 10 km');
  assert.deepEqual(discovery.planSchedule(10000, 2), [1000, 3000, 10000]);
  assert.deepEqual(discovery.planSchedule(10000, 1), [1000, 3000, 10000]);
  assert.deepEqual(discovery.planSchedule(5000, 3), [1000, 5000]);
  assert.deepEqual(discovery.planSchedule(800, 3), [800], 'an explicit smaller limit is never exceeded');
  for (const limit of [100, 800, 1000, 2000, 3000, 5000, 10000]) {
    for (const families of [1, 2, 3]) {
      const plan = discovery.planSchedule(limit, families);
      assert.ok(plan.length * families <= discovery.MAX_DISCOVERY_REQUESTS, limit + ' m x ' + families);
      assert.equal(plan[plan.length - 1], Math.min(limit, 10000), 'the last round is the selected maximum');
    }
  }
});

test('BUDGET 1: a 3-query search reaches 10 km within 6 requests, families in parallel per round', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const calls = installGoogle([place('far1', 'Bowl Co', 8200), place('far2', 'Fish Soup Stall', 9100)], { groq: LIGHT_FILLING });
  const v = await started({ craving: 'light but filling' });
  const card = await v.result();
  assert.equal(interpretations(calls).length, 1, 'one interpretation call');
  assert.equal(calls.requests.length, 6, 'three families x two rounds');
  assert.deepEqual(calls.requests.map(function(r) { return r.radius; }), [1000, 1000, 1000, 10000, 10000, 10000]);
  assert.deepEqual(calls.requests.slice(0, 3).map(function(r) { return r.query; }), ['poke bowl', 'sliced fish soup', 'grain bowl']);
  assert.equal(cardId(card.html), 'google-far1', 'found at the selected maximum');
  assert.match(card.html, /Looking for: <strong>light but filling meal<\/strong>/);
  const state = (await v.demo()).searchState;
  assert.equal(state.requestsUsed, 6);
});

test('BUDGET 2: continuation never renews the budget, and failed calls count against it', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  // The third family fails in round one; every round-two call fails too.
  const calls = installGoogle([place('near', 'Near Bowl', 300), place('mid', 'Mid Bowl', 600)], { groq: LIGHT_FILLING,
    failWhen: function(r, index) { return index >= 2; } });
  const v = await started({ craving: 'light but filling', budget: '1', includeUnknownPrice: 'on' });
  assert.equal(cardId((await v.result()).html), 'google-near');
  assert.equal(calls.requests.length, 3, 'two good places in round one: no second round yet');
  await rejectAs(v, 'google-near', 'not-in-mood');
  assert.equal(cardId((await v.result({ fresh: false })).html), 'google-mid', 'the pool is used before any request');
  assert.equal(calls.requests.length, 3);
  await rejectAs(v, 'google-mid', 'not-in-mood');
  await v.result({ fresh: false });
  assert.equal(calls.requests.length, 6, 'round two: the failed family and both others, at 10 km');
  let state = (await v.demo()).searchState;
  if (state) { assert.equal(state.requestsUsed, 6); assert.equal(state.failedRequests, 4); }
  for (let i = 0; i < 3; i++) await v.result({ fresh: false });
  assert.equal(calls.requests.length, 6, 'no retry or continuation ever goes past 6 discovery requests');
});

test('BUDGET 3: an explicit 800 m limit keeps every family inside it', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const calls = installGoogle([place('in', 'Inside', 700), place('out', 'Outside', 900)], { groq: LIGHT_FILLING });
  const card = await (await started({ craving: 'light but filling', maxDistanceMetres: '800' })).result();
  assert.ok(calls.requests.length === 3 && calls.requests.every(function(r) { return r.radius === 800; }));
  assert.equal(cardId(card.html), 'google-in');
});

// ---------------------------------------------------------------------------------------------
// Cross-family nearest first, generic names, coverage wording
// ---------------------------------------------------------------------------------------------
test('NEAREST 1: all families are searched before choosing, and the nearest across them wins', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const pool = [place('poke', 'Poke Theory', 800), place('soup', 'Fish Soup Corner', 650), place('grain', 'Eatery 21', 310.4), place('grain2', 'Eatery 22', 310.2)];
  const byQuery = { 'poke bowl': ['poke'], 'sliced fish soup': ['soup'], 'grain bowl': ['grain', 'grain2'] };
  const calls = installGoogle(pool, { groq: LIGHT_FILLING, textFilter: function(q, p) { return (byQuery[q] || []).indexOf(p.id) !== -1; } });
  const v = await started({ craving: 'light but filling' });
  assert.equal(cardId((await v.result()).html), 'google-grain2', 'third family, nearest by unrounded distance');
  assert.equal(calls.requests.length, 3);
  await rejectAs(v, 'google-grain2', 'prefer-other');
  assert.equal(cardId((await v.result({ fresh: false })).html), 'google-grain');
  await rejectAs(v, 'google-grain', 'prefer-other');
  assert.equal(cardId((await v.result({ fresh: false })).html), 'google-soup');
});

test('NEAREST 2: a generic merchant name returned for the dish stays eligible, with no claim about its menu', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  installGoogle([place('generic', 'Corner Eatery', 120), place('named', 'Laksa King', 500)],
    { groq: { queries: ['laksa'], dishes: ['laksa'], qualities: [], exclusions: [], label: 'laksa', cuisineTypes: [] } });
  const card = await (await started({ craving: 'laksa' })).result();
  assert.equal(cardId(card.html), 'google-generic');
  assert.ok(!/serves laksa|menu confirmed|has laksa/i.test(text(card.html)));
  assert.match(card.html, /Closest matching result found/);
});

test('COVERAGE 1: neither the card nor the empty state claims exhaustive coverage', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('only', 'Only One', 400)]);
  const v = await started({ budget: '1', includeUnknownPrice: 'on' });
  const card = await v.result();
  const banned = /closest proven|nothing closer|no closer place exists|checked every|all places within|every place within|checked within/i;
  assert.ok(!banned.test(text(card.html)));
  await rejectAs(v, 'google-only', 'not-in-mood');
  const empty = await v.result({ fresh: false });
  assert.ok(!banned.test(text(empty.html)));
  assert.match(empty.html, /not a complete list/);
  assert.equal(calls.requests.length, 3);
});

// ---------------------------------------------------------------------------------------------
// Interpretation: mixed qualities, specific dishes, exclusions, ambiguity
// ---------------------------------------------------------------------------------------------
test('MIXED 1: each query must stand for the whole combination - split queries fall back to the typed words', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const split = Object.assign({}, LIGHT_FILLING, { queries: [{ q: 'salad', covers: ['light'] }, { q: 'rice bowl', covers: ['filling'] }] });
  const calls = installGoogle([place('a', 'A', 200), place('b', 'B', 300)], { groq: split });
  const card = await (await started({ craving: 'light but filling' })).result();
  assert.deepEqual(calls.requests.map(function(r) { return r.query; }), ['light but filling'], 'one search with the user\'s own words');
  assert.match(card.html, /Looking for: <strong>light but filling<\/strong>/);
  // A label that names both qualities does not rescue queries that do not.
  const labelOnly = Object.assign({}, LIGHT_FILLING, { queries: ['salad'], label: 'light but filling' });
  const calls2 = installGoogle([place('a', 'A', 200), place('b', 'B', 300)], { groq: labelOnly });
  await (await started({ craving: 'light but filling' })).result();
  assert.deepEqual(calls2.requests.map(function(r) { return r.query; }), ['light but filling']);
});

test('MIXED 2: structured validation keeps dish meaning, allows spelling variants, and ignores self-reported confidence', function() {
  const v = function(parsed, typedText, exclusions) {
    try { return discovery.validateStructuredIntent(parsed, { text: typedText, rawText: typedText, exclusions: exclusions || [] }); }
    catch (error) { return error.message; }
  };
  assert.deepEqual(v({ queries: ['chicken biryani'], dishes: ['chicken briyani'] }, 'chicken briyani').queries, ['chicken biryani'], 'a spelling variant is the same dish');
  assert.deepEqual(v({ queries: ['kway teow'], dishes: ['kwayteow'] }, 'kwayteow').queries, ['kway teow'], 'spacing variant');
  assert.equal(v({ queries: ['duck rice'], dishes: ['chicken rice'] }, 'chicken rice'), 'typed word not preserved', 'a different dish is not a paraphrase');
  assert.deepEqual(v({ queries: ['chicken rice', 'hainanese chicken rice'], dishes: ['chicken rice'] }, 'chicken rice').queries, ['chicken rice'], 'one dish, one search');
  assert.deepEqual(v({ queries: ['ramen', 'pho'], dishes: ['ramen', 'pho'] }, 'ramen or pho').queries, ['ramen', 'pho'], 'alternatives get one search each');
  assert.equal(v({ queries: ['healthy bowl'] }, 'bowl'), 'diet, health or quality word in query');
  assert.equal(v({ queries: ['spicy noodles'] }, 'noodles', [{ term: 'spicy' }]), 'query contains an exclusion');
  const confident = v({ queries: [{ q: 'salad', covers: ['light'] }], qualities: ['light', 'filling'], confidence: 1 }, 'light but filling');
  assert.equal(confident, 'query covers only part of the request', 'confidence 1.0 changes nothing');
});

test('EXCLUDE 1: "noodles but not spicy" keeps the exclusion when the model answers, and says how it was checked', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const calls = installGoogle([place('hot', 'Spicy Noodle House', 100), typed('mala', 'Tang Kitchen', 150, 'sichuan_restaurant'), place('ok', 'Noodle Place', 300)],
    { groq: { queries: ['noodles'], dishes: ['noodles'], qualities: [], exclusions: ['spicy'], label: 'noodles', cuisineTypes: [] } });
  const v = await started({ craving: 'noodles but not spicy' });
  const card = await v.result();
  assert.equal(calls.requests[0].query, 'noodles');
  assert.equal(cardId(card.html), 'google-mala', 'a name that obviously contradicts is left out; a neutral one is not judged');
  assert.match(text(card.html), /Looking for: noodles · avoiding spicy \(menus not checked\)/);
  const demo = await v.demo();
  assert.ok(!demo.nearbyMerchants.some(function(m) { return m.providerPlaceId === 'hot'; }));
});

test('EXCLUDE 2: a model query that contains an excluded word is rejected - the typed words are used, exclusion kept', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const calls = installGoogle([place('hot', 'Spicy Noodle House', 100), place('ok', 'Noodle Place', 300)],
    { groq: { queries: ['spicy noodles'], dishes: ['noodles'], qualities: [], exclusions: [], label: 'noodles' } });
  const card = await (await started({ craving: 'noodles but not spicy' })).result();
  assert.ok(calls.requests.length >= 1 && calls.requests.every(function(r) { return r.query === 'noodles'; }), 'only the typed dish is searched');
  assert.equal(cardId(card.html), 'google-ok');
});

test('EXCLUDE 3: AI failure preserves the dish and the exclusion', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const calls = installGoogle([place('hot', 'Spicy Ramen Bar', 100), place('ok', 'Ramen Ya', 300)], { groq: 'fail' });
  const card = await (await started({ craving: 'ramen, no spicy' })).result();
  assert.equal(calls.groq.length, 1);
  assert.ok(calls.requests.length >= 1 && calls.requests.every(function(r) { return r.query === 'ramen'; }), 'neither "no" nor "spicy" is searched');
  assert.equal(cardId(card.html), 'google-ok');
  assert.match(text(card.html), /avoiding spicy/);
});

test('EXCLUDE 4: "anything except sushi" needs no model, searches nearby food and leaves sushi places out', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const calls = installGoogle([typed('s1', 'Tei', 80, 'sushi_restaurant'), place('s2', 'Sushi Express', 90), place('ok', 'Wok Place', 200), place('ok2', 'Grill', 300)]);
  const card = await (await started({ craving: 'anything except sushi' })).result();
  assert.equal(calls.groq.length, 0);
  assert.equal(calls.requests[0].mode, 'nearby');
  assert.equal(cardId(card.html), 'google-ok');
  assert.match(text(card.html), /Looking for: any food nearby · avoiding sushi/);
});

test('EXCLUDE 5: preference wording searches; allergy or strict wording asks first and gives no safety assurance', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installGoogle([place('m', 'Mushroom Kitchen', 100), place('ok', 'Rice House', 300)]);
  const preference = await (await started({ craving: 'no mushrooms please' })).result();
  assert.equal(cardId(preference.html), 'google-ok', 'a preference is applied without a question');
  assert.ok(!/mushroom[- ]free|safe for|guaranteed/i.test(text(preference.html)));
  const before = calls.requests.length;
  for (const craving of ['allergic to peanuts', 'I can\'t eat mushrooms']) {
    const asked = await (await started({ craving: craving })).result();
    assert.match(asked.html, /Let’s clarify your request/, craving);
    assert.match(asked.html, /data-continue-anyway/);
  }
  assert.equal(calls.requests.length, before, 'nothing is searched until the user chooses');
  const v = await started({ craving: 'I can\'t eat mushrooms' });
  await v.result();
  const go = await v.result({ continueAnyway: true });
  assert.equal(cardId(go.html), 'google-ok', 'continuing still leaves out the obvious contradiction');
  assert.ok(!/mushroom[- ]free|safe for|guaranteed/i.test(text(go.html)));
});

test('AMBIGUOUS 1: two clearly different readings ask first; continuing reuses the one interpretation call', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const reply = { queries: ['soup'], dishes: [], qualities: ['hot'], label: 'hot food', cuisineTypes: [],
    clarify: { question: 'Hot as in spicy, or hot as in warm?', options: ['spicy food', 'warm soup'] } };
  reply.queries = [{ q: 'hot soup', covers: ['hot'] }];
  const calls = installGoogle([place('a', 'Soup House', 200)], { groq: reply });
  const v = await started({ craving: 'something hot' });
  const asked = await v.result();
  assert.match(asked.html, /Hot as in spicy, or hot as in warm\?/);
  assert.match(asked.html, /<input type="hidden" name="craving" value="spicy food">/);
  assert.match(asked.html, /<input type="hidden" name="craving" value="warm soup">/);
  assert.equal(calls.requests.length, 0);
  const go = await v.result({ continueAnyway: true });
  assert.equal(cardId(go.html), 'google-a');
  assert.equal(calls.requests[0].query, 'hot soup');
  assert.equal(interpretations(calls).length, 1, 'no second interpretation call for the same search');
});

// ---------------------------------------------------------------------------------------------
// Refinement changes eligibility only, never order; dietary protection across families; fallbacks
// ---------------------------------------------------------------------------------------------
test('REFINE 1: after "Doesn’t match my request" a farther evidence place never jumps a nearer one', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const calls = installGoogle([place('plain', 'Plain Cafe', 100), place('name', 'Chicken Rice House', 300), typed('type', 'Wok Place', 600, 'chinese_restaurant')], {
    groq: function(body) {
      if (isTighten(body)) return { searchQuery: 'duck rice' };   // not a tightening: refinement fails safely
      return { queries: ['chicken rice'], dishes: ['chicken rice'], qualities: [], label: 'chicken rice', cuisineTypes: ['chinese_restaurant'] };
    } });
  const v = await started({ craving: 'chicken rice' });
  assert.equal(cardId((await v.result()).html), 'google-plain');
  await rejectAs(v, 'google-plain', 'not-relevant');
  assert.equal(cardId((await v.result({ fresh: false })).html), 'google-name', 'type evidence does not outrank a nearer name match');
  await rejectAs(v, 'google-name', 'not-relevant');
  assert.equal(cardId((await v.result({ fresh: false })).html), 'google-type');
  assert.ok(!calls.requests.some(function(r) { return r.query === 'duck rice'; }));
});

test('REFINE 2: the refinement request is one extra call, outside the 6-request discovery budget, never repeated', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const calls = installGoogle([place('x1', 'Noodle Hut', 100), place('x2', 'Burger Spot', 200), place('hit1', 'Yuan Ji', 700), place('hit2', 'Wong Kee', 400)], {
    groq: function(body) {
      if (isTighten(body)) return { searchQuery: 'chicken rice hainanese' };
      return { queries: ['chicken rice'], dishes: ['chicken rice'], qualities: [], label: 'chicken rice' };
    },
    textFilter: function(q, p) { return q === 'chicken rice' ? p.id.indexOf('hit') !== 0 : p.id.indexOf('hit') === 0; } });
  const v = await started({ craving: 'chicken rice' });
  assert.equal(cardId((await v.result()).html), 'google-x1');
  await rejectAs(v, 'google-x1', 'not-relevant');
  assert.equal(cardId((await v.result({ fresh: false })).html), 'google-hit2', 'closest refined result first');
  await rejectAs(v, 'google-hit2', 'not-relevant');
  assert.equal(cardId((await v.result({ fresh: false })).html), 'google-hit1');
  const state = (await v.demo()).searchState;
  assert.equal(state.refinementRequests, 1);
  assert.ok(state.requestsUsed <= discovery.MAX_DISCOVERY_REQUESTS);
  assert.equal(calls.requests.filter(function(r) { return r.query === 'chicken rice hainanese'; }).length, 1);
  assert.equal(calls.groq.filter(isTighten).length, 1);
});

test('DIET 1: a dietary requirement holds across every family - undeclared places never match, no diet word is searched', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const calls = installGoogle([place('a', 'Halal Bowl Name', 100), place('b', 'Soup Spot', 200)], { groq: Object.assign({}, LIGHT_FILLING, { dietary: null }) });
  const card = await (await started({ craving: 'halal light but filling' })).result();
  assert.ok(calls.requests.length >= 1 && calls.requests.length <= 6);
  assert.ok(calls.requests.every(function(r) { return !/halal/.test(r.query || ''); }));
  assert.ok(!/data-merchant-id=/.test(card.html), 'neither an undeclared place nor a curated merchant is offered');
  assert.match(card.html, /No nearby merchants have listed this dietary option yet\./);
});

test('DIET 2: a merchant declaration found through any family is honoured', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const byQuery = { 'poke bowl': ['a'], 'sliced fish soup': ['b'], 'grain bowl': [] };
  const opts = { groq: LIGHT_FILLING, textFilter: function(q, p) { return (byQuery[q] || []).indexOf(p.id) !== -1; } };
  installGoogle([place('a', 'A Bowl', 100), place('b', 'B Soup', 400)], opts);
  await (await started({ craving: 'light but filling' })).result();
  getMerchantCampaigns().find(function(c) { return c.merchantId === 'google-b'; }).dietaryCapabilities = { halal: true, vegetarian: false, vegan: false };
  installGoogle([place('a', 'A Bowl', 100), place('b', 'B Soup', 400)], opts);
  const card = await (await started({ craving: 'light but filling', dietaryPreference: 'halal' })).result();
  assert.equal(cardId(card.html), 'google-b');
  assert.match(card.html, /Dietary information provided by the merchant\./);
});

test('FALLBACK 1: the fictional fallback keeps the exclusion, is labelled, and keeps it for Next closest too', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('a', 'A', 100)], { failWhen: function() { return true; } });
  const v = await started({ craving: 'anything except chicken rice' });
  const card = await v.result();
  assert.ok(cardId(card.html) && cardId(card.html) !== 'felicia-chicken-rice', 'the nearest fictional merchant sells chicken rice, so it is skipped');
  assert.match(card.html, /Demo merchant — live nearby results are unavailable/);
  assert.match(text(card.html), /avoiding chicken rice/);
  const seen = [cardId(card.html)];
  for (let i = 0; i < 4; i++) {
    await rejectAs(v, seen[seen.length - 1], 'prefer-other');
    const next = await v.result({ fresh: false });
    if (!cardId(next.html)) break;
    seen.push(cardId(next.html));
  }
  assert.ok(seen.indexOf('felicia-chicken-rice') === -1, 'never offered inside the fallback either: ' + seen.join(','));
});

test('FALLBACK 2: a halal requirement from the craving also holds inside the fictional fallback', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installGoogle([place('a', 'A', 100)], { failWhen: function() { return true; } });
  const v = await started({ craving: 'halal food' });
  const card = await v.result();
  const id = cardId(card.html);
  assert.ok(id, 'a declared fictional merchant is offered, clearly labelled');
  assert.match(card.html, /Demo merchant/);
  await rejectAs(v, id, 'prefer-other');
  const next = await v.result({ fresh: false });
  const nextId = cardId(next.html);
  if (nextId) {
    const merchant = (await v.demo()).nearbyMerchants.find(function(m) { return m.id === nextId; });
    assert.ok(merchant && (merchant.dietary || []).indexOf('halal') !== -1, 'Next closest inside the fallback is still halal-declared');
  }
});

test('FALLBACK 3: changing the craving while in the fictional fallback tries live again with the new constraints', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  let fail = true;
  const calls = installGoogle([typed('s', 'Tei', 100, 'sushi_restaurant'), place('ok', 'Wok Place', 300)], { failWhen: function() { return fail; } });
  const v = await started({ craving: 'anything nearby' });
  assert.match((await v.result()).html, /Demo merchant/);
  const before = calls.requests.length;
  fail = false;
  await v.request('/profile', { craving: 'anything except sushi' });
  const card = await v.result({ fresh: false });
  assert.ok(calls.requests.length > before, 'the new search went to Google');
  assert.equal(cardId(card.html), 'google-ok');
  assert.match(text(card.html), /avoiding sushi/);
  assert.ok(!/Demo merchant/.test(card.html));
});

test('LOGS 1: interpretation and discovery logs carry counts only - no typed words, queries or exclusions', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  process.env.GROQ_API_KEY = 'g';
  const lines = [];
  const realInfo = console.info;
  console.info = function(message) { lines.push(String(message)); };
  try {
    installGoogle([place('hot', 'Spicy Noodle House', 100), place('ok', 'Noodle Place', 300)],
      { groq: { queries: ['noodles'], dishes: ['noodles'], qualities: [], exclusions: ['spicy'], label: 'noodles' } });
    await (await started({ craving: 'noodles but not spicy' })).result();
  } finally { console.info = realInfo; }
  const log = lines.join('\n');
  assert.match(log, /requests used \d\/6/);
  assert.match(log, /left out by exclusion/);
  assert.ok(!/noodle|spicy/i.test(log), 'no typed text, query, exclusion or place name in logs');
});
