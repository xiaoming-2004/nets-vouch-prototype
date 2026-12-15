const { withBrowserOrigin } = require('./origin-client');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { app, clearDiscoveryCache, clearSearchIntentCache,
  resetMerchantCampaigns } = require('../app');
const result = require('../smart-match-result');

// Smart Match RESULT presentation: the business's own photo (Google Place Photos via a server proxy),
// a stable demo Vouch count, and the tappable location map. Display only - never ranking.
const originalFetch = global.fetch;
const trackedKeys = ['GOOGLE_PLACES_API_KEY', 'FOURSQUARE_API_KEY', 'PLACES_PROVIDER',
  'OPENAI_API_KEY', 'TAVILY_API_KEY', 'GROQ_API_KEY', 'GOOGLE_PLACE_PHOTOS_ENABLED', 'GOOGLE_MAPS_BROWSER_KEY'];
const originalEnv = {};
trackedKeys.forEach(function(key) { originalEnv[key] = process.env[key]; });
let server;
let base;

test.before(async function() {
  server = await new Promise(function(resolve) {
    const instance = app.listen(0, '127.0.0.1', function() { resolve(instance); });
  });
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(function() {
  server.close();
  trackedKeys.forEach(function(key) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  });
});
test.beforeEach(function() {
  resetMerchantCampaigns();
  clearDiscoveryCache();
  clearSearchIntentCache();
  result.clearMerchantPhotoCache();
  trackedKeys.forEach(function(key) { delete process.env[key]; });
  global.fetch = originalFetch;
});
test.afterEach(function() { global.fetch = originalFetch; });

const USER = { latitude: 1.4428, longitude: 103.7854 };
const PLACE_A = 'ChIJAAAAAAAAAAAAAAAAAAAAAAA';
const PLACE_B = 'ChIJBBBBBBBBBBBBBBBBBBBBBBB';
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');

function googleMerchant(placeId, extra) {
  return Object.assign({ id: 'google-' + placeId, providerPlaceId: placeId, source: 'GOOGLE',
    merchantName: 'Neutral Noodle Stall', coordinates: { latitude: 1.4473, longitude: 103.7856 } }, extra || {});
}
// Default author = the business itself (an owner upload). Pass a person's name for a customer photo.
function photo(placeId, suffix, w, h, authorName) {
  return { name: 'places/' + placeId + '/photos/' + suffix, widthPx: w, heightPx: h,
    authorAttributions: [{ displayName: authorName || 'Neutral Noodle Stall', uri: '//maps.google.com/maps/contrib/123' }] };
}
function params(url) { return new URL(url).searchParams; }

// Mocks Google discovery (one merchant), Place Details (photos) and Place Photos media.
function mockGoogle(options) {
  options = options || {};
  const calls = { details: [], media: [], search: 0 };
  const place = { id: PLACE_A, displayName: { text: 'Neutral Noodle Stall' }, primaryType: 'noodle_shop',
    types: ['noodle_shop', 'restaurant', 'food', 'point_of_interest', 'establishment'],
    formattedAddress: '1 Example Road, Singapore', location: { latitude: 1.4473, longitude: 103.7856 } };
  global.fetch = async function(url, init) {
    const target = String(url);
    if (target.endsWith(':searchNearby') || target.endsWith(':searchText')) {
      calls.search += 1;
      return { ok: true, json: async function() { return { places: [place] }; } };
    }
    if (target.indexOf('https://places.googleapis.com/v1/places/') === 0 && target.indexOf('/media') === -1) {
      calls.details.push({ url: target, headers: init.headers });
      if (options.details === 'fail') return { ok: false, status: 500 };
      return { ok: true, json: async function() { return { photos: options.photos || [] }; } };
    }
    if (target.indexOf('/media?') !== -1) {
      calls.media.push({ url: target, headers: init.headers });
      if (options.mediaHost) return { ok: true, json: async function() { return { photoUri: options.mediaHost }; } };
      return { ok: true, json: async function() { return { name: 'x', photoUri: 'https://lh3.googleusercontent.com/photo-bytes' }; } };
    }
    if (target.indexOf('https://lh3.googleusercontent.com/') === 0) {
      calls.images = (calls.images || []).concat([{ url: target, headers: init && init.headers }]);
      return { ok: true, headers: new Map([['content-type', 'image/png']]), arrayBuffer: async function() { return PNG; } };
    }
    if (target.indexOf('evil.example') !== -1) { calls.evil = true; return { ok: true, headers: new Map([['content-type', 'image/png']]), arrayBuffer: async function() { return PNG; } }; }
    return { ok: false, status: 404 };
  };
  return calls;
}

function rawVisitor() {
  let cookie = '';
  return { async request(requestPath, body) {
    const response = await originalFetch(base + requestPath, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'manual',
      headers: { Cookie: cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const header = response.headers.get('set-cookie');
    if (header) cookie = header.split(';')[0];
    const type = response.headers.get('content-type') || '';
    return { status: response.status, type: type, cache: response.headers.get('cache-control'),
      html: /^image\//.test(type) ? '' : await response.text() };
  } };
}

async function matched(location) {
  process.env.GOOGLE_PLACES_API_KEY = 'places-server-secret-9f2c';
  const v = visitor();
  await v.request('/home');
  await v.request('/profile', { dietaryPreference: 'none', budget: '', craving: '', moodCuisine: 'any' });
  await v.request('/smart-match/location', location || USER);
  const page = await v.request('/smart-match/result');
  assert.equal(page.status, 200);
  assert.match(page.html, /data-merchant-id="google-/);
  return { v: v, html: page.html };
}

// --- Merchant photo (OFF by default; GOOGLE_PLACE_PHOTOS_ENABLED=true) -----------------------------------

function infoUrl() { return '/smart-match/photo-info/google-' + PLACE_A; }

test('PHOTO 0: by default there are zero photo-related provider calls and the placeholder stays', async function() {
  const calls = mockGoogle({ photos: [photo(PLACE_A, 'p1', 1200, 900)] });
  const { v, html } = await matched();
  assert.ok(!/data-photo-lazy/.test(html), 'the card does not even ask for a photo');
  assert.match(html, /class="result-photo is-empty"/);
  assert.equal((await v.request(infoUrl())).status, 204);
  assert.equal((await v.request('/smart-match/photo/google-' + PLACE_A + '?n=' + encodeURIComponent('places/' + PLACE_A + '/photos/p1'))).status, 204);
  assert.equal(calls.details.length + calls.media.length, 0, 'no Place Details and no media request');
  assert.equal(await result.lookupMerchantPhoto(googleMerchant(PLACE_A), 'k'), null);
  assert.equal(await result.fetchMerchantPhotoBytes(googleMerchant(PLACE_A), 'places/' + PLACE_A + '/photos/p1', 'k'), null);
});

test('PHOTO A/B: enabled - the card renders without waiting, then the exact merchant photo is fetched on demand', async function() {
  process.env.GOOGLE_PLACE_PHOTOS_ENABLED = 'true';
  const calls = mockGoogle({ photos: [photo(PLACE_A, 'p1', 1200, 900)] });
  const { v, html } = await matched();
  assert.match(html, new RegExp('data-photo-lazy="/smart-match/photo-info/google-' + PLACE_A + '"'));
  assert.equal(calls.details.length + calls.media.length, 0, 'rendering the recommendation makes no photo call');
  const info = await v.request(infoUrl());
  assert.equal(info.status, 200);
  const data = JSON.parse(info.html);
  assert.equal(calls.details.length, 1);
  assert.match(calls.details[0].url, new RegExp('/v1/places/' + PLACE_A + '$'));
  assert.equal(calls.details[0].headers['X-Goog-FieldMask'], 'photos', 'minimal field mask');
  assert.match(data.src, new RegExp('^/smart-match/photo/google-' + PLACE_A + '\\?n=places%2F' + PLACE_A + '%2Fphotos%2Fp1$'));
  const image = await v.request(data.src);
  assert.equal(image.status, 200);
  assert.equal(image.type, 'image/png');
  assert.match(calls.media[0].url, new RegExp('/v1/places/' + PLACE_A + '/photos/p1/media\\?skipHttpRedirect=true&maxWidthPx=480&maxHeightPx=480'));
  assert.equal(calls.media[0].headers['X-Goog-Api-Key'], 'places-server-secret-9f2c');
  assert.ok(!(calls.images[0].headers && calls.images[0].headers['X-Goog-Api-Key']), 'the key is never sent to the image host');
});

test('PHOTO C: another merchant\'s photo, a foreign host or an unselected merchant can never be served', async function() {
  process.env.GOOGLE_PLACE_PHOTOS_ENABLED = 'true';
  const place = googleMerchant(PLACE_A);
  global.fetch = async function() {
    return { ok: true, json: async function() { return { photos: [photo(PLACE_B, 'foreign', 1000, 1000)] }; } };
  };
  assert.equal(await result.lookupMerchantPhoto(place, 'k'), null, 'a photo resource of a different place is rejected');
  const calls = mockGoogle({ photos: [photo(PLACE_A, 'p1', 800, 800)] });
  const { v } = await matched();
  assert.equal((await v.request('/smart-match/photo-info/google-' + PLACE_B)).status, 404, 'only the currently selected merchant');
  assert.equal((await v.request('/smart-match/photo/felicia-chicken-rice')).status, 404);
  const foreign = '/smart-match/photo/google-' + PLACE_A + '?n=' + encodeURIComponent('places/' + PLACE_B + '/photos/p1');
  assert.equal((await v.request(foreign)).status, 404, 'a photo name of another place is refused');
  assert.equal((await v.request('/smart-match/photo/google-' + PLACE_A + '?n=' + encodeURIComponent('https://evil.example/x'))).status, 404);
  assert.equal(calls.media.length, 0);
  // The media endpoint may only point at a googleusercontent.com https host.
  const bad = mockGoogle({ photos: [photo(PLACE_A, 'p1', 800, 800)], mediaHost: 'https://evil.example/img.png' });
  const again = await matched();
  const info = JSON.parse((await again.v.request(infoUrl())).html);
  assert.equal((await again.v.request(info.src)).status, 404);
  assert.ok(!bad.evil, 'no request is made to an arbitrary host');
});

test('PHOTO selection: any photo of the exact Place ID; first square-friendly one, extreme panoramas skipped', function() {
  const photos = [photo(PLACE_A, 'panorama', 4000, 800), photo(PLACE_A, 'tiny', 120, 120), photo(PLACE_A, 'good', 1600, 1200),
    photo(PLACE_B, 'other-place', 900, 900), photo(PLACE_A, 'later', 900, 900)];
  assert.equal(result.selectPhoto(photos, PLACE_A).name, 'places/' + PLACE_A + '/photos/good');
  assert.equal(result.selectPhoto([photo(PLACE_B, 'x', 900, 900)], PLACE_A), null);
});

test('PHOTO customer: a customer-contributed photo of the exact listing is accepted, with its author credited', async function() {
  process.env.GOOGLE_PLACE_PHOTOS_ENABLED = 'true';
  mockGoogle({ photos: [photo(PLACE_A, 'customer', 1200, 1200, 'Chew Jian Qiang')] });
  const { v } = await matched();
  const info = JSON.parse((await v.request(infoUrl())).html);
  assert.deepEqual(info.attributions, [{ name: 'Chew Jian Qiang', uri: 'https://maps.google.com/maps/contrib/123' }]);
});

test('PHOTO D/H: no photo or a failed lookup -> 204, the placeholder and a working card', async function() {
  process.env.GOOGLE_PLACE_PHOTOS_ENABLED = 'true';
  mockGoogle({ photos: [] });
  let page = await matched();
  assert.equal((await page.v.request(infoUrl())).status, 204);
  assert.match(page.html, /class="result-photo is-empty"/);
  assert.match(page.html, /Choose this/);
  mockGoogle({ details: 'fail' });
  page = await matched();
  assert.equal((await page.v.request(infoUrl())).status, 204);
  assert.match(page.html, /Choose this/);
  assert.equal(await result.lookupMerchantPhoto(googleMerchant(PLACE_A, { source: 'FOURSQUARE' }), 'k'), null, 'non-Google merchants never look up a photo');
});

test('PHOTO nostore: photo-info and image responses (and refusals) are Cache-Control: no-store', async function() {
  process.env.GOOGLE_PLACE_PHOTOS_ENABLED = 'true';
  mockGoogle({ photos: [photo(PLACE_A, 'p1', 1000, 1000)] });
  const { v } = await matched();
  const headersOf = async function(requestPath) { const r = await v.request(requestPath); return { status: r.status, cache: r.cache, body: r.html }; };
  const info = await headersOf(infoUrl());
  assert.equal(info.status, 200);
  assert.equal(info.cache, 'no-store');
  const data = JSON.parse(info.body);
  const image = await headersOf(data.src);
  assert.equal(image.status, 200);
  assert.equal(image.cache, 'no-store');
  assert.ok(!/max-age|public|private/.test(image.cache));
  assert.equal((await headersOf('/smart-match/photo-info/google-' + PLACE_B)).cache, 'no-store', 'refusals too');
  process.env.GOOGLE_PLACE_PHOTOS_ENABLED = 'false';
  assert.equal((await headersOf(infoUrl())).cache, 'no-store', 'the disabled 204 too');
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'script.js'), 'utf8');
  assert.match(js, /box\.dataset\.photoLazy, \{ credentials: 'same-origin', cache: 'no-store' \}/);
  assert.ok(!/localStorage|sessionStorage|caches\./.test(js.slice(js.indexOf('async function initMerchantPhoto'), js.indexOf('function initMatchExtras'))), 'no client-side photo cache');
});

test('PHOTO nocache: photo names are never cached - every lookup asks Google again', async function() {
  process.env.GOOGLE_PLACE_PHOTOS_ENABLED = 'true';
  const calls = mockGoogle({ photos: [photo(PLACE_A, 'p1', 1000, 1000)] });
  const { v } = await matched();
  await v.request(infoUrl());
  await v.request(infoUrl());
  assert.equal(calls.details.length, 2);
});

test('PHOTO E: the thumbnail is a square that crops with object-fit:cover (never stretched)', function() {
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'style.css'), 'utf8');
  assert.match(css, /\.result-photo \{[^}]*aspect-ratio:1 \/ 1;[^}]*overflow:hidden;/);
  assert.match(css, /\.result-photo img \{[^}]*width:100%; height:100%; object-fit:cover; object-position:center;/);
});

test('PHOTO G: the server Places key never appears in HTML or client JS', async function() {
  process.env.GROQ_API_KEY = 'groq-secret-77ab';
  process.env.GOOGLE_PLACE_PHOTOS_ENABLED = 'true';
  process.env.GOOGLE_MAPS_BROWSER_KEY = 'browser-visible-key-123';
  mockGoogle({ photos: [photo(PLACE_A, 'p1', 1000, 1000)] });
  const { v, html } = await matched();
  const pages = [html];
  for (const page of ['/home', '/js/script.js', '/scan', '/profile']) pages.push((await v.request(page)).html);
  const all = pages.join('\n');
  assert.ok(!all.includes('places-server-secret-9f2c'));
  assert.ok(!all.includes('groq-secret-77ab'));
  assert.ok(!all.includes('X-Goog-Api-Key'));
});

// --- Demo Vouch count --------------------------------------------------------------------------

test('VOUCH I/J: the demo Vouch count is stable per merchant, in range, and differs between merchants', function() {
  const a = result.demoVouchCount('google-' + PLACE_A);
  assert.equal(result.demoVouchCount('google-' + PLACE_A), a);
  const counts = new Set();
  for (let i = 0; i < 40; i++) {
    const n = result.demoVouchCount('google-merchant-' + i);
    assert.ok(n >= 20 && n <= 300, String(n));
    counts.add(n);
  }
  assert.ok(counts.size > 20, 'different merchants produce different demo counts');
});

test('VOUCH K: a live Google card shows NO simulated Vouch count; a curated demo card shows a stable one', async function() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'smart-match-result.js'), 'utf8');
  assert.ok(!/Math\.random/.test(source));
  mockGoogle({ photos: [] });
  const { v, html } = await matched();
  assert.ok(!/Vouches<\/span>/.test(html), 'no simulated count on a real place');
  assert.ok(!/Simulated offer|Simulated prototype offer/.test(html), 'no simulated-offer label on a live card');
  assert.ok(!/★|rating|Top rated|Most popular/i.test(html.split('data-merchant-id')[1]));
  const demo = (await v.request('/smart-match/result', { demoMerchants: true, fresh: true })).html;
  const id = demo.match(/data-merchant-id="([^"]+)"/)[1];
  const first = demo.match(/(\d+) Vouches<\/span>/)[1];
  const again = (await v.request('/smart-match/result', { demoMerchants: true })).html.match(/(\d+) Vouches<\/span>/)[1];
  assert.equal(first, again);
  assert.equal(Number(first), result.demoVouchCount(id));
});

test('VOUCH L: the demo Vouch count is display-only and never reaches ranking', function() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  const uses = source.split('demoVouchCount(').length - 1;
  assert.equal(uses, 1, 'used once, in the display helper');
  const helper = source.slice(source.indexOf('function smartMatchResultDisplay'), source.indexOf('function applyPendingReferralCredits'));
  assert.ok(helper.includes('demoVouchCount('));
  const ranking = source.slice(source.indexOf('function buildRankingMessages'), source.indexOf('function getEligibleMerchants'));
  assert.ok(!/demoVouch|Vouches/.test(ranking));
});

// --- Walking map --------------------------------------------------------------------------------

test('MAP M/N/O/P/Q/R: tapping the map opens walking directions from the user to the selected merchant', function() {
  const directions = result.buildWalkingDirections(USER, googleMerchant(PLACE_A));
  const maps = params(directions.mapsUrl);
  assert.equal(new URL(directions.mapsUrl).href.split('?')[0], 'https://www.google.com/maps/dir/');
  assert.equal(maps.get('api'), '1');
  assert.equal(maps.get('travelmode'), 'walking');
  assert.equal(maps.get('origin'), '1.4428,103.7854');
  assert.equal(maps.get('destination'), '1.4473,103.7856');
  assert.equal(maps.get('destination_place_id'), PLACE_A);
  assert.ok(!directions.mapsUrl.includes('google-' + PLACE_A), 'never the internal google- ID');
  assert.ok(!/key=/.test(directions.mapsUrl), 'no API key needed or exposed');
  const fsq = result.buildWalkingDirections(USER, googleMerchant('4bd0116aa8b3a5934a43635f', { source: 'FOURSQUARE' }));
  assert.equal(params(fsq.mapsUrl).get('destination_place_id'), null);
});

test('MAP S: a live Google result is attributed text with a Place ID link and no map from another provider', async function() {
  mockGoogle({ photos: [] });
  const { html } = await matched();
  // The Leaflet/OpenStreetMap map is not shown next to Google Places content: Google's terms for
  // displaying Places content on a non-Google map could not be verified, so the result is textual.
  assert.ok(!/class="match-map"/.test(html), 'no third-party map beside live Google content');
  assert.match(html, /<span class="google-attribution" translate="no">Google Maps<\/span>/);
  const link = html.match(/<a class="result-directions" href="([^"]+)"/);
  assert.ok(link, 'a link to the place on Google Maps');
  const href = link[1].replace(/&amp;/g, '&');
  assert.equal(params(href).get('query_place_id'), PLACE_A);
  assert.equal(params(href).get('origin'), null, 'no visitor coordinates in the link');
  assert.ok(!/<iframe/.test(html), 'no embedded Google map or browser key needed');
  assert.ok(!/Hours not checked|result-details/.test(html), 'no Details disclosure on the card');
});

test('MAP T/U: missing or malformed coordinates fail gracefully; no user location still opens Maps', function() {
  assert.equal(result.buildWalkingDirections(USER, googleMerchant(PLACE_A, { coordinates: null })), null);
  assert.equal(result.buildWalkingDirections(USER, googleMerchant(PLACE_A, { coordinates: { latitude: 'x', longitude: 1 } })), null);
  const noOrigin = result.buildWalkingDirections(null, googleMerchant(PLACE_A));
  assert.equal(params(noOrigin.mapsUrl).get('origin'), null, 'Google Maps routes from the device instead');
  assert.equal(params(noOrigin.mapsUrl).get('travelmode'), 'walking');
});

test('MAP V: no map is loaded before a Smart Match result exists', async function() {
  const v = visitor();
  const fresh = await v.request('/home');
  assert.ok(!/match-map|maps\/dir/.test(fresh.html));
  await v.request('/profile', { dietaryPreference: 'none', budget: '', craving: '', moodCuisine: 'any' });
  const loading = await v.request('/home');
  assert.match(loading.html, /data-load-match/);
  assert.ok(!/match-map|maps\/dir/.test(loading.html));
});

test('MAP W: no walking time is calculated - Google renders the route, distance and time', function() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'smart-match-result.js'), 'utf8');
  assert.ok(!/distanceMinutes|distanceMetres|\/ ?80\b|minute/i.test(source.slice(source.indexOf('// Walking directions'), source.indexOf('// Merchant photo'))));
  assert.ok(!/\d+\.\d{3,}/.test(source), 'no hardcoded coordinates');
  const card = fs.readFileSync(path.join(__dirname, '..', 'views', 'smart-match-card.ejs'), 'utf8');
  assert.ok(!/min walk|minute walk/.test(card));
});

// --- Header layout + halal tag -----------------------------------------------------------------

test('HEADER: no "Your match"/"AI Matched" line; name, details and tags sit beside the image', async function() {
  mockGoogle({ photos: [] });
  const { html } = await matched();
  assert.ok(!/Your match|AI Matched/.test(html));
  assert.match(html, /<div class="result-head">\s*<div class="result-photo is-empty">[\s\S]*<div class="result-info">\s*<h2 title="Neutral Noodle Stall">Neutral Noodle Stall<\/h2>/);
  assert.match(html, /<p class="result-meta"><span class="result-lead">Noodle Shop<\/span><span class="result-distance">≈\d+ m away<\/span><\/p>/);
  assert.ok(!/result-tags/.test(html), "a live Google card carries no simulated Vouch count and no empty tag row");
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'style.css'), 'utf8');
  // The thumbnail is a square sized from one token (so it can scale with the screen) rather than a
  // hardcoded pixel value; the text column matches its height.
  assert.match(css, /\.result-photo \{[^}]*flex:0 0 var\(--result-thumb\); width:var\(--result-thumb\); aspect-ratio:1 \/ 1;/);
  assert.match(css, /\.result-info \{[^}]*min-height:var\(--result-thumb\); display:flex; flex-direction:column; justify-content:space-between;/);
  assert.match(css, /--result-thumb:\d+px/, 'the thumbnail size is a design token');
  // A long name is never clipped: it wraps over as many lines as it needs, breaking inside a word
  // only when there is no other break point, and the result scrolls rather than truncating it.
  assert.match(css, /\.result-info h2 \{[^}]*overflow-wrap:anywhere; \}/);
  assert.ok(!/\.result-info h2 \{[^}]*line-clamp/.test(css), 'the merchant name is not line-clamped');
});

test('DIET BADGE: the badge states only what the registered merchant listed', async function() {
  const v = visitor();
  await v.request('/home');
  await v.request('/profile', { dietaryPreference: 'halal', budget: '', craving: '', moodCuisine: 'any' });
  await v.request('/smart-match/location', { status: 'fallback' });
  const halal = (await v.request('/smart-match/result')).html;
  // The shipped demo data lists Halal for this merchant, so the badge is simply "Halal".
  assert.match(halal, /<span class="diet-tag diet-tag--halal">Halal<\/span>/);
  assert.match(halal, /Dietary information provided by the merchant\./);
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'style.css'), 'utf8');
  assert.match(css, /\.diet-tag--halal \{/, 'the badge has its own informational style');
  assert.ok(!/halal-tag/.test(css), 'the old verification badge styles are gone');
});

test('DIET BADGE: no verification language survives anywhere in the result card', async function() {
  const card = fs.readFileSync(path.join(__dirname, '..', 'views', 'smart-match-card.ejs'), 'utf8');
  assert.ok(!/MUIS|Muslim-owned|halal-tag|Check on MUIS|Copy name|result-evidence/i.test(card),
    'no MUIS, Muslim-owned, evidence or verification controls remain on the card');
  const source = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  assert.ok(!/Halal verified|MUIS-certified|certification not verified|Potential Halal option/i.test(source),
    'and none of the removed labels remain in the server either');
});

test('DIET BADGE: with no dietary preference the card shows no dietary badge and no lookup', async function() {
  const v = visitor();
  await v.request('/home');
  await v.request('/profile', { dietaryPreference: 'none', budget: '', craving: '', moodCuisine: 'any' });
  await v.request('/smart-match/location', { status: 'fallback' });
  const html = (await v.request('/smart-match/result')).html;
  assert.match(html, /data-merchant-id="/);
  assert.ok(!/diet-tag/.test(html), 'no dietary badge without an active preference');
});

function visitor() { return withBrowserOrigin(rawVisitor()); }

test('PLACE ID: no arbitrary length floor or character whitelist - only type, non-empty, safety and a size bound', function() {
  const link = require('../smart-match-result').buildPlaceLink;
  const merchant = function(id) { return { source: 'GOOGLE', providerPlaceId: id, merchantName: 'X' }; };
  // Google documents no minimum, no maximum and no character set, so short, long and unusual IDs work.
  for (const id of ['A', 'p1', 'ChIJrTLr-GyuEmsRBfy61i59si0', 'x'.repeat(900), 'abc.def~ghi:jkl']) {
    assert.ok(link(merchant(id)), id.slice(0, 20));
    assert.equal(new URL(link(merchant(id)).mapsUrl).searchParams.get('query_place_id'), id);
  }
  for (const id of ['', ' ', 'a b', 'a/b', 'a\nb', '..', '.', 'x'.repeat(1025), null, undefined, 42, {}]) {
    assert.equal(link(merchant(id)), null, String(id).slice(0, 20));
  }
  assert.equal(link({ source: 'LOCAL', providerPlaceId: 'ChIJrTLr-GyuEmsRBfy61i59si0' }), null, 'only Google merchants');
});

// --- Google map (Maps JavaScript API; GOOGLE_MAPS_BROWSER_KEY) --------------------------------------------

test('MAP 1: without a browser key there is no Google map and the textual location and link remain', async function() {
  mockGoogle({ photos: [] });
  const { html } = await matched();
  assert.ok(!/google-map|data-map-key/.test(html));
  assert.match(html, /class="result-address">1 Example Road</);
  assert.ok(!/result-details/.test(html), 'no Details disclosure');
  assert.match(html, /href="https:\/\/www\.google\.com\/maps\/search\/\?api=1&amp;query=Neutral\+Noodle\+Stall&amp;query_place_id=ChIJA+"/);
  assert.match(html, /Google Maps<\/span>/, 'attribution text stays visible');
});

test('MAP 2: with a browser key the map carries the destination only - never the visitor\'s origin', async function() {
  process.env.GOOGLE_MAPS_BROWSER_KEY = 'demo-browser-key_123';
  mockGoogle({ photos: [] });
  const { html } = await matched();
  const tag = html.match(/<div class="google-map"[^>]*>/)[0];
  assert.match(tag, /data-lat="1\.4473"/);
  assert.match(tag, /data-lng="103\.7856"/);
  assert.match(tag, /data-map-key="demo-browser-key_123"/);
  assert.ok(!/1\.4428|103\.7854/.test(tag), 'the origin is not in the map markup');
  assert.match(html, /query_place_id=ChIJA/, 'the external Place ID link is preserved');
  assert.match(html, /data-map-fallback hidden/, 'a hidden textual fallback is ready');
});

test('MAP 3: a malformed key is ignored, and fictional merchants keep the clearly separate OpenStreetMap demo map', async function() {
  process.env.GOOGLE_MAPS_BROWSER_KEY = 'bad key"><script>';
  mockGoogle({ photos: [] });
  assert.ok(!/google-map/.test((await matched()).html));
  process.env.GOOGLE_MAPS_BROWSER_KEY = 'demo-browser-key_123';
  const v = visitor();
  await v.request('/home');
  const demo = await v.request('/smart-match/result', { demo: true, demoMerchants: true, fresh: true });
  assert.match(demo.html, /class="match-map"/);
  assert.ok(!/class="google-map"/.test(demo.html), 'a fictional merchant never gets a Google map');
});

test('MAP 4: the page script loads the SDK once, uses an advanced marker with a map ID, and handles auth failure', function() {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'script.js'), 'utf8');
  assert.equal((js.match(/maps\.googleapis\.com\/maps\/api\/js/g) || []).length, 1, 'one SDK URL');
  assert.match(js, /if \(googleMapsSdk\) return googleMapsSdk;/, 'loaded once, shared by every card');
  assert.match(js, /mapId: GOOGLE_MAP_ID/);
  assert.match(js, /DEMO_MAP_ID/);
  assert.match(js, /AdvancedMarkerElement/);
  assert.match(js, /window\.gm_authFailure = failAllGoogleMaps/);
  assert.match(js, /initMatchExtras\(\);\s*\n/, 'maps and photos are initialised after a card is swapped in');
  assert.ok(!/latitude|browserOrigin/.test(js.slice(js.indexOf('function loadGoogleMapsSdk'), js.indexOf('async function initGoogleMap'))), 'the SDK URL never includes the origin');
});
