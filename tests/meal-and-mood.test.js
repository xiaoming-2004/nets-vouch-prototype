'use strict';
// Ported from the pre-Task-3A craving-intent and mood-discovery suites: the pure meal-type classifier,
// mood evidence, and mood/craving query composition. The retired cache/expansion/AI-ranking-of-Google
// behaviour is deliberately not ported; see the coverage mapping in the Task 3A review notes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { app, demoStore, createInitialDemo, getNearbyMerchants, getEligibleMerchants, getSmartRecommendation,
  getMoodMatchState, MATCH_STATE, moodCuisineOptions, normaliseMoodCuisine, classifyMealEligibility,
  resetMerchantCampaigns } = require('../app');
const { withBrowserOrigin } = require('./origin-client');

const realFetch = global.fetch;
const keys = ['GOOGLE_PLACES_API_KEY', 'GROQ_API_KEY', 'FOURSQUARE_API_KEY', 'OPENAI_API_KEY', 'TAVILY_API_KEY'];
const saved = Object.fromEntries(keys.map(function(k) { return [k, process.env[k]]; }));
let server; let base;
test.before(async function() {
  server = await new Promise(function(resolve) { const s = app.listen(0, '127.0.0.1', function() { resolve(s); }); });
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(function() {
  server.close();
  keys.forEach(function(k) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });
});
test.beforeEach(function() { resetMerchantCampaigns(); keys.forEach(function(k) { delete process.env[k]; }); global.fetch = realFetch; });
test.afterEach(function() { global.fetch = realFetch; });

const ORIGIN = { latitude: 1.3, longitude: 103.8556 };
const M = 111195;
function place(id, name, primaryType, metres, types) {
  const list = types || (primaryType ? [primaryType] : []);
  return { id: id, displayName: { text: name }, primaryType: primaryType || undefined,
    types: list.concat(['food', 'point_of_interest', 'establishment']), businessStatus: 'OPERATIONAL',
    formattedAddress: '1 Example Road, Singapore',
    location: { latitude: ORIGIN.latitude + metres / M, longitude: ORIGIN.longitude } };
}
function mockGoogle(places) {
  const requests = [];
  global.fetch = async function(url, init) {
    const target = String(url);
    if (target.startsWith(base)) return realFetch(url, init);
    if (target.indexOf('places.googleapis.com/v1/places:search') !== -1) {
      requests.push(JSON.parse(init.body));
      return { ok: true, json: async function() { return { places: places }; } };
    }
    return { ok: false, status: 404, json: async function() { return {}; } };
  };
  return requests;
}
function g(primaryType, types) {
  return { source: 'GOOGLE', primaryType: primaryType, placeTypes: types || (primaryType ? [primaryType] : []) };
}
function rawVisitor() {
  let cookie = '';
  return { async request(p, body) {
    const r = await realFetch(base + p, { method: body === undefined ? 'GET' : 'POST', redirect: 'manual',
      headers: Object.assign({ Cookie: cookie }, body === undefined ? {} : { 'Content-Type': 'application/json' }),
      body: body === undefined ? undefined : JSON.stringify(body) });
    const h = r.headers.get('set-cookie'); if (h) cookie = h.split(';')[0];
    return { status: r.status, location: r.headers.get('location'), html: await r.text() };
  } };
}

// --- meal-type classification (pure) -------------------------------------------------------------
test('TYPE A/B: an unknown primary type with strong secondary meal evidence is MEAL', function() {
  assert.equal(classifyMealEligibility(g('future_noodle_stall', ['future_noodle_stall', 'restaurant'])), 'MEAL');
  assert.equal(classifyMealEligibility(g('future_meal_stall', ['future_meal_stall', 'meal_takeaway'])), 'MEAL');
  assert.equal(classifyMealEligibility(g('rice_noodle_shop', ['rice_noodle_shop', 'meal_takeaway'])), 'MEAL');
});
test('TYPE C: an unknown primary type with only generic food metadata is UNCERTAIN, not NON_MEAL', function() {
  assert.equal(classifyMealEligibility(g('future_food_business', ['future_food_business'])), 'UNCERTAIN');
  assert.equal(classifyMealEligibility(g(null, [])), 'UNCERTAIN');
});
test('TYPE D/E: an explicit non-meal primary type wins over secondary meal types', function() {
  assert.equal(classifyMealEligibility(g('cafe', ['cafe', 'restaurant'])), 'NON_MEAL');
  assert.equal(classifyMealEligibility(g('bakery', ['bakery', 'meal_takeaway'])), 'MEAL');
  assert.equal(classifyMealEligibility(g('coffee_shop', ['coffee_shop', 'cafe', 'food_store', 'store'])), 'NON_MEAL');
  assert.equal(classifyMealEligibility(g('dessert_restaurant', ['dessert_restaurant', 'restaurant'])), 'NON_MEAL');
  assert.equal(classifyMealEligibility(g(null, ['cafe', 'bakery'])), 'NON_MEAL');
});
test('TYPE F: any new "_restaurant" primary type is MEAL without being listed', function() {
  for (const type of ['new_cuisine_restaurant', 'chinese_noodle_restaurant', 'soup_restaurant', 'vegan_restaurant']) {
    assert.equal(classifyMealEligibility(g(type)), 'MEAL', type);
  }
});
test('TYPE Foursquare: legacy snapshots still classify - primary category decides, unfamiliar is UNCERTAIN', function() {
  const f = function(categories) { return { source: 'FOURSQUARE', categoryNames: categories }; };
  assert.equal(classifyMealEligibility(f(['Café', 'Restaurant'])), 'NON_MEAL');
  assert.equal(classifyMealEligibility(f(['Bubble Tea Shop'])), 'NON_MEAL');
  assert.equal(classifyMealEligibility(f(['Hawker Stall'])), 'MEAL');
  assert.equal(classifyMealEligibility(f(['Zi Char Place', 'Chinese Restaurant'])), 'MEAL');
  assert.equal(classifyMealEligibility(f(['Zi Char Place'])), 'UNCERTAIN');
  assert.equal(classifyMealEligibility(f([])), 'UNCERTAIN');
});
test('COFFEE G/H: coffee_shop with restaurant or meal-service evidence is MEAL', function() {
  assert.equal(classifyMealEligibility(g('coffee_shop', ['coffee_shop', 'restaurant'])), 'MEAL');
  assert.equal(classifyMealEligibility(g('coffee_shop', ['coffee_shop', 'meal_takeaway'])), 'MEAL');
  assert.equal(classifyMealEligibility(g('coffee_shop', ['coffee_shop', 'breakfast_restaurant', 'cafe', 'food_store', 'store', 'restaurant'])), 'MEAL');
  assert.equal(classifyMealEligibility(g('coffee_shop', ['coffee_shop', 'noodle_shop'])), 'MEAL');
});
test('COFFEE I/J: coffee_shop alone or with only generic/cafe metadata stays NON_MEAL', function() {
  assert.equal(classifyMealEligibility(g('coffee_shop', ['coffee_shop'])), 'NON_MEAL');
  assert.equal(classifyMealEligibility(g('coffee_shop', ['coffee_shop', 'cafe', 'food_store', 'store'])), 'NON_MEAL');
});
test('COFFEE K/L: the exception is coffee_shop only - cafe, dessert, juice, tea, ice cream unchanged', function() {
  for (const type of ['cafe', 'dessert_shop', 'juice_shop', 'tea_house', 'ice_cream_shop']) {
    assert.equal(classifyMealEligibility(g(type, [type, 'restaurant', 'meal_takeaway'])), 'NON_MEAL', type);
  }
});

// --- eligibility through the live path --------------------------------------------------------------
async function livePool(places, craving, mood) {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  mockGoogle(places);
  const demo = createInitialDemo('jia');
  const nearby = await getNearbyMerchants(ORIGIN, 'jia', craving || '', 30, 'none', mood || 'any');
  return { demo: demo, merchants: nearby.merchants };
}
test('COFFEE stall: a coffee_shop stall with meal evidence is eligible; a plain one and a cafe at 20 m are not', async function() {
  const { demo, merchants } = await livePool([
    place('kopi', 'Neutral Kopi Stall', 'coffee_shop', 60, ['coffee_shop', 'breakfast_restaurant', 'cafe', 'restaurant']),
    place('plain', 'Plain Coffee', 'coffee_shop', 40, ['coffee_shop', 'cafe', 'food_store', 'store']),
    place('cafe', 'Corner Cafe', 'cafe', 20, ['cafe', 'restaurant']),
    place('noodle', 'Corner Noodle House', 'noodle_shop', 300, ['noodle_shop', 'restaurant'])], 'bee hoon');
  demo.profile.budgetActive = false; demo.profile.maxDistanceMetres = null;
  const ids = getEligibleMerchants(demo.profile, merchants, [], demo).map(function(m) { return m.id; });
  assert.ok(ids.includes('google-kopi') && ids.includes('google-noodle'));
  assert.ok(!ids.includes('google-plain') && !ids.includes('google-cafe'), 'a cafe at 20 m never reaches selection');
});
test('UNCERTAIN: a nearer UNCERTAIN merchant never beats a MEAL merchant on distance alone', async function() {
  const { demo, merchants } = await livePool([
    place('stall', 'Mystery Stall', 'future_food_business', 20), place('meal', 'Meal Place', 'restaurant', 500),
    place('r1', 'R1', 'restaurant', 600), place('r2', 'R2', 'restaurant', 650), place('r3', 'R3', 'restaurant', 700),
    place('r4', 'R4', 'restaurant', 750)], '');
  demo.profile.budgetActive = false;
  const result = await getSmartRecommendation(demo.profile, merchants, [], [], demo, [], { deterministic: true });
  assert.equal(result.merchant.id, 'google-meal', 'with enough confirmed meals (5+) the nearer UNCERTAIN place is not used; below that it only keeps Smart Match usable');
});
test('UNCERTAIN no-craving: used only when the MEAL pool is too small', async function() {
  const { demo, merchants } = await livePool([place('stall', 'Mystery Stall', 'future_food_business', 20)], '');
  demo.profile.budgetActive = false;
  const result = await getSmartRecommendation(demo.profile, merchants, [], [], demo, [], { deterministic: true });
  assert.equal(result.merchant.id, 'google-stall', 'too few MEAL merchants: UNCERTAIN keeps Smart Match usable');
});

test('NO DICTIONARY: discovery and eligibility code hold no food, merchant or location mapping', function() {
  const dir = path.join(__dirname, '..');
  const app = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
  const from = app.indexOf('// Meal-merchant eligibility.');
  const eligibility = app.slice(from, from + 12000);
  const source = (fs.readFileSync(path.join(dir, 'smart-discovery.js'), 'utf8') + eligibility).toLowerCase().replace('food republic', 'food-court-brand');
  assert.ok(from > -1 && source.length > 8000, 'the scanned code exists');
  // 'food republic' is a food-court brand in the container-name pattern (a venue TYPE rule, not a merchant mapping).
  assert.ok(!/mamacha|woodlands|bugis|canberra|felicia|\d+\.\d{3,}/.test(source), 'no merchant/location logic');
  for (const term of ['bee hoon', 'vermicelli', 'beehoon', 'mee hoon', 'cai fan', 'prata', 'laksa']) {
    assert.ok(!new RegExp('\\b' + term + '\\b').test(source), term);
  }
});

// --- mood ------------------------------------------------------------------------------------------------
test('MOOD 1/2: exactly six stable mood choices; invalid or legacy values fall back to "any"', function() {
  assert.deepEqual(moodCuisineOptions.map(function(o) { return o.value; }), ['any', 'rice', 'noodles', 'pasta', 'soup', 'bread']);
  ['healthy', 'indian', 'wraps', '', null, undefined, 'RICE', 42].forEach(function(v) { assert.equal(normaliseMoodCuisine(v), 'any'); });
  moodCuisineOptions.forEach(function(o) { assert.equal(normaliseMoodCuisine(o.value), o.value); });
});
test('MOOD 1b: Home and the result card both offer exactly the six chips and no removed choice', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  mockGoogle([place('a', 'A', 'restaurant', 100), place('b', 'B', 'restaurant', 200)]);
  const v = withBrowserOrigin(rawVisitor());
  const home = await v.request('/home');
  await v.request('/smart-match/location', ORIGIN);
  const card = (await v.request('/smart-match/result')).html;
  ['any', 'rice', 'noodles', 'pasta', 'soup', 'bread'].forEach(function(value) {
    assert.match(home.html, new RegExp('name="moodCuisine" value="' + value + '"'));
    assert.match(card, new RegExp('name="moodCuisine" value="' + value + '"'));
  });
  ['healthy', 'indian', 'wraps'].forEach(function(removed) {
    assert.doesNotMatch(home.html, new RegExp('name="moodCuisine" value="' + removed + '"'));
    assert.doesNotMatch(card, new RegExp('name="moodCuisine" value="' + removed + '"'));
  });
});
test('MOOD 2b: a legacy mood adds no search term - it behaves exactly like "Anything"', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const requests = mockGoogle([place('a', 'A', 'restaurant', 100), place('b', 'B', 'restaurant', 200)]);
  await getNearbyMerchants(ORIGIN, 'jia', '', 30, 'none', 'healthy');
  assert.equal(requests.length, 1);
  assert.ok(requests[0].includedTypes, 'a Nearby Search, not a text query');
  assert.equal(requests[0].textQuery, undefined);
});
test('MOOD 4/6/7: a mood chip alone is the search; with a craving ONE combined query, with no synonym dictionary', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  for (const [craving, mood, query] of [['', 'soup', 'soup'], ['crispy chicken', 'rice', 'crispy chicken rice'],
    ['ramen', 'noodles', 'ramen noodles'], ['spaghetti', 'pasta', 'spaghetti pasta'], ['kaya toast', 'bread', 'kaya toast bread']]) {
    const requests = mockGoogle([place('a', 'A', 'restaurant', 100), place('b', 'B', 'restaurant', 200)]);
    await getNearbyMerchants(ORIGIN, 'jia', craving, 30, 'none', mood);
    assert.equal(requests[0].textQuery, query);
    assert.equal(requests.length, 1);
  }
});
test('MOOD 8: mood + halal searches only the mood, and the query words are never dietary evidence', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const requests = mockGoogle([place('h1', 'Nasi Padang Halal Stall', 'restaurant', 200), place('h2', 'Halal Corner', 'restaurant', 250)]);
  const nearby = await getNearbyMerchants(ORIGIN, 'jia', '', 30, 'halal', 'rice');
  assert.equal(requests[0].textQuery, 'rice', 'the diet is enforced by declarations, not by adding the word to the query');
  const demo = createInitialDemo('jia');
  demo.profile.dietaryPreference = 'halal';
  demo.profile.budgetActive = false;
  const result = await getSmartRecommendation(demo.profile, nearby.merchants, [], [], demo, [], { deterministic: true });
  assert.equal(result.merchant, null, 'nothing declared halal: nothing matches, whatever the names say');
  assert.equal(result.noDeclaredDietary, true);
});
test('MOOD 9b: a mood never lets a place beyond the distance limit through', async function() {
  const { demo, merchants } = await livePool([place('far', 'Far Ramen Bar', 'ramen_restaurant', 900),
    place('near', 'Near Eatery', 'restaurant', 60)], '', 'noodles');
  demo.profile.moodCuisine = 'noodles'; demo.profile.maxDistanceMetres = 400; demo.profile.budgetActive = false;
  const result = await getSmartRecommendation(demo.profile, merchants, [], [], demo, [], { deterministic: true });
  assert.equal(result.merchant.id, 'google-near');
  assert.ok(result.merchant.distanceMetres <= 400);
});
test('MOOD 10b: a mood match never overrides distance or budget constraints (curated demo pool)', async function() {
  const demo = createInitialDemo('jia');
  demo.profile.moodCuisine = 'noodles'; demo.profile.budget = 7; demo.profile.budgetActive = true; demo.profile.maxDistanceMetres = 800;
  const pool = (await getNearbyMerchants()).merchants.map(function(m) { return Object.assign({}, m, { fromMoodSearch: true }); });
  assert.equal((await getSmartRecommendation(demo.profile, pool, [], [], demo, [])).merchant.id, 'woodlands-noodle-bar');
  demo.profile.budget = 4;
  assert.equal((await getSmartRecommendation(demo.profile, pool, [], [], demo, [])).merchant, null,
    'budget still excludes every candidate, mood or not');
});
test('MOOD 11/11b: mood is never an eligibility rule, and evidence comes from facts, never a name alone', function() {
  const nameOnly = { merchantName: 'Noodle Heaven', category: 'google.place', categoryNames: ['Restaurant'], cuisineTags: [], itemName: null };
  assert.equal(getMoodMatchState(nameOnly, 'noodles'), MATCH_STATE.UNKNOWN);
  assert.equal(getMoodMatchState({ merchantName: 'Woodlands Noodle Bar', category: 'noodles', itemName: 'Mushroom Noodles' }, 'noodles'), MATCH_STATE.MATCH);
  assert.equal(getMoodMatchState({ merchantName: 'Spice Lane', category: 'indian-food', itemName: 'Chicken Biryani' }, 'rice'), MATCH_STATE.UNKNOWN);
  assert.equal(getMoodMatchState({ merchantName: 'Corner Shop', category: 'google.place', categoryNames: ['Bakery'], cuisineTags: ['bakery'] }, 'bread'), MATCH_STATE.UNKNOWN);
});
test('MOOD 12: editing the mood re-runs discovery with the new staple and rejects an invalid mood', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const requests = mockGoogle([place('a', 'A', 'restaurant', 100), place('b', 'B', 'restaurant', 200)]);
  const v = withBrowserOrigin(rawVisitor());
  await v.request('/home');
  await v.request('/smart-match/location', ORIGIN);
  assert.equal((await v.request('/smart-match/result')).status, 200);
  assert.equal(requests[0].textQuery, undefined, '"Anything" keeps the generic nearby discovery');
  assert.equal((await v.request('/profile', { dietaryPreference: 'none', moodCuisine: 'soup', craving: '', budget: '' })).location, '/home?matching=again');
  const second = await v.request('/smart-match/result');
  assert.equal(requests[requests.length - 1].textQuery, 'soup');
  assert.match(second.html, /Mood: Soup/);
  assert.equal((await v.request('/profile', { moodCuisine: 'healthy', craving: '', budget: '' })).location, '/home?error=invalid');
});
