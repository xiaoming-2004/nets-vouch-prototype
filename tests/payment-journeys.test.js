'use strict';
// Unified payment journeys: Smart Match "Choose this" and the Scan tab's fixed sample merchant both lead
// to the same generic demo QR, payment review, receipt, Vouch and sharing screens, and the friend's
// reward is only ever the amount recorded on the Vouch from a verified offer.
//
// Two SEPARATE app instances (as on Vercel) share one session store: the @upstash/redis module is
// replaced in the require cache by an in-process fake, so each instance has its own process-local
// discovered-merchant registry and campaigns while sessions are shared. Google is mocked; no network,
// no real Redis, no .env provider keys.
const test = require('node:test');
const assert = require('node:assert/strict');

// ---------------------------------------------------------------------------
// One fake Upstash data set shared by every client the instances build.
// ---------------------------------------------------------------------------
const shared = new Map();
// Test controls: hold one request inside its rewards read, or make session saves fail.
const fault = { gate: null, failSessionSave: false, failSessionRead: false };
function entry(key) {
  const e = shared.get(key);
  if (e && e.expiresAt && Date.now() > e.expiresAt) { shared.delete(key); return null; }
  return e || null;
}
class FakeUpstash {
  async get(key) { if (fault.failSessionRead && key.startsWith('sess:')) throw new Error('store down'); const e = entry(key); return e ? e.value : null; }
  async setex(key, seconds, value) { if (fault.failSessionSave && key.startsWith('sess:')) throw new Error('store down'); shared.set(key, { value: value, expiresAt: Date.now() + seconds * 1000 }); return 'OK'; }
  async set(key, value, options) {
    const o = options || {};
    if (o.nx && entry(key)) return null;
    if (o.xx && !entry(key)) return null;
    shared.set(key, { value: value, expiresAt: o.ex ? Date.now() + o.ex * 1000 : o.px ? Date.now() + o.px : 0 });
    return 'OK';
  }
  async del() { let n = 0; Array.from(arguments).forEach(function(k) { if (shared.delete(k)) n += 1; }); return n; }
  async expire(key, seconds) { const e = entry(key); if (e) e.expiresAt = Date.now() + seconds * 1000; return e ? 1 : 0; }
  async hsetnx(key, field, value) {
    const e = entry(key) || { value: {}, expiresAt: 0 };
    if (Object.prototype.hasOwnProperty.call(e.value, field)) return 0;
    e.value[field] = value; shared.set(key, e); return 1;
  }
  async hgetall(key) { if (fault.gate) { const gate = fault.gate; fault.gate = null; gate.reached(); await gate.release; } const e = entry(key); return e ? Object.assign({}, e.value) : null; }
  async hdel(key) { const e = entry(key); const fields = Array.from(arguments).slice(1); if (e) fields.forEach(function(f) { delete e.value[f]; }); return fields.length; }
  async mget() { return Array.from(arguments).map(function() { return null; }); }
}

const upstashPath = require.resolve('@upstash/redis');
const appPath = require.resolve('../app');
const originalUpstash = require.cache[upstashPath];
require.cache[upstashPath] = { id: upstashPath, filename: upstashPath, loaded: true, exports: { Redis: FakeUpstash } };

const keys = ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'GOOGLE_PLACES_API_KEY', 'GROQ_API_KEY', 'FOURSQUARE_API_KEY',
  'OPENAI_API_KEY', 'TAVILY_API_KEY', 'GOOGLE_PLACE_PHOTOS_ENABLED', 'GOOGLE_MAPS_BROWSER_KEY', 'PLACES_PROVIDER'];
const savedEnv = Object.fromEntries(keys.map(function(k) { return [k, process.env[k]]; }));
process.env.UPSTASH_REDIS_REST_URL = 'https://fake-upstash.invalid';
process.env.UPSTASH_REDIS_REST_TOKEN = 'fake-token';

const originalApp = require.cache[appPath];
delete require.cache[appPath];
const instanceA = require('../app');
delete require.cache[appPath];
const instanceB = require('../app');
if (originalApp) require.cache[appPath] = originalApp; else delete require.cache[appPath];
['GOOGLE_PLACES_API_KEY', 'GROQ_API_KEY', 'FOURSQUARE_API_KEY', 'OPENAI_API_KEY', 'TAVILY_API_KEY',
  'GOOGLE_PLACE_PHOTOS_ENABLED', 'GOOGLE_MAPS_BROWSER_KEY', 'PLACES_PROVIDER'].forEach(function(k) { delete process.env[k]; });

const realFetch = global.fetch;
const servers = {};
const bases = {};

test.before(async function() {
  for (const [name, mod] of [['A', instanceA], ['B', instanceB]]) {
    servers[name] = await new Promise(function(resolve) { const s = mod.app.listen(0, '127.0.0.1', function() { resolve(s); }); });
    bases[name] = 'http://127.0.0.1:' + servers[name].address().port;
  }
});
test.after(function() {
  Object.values(servers).forEach(function(s) { s.close(); });
  if (originalUpstash) require.cache[upstashPath] = originalUpstash; else delete require.cache[upstashPath];
  keys.forEach(function(k) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; });
});
test.beforeEach(function() {
  process.env.GOOGLE_PLACES_API_KEY = 'k';
  shared.clear();
  fault.gate = null; fault.failSessionSave = false; fault.failSessionRead = false;
  instanceA.resetMerchantCampaigns(); instanceB.resetMerchantCampaigns();
  instanceA.simulateServerRestartForTest(); instanceB.simulateServerRestartForTest();
  global.fetch = realFetch;
});
test.afterEach(function() { global.fetch = realFetch; delete process.env.GOOGLE_PLACES_API_KEY; });

// ---------------------------------------------------------------------------
// Google mock (distance-ranked circle search) and fixtures.
// ---------------------------------------------------------------------------
const METRES_PER_DEGREE = 6371000 * Math.PI / 180;
const ORIGIN = { latitude: 1.4428123, longitude: 103.7854321, accuracy: 20 };
const LONG_CN = '老字号博多豚骨拉面专门店（兀兰第一百二十三座分店）';
const LONG_EN = 'The Extraordinarily Long-Named Traditional Hakata Tonkotsu Ramen & Gyoza Kitchen (Woodlands Civic)';

function place(id, name, metresNorth, extra) {
  return Object.assign({
    id: id, displayName: { text: name }, primaryType: 'restaurant',
    types: ['restaurant', 'food', 'point_of_interest', 'establishment'],
    formattedAddress: 'Blk ' + id + ' Woodlands Avenue 12, #01-23, Singapore 730001',
    location: { latitude: ORIGIN.latitude + metresNorth / METRES_PER_DEGREE, longitude: ORIGIN.longitude },
    businessStatus: 'OPERATIONAL'
  }, extra || {});
}
function metres(p) {
  const rad = Math.PI / 180;
  const dLat = (p.location.latitude - ORIGIN.latitude) * rad;
  const h = Math.sin(dLat / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}
function installGoogle(places, options) {
  const opts = options || {};
  const calls = { nearby: 0, text: 0, other: [] };
  global.fetch = async function(url, init) {
    const target = String(url);
    if (target.startsWith('http://127.0.0.1')) return realFetch(url, init);
    if (target.indexOf('places.googleapis.com/v1/places:search') !== -1) {
      const body = JSON.parse(init.body);
      const nearby = target.endsWith('searchNearby');
      calls[nearby ? 'nearby' : 'text'] += 1;
      if (opts.fail) return { ok: false, status: 503, json: async function() { return {}; } };
      const radius = nearby ? body.locationRestriction.circle.radius : Infinity;
      const found = places.filter(function(p) { return metres(p) <= radius; }).sort(function(a, b) { return metres(a) - metres(b); });
      return { ok: true, status: 200, json: async function() { return { places: found.slice(0, 20) }; } };
    }
    if (target.indexOf('places.googleapis.com/v1/places/') !== -1) return { ok: true, status: 200, json: async function() { return { photos: [] }; } };
    calls.other.push(target);
    return { ok: false, status: 404, json: async function() { return {}; } };
  };
  return calls;
}

// ---------------------------------------------------------------------------
// A browser: one cookie jar, requests to either instance.
// ---------------------------------------------------------------------------
function browser() {
  let cookie = '';
  let lastSetCookie = '';
  async function request(instance, path, body) {
    const response = await realFetch(bases[instance] + path, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'manual',
      headers: Object.assign({ Cookie: cookie }, body === undefined ? {} : { 'Content-Type': 'application/json' }),
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const header = response.headers.get('set-cookie');
    if (header) lastSetCookie = header;
    if (header) cookie = header.split(';')[0];
    return { status: response.status, location: response.headers.get('location'), html: await response.text() };
  }
  function sessionKey() { return 'sess:' + decodeURIComponent(cookie.split('=')[1]).slice(2).split('.')[0]; }
  function session() { const raw = (entry(sessionKey()) || {}).value; return typeof raw === 'string' ? JSON.parse(raw) : raw; }
  return {
    request: request,
    setCookie() { return lastSetCookie; },
    // How long the shared session store will still keep this session.
    storeTtl() { return shared.get(sessionKey()).expiresAt - Date.now(); },
    async demo() { return session().demo; },
    async edit(change) { const data = session(); change(data.demo); shared.get(sessionKey()).value = JSON.stringify(data); }
  };
}
function cardId(html) { const m = html.match(/data-merchant-id="([^"]+)"/); return m ? m[1] : null; }
function decode(html) { return html.replace(/&#39;/g, "'").replace(/&amp;/g, '&'); }

async function smartMatchOn(instance, places) {
  installGoogle(places);
  const b = browser();
  await b.request(instance, '/home');
  await b.request(instance, '/profile', { dietaryPreference: 'none', budget: '', craving: '', moodCuisine: 'any' });
  const card = await b.request(instance, '/smart-match/result', ORIGIN);
  return { b: b, merchantId: cardId(card.html), card: card };
}

async function payOn(instance, b, merchantId, amount) {
  const scan = await b.request(instance, '/scan');
  assert.match(scan.html, /data-demo-qr/);
  const tap = await b.request(instance, '/scan', { merchantId: merchantId });
  assert.match(tap.location, /^\/scan\/payment/);
  assert.equal((await b.demo()).transactions.length, 0, 'tapping the QR never confirms a payment');
  const review = await b.request(instance, '/scan/payment');
  assert.equal(review.status, 200);
  const journey = (await b.demo()).currentScanPayment;
  const first = await b.request(instance, '/scan/payment', { journeyId: journey.id, amount: amount });
  const again = await b.request(instance, '/scan/payment', { journeyId: journey.id, amount: amount });
  assert.match(first.location, /^\/payment-success\/tx-/);
  assert.equal(again.location, first.location, 'a repeated submission returns the same receipt');
  const demo = await b.demo();
  assert.equal(demo.transactions.length, 1, 'one payment, however often it is submitted');
  return { review: review, receiptPath: first.location, tx: demo.transactions[0] };
}

// ---------------------------------------------------------------------------
// A. Smart Match -> newly discovered merchant -> another instance pays it.
// ---------------------------------------------------------------------------
test('A: Smart Match pick survives a handoff to another instance; with no verified offer there, nothing is promised', async function() {
  const { b, merchantId } = await smartMatchOn('A', [place('cn', LONG_CN, 120), place('far', 'Far Place', 600)]);
  assert.equal(merchantId, 'google-cn');
  assert.equal((await b.request('A', '/recommendation/accept', { merchantId: merchantId })).location, '/scan');
  // Instance B has no offer data for this place: the card says so plainly - not "ended" - and still lets
  // the visitor continue.
  const card = decode((await b.request('B', '/smart-match/result', ORIGIN)).html);
  assert.match(card, /No reward offer available right now/);
  assert.match(card, /href="\/scan">Scan when you arrive/);
  assert.ok(!/has ended|isn't offering/.test(card), 'missing data is not an ended or paused offer');
  // The Smart Match pool is replaced after Choose this, and instance B never discovered the place.
  await b.edit(function(demo) { demo.nearbyMerchants = []; });
  const scan = decode((await b.request('B', '/scan')).html);
  assert.match(scan, new RegExp('You\'re paying at</small><strong>' + LONG_CN));
  assert.ok(!/Vouch Demo Café|QR not recognised/.test(scan), 'the exact selected merchant, no substitute');
  assert.match(scan, /Scan another merchant/);
  const paid = await payOn('B', b, merchantId, '12.50');
  assert.match(paid.review.html, new RegExp(LONG_CN));
  assert.ok(!/data-reward-eligibility/.test(paid.review.html), 'B cannot verify reward terms, so none are promised');
  assert.match(paid.review.html, /No reward offer available right now\./);
  assert.equal(paid.tx.merchantName, LONG_CN);
  assert.equal(paid.tx.source, 'SMART_MATCH');
  assert.equal(paid.tx.promisedReward, 0);
  const receipt = await b.request('B', paid.receiptPath);
  assert.match(receipt.html, new RegExp(LONG_CN));
  assert.match(receipt.html, /Vouch this spot/);
  assert.match(receipt.html, /Not now/);
  assert.ok(!/Vouch Credit[^<]*earned/.test(receipt.html), 'no credit shown as earned');
  // The recommendation can still be created and shared - with no credit promised anywhere.
  const created = await b.request('B', '/vouch/' + paid.tx.id, { action: 'create', tag: 'worth-it' });
  const share = decode((await b.request('B', created.location)).html);
  assert.match(share, /No reward offer available right now/);
  assert.match(share, /WhatsApp/); assert.match(share, /Telegram/); assert.match(share, /Copy link/);
  assert.ok(!/\$\d/.test(share), 'no amount anywhere on the share page');
  assert.ok(!/isn't offering|has ended|resumes/.test(share), 'not presented as a pause');
  assert.match(share, new RegExp('data-share-text="I Vouched for ' + LONG_CN.replace(/[()]/g, '\\$&') + ' on Vouch\\."'));
  const vouch = (await b.demo()).paymentVerifiedVouches[0];
  assert.equal(vouch.rewardAmount, 0, 'no invented fallback amount');
  assert.equal(vouch.link.merchant && vouch.link.merchant.id, 'google-cn', 'the shared link carries the merchant identity');
  // The friend sees the same: no offer, nothing to save - on either instance.
  const friend = browser();
  await friend.request('A', '/home');
  await friend.request('A', '/demo/identity', { userId: 'darren' });
  for (const instance of ['A', 'B']) {
    const page = decode((await friend.request(instance, '/offers/' + vouch.shareToken)).html);
    assert.match(page, /data-offer-state="no-offer"/);
    assert.match(page, /No reward offer available right now/);
    assert.ok(!/\$\d|Save offer|isn't offering|has ended/.test(page));
  }
  assert.match((await b.request('A', '/profile/activity')).html, new RegExp(LONG_CN));
  // Once the payment is done, Scan is back on the sample merchant.
  await b.request('B', '/transactions/' + paid.tx.id + '/done', {});
  assert.match(decode((await b.request('A', '/scan')).html), /<strong>Vouch Demo Café<\/strong>/);
});

test('A: with a verified offer, the Vouch records that amount; receipt, share text and friend page agree, never the balance', async function() {
  const { b, merchantId } = await smartMatchOn('A', [place('en', LONG_EN, 120)]);
  await b.request('A', '/recommendation/accept', { merchantId: merchantId });
  const campaign = instanceA.getMerchantCampaigns().find(function(c) { return c.merchantId === merchantId; });
  assert.ok(campaign, 'discovery enrolled the place here');
  // A balance the customer already holds there must never leak into the friend's reward.
  await b.edit(function(demo) { demo.vouchCredits[merchantId] = 3.30; });
  const paid = await payOn('A', b, merchantId, String(Math.max(campaign.minimumEligibleSpend, 10).toFixed(2)));
  assert.match(paid.review.html, /data-reward-eligibility/);
  assert.equal(paid.tx.source, 'SMART_MATCH');
  assert.equal(paid.tx.promisedReward, campaign.rewardAmount);
  assert.equal(campaign.metrics.smartMatchPayments, 1);
  const amount = '$' + campaign.rewardAmount.toFixed(2);
  assert.match((await b.request('A', paid.receiptPath)).html, new RegExp('\\+\\' + amount));
  await b.request('A', '/vouch/' + paid.tx.id, { action: 'create' });
  const vouch = (await b.demo()).paymentVerifiedVouches[0];
  assert.equal(vouch.rewardAmount, campaign.rewardAmount);
  const share = decode((await b.request('A', '/vouch/' + paid.tx.id + '/success')).html);
  assert.match(share, new RegExp('Your friend can earn</span> <strong>\\' + amount + '</strong>'));
  assert.match(share, new RegExp('can earn \\' + amount + ' credit there with a qualifying NETS payment'));
  const balance = (await b.demo()).vouchCredits[merchantId];
  assert.ok(!share.includes('$' + balance.toFixed(2)) && !share.includes('$3.30'), 'the balance is never the friend reward');
  const friend = browser();
  await friend.request('A', '/home');
  await friend.request('A', '/demo/identity', { userId: 'darren' });
  const page = decode((await friend.request('A', '/offers/' + vouch.shareToken)).html);
  assert.match(page, /data-offer-state="available"/);
  assert.match(page, new RegExp('You can earn \\' + amount + ' credit'));
  // Instance B has no verified offer data: not a pause, not an ended offer, and nothing to save.
  const elsewhere = decode((await friend.request('B', '/offers/' + vouch.shareToken)).html);
  assert.match(elsewhere, /data-offer-state="unavailable"/);
  assert.match(elsewhere, /No reward offer available right now/);
  assert.match(elsewhere, /This isn't a pause by/);
  assert.ok(!/isn't offering|has ended|Save offer/.test(elsewhere));
});

// ---------------------------------------------------------------------------
// C. Direct Scan -> the fixed sample merchant -> the identical downstream journey.
// ---------------------------------------------------------------------------
test('C: direct Scan shows Vouch Demo Café and its QR at once, with no location or provider calls, and pays as Direct Scan', async function() {
  const calls = installGoogle([place('rp', 'RP Canteen', 50)]);
  const b = browser();
  await b.request('A', '/home');
  const before = calls.nearby + calls.text + calls.other.length;
  const page = decode((await b.request('A', '/scan')).html);
  assert.match(page, /<strong>Vouch Demo Café<\/strong><em>Demo merchant · Simulated payment<\/em>/);
  assert.match(page, /data-demo-qr/);
  assert.ok(!/data-find-nearby|data-scan-nearby|Use demo location|m away|km away|Directions|Scan another merchant/.test(page));
  assert.equal((await b.request('A', '/scan/nearby', ORIGIN)).status, 404, 'the nearby picker is gone');
  const paid = await payOn('A', b, 'vouch-demo-cafe', '6.00');
  assert.equal(calls.nearby + calls.text + calls.other.length, before, 'no Google call anywhere in the Scan journey');
  // The fixed demo offer, under the ordinary campaign rules.
  assert.match(paid.review.html, /Earn \$0\.80 Vouch Demo Café Vouch Credit\. Once daily · Spend \$5\.00\+/);
  assert.equal(paid.tx.merchantName, 'Vouch Demo Café');
  assert.equal(paid.tx.source, 'DIRECT_SCAN');
  assert.equal(paid.tx.promisedReward, 0.8);
  const campaignA = instanceA.getMerchantCampaigns().find(function(c) { return c.merchantId === 'vouch-demo-cafe'; });
  assert.equal(campaignA.metrics.directScanPayments, 1);
  assert.equal(campaignA.redemptionsToday, 1);
  const receipt = decode((await b.request('A', paid.receiptPath)).html);
  assert.match(receipt, /\+\$0\.80/);
  assert.match(receipt, /usable only at Vouch Demo Café/);
  assert.match(receipt, /Vouch this spot/);
  assert.equal((await b.demo()).vouchCredits['vouch-demo-cafe'], 0.8, 'merchant-only credit');
  // Vouch and share: the recorded $0.80, and no directions for a placeless sample.
  await b.request('A', '/vouch/' + paid.tx.id, { action: 'create', tag: 'tasty' });
  const vouch = (await b.demo()).paymentVerifiedVouches[0];
  assert.equal(vouch.rewardAmount, 0.8);
  assert.equal(vouch.link.directionsUrl, null);
  const share = decode((await b.request('A', '/vouch/' + paid.tx.id + '/success')).html);
  assert.match(share, /Your friend can earn<\/span> <strong>\$0\.80</);
  assert.match(share, /Copy link/);
  // Once daily: a second payment today earns nothing more.
  await b.request('A', '/transactions/' + paid.tx.id + '/done', {});
  await b.request('A', '/scan', { merchantId: 'vouch-demo-cafe' });
  const second = (await b.demo()).currentScanPayment;
  assert.notEqual(second.id, paid.tx.journeyId);
  await b.request('A', '/scan/payment', { journeyId: second.id, amount: '6.00' });
  assert.equal((await b.demo()).transactions.length, 2);
  assert.equal((await b.demo()).transactions[0].promisedReward, 0);
  // The sample's identity and terms are shipped, so another instance shows the same offer - with its
  // own counters, untouched by this visit.
  const friend = browser();
  await friend.request('B', '/home');
  await friend.request('B', '/demo/identity', { userId: 'darren' });
  const offer = decode((await friend.request('B', '/offers/' + vouch.shareToken)).html);
  assert.match(offer, /data-offer-state="available"/);
  assert.match(offer, /You can earn \$0\.80 credit/);
  assert.ok(!/Directions/.test(offer), 'no directions to a fictional place');
  const campaignB = instanceB.getMerchantCampaigns().find(function(c) { return c.merchantId === 'vouch-demo-cafe'; });
  assert.equal(campaignB.rewardAmount, 0.8);
  assert.equal(campaignB.redemptionsToday, 0);
});

test('C: the sample also pays across instances: QR tapped on one, payment confirmed on the other', async function() {
  const b = browser();
  await b.request('A', '/home');
  assert.match((await b.request('A', '/scan', { merchantId: 'vouch-demo-cafe' })).location, /^\/scan\/payment/);
  assert.match((await b.request('A', '/scan', { merchantId: 'vouch-demo-cafe' })).location, /^\/scan\/payment/, 'repeat tap, same review');
  const journey = (await b.demo()).currentScanPayment;
  const first = await b.request('B', '/scan/payment', { journeyId: journey.id, amount: '5.00' });
  const again = await b.request('A', '/scan/payment', { journeyId: journey.id, amount: '5.00' });
  assert.equal(again.location, first.location);
  const demo = await b.demo();
  assert.equal(demo.transactions.length, 1);
  assert.equal(demo.transactions[0].merchantName, 'Vouch Demo Café');
  assert.equal(demo.transactions[0].source, 'DIRECT_SCAN');
});

// ---------------------------------------------------------------------------
// Switching, expiry, back navigation
// ---------------------------------------------------------------------------
test('Scan another merchant returns to the sample merchant and never pays the previous one', async function() {
  const { b, merchantId } = await smartMatchOn('A', [place('x', 'Xavier Noodles', 120)]);
  await b.request('A', '/recommendation/accept', { merchantId: merchantId });
  assert.match((await b.request('B', '/scan')).html, /Xavier Noodles/);
  assert.match((await b.request('A', '/scan', { merchantId: merchantId })).location, /^\/scan\/payment/);
  const journey = (await b.demo()).currentScanPayment;
  assert.equal((await b.request('A', '/scan/cancel', { journeyId: journey.id })).location, '/scan');
  assert.equal((await b.demo()).paymentSelection, null);
  assert.equal((await b.demo()).recommendationAccepted, false, 'Home offers Choose this again');
  const sample = decode((await b.request('B', '/scan')).html);
  assert.match(sample, /<strong>Vouch Demo Café<\/strong>/);
  assert.ok(!/Xavier Noodles/.test(sample));
  const paid = await payOn('B', b, 'vouch-demo-cafe', '7.00');
  assert.equal(paid.tx.merchantName, 'Vouch Demo Café');
  assert.equal(paid.tx.source, 'DIRECT_SCAN', 'not the earlier Smart Match');
  // Back navigation after paying lands on the receipt, never a second payment.
  assert.equal((await b.request('A', '/scan/payment')).location, paid.receiptPath);
  assert.equal((await b.request('A', '/scan')).location, paid.receiptPath);
});

test('an expired selection is said plainly, and only the labelled sample merchant is offered instead', async function() {
  const b = browser();
  await b.request('A', '/home');
  await b.edit(function(demo) {
    demo.paymentSelection = { merchant: { id: 'google-gone', merchantName: 'Gone Cafe', address: '1 Old Road' },
      source: 'smart-match', selectedAt: Date.now() - 31 * 60 * 1000 };
  });
  assert.equal((await b.request('A', '/scan', { merchantId: 'google-gone' })).location, '/scan?error=expired');
  const page = decode((await b.request('A', '/scan?error=expired')).html);
  assert.match(page, /Your merchant selection expired\. Choose again from Home, or pay the demo merchant below\./);
  assert.match(page, /Demo merchant · Simulated payment/);
  assert.ok(!/Gone Cafe/.test(page));
  assert.equal((await b.demo()).currentScanPayment, null);
});

// ---------------------------------------------------------------------------
// Shared Vouch: a friend's saved offer selects its merchant, on any instance.
// ---------------------------------------------------------------------------
test('Shared Vouch: the friend pays the shared merchant on another instance and the payment is attributed to the Vouch', async function() {
  const { b: jia, merchantId } = await smartMatchOn('A', [place('sv', 'Shared Vouch Kitchen', 120)]);
  await jia.request('A', '/recommendation/accept', { merchantId: merchantId });
  const campaign = instanceA.getMerchantCampaigns().find(function(c) { return c.merchantId === merchantId; });
  const paid = await payOn('A', jia, merchantId, String(Math.max(campaign.minimumEligibleSpend, 10).toFixed(2)));
  await jia.request('A', '/vouch/' + paid.tx.id, { action: 'create' });
  const token = (await jia.demo()).paymentVerifiedVouches[0].shareToken;
  const friend = browser();
  await friend.request('A', '/home');
  await friend.request('A', '/demo/identity', { userId: 'darren' });
  await friend.request('A', '/offers/' + token + '/claim', {});
  assert.equal((await friend.demo()).activeVouchClaim.status, 'CLAIMED');
  // Instance B never saw the place: the claim's own snapshot says who is paid.
  const scan = await friend.request('B', '/scan');
  assert.match(scan.html, /Shared Vouch Kitchen/);
  assert.ok(!/Scan another merchant/.test(scan.html));
  const friendPaid = await payOn('B', friend, merchantId, '20.00');
  assert.equal(friendPaid.tx.merchantName, 'Shared Vouch Kitchen');
  assert.equal(friendPaid.tx.source, 'SHARED_VOUCH');
});

// ---------------------------------------------------------------------------
// Saved offers last one calendar month.
// ---------------------------------------------------------------------------
const DAY = 24 * 60 * 60 * 1000;
function sg(text) { return Date.parse(text + '+08:00'); }

test('one calendar month on the Singapore calendar, clamped at month ends', function() {
  const after = instanceA.oneCalendarMonthAfter;
  [['2027-01-31T12:00:00', '2027-02-28T12:00:00'], ['2028-01-31T12:00:00', '2028-02-29T12:00:00'],
    ['2027-03-31T09:30:00', '2027-04-30T09:30:00'], ['2026-12-31T23:59:00', '2027-01-31T23:59:00'],
    ['2027-02-28T00:00:00', '2027-03-28T00:00:00'], ['2027-02-01T03:00:00', '2027-03-01T03:00:00']
  ].forEach(function(pair) { assert.equal(after(sg(pair[0])), sg(pair[1]), pair[0]); });
});

async function sampleOffer() {
  const jia = browser();
  await jia.request('A', '/home');
  const paid = await payOn('A', jia, 'vouch-demo-cafe', '6.00');
  await jia.request('A', '/vouch/' + paid.tx.id, { action: 'create' });
  return (await jia.demo()).paymentVerifiedVouches[0].shareToken;
}
async function darrenOn(instance) {
  const b = browser();
  await b.request(instance, '/home');
  await b.request(instance, '/demo/identity', { userId: 'darren' });
  return b;
}
async function atTime(time, work) {
  const realNow = Date.now;
  const offset = time - realNow();
  Date.now = function() { return realNow() + offset; };
  try { return await work(); } finally { Date.now = realNow; }
}
async function friendPays(b, instance) {
  assert.match((await b.request(instance, '/scan', { merchantId: 'vouch-demo-cafe' })).location, /^\/scan\/payment/);
  const journey = (await b.demo()).currentScanPayment;
  await b.request(instance, '/scan/payment', { journeyId: journey.id, amount: '6.00' });
  return (await b.demo()).transactions[0];
}

test('a saved offer survives past 24 hours and the share link, on another instance, and still pays once', async function() {
  const token = await sampleOffer();
  const friend = await darrenOn('A');
  assert.ok(friend.storeTtl() <= DAY, 'a session without an offer keeps the ordinary day');
  await friend.request('A', '/offers/' + token + '/claim', {});
  const claim = (await friend.demo()).activeVouchClaim;
  assert.ok(Math.abs(claim.expiresAt - instanceA.oneCalendarMonthAfter(Date.parse(claim.claimedAt))) < 2000);
  assert.ok(friend.storeTtl() > claim.expiresAt - Date.now(), 'the session store outlives the offer');
  assert.match(friend.setCookie(), /Expires=/, 'so does the browser cookie');
  await atTime(Date.now() + 25 * DAY, async function() {
    // The 7-day share link has gone; the saved offer has not.
    const page = decode((await friend.request('B', '/offers/' + token)).html);
    assert.match(page, /data-offer-state="saved"/);
    assert.match(page, /Saved · Valid until \d{1,2} \w+ \d{4}/);
    // Long after the saved offer stopped pre-selecting its merchant, Scan is the sample again...
    assert.match((await friend.request('B', '/scan')).html, /value="vouch-demo-cafe"/);
    // ...and paying there earns the Shared Vouch reward, once.
    const tx = await friendPays(friend, 'B');
    assert.equal(tx.source, 'SHARED_VOUCH');
    assert.equal(tx.promisedReward, 0.8);
    assert.equal((await friend.demo()).activeVouchClaim.status, 'REDEEMED');
    assert.match((await friend.request('B', '/profile/rewards')).html, /Vouch Demo Café/);
  });
});

test('payment just before the expiry earns; at and after it does not', async function() {
  for (const [delta, source] of [[-5000, 'SHARED_VOUCH'], [0, 'DIRECT_SCAN'], [DAY, 'DIRECT_SCAN']]) {
    const token = await sampleOffer();
    const friend = await darrenOn('A');
    await friend.request('A', '/offers/' + token + '/claim', {});
    const expiresAt = Date.now() + 40 * 60 * 1000;
    await friend.edit(function(demo) { demo.activeVouchClaim.expiresAt = expiresAt; });
    const realNow = Date.now;
    // Frozen (not just offset) so "at expiry" is exact.
    Date.now = function() { return expiresAt + delta; };
    try { assert.equal((await friendPays(friend, 'B')).source, source, 'offset ' + delta); }
    finally { Date.now = realNow; }
    instanceA.resetMerchantCampaigns(); instanceB.resetMerchantCampaigns();
    shared.clear();
  }
});

test('reopening, saving again, or saving another offer in between never extends an active offer', async function() {
  const first = await sampleOffer();
  const second = await sampleOffer();
  const friend = await darrenOn('A');
  await friend.request('A', '/offers/' + first + '/claim', {});
  const expiry = (await friend.demo()).activeVouchClaim.expiresAt;
  await atTime(Date.now() + 3 * DAY, async function() {
    await friend.request('A', '/offers/' + first);
    await friend.request('A', '/offers/' + first + '/claim', {});
    assert.equal((await friend.demo()).activeVouchClaim.expiresAt, expiry);
    await friend.request('A', '/offers/' + second + '/claim', {});
    assert.notEqual((await friend.demo()).activeVouchClaim.expiresAt, expiry);
    await friend.request('A', '/offers/' + first + '/claim', {});
    assert.equal((await friend.demo()).activeVouchClaim.expiresAt, expiry, 'not restarted by switching back');
  });
});

test('an offer saved under the old short window is moved to a month from when it was saved', async function() {
  const token = await sampleOffer();
  const friend = await darrenOn('A');
  await friend.request('A', '/offers/' + token + '/claim', {});
  const claimedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  await friend.edit(function(demo) {
    const claim = demo.activeVouchClaim;
    delete claim.expiryRule; delete claim.link;
    claim.claimedAt = claimedAt; claim.status = 'EXPIRED'; claim.expiresAt = Date.parse(claimedAt) + 20 * 60 * 1000;
  });
  assert.match(decode((await friend.request('B', '/offers/' + token)).html), /data-offer-state="saved"/);
  const claim = (await friend.demo()).activeVouchClaim;
  assert.equal(claim.status, 'CLAIMED');
  assert.equal(claim.expiresAt, instanceA.oneCalendarMonthAfter(Date.parse(claimedAt)));
});

// ---------------------------------------------------------------------------
// Cross-instance races, leftover journeys and recovery.
// ---------------------------------------------------------------------------
const CAFE = 'vouch-demo-cafe';
const delay = function(ms) { return new Promise(function(resolve) { setTimeout(resolve, ms); }); };

// Starts a harmless request on one instance that has read the session and will save it afterwards.
async function slowRequest(instance, b) {
  await b.edit(function(demo) { demo.senderRewardsCheckedAt = 0; });
  let reached; let open;
  const atGate = new Promise(function(resolve) { reached = resolve; });
  fault.gate = { reached: reached, release: new Promise(function(resolve) { open = resolve; }) };
  const done = b.request(instance, '/health');
  await atGate;
  return async function(during) {
    const pending = during();
    await delay(150);
    open();
    await done;
    return pending;
  };
}
async function review(instance, b, merchantId) {
  await b.request(instance, '/scan', { merchantId: merchantId });
  return (await b.demo()).currentScanPayment;
}

test('race: an older request on another instance cannot erase the Home selection', async function() {
  const { b, merchantId } = await smartMatchOn('A', [place('one', 'First Kitchen', 100)]);
  const finish = await slowRequest('B', b);
  await finish(function() { return b.request('A', '/recommendation/accept', { merchantId: merchantId }); });
  assert.equal((await b.demo()).paymentSelection.merchant.id, merchantId);
  assert.match((await b.request('B', '/scan')).html, /First Kitchen/);
});

test('race: an older request cannot erase the payment review, so Pay now completes', async function() {
  const b = browser();
  await b.request('A', '/scan');
  const finish = await slowRequest('B', b);
  const journey = await finish(function() { return review('A', b, CAFE); });
  assert.ok(journey);
  const paid = await b.request('B', '/scan/payment', { journeyId: journey.id, amount: '6.00' });
  assert.match(paid.location, /^\/payment-success\/tx-/);
});

test('simultaneous Pay taps on two instances record one payment and open one receipt', async function() {
  const b = browser();
  await b.request('A', '/scan');
  const journey = await review('A', b, CAFE);
  const form = { journeyId: journey.id, amount: '6.00' };
  // The first tap is held mid-request on B while two more arrive on A.
  await b.edit(function(demo) { demo.senderRewardsCheckedAt = 0; });
  let reached; let open;
  const atGate = new Promise(function(resolve) { reached = resolve; });
  fault.gate = { reached: reached, release: new Promise(function(resolve) { open = resolve; }) };
  const held = b.request('B', '/scan/payment', form);
  await atGate;
  const others = [b.request('A', '/scan/payment', form), b.request('A', '/scan/payment', form)];
  await delay(150);
  open();
  const results = await Promise.all([held].concat(others));
  assert.match(results[0].location, /^\/payment-success\/tx-/);
  assert.equal(new Set(results.map(function(r) { return r.location; })).size, 1);
  assert.equal((await b.demo()).transactions.length, 1);
  assert.equal((await b.demo()).vouchCredits[CAFE], 0.8);
});

test('after a café payment left without Done, a Home pick is what gets paid; receipt, Activity and credit agree', async function() {
  const { b, merchantId } = await smartMatchOn('A', [place('one', 'First Kitchen', 100)]);
  const cafe = await review('A', b, CAFE);
  await b.request('B', '/scan/payment', { journeyId: cafe.id, amount: '6.00' });
  await b.request('B', '/home');
  await b.request('A', '/recommendation/accept', { merchantId: merchantId });
  const scan = await b.request('B', '/scan');
  assert.equal(scan.status, 200);
  assert.match(scan.html, /First Kitchen/);
  const journey = await review('B', b, merchantId);
  assert.equal(journey.merchantId, merchantId);
  assert.match((await b.request('A', '/scan/payment?m=' + merchantId)).html, /First Kitchen/);
  assert.equal((await b.demo()).currentScanPayment.id, journey.id, 'a reload keeps the same payment attempt');
  const paid = await b.request('A', '/scan/payment', { journeyId: journey.id, amount: '7.00' });
  assert.match((await b.request('B', paid.location)).html, /First Kitchen/);
  assert.match((await b.request('B', '/profile/activity')).html, /First Kitchen/);
  assert.match((await b.request('B', '/profile/rewards')).html, /Vouch Demo Caf/);
  assert.equal((await b.demo()).recommendationAccepted, false, 'Home offers Choose this again after paying');
});

test('choose A, go back, choose B: B is paid and the old A form pays nothing', async function() {
  const { b, merchantId } = await smartMatchOn('A', [place('one', 'First Kitchen', 100), place('two', 'Second Kitchen', 200)]);
  await b.request('A', '/recommendation/accept', { merchantId: merchantId });
  const first = await review('A', b, merchantId);
  await b.request('B', '/recommendation/reject', { merchantId: merchantId, reason: 'not-in-mood' });
  const second = cardId((await b.request('B', '/smart-match/result', ORIGIN)).html);
  assert.notEqual(second, merchantId);
  await b.request('A', '/recommendation/accept', { merchantId: second });
  const journey = await review('B', b, second);
  const stale = await b.request('A', '/scan/payment', { journeyId: first.id, amount: '6.00' });
  assert.equal(stale.location, '/scan/payment?error=stale');
  assert.match((await b.request('A', stale.location)).html, /out of date, so nothing was paid[\s\S]*/);
  const current = (await b.request('A', '/scan/payment')).html;
  assert.ok(decode(current).includes(journey.merchantName) && !current.includes('First Kitchen'));
  assert.equal((await b.demo()).transactions.length, 0);
  await b.request('A', '/scan/payment', { journeyId: journey.id, amount: '6.00' });
  assert.equal((await b.demo()).transactions[0].merchantId, second);
});

test('a rejected amount is kept and explained', async function() {
  const b = browser();
  await b.request('A', '/scan');
  const journey = await review('A', b, CAFE);
  const bad = await b.request('B', '/scan/payment', { journeyId: journey.id, amount: '12.345' });
  assert.equal(bad.location, '/scan/payment?error=amount');
  const page = (await b.request('A', bad.location)).html;
  assert.match(page, /value="12\.345"/);
  assert.match(page, /no more than two decimal places/);
});

test('a failed session save shows recovery, records nothing, and the retry pays once', async function() {
  const b = browser();
  await b.request('A', '/scan');
  const journey = await review('A', b, CAFE);
  fault.failSessionSave = true;
  const failed = await b.request('A', '/scan/payment', { journeyId: journey.id, amount: '6.00' });
  assert.equal(failed.status, 503);
  assert.match(failed.html, /Try again/);
  assert.match(failed.html, /name="amount" value="6\.00"/);
  const tap = await b.request('A', '/scan', { merchantId: CAFE });
  assert.equal(tap.status, 503);
  fault.failSessionSave = false;
  assert.equal((await b.demo()).transactions.length, 0);
  const paid = await b.request('B', '/scan/payment', { journeyId: journey.id, amount: '6.00' });
  assert.match(paid.location, /^\/payment-success\/tx-/);
  assert.equal((await b.demo()).transactions.length, 1);
});

test('an unreadable session store shows recovery and keeps the amount, never the QR or another merchant', async function() {
  const b = browser();
  await b.request('A', '/scan');
  const journey = await review('A', b, CAFE);
  fault.failSessionRead = true;
  const failed = await b.request('B', '/scan/payment', { journeyId: journey.id, amount: '6.00' });
  assert.equal(failed.status, 503);
  assert.match(failed.html, /name="amount" value="6\.00"/);
  assert.equal((await b.request('A', '/scan')).status, 503);
  fault.failSessionRead = false;
  assert.match((await b.request('B', '/scan/payment', { journeyId: journey.id, amount: '6.00' })).location, /^\/payment-success\/tx-/);
});
