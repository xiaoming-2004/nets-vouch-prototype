'use strict';
// Task 9: Smart Match response time. Mocked latency only (no network, no keys, no billing): these timings are
// SIMULATED and say nothing about live provider speed. Covers the interpretation warm-up and cache, parallel
// query rounds, slow and failing providers, the deadline, rapid replaced searches and sanitised timing logs.
const test = require('node:test');
const assert = require('node:assert/strict');
const { app, demoStore, resetMerchantCampaigns, clearSearchIntentCache } = require('../app');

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
  clearSearchIntentCache();
  global.fetch = realFetch;
});
test.afterEach(function() { global.fetch = realFetch; });

const METRES_PER_DEGREE = 6371000 * Math.PI / 180;
const ORIGIN = { latitude: 1.4428123, longitude: 103.7854321 };
function place(id, name, metresNorth) {
  return { id: id, displayName: { text: name }, primaryType: 'restaurant', types: ['restaurant', 'food'],
    formattedAddress: '1 Test Road, Singapore', businessStatus: 'OPERATIONAL',
    location: { latitude: ORIGIN.latitude + metresNorth / METRES_PER_DEGREE, longitude: ORIGIN.longitude } };
}

// Resolves after `ms`, or rejects like fetch does when the request's signal aborts first.
function delay(ms, signal) {
  return new Promise(function(resolve, reject) {
    const timer = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', function() { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
  });
}

// opts.googleDelay(query, index) / opts.groqDelay(): simulated latency in ms. opts.byQuery: places per text query.
function installProviders(places, opts) {
  const o = opts || {};
  const calls = { google: [], groq: [], aborted: 0 };
  global.fetch = async function(url, init) {
    const target = String(url);
    if (target.startsWith(base)) return realFetch(url, init);
    const body = init && init.body ? JSON.parse(init.body) : {};
    try {
      if (target.indexOf('places.googleapis.com/v1/places:search') !== -1) {
        const index = calls.google.length;
        calls.google.push({ query: body.textQuery || 'nearby', at: Date.now() });
        await delay(o.googleDelay ? o.googleDelay(body.textQuery || 'nearby', index) : 0, init.signal);
        if (o.googleFail && o.googleFail(body.textQuery || 'nearby', index)) return { ok: false, status: 503, json: async function() { return {}; } };
        const list = o.byQuery ? (o.byQuery[body.textQuery] || []) : places;
        return { ok: true, status: 200, json: async function() { return { places: list }; } };
      }
      if (target.indexOf('api.groq.com') !== -1) {
        calls.groq.push(body);
        await delay(o.groqDelay ? o.groqDelay() : 0, init.signal);
        if (o.groq === 'fail') return { ok: false, status: 500, json: async function() { return {}; } };
        const reply = typeof o.groq === 'function' ? o.groq(body) : o.groq;
        return { ok: true, status: 200, json: async function() { return { choices: [{ message: { content: JSON.stringify(reply) } }] }; } };
      }
    } catch (error) { calls.aborted += 1; throw error; }
    return { ok: false, status: 404, json: async function() { return {}; } };
  };
  return calls;
}

function visitor() {
  let cookie = '';
  const request = async function(path, body, signal) {
    const response = await realFetch(base + path, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'manual', signal: signal,
      headers: Object.assign({ Cookie: cookie }, body === undefined ? {} : { 'Content-Type': 'application/json' }),
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const header = response.headers.get('set-cookie');
    if (header) cookie = header.split(';')[0];
    return { status: response.status, html: await response.text() };
  };
  const stored = async function() {
    const id = decodeURIComponent(cookie.split('=')[1]).slice(2).split('.')[0];
    return new Promise(function(resolve, reject) { demoStore.get(id, function(error, data) { if (error) reject(error); else resolve(data); }); });
  };
  return {
    request: request,
    result: function(extra, signal) { return request('/smart-match/result', Object.assign({}, ORIGIN, extra || {}), signal); },
    prepare: function(extra) { return request('/smart-match/prepare', Object.assign({ fresh: true }, extra || {})); },
    async demo() { return (await stored()).demo; },
    async raw() { return JSON.stringify(await stored()); }
  };
}
async function started(profile) {
  const v = visitor();
  await v.request('/home');
  await v.request('/profile', Object.assign({ dietaryPreference: 'none', budget: '', craving: '', moodCuisine: 'any' }, profile || {}));
  return v;
}
function cardId(html) { const m = html.match(/data-merchant-id="([^"]+)"/); return m ? m[1] : null; }
async function rejectAs(v, id, reason) { return v.request('/recommendation/reject', { merchantId: id, reason: reason }); }
async function timed(fn) { const t = Date.now(); const value = await fn(); return { value: value, ms: Date.now() - t }; }
function captureLogs() {
  const lines = []; const real = console.info;
  console.info = function(m) { lines.push(String(m)); };
  return { lines: lines, restore: function() { console.info = real; } };
}

const RAMEN = { queries: ['ramen'], dishes: ['ramen'], qualities: [], exclusions: [], label: 'ramen', cuisineTypes: [] };
const LIGHT = { queries: [{ q: 'poke bowl', covers: ['light', 'filling'] }, { q: 'sliced fish soup', covers: ['light', 'filling'] }, { q: 'grain bowl', covers: ['light', 'filling'] }],
  qualities: ['light', 'filling'], dishes: [], exclusions: [], label: 'light but filling meal', cuisineTypes: [] };

// ---------------------------------------------------------------------------------------------
// Interpretation warm-up and cache
// ---------------------------------------------------------------------------------------------
test('WARM 1: the warm-up interprets while the location is found, writes nothing, and the result reuses it', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k'; process.env.GROQ_API_KEY = 'g';
  const calls = installProviders([place('a', 'Ramen A', 100), place('b', 'Ramen B', 200)], { groq: RAMEN, groqDelay: function() { return 400; } });
  const v = await started({ craving: 'ramen' });
  const before = await v.raw();
  assert.equal((await v.prepare()).status, 204);
  assert.equal(calls.groq.length, 1);
  assert.equal(await v.raw(), before, 'the session is not written by the warm-up');
  const result = await timed(function() { return v.result(); });
  assert.equal(cardId(result.value.html), 'google-a');
  assert.equal(calls.groq.length, 1, 'no second interpretation call');
  assert.ok(result.ms < 350, 'the result did not wait for Groq again (simulated: ' + result.ms + ' ms)');
});

test('WARM 2: no model call when none is needed - Anything, a continuation, or a selected card', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k'; process.env.GROQ_API_KEY = 'g';
  const calls = installProviders([place('a', 'A', 100), place('b', 'B', 200)], { groq: RAMEN });
  const anything = await started();
  await anything.prepare();
  assert.equal(calls.groq.length, 0, 'Anything is interpreted by rules');
  const v = await started({ craving: 'ramen' });
  await v.result();
  assert.equal(calls.groq.length, 1);
  await v.prepare({ fresh: false });
  await rejectAs(v, 'google-a', 'not-in-mood');
  await v.prepare({ fresh: false });
  assert.equal(calls.groq.length, 1, 'continuations and a shown card skip the warm-up');
});

test('CACHE 1: unchanged inputs reuse the interpretation; any changed input, another visitor or a failure does not', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k'; process.env.GROQ_API_KEY = 'g';
  let fail = true;
  const calls = installProviders([place('a', 'Ramen A', 100), place('b', 'Ramen B', 200)],
    { groq: function() { return fail ? undefined : RAMEN; } });
  global.fetch = (function(inner) { return async function(url, init) {
    if (String(url).indexOf('api.groq.com') !== -1 && fail) { calls.groq.push({}); return { ok: false, status: 500, json: async function() { return {}; } }; }
    return inner(url, init);
  }; })(global.fetch);
  const v = await started({ craving: 'ramen' });
  await v.result();
  assert.equal(calls.groq.length, 1);
  fail = false;
  await v.result({ fresh: true });
  assert.equal(calls.groq.length, 2, 'a failed interpretation is never cached');
  await v.result({ fresh: true });
  await v.result({ fresh: true });
  assert.equal(calls.groq.length, 2, 'a validated answer is reused for the same inputs');
  await v.request('/profile', { moodCuisine: 'noodles' });
  await v.result({ fresh: true });
  assert.equal(calls.groq.length, 3, 'a changed food chip is a different request');
  await v.request('/profile', { moodCuisine: 'any', dietaryPreference: 'vegetarian' });
  await v.result({ fresh: true });
  assert.equal(calls.groq.length, 4, 'a changed dietary profile is a different request');
  const other = await started({ craving: 'ramen' });
  await other.result();
  assert.equal(calls.groq.length, 5, 'another visitor never receives this visitor\'s cached interpretation');
});

// ---------------------------------------------------------------------------------------------
// Parallel rounds and closest-first
// ---------------------------------------------------------------------------------------------
test('PARALLEL 1: the three queries of a round run in parallel, and the nearest across them wins whatever order they finish in', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k'; process.env.GROQ_API_KEY = 'g';
  const byQuery = { 'poke bowl': [place('poke', 'Poke Theory', 800)], 'sliced fish soup': [place('soup', 'Fish Soup Corner', 250)], 'grain bowl': [place('grain', 'Eatery 21', 600)] };
  // The nearest result's query answers LAST.
  const delays = { 'poke bowl': 50, 'sliced fish soup': 400, 'grain bowl': 150 };
  const calls = installProviders([], { groq: LIGHT, byQuery: byQuery, googleDelay: function(q) { return delays[q] || 0; } });
  const v = await started({ craving: 'light but filling' });
  const result = await timed(function() { return v.result(); });
  assert.equal(calls.google.length, 3);
  assert.equal(cardId(result.value.html), 'google-soup', 'every family of the round is considered before choosing');
  assert.ok(result.ms < 900, 'one round costs about the slowest call, not the sum (simulated: ' + result.ms + ' ms)');
  const spread = Math.max.apply(null, calls.google.map(function(c) { return c.at; })) - Math.min.apply(null, calls.google.map(function(c) { return c.at; }));
  assert.ok(spread < 100, 'all three requests were sent together');
});

test('PARALLEL 2: a round with enough qualifying places returns without searching farther', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k'; process.env.GROQ_API_KEY = 'g';
  const byQuery = { 'poke bowl': [place('p1', 'P1', 300), place('p2', 'P2', 500)], 'sliced fish soup': [], 'grain bowl': [] };
  const calls = installProviders([], { groq: LIGHT, byQuery: byQuery, googleDelay: function() { return 100; } });
  await (await started({ craving: 'light but filling' })).result();
  assert.equal(calls.google.length, 3, 'one round only: two places already qualify');
});

test('CONTINUE 1: an unchanged continuation answers from the pool with no provider call', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k'; process.env.GROQ_API_KEY = 'g';
  const calls = installProviders([place('a', 'Ramen A', 100), place('b', 'Ramen B', 200)], { groq: RAMEN,
    groqDelay: function() { return 300; }, googleDelay: function() { return 300; } });
  const v = await started({ craving: 'ramen' });
  const first = await timed(function() { return v.result(); });
  await rejectAs(v, 'google-a', 'not-in-mood');
  const next = await timed(function() { return v.result({ fresh: false }); });
  assert.equal(cardId(next.value.html), 'google-b');
  assert.equal(calls.google.length, 1);
  assert.equal(calls.groq.length, 1);
  assert.ok(next.ms < first.ms, 'continuation ' + next.ms + ' ms vs first ' + first.ms + ' ms (simulated)');
});

// ---------------------------------------------------------------------------------------------
// Slow and failing providers, deadline
// ---------------------------------------------------------------------------------------------
test('SLOW 1: a slow interpretation times out and the typed words are searched, inside the deadline', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k'; process.env.GROQ_API_KEY = 'g';
  const calls = installProviders([place('a', 'Ramen A', 100), place('b', 'Ramen B', 200)], { groq: RAMEN, groqDelay: function() { return 5000; } });
  const result = await timed(async function() { return (await started({ craving: 'ramen' })).result(); });
  assert.equal(cardId(result.value.html), 'google-a');
  assert.equal(calls.google[0].query, 'ramen');
  assert.ok(result.ms < 3000, 'bounded by the interpretation timeout (simulated: ' + result.ms + ' ms)');
});

test('SLOW 2: one failed query in a round still yields the closest of the others; failures are counted', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k'; process.env.GROQ_API_KEY = 'g';
  const byQuery = { 'poke bowl': [place('poke', 'Poke Theory', 800)], 'sliced fish soup': [place('soup', 'Fish Soup', 200)], 'grain bowl': [place('grain', 'Eatery', 400)] };
  installProviders([], { groq: LIGHT, byQuery: byQuery, googleFail: function(q) { return q === 'sliced fish soup'; } });
  const v = await started({ craving: 'light but filling' });
  assert.equal(cardId((await v.result()).html), 'google-grain');
  const state = (await v.demo()).searchState;
  assert.equal(state.failedRequests, 1);
  assert.equal(state.requestsUsed, 3);
});

test('DEADLINE 1: Google that never answers in time ends at the request deadline with a labelled fallback, budget counted', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  const calls = installProviders([place('a', 'A', 100)], { googleDelay: function() { return 20000; } });
  const v = await started();
  const result = await timed(function() { return v.result(); });
  assert.ok(result.ms < 7000, 'the 6-second deadline holds (simulated: ' + result.ms + ' ms)');
  assert.match(result.value.html, /Demo merchant — live nearby results are unavailable|couldn’t reach Google/);
  assert.ok(calls.google.length >= 1 && calls.google.length <= 6);
});

// ---------------------------------------------------------------------------------------------
// Rapid replaced searches
// ---------------------------------------------------------------------------------------------
test('RAPID 1: a newer search on the same session waits for the older one and is never overwritten by it', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  installProviders([place('a', 'A', 100), place('b', 'B', 200), place('c', 'C', 300)], { googleDelay: function(q, i) { return i === 0 ? 600 : 0; } });
  const v = await started();
  const older = v.result();
  await delay(50);
  await rejectAs(v, 'google-x', 'prefer-other').catch(function() {});
  const newer = v.result({ fresh: false });
  const [a, b] = await Promise.all([older, newer]);
  assert.equal(cardId(a.html), 'google-a');
  assert.equal(cardId(b.html), 'google-a', 'the newer request saw the older one\'s saved card instead of searching again');
  const demo = await v.demo();
  assert.equal(demo.selectedMerchantId, 'google-a');
  assert.equal(demo.searchState.requestsUsed, 1, 'one discovery request in total: nothing lost, nothing repeated');
});

test('RAPID 2: an abandoned search is cancelled, keeps its spent budget, and the replacement shows the new request', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k'; process.env.GROQ_API_KEY = 'g';
  const calls = installProviders([], { groq: function(body) { return /noodles/.test(body.messages[1].content) ? { queries: ['noodles'], dishes: ['noodles'], label: 'noodles' } : RAMEN; },
    byQuery: { ramen: [place('r', 'Ramen', 100), place('r2', 'Ramen 2', 150)], noodles: [place('n', 'Noodle', 200), place('n2', 'Noodle 2', 250)] },
    googleDelay: function(q) { return q === 'ramen' ? 3000 : 50; } });
  const v = await started({ craving: 'ramen' });
  const controller = new AbortController();
  const abandoned = v.result({}, controller.signal).catch(function(e) { return { aborted: e.name }; });
  await delay(300);
  controller.abort();
  await abandoned;
  await v.request('/profile', { craving: 'noodles' });
  const replacement = await timed(function() { return v.result(); });
  assert.equal(cardId(replacement.value.html), 'google-n');
  assert.ok(replacement.ms < 1500, 'not held up by the abandoned 3-second search (simulated: ' + replacement.ms + ' ms)');
  assert.ok(calls.aborted >= 1, 'the abandoned Google call was cancelled');
  const demo = await v.demo();
  assert.equal(demo.selectedMerchantId, 'google-n');
  assert.ok(!demo.shownMerchantIds.includes('google-r'), 'the abandoned search never marked a card as shown');
});

// ---------------------------------------------------------------------------------------------
// Sanitised timings
// ---------------------------------------------------------------------------------------------
test('TIMING 1: one timing line per response with stage durations and status only', async function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k-secret-123'; process.env.GROQ_API_KEY = 'g';
  installProviders([], { groq: LIGHT, byQuery: { 'poke bowl': [place('p', 'Poke Theory', 300)], 'sliced fish soup': [], 'grain bowl': [place('g', 'Grain Place', 400)] } });
  const log = captureLogs();
  try {
    const v = await started({ craving: 'light but filling' });
    await v.prepare();
    await v.result();
  } finally { log.restore(); }
  const text = log.lines.join('\n');
  assert.match(text, /SMART MATCH PREPARE \d+ms: interpretation called/);
  assert.match(text, /SMART MATCH TIMINGS \d+ms, status 200: interpret \d+ms, google round 1000m x3 \d+ms, filter\+sort \d+ms, render \d+ms, session save \d+ms/);
  assert.ok(!/light|filling|poke|grain|Theory|k-secret|1\.442|103\.78/i.test(text), 'no typed text, query, place, key or coordinate');
});
