const { withBrowserOrigin } = require('./origin-client');
const test = require('node:test');
const assert = require('node:assert/strict');
const { app, demoStore, resetMerchantCampaigns, clearDiscoveryCache } = require('../app');

// Foursquare discovery was removed, but sessions, snapshots and merchant IDs saved before that keep
// working: a saved 'foursquare-<id>' merchant and a saved nearbySource 'foursquare' must still
// resolve. /health must make no provider request and expose no configuration.
const realFetch = global.fetch;
const keys = ['GOOGLE_PLACES_API_KEY', 'FOURSQUARE_API_KEY', 'GROQ_API_KEY', 'OPENAI_API_KEY', 'PLACES_PROVIDER'];
const original = Object.fromEntries(keys.map(k => [k, process.env[k]]));
let server, base;
test.before(async () => {
  server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => { server.close(); keys.forEach(k => original[k] === undefined ? delete process.env[k] : process.env[k] = original[k]); });
test.beforeEach(() => { keys.forEach(k => delete process.env[k]); clearDiscoveryCache(); resetMerchantCampaigns(); });
test.afterEach(() => { global.fetch = realFetch; });

function rawVisitor() {
  let cookie = '';
  return {
    async request(path, body) {
      const response = await realFetch(base + path, { method: body === undefined ? 'GET' : 'POST', redirect: 'manual',
        headers: { Cookie: cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body) });
      if (response.headers.get('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
      return { status: response.status, location: response.headers.get('location'), html: await response.text() };
    },
    async state(edit) {
      const id = decodeURIComponent(cookie.split('=')[1]).slice(2).split('.')[0];
      const stored = await new Promise((resolve, reject) => demoStore.get(id, (err, s) => err ? reject(err) : resolve(s)));
      if (edit) { edit(stored.demo); await new Promise((resolve, reject) => demoStore.set(id, stored, err => err ? reject(err) : resolve())); }
      return stored.demo;
    }
  };
}

const savedMerchant = () => ({
  id: 'foursquare-legacy-1', merchantId: 'foursquare-legacy-1', externalPlaceId: 'legacy-1', providerPlaceId: 'legacy-1',
  merchantName: 'Saved Noodle House', name: 'Saved Noodle House', itemName: null, price: null,
  category: 'foursquare.place', categoryLabel: 'Noodle Restaurant', categoryNames: ['Noodle Restaurant'],
  website: null, address: '1 Example Road, Singapore', dietary: [], cuisineTags: ['noodles'], priceLevel: null,
  distanceMinutes: 2, distanceMetres: 160, distanceLabel: '160 m away',
  coordinates: { latitude: 1.3005, longitude: 103.8556 }, source: 'FOURSQUARE',
  participationMode: 'DEMO_SIMULATED', rating: null, available: true, parentVenueName: null
});

test('LEGACY: a session saved with Foursquare discovery still shows its accepted merchant on Scan', async () => {
  global.fetch = async url => { if (String(url).startsWith('http://127.0.0.1')) return realFetch(url); throw new Error('no provider call expected: ' + url); };
  const v = visitor();
  await v.request('/home');
  await v.state(demo => {
    demo.nearbyMerchants = [savedMerchant()];
    demo.nearbySource = 'foursquare';
    demo.discoveryLocation = { latitude: 1.3, longitude: 103.8556 };
    demo.selectedMerchantId = 'foursquare-legacy-1';
    demo.recommendationAccepted = true;
  });
  global.fetch = realFetch;
  const scan = await v.request('/scan');
  assert.equal(scan.status, 200);
  assert.match(scan.html, /Saved Noodle House/);
});

test('LEGACY: a saved foursquare- merchant ID still resolves as the selected Smart Match merchant', async () => {
  const v = visitor();
  await v.request('/home');
  await v.state(demo => {
    demo.nearbyMerchants = [savedMerchant()];
    demo.nearbySource = 'foursquare';
    demo.selectedMerchantId = 'foursquare-legacy-1';
    demo.hasSetPreferences = true;
  });
  // A live merchant's distance needs the browser origin, so Home shows the loader and the result
  // request (origin in the POST body) renders the saved selection.
  const home = await v.request('/home');
  assert.equal(home.status, 200);
  const result = await v.request('/smart-match/result', { latitude: 1.4428, longitude: 103.7854 });
  assert.match(result.html, /Saved Noodle House/);
});

test('HEALTH: /health makes no external request and exposes no configuration', async () => {
  process.env.GOOGLE_PLACES_API_KEY = 'secret-google-key';
  process.env.GROQ_API_KEY = 'secret-groq-key';
  process.env.FOURSQUARE_API_KEY = 'secret-stale-foursquare-key';
  process.env.OPENAI_API_KEY = 'secret-stale-openai-key';
  const external = [];
  global.fetch = async (url, init) => {
    if (String(url).startsWith('http://127.0.0.1')) return realFetch(url, init);
    external.push(String(url)); throw new Error('unexpected external request');
  };
  const response = await realFetch(base + '/health');
  const text = await response.text();
  assert.equal(response.status, 200);
  const body = JSON.parse(text);
  assert.equal(body.status, 'ok');
  assert.deepEqual(Object.keys(body).sort(), ['status', 'ts']);
  assert.ok(!/secret|configured|missing|key|foursquare|openai|google|groq/i.test(text), 'no credential or provider details: ' + text);
  assert.deepEqual(external, []);
});

test('NO PROVIDER: stale FOURSQUARE and OPENAI settings cause no Foursquare or OpenAI request', async () => {
  process.env.FOURSQUARE_API_KEY = 'stale'; process.env.OPENAI_API_KEY = 'stale'; process.env.PLACES_PROVIDER = 'foursquare';
  const hosts = [];
  global.fetch = async (url, init) => {
    if (String(url).startsWith('http://127.0.0.1')) return realFetch(url, init);
    hosts.push(new URL(String(url)).hostname); return { ok: false, status: 500 };
  };
  const v = visitor();
  await v.request('/home');
  await v.request('/smart-match/location', { latitude: 1.3, longitude: 103.85 });
  await v.request('/smart-match/result');
  assert.deepEqual(hosts, [], 'with no Google or Groq key, nothing external is contacted');
});

function visitor() { return withBrowserOrigin(rawVisitor()); }
