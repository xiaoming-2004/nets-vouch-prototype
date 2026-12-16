const test = require('node:test');
const assert = require('node:assert/strict');
const { app, demoStore, getMerchantCampaigns, getSharedVouchStore, setSharedVouchStoreForTest,
  collectSenderRewardsForTest, confirmSenderRewardsForTest } = require('../app');
const { upstashStore, memoryStore, LINK_TTL_MS, REWARD_EVENT_TTL_MS, REFERRAL_RECORD_TTL_MS } = require('../shared-vouch-store');

// Vouch create -> share -> friend opens -> save offer -> payment -> credit.
// Every store here is a local fake or the in-process memory store: no Upstash, no providers.

const isolatedProviderEnv = ['GOOGLE_PLACES_API_KEY', 'PLACES_PROVIDER', 'GROQ_API_KEY', 'OPENAI_API_KEY', 'TAVILY_API_KEY', 'FOURSQUARE_API_KEY'];
const originalProviderEnv = {};
isolatedProviderEnv.forEach(function(key) { originalProviderEnv[key] = process.env[key]; });
let server;
let base;
const defaultStore = getSharedVouchStore();

test.before(async function() {
  server = await new Promise(function(resolve) {
    const instance = app.listen(0, '127.0.0.1', function() { resolve(instance); });
  });
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(function() {
  server.close();
  setSharedVouchStoreForTest(defaultStore);
  isolatedProviderEnv.forEach(function(key) {
    if (originalProviderEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalProviderEnv[key];
  });
});
test.beforeEach(async function() {
  isolatedProviderEnv.forEach(function(key) { delete process.env[key]; });
  setSharedVouchStoreForTest(defaultStore);
  await visitor().request('/reset-demo', {});
  getMerchantCampaigns().forEach(function(c) {
    c.rewardAmount = 0.50; c.minimumEligibleSpend = 5.00; c.senderReferralReward = 0.20;
    c.status = 'ACTIVE'; c.startTime = '00:00'; c.endTime = '23:59';
  });
});

function visitor() {
  let cookie = '';
  const sid = function() { return decodeURIComponent(cookie.split('=')[1]).slice(2).split('.')[0]; };
  return {
    async request(path, body) {
      const response = await fetch(base + path, {
        method: body === undefined ? 'GET' : 'POST', redirect: 'manual',
        headers: { Cookie: cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' }) },
        body: body === undefined ? undefined : new URLSearchParams(body)
      });
      const setCookie = response.headers.get('set-cookie');
      if (setCookie) cookie = setCookie.split(';')[0];
      const html = await response.text();
      assert.ok(response.status < 500, path + ' returned ' + response.status + '\n' + html.slice(0, 400));
      return { status: response.status, location: response.headers.get('location'), html: html };
    },
    async state() {
      return new Promise(function(resolve, reject) {
        demoStore.get(sid(), function(error, data) { if (error) reject(error); else resolve(data.demo); });
      });
    },
    async change(update) {
      const id = sid();
      const stored = await new Promise(function(resolve, reject) {
        demoStore.get(id, function(error, data) { if (error) reject(error); else resolve(data); });
      });
      update(stored.demo);
      await new Promise(function(resolve, reject) {
        demoStore.set(id, stored, function(error) { if (error) reject(error); else resolve(); });
      });
    }
  };
}
function campaign(id) { return getMerchantCampaigns().find(function(c) { return c.merchantId === id; }); }
function credit(state, merchantId) { return state.vouchCredits[merchantId] || 0; }
function money(n) { return Math.round(n * 100) / 100; }

async function pay(v, merchantId, amount, extra) {
  await v.request('/scan');
  const started = await v.request('/scan', { merchantId: merchantId });
  assert.match(started.location || '', /^\/scan\/payment|^\/vouch\//, 'scan started for ' + merchantId);
  const journey = (await v.state()).currentScanPayment;
  const posted = await v.request('/scan/payment', Object.assign({ journeyId: journey.id, amount: amount }, extra || {}));
  assert.match(posted.location, /^\/payment-success\/tx-/);
  return (await v.state()).transactions[0];
}
// Jia pays, Vouches (optionally with a tag) and returns the share page and link.
async function createVouch(merchantId, tag, sender) {
  const jia = sender || visitor();
  const tx = await pay(jia, merchantId, '7.20');
  const body = { action: 'create' };
  if (tag) body.tag = tag;
  assert.equal((await jia.request('/vouch/' + tx.id, body)).location, '/vouch/' + tx.id + '/success');
  const vouch = (await jia.state()).paymentVerifiedVouches[0];
  const share = await jia.request('/vouch/' + tx.id + '/success');
  return { jia: jia, tx: tx, vouch: vouch, path: '/offers/' + vouch.shareToken, share: share };
}
async function darren() {
  const v = visitor();
  await v.request('/demo/identity', { userId: 'darren' });
  return v;
}
// A third demo person for "two friends" checks. Only Jia and Darren exist as personas, so this
// relabels a fresh session's own identity; the server keys every rule off demo.user.id.
async function friend(id, name) {
  const v = visitor();
  await v.request('/home');
  await v.change(function(demo) { demo.user = { id: id, name: name, fullName: name }; });
  return v;
}
function state(html) { const m = html.match(/data-offer-state="([a-z]+)"/); return m ? m[1] : null; }
// A minimal in-memory imitation of the Upstash commands the store uses, shared between "instances".
function fakeRedis() {
  const data = new Map();
  return {
    data: data,
    async set(key, value, opts) {
      if (opts && opts.nx && data.has(key)) return null;
      if (opts && opts.xx && !data.has(key)) return null;
      data.set(key, String(value)); return 'OK';
    },
    async get(key) { return data.has(key) ? data.get(key) : null; },
    async del() { Array.from(arguments).forEach(function(k) { data.delete(k); }); return 1; },
    async hsetnx(key, field, value) {
      if (!data.has(key)) data.set(key, new Map());
      const hash = data.get(key);
      if (hash.has(field)) return 0;
      hash.set(field, value); return 1;
    },
    async hgetall(key) {
      const hash = data.get(key);
      if (!hash) return null;
      const out = {}; hash.forEach(function(v, k) { out[k] = v; }); return out;
    },
    async hdel(key) {
      const hash = data.get(key);
      Array.from(arguments).slice(1).forEach(function(f) { if (hash) hash.delete(f); });
      if (hash && !hash.size) data.delete(key); // Redis removes an emptied hash
      return 1;
    },
    async expire() { return 1; },
    async scan(cursor, opts) {
      const prefix = opts.match.replace('*', '');
      return [0, Array.from(data.keys()).filter(function(k) { return k.startsWith(prefix); })];
    }
  };
}

// ------------------------------------------------------------------------------------------------
// Sender
// ------------------------------------------------------------------------------------------------

test('SENDER: one Vouch per payment; share page states the fixed benefit and one primary Share action', async function() {
  const jia = visitor();
  const tx = await pay(jia, 'green-bowl', '7.20');
  const receipt = await jia.request('/payment-success/' + tx.id);
  assert.match(receipt.html, /Vouch this spot/);
  assert.match(receipt.html, /Not now/);
  assert.match(receipt.html, /type="radio" name="tag"/, 'single-choice tags stay');
  assert.ok(!/<textarea/.test(receipt.html), 'no written review');
  await Promise.all([1, 2, 3].map(function() { return jia.request('/vouch/' + tx.id, { action: 'create', tag: 'tasty' }); }));
  const demo = await jia.state();
  assert.equal(demo.paymentVerifiedVouches.length, 1, 'concurrent taps create one Vouch');
  const vouch = demo.paymentVerifiedVouches[0];
  assert.equal(vouch.rewardAmount, 0.50);
  assert.equal(vouch.linkStored, true);

  const share = (await jia.request('/vouch/' + tx.id + '/success')).html;
  assert.match(share, /Vouch created<\/h1>/);
  assert.match(share, /Tasty/);
  assert.match(share, /After a demo payment/);
  assert.ok(!/Verified NETS visit|Payment-Verified Vouch|when they do|Your friend earns/.test(share), 'old wording gone');
  assert.match(share, /Your friend can earn \$0\.50 credit<\/p>/);
  assert.match(share, /Save this offer and pay here within 20 minutes of saving\./);
  assert.match(share, /You can earn \$0\.20 too<\/p>/);
  assert.match(share, /When your friend makes a qualifying payment\./);
  assert.match(share, /<div class="vx-actions">[\s\S]*data-share-platform="native"[\s\S]*>Done<\/button><\/form>\s*<\/div>/, 'sharing actions and Done grouped');
  assert.match(share, /Simulated rewards · Conditions apply/);
  // Detailed conditions sit in a disclosure, with the actual values.
  assert.match(share, /<details class="vx-how">\s*<summary><span class="vx-how-note">Simulated rewards · Conditions apply<\/span><span class="vx-how-label">How it works<\/span><\/summary>/);
  assert.match(share, /The 20 minutes start when your friend saves it\./);
  assert.match(share, /Spend \$5\.00 or more, with at least \$1 paid by NETS\./);
  assert.match(share, /daily reward limits and budget/);
  assert.match(share, /Each friend can earn from your Vouches at Green Bowl once every 30 days\./);
  assert.match(share, /Credit can only be used at Green Bowl\./);
  assert.match(share, /Your \$0\.20 credit is added only if your friend qualifies\./);
  assert.equal((share.match(/class="button share-primary"[^>]*data-share-platform="native"/g) || []).length, 1, 'one primary action');
  // Every method lives in one container that holds the one URL and one message.
  assert.equal((share.match(/data-share-path="/g) || []).length, 1);
  assert.match(share, new RegExp('data-share-path="/offers/' + vouch.shareToken + '"'));
  for (const platform of ['native', 'whatsapp', 'telegram', 'copy']) {
    assert.match(share, new RegExp('data-share-platform="' + platform + '"'));
  }
  assert.match(share, /data-share-text="I Vouched for Green Bowl on Vouch\. Save the offer and you can earn \$0\.50 credit there with a qualifying NETS payment within 20 minutes of saving\."/);
  assert.equal((share.match(/role="status"/g) || []).length, 1, 'one reserved status region');
  assert.ok(share.indexOf('>Done<') > share.indexOf('data-share-platform="copy"'), 'Done sits beneath the sharing actions');
  // The privacy sentence is only true because neither the page nor the shared text carries the amount.
  assert.ok(!share.includes('7.20'), 'the payment amount stays private');
  assert.match(share, /Your payment amount isn(?:'|&#39;)t shared\./);
});

test('SENDER: the reward is fixed into the Vouch, even after the merchant changes the offer', async function() {
  const created = await createVouch('green-bowl');
  campaign('green-bowl').rewardAmount = 0.90;
  const share = (await created.jia.request('/vouch/' + created.tx.id + '/success')).html;
  assert.match(share, /Your friend can earn \$0\.50 credit/);
  assert.ok(!share.includes('$0.90'));
  const darrenV = await darren();
  assert.match((await darrenV.request(created.path)).html, /You can earn \$0\.50 credit/);
  await darrenV.request(created.path + '/claim', {});
  const paid = await pay(darrenV, 'green-bowl', '6.00');
  assert.equal(paid.source, 'SHARED_VOUCH');
  assert.equal(paid.merchantRewardEarned, 0.50, 'the friend earns the amount fixed into the Vouch');
});

test('SENDER: a paused offer says so honestly on the share page; skipping keeps no Vouch', async function() {
  const jia = visitor();
  const tx = await pay(jia, 'green-bowl', '7.20');
  campaign('green-bowl').status = 'INACTIVE';
  await jia.request('/vouch/' + tx.id, { action: 'create' });
  const share = (await jia.request('/vouch/' + tx.id + '/success')).html;
  assert.match(share, /Green Bowl isn't offering credit right now/);
  assert.match(share, /No one can earn credit from this link until the offer resumes\. Credit already earned there still works\./);
  assert.ok(!/can earn \$/.test(share), 'no amount offered while paused');
  assert.match(share, /data-share-text="I Vouched for Green Bowl on Vouch\."/, 'no reward promised in the shared text');
  const other = visitor();
  const skipped = await pay(other, 'spice-lane', '7.20');
  assert.equal((await other.request('/vouch/' + skipped.id, { action: 'skip' })).location, '/home');
  assert.equal((await other.state()).paymentVerifiedVouches.length, 0);
});

// ------------------------------------------------------------------------------------------------
// Friend: states
// ------------------------------------------------------------------------------------------------

test('FRIEND: available card shows sender, merchant, address, tag, fixed amount, conditions and destination-only Directions', async function() {
  const created = await createVouch('green-bowl', 'hidden-gem');
  const page = (await (await darren()).request(created.path)).html;
  assert.equal(state(page), 'available');
  assert.match(page, /A Vouch from Jia/);
  assert.match(page, /class="vx-address">[^<]+</, 'merchant address shown');
  assert.match(page, /Hidden gem/);
  assert.match(page, /After a demo payment/);
  assert.match(page, /You can earn \$0\.50 credit<\/h1>/);
  assert.match(page, /Save the offer, then make a qualifying payment at Green Bowl within 20 minutes of saving\./);
  assert.match(page, /Jia can earn \$0\.20 credit too if you qualify\./);
  assert.match(page, /Simulated rewards · Conditions apply/);
  assert.match(page, /The 20 minutes start when you save it\./);
  assert.match(page, /Spend \$5\.00 or more, with at least \$1 paid by NETS\./);
  assert.match(page, /You can earn from Jia(?:'|&#39;)s Vouches at Green Bowl once every 30 days\./);
  assert.match(page, /Credit can only be used at Green Bowl\./);
  assert.match(page, /Jia(?:'|&#39;)s \$0\.20 credit is added only if you qualify\./);
  assert.match(page, /Saving doesn't add credit by itself/);
  assert.ok(!/data-share-platform/.test(page), 'no sender sharing controls for the recipient');
  assert.match(page, />Save offer</);
  const directions = page.match(/href="(https:\/\/www\.google\.com\/maps\/[^"]+)"[^>]*>Directions/);
  assert.ok(directions, 'Directions link present');
  const url = new URL(directions[1].replace(/&amp;/g, '&'));
  assert.equal(url.searchParams.get('origin'), null, 'Directions carries no origin');
  assert.ok(url.searchParams.get('destination') || url.searchParams.get('query'));
  assert.ok(!/navigator\.geolocation|data-request-location/.test(page), 'opening the link asks for no location');
  assert.ok(!/\bmin walk\b|\d+ m away/.test(page), 'no distance without a recipient origin');
  assert.ok(!page.includes('$7.20'));
});

test('FRIEND: save -> saved with exact deadline -> Scan to pay goes straight to that merchant\'s payment review', async function() {
  const created = await createVouch('green-bowl');
  const d = await darren();
  await d.request(created.path);
  const before = campaign('green-bowl').metrics.sharedVouchClaims;
  await Promise.all([1, 2, 3].map(function() { return d.request(created.path + '/claim', {}); }));
  const claim = (await d.state()).activeVouchClaim;
  assert.equal(claim.status, 'CLAIMED');
  assert.equal(claim.token, created.vouch.shareToken);
  assert.equal(claim.rewardAmount, 0.50);
  assert.equal(campaign('green-bowl').metrics.sharedVouchClaims, before + 1, 'repeat and concurrent taps save once');
  assert.equal(credit(await d.state(), 'green-bowl'), 0, 'saving grants no credit');
  const deadline = new Date(claim.expiresAt).toLocaleTimeString('en-SG', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Singapore' });

  const saved = (await d.request(created.path)).html;
  assert.equal(state(saved), 'saved');
  assert.ok(saved.includes('Pay by ' + deadline + '</h1>'), 'exact deadline shown');
  assert.match(saved, /can earn you \$0\.50 credit/);
  assert.ok(!/data-share-platform/.test(saved));
  assert.match(saved, /20 minutes from when you saved it/);
  assert.match(saved, /<form method="POST" action="\/scan"[^>]*><input type="hidden" name="merchantId" value="green-bowl"><button class="button" type="submit">Scan to pay at Green Bowl<\/button>/);
  // Refreshing the saved page changes nothing.
  await d.request(created.path);
  assert.equal((await d.state()).activeVouchClaim.claimedAt, claim.claimedAt);

  const scanned = await d.request('/scan', { merchantId: 'green-bowl' });
  assert.match(scanned.location, /^\/scan\/payment\?m=green-bowl/);
  const review = (await d.request('/scan/payment')).html;
  assert.match(review, /data-shared-from="Jia">Shared Vouch from Jia: earn \$0\.50 Green Bowl Vouch Credit/);
  assert.ok(!/Once daily/.test(review), 'the once-daily rule does not apply to a saved Shared Vouch offer');
  assert.match(review, /data-reward-amount="0\.5"/);

  // Server validation and the payment confirmation stay as they were.
  const journey = (await d.state()).currentScanPayment;
  assert.equal((await d.request('/scan/payment', { journeyId: journey.id, amount: 'abc' })).location, '/scan/payment?error=amount');
  const paid = await d.request('/scan/payment', { journeyId: journey.id, amount: '6.00' });
  assert.match(paid.location, /^\/payment-success\/tx-/);
  const tx = (await d.state()).transactions[0];
  assert.equal(tx.source, 'SHARED_VOUCH');
  assert.equal(tx.merchantRewardEarned, 0.50);
  assert.equal(credit(await d.state(), 'green-bowl'), 0.50);
  assert.match((await d.request(paid.location)).html, /Simulated payment/);
  // A replayed payment attempt adds nothing.
  await d.request('/scan/payment', { journeyId: journey.id, amount: '6.00' });
  assert.equal((await d.state()).transactions.length, 1);
  assert.equal(credit(await d.state(), 'green-bowl'), 0.50);

  const earned = (await d.request(created.path)).html;
  assert.equal(state(earned), 'earned');
  assert.match(earned, /\$0\.50 credit added to your balance/);
  assert.match(earned, /href="\/profile\/rewards">View my credit/);
});

test('FRIEND: own Vouch, invalid links and self-claim from another session', async function() {
  const created = await createVouch('green-bowl');
  const own = (await created.jia.request(created.path)).html;
  assert.equal(state(own), 'own');
  assert.match(own, /This is your Vouch<\/h1>/);
  assert.match(own, /Your friend can earn \$0\.50 credit/);
  assert.match(own, /After a demo payment/);
  assert.ok(own.indexOf('>Done<') > own.indexOf('data-share-platform="copy"'), 'Done beneath the sharing actions');
  assert.match(own, new RegExp('data-share-path="' + created.path + '"'), 'shares the same link');
  assert.ok(!own.includes('>Save offer<'));
  // Jia in a fresh browser is still Jia: no self-referral.
  const jiaElsewhere = visitor();
  assert.equal(state((await jiaElsewhere.request(created.path)).html), 'own');
  await jiaElsewhere.request(created.path + '/claim', {});
  assert.equal((await jiaElsewhere.state()).activeVouchClaim, null);

  for (const path of ['/offers/nope', '/offers/vouch-999-zzz', '/offers/%3Cscript%3E']) {
    const page = await (await darren()).request(path);
    assert.equal(page.status, 404, path);
    assert.match(page.html, /This link isn't available/);
    assert.match(page.html, /earlier demo session/);
  }
  const d = await darren();
  await d.request('/offers/vouch-999-zzz/claim', {});
  assert.equal((await d.state()).activeVouchClaim, null);
});

test('FRIEND: saved window ended shows when it ended and allows saving again (existing rule)', async function() {
  const created = await createVouch('green-bowl');
  const d = await darren();
  await d.request(created.path + '/claim', {});
  await d.change(function(demo) { demo.activeVouchClaim.expiresAt = Date.now() - 1000; });
  const ended = (await d.request(created.path)).html;
  assert.equal(state(ended), 'ended');
  assert.match(ended, /Saved window ended at \d{1,2}:\d{2}\s?(am|pm)/);
  assert.match(ended, />Save again</);
  const rewards = (await d.request('/profile/rewards')).html;
  assert.match(rewards, /Your 20-minute window ended at/);
  assert.match(rewards, new RegExp('href="' + created.path + '">View offer'));
  await d.request(created.path + '/claim', {});
  const claim = (await d.state()).activeVouchClaim;
  assert.equal(claim.status, 'CLAIMED');
  assert.ok(claim.expiresAt > Date.now());
});

test('FRIEND: paused offer blocks saving and stops a saved offer earning; resume restores it; earned credit is kept', async function() {
  const created = await createVouch('green-bowl');
  const d = await darren();
  campaign('green-bowl').status = 'INACTIVE';
  const paused = (await d.request(created.path)).html;
  assert.equal(state(paused), 'paused');
  assert.match(paused, /Green Bowl isn't offering credit right now/);
  assert.match(paused, /Credit you already have still works there/);
  await d.request(created.path + '/claim', {});
  assert.equal((await d.state()).activeVouchClaim, null, 'cannot save while paused');

  campaign('green-bowl').status = 'ACTIVE';
  await d.request(created.path + '/claim', {});
  assert.equal((await d.state()).activeVouchClaim.status, 'CLAIMED');
  campaign('green-bowl').status = 'INACTIVE';
  assert.equal(state((await d.request(created.path)).html), 'paused', 'a saved offer shows paused');
  assert.match((await d.request('/profile/rewards')).html, /won't earn credit while it's paused/);
  const whilePaused = await pay(d, 'green-bowl', '6.00');
  assert.equal(whilePaused.merchantRewardEarned, 0, 'no credit while paused');
  assert.equal((await d.state()).activeVouchClaim.status, 'CLAIMED', 'the saved offer is kept');
  await d.request('/vouch/' + whilePaused.id, { action: 'skip' });

  campaign('green-bowl').status = 'ACTIVE';
  const afterResume = await pay(d, 'green-bowl', '6.00');
  assert.equal(afterResume.source, 'SHARED_VOUCH');
  assert.equal(afterResume.merchantRewardEarned, 0.50);
  campaign('green-bowl').status = 'INACTIVE';
  assert.equal(credit(await d.state(), 'green-bowl'), 0.50, 'credit already earned is preserved through a pause');
  assert.equal(state((await d.request(created.path)).html), 'earned');
});

test('FRIEND: already rewarded under the 30-day rule; the record outlives the session and is shown up front', async function() {
  const first = await createVouch('green-bowl');
  const d = await darren();
  await d.request(first.path + '/claim', {});
  await pay(d, 'green-bowl', '6.00');
  const second = await createVouch('green-bowl', null, first.jia);
  const page = (await d.request(second.path)).html;
  assert.equal(state(page), 'rewarded');
  assert.match(page, /You've already earned credit from Jia's Vouch here/);
  assert.match(page, /once every 30 days/);
  assert.match(page, />Directions/);
  // A brand-new Darren session (as after the 24-hour session lifetime) sees the same record.
  assert.equal(state((await (await darren()).request(second.path)).html), 'rewarded');
  assert.equal(REFERRAL_RECORD_TTL_MS, 30 * 24 * 60 * 60 * 1000, 'the 30-day record is not shortened');
  assert.ok(LINK_TTL_MS >= 24 * 60 * 60 * 1000 && REWARD_EVENT_TTL_MS >= 24 * 60 * 60 * 1000);
});

test('FRIEND: one saved offer at a time; replacing another saved offer is stated before saving', async function() {
  const greenBowl = await createVouch('green-bowl');
  const spice = await createVouch('spice-lane');
  const d = await darren();
  await d.request(greenBowl.path + '/claim', {});
  const page = (await d.request(spice.path)).html;
  assert.match(page, /You have a saved offer for Green Bowl\. Saving this one replaces it\./);
  await d.request(spice.path + '/claim', {});
  const claim = (await d.state()).activeVouchClaim;
  assert.equal(claim.merchantId, 'spice-lane');
  assert.equal(state((await d.request(greenBowl.path)).html), 'available', 'the replaced offer can be saved again');
  // Paying at the replaced merchant earns no Shared Vouch reward.
  const tx = await pay(d, 'green-bowl', '6.00');
  assert.notEqual(tx.source, 'SHARED_VOUCH');
});

test('REWARDS: the saved offer can be found again with its deadline and a Scan action', async function() {
  const created = await createVouch('green-bowl');
  const d = await darren();
  assert.ok(!(await d.request('/profile/rewards')).html.includes('Saved offer'));
  await d.request(created.path + '/claim', {});
  const rewards = (await d.request('/profile/rewards')).html;
  assert.match(rewards, /Saved offer · from Jia/);
  assert.match(rewards, /Pay by \d{1,2}:\d{2}\s?(am|pm) and you can earn \$0\.50 credit with a qualifying payment/);
  assert.match(rewards, /<input type="hidden" name="merchantId" value="green-bowl"><button class="button" type="submit">Scan to pay at Green Bowl/);
  // The sender finds their Vouch again in My Vouches, with Share again.
  assert.match((await created.jia.request('/profile/vouches')).html, new RegExp('href="/vouch/' + created.tx.id + '/success">Share again'));
});

// ------------------------------------------------------------------------------------------------
// Sender credit and concurrency
// ------------------------------------------------------------------------------------------------

test('CREDIT: two friends paying at the same time each credit the sender once', async function() {
  const created = await createVouch('green-bowl');
  campaign('green-bowl').maxRewardBudgetPerDay = 50;
  const mei = await friend('mei', 'Mei');
  const darrenV = await darren();
  await mei.request(created.path + '/claim', {});
  await darrenV.request(created.path + '/claim', {});
  const journeys = [];
  for (const v of [mei, darrenV]) {
    await v.request('/scan', { merchantId: 'green-bowl' });
    journeys.push((await v.state()).currentScanPayment);
  }
  await Promise.all([
    mei.request('/scan/payment', { journeyId: journeys[0].id, amount: '6.00' }),
    darrenV.request('/scan/payment', { journeyId: journeys[1].id, amount: '6.00' })
  ]);
  for (const v of [mei, darrenV]) {
    const tx = (await v.state()).transactions[0];
    assert.equal(tx.source, 'SHARED_VOUCH');
    assert.equal(tx.merchantRewardEarned, 0.50);
  }
  const senderKey = 'jia'; // rewards are grouped by the sender's demo persona
  assert.equal((await getSharedVouchStore().listSenderRewards(senderKey)).length, 2, 'one event per friend payment');
  const jiaBefore = credit(await created.jia.state(), 'green-bowl');
  // Repeated and concurrent sender visits: each event is credited exactly once.
  await Promise.all([created.jia.request('/home'), created.jia.request('/profile/rewards'), created.jia.request('/home')]);
  await created.jia.request('/profile');
  assert.equal(credit(await created.jia.state(), 'green-bowl'), Math.round((jiaBefore + 0.40) * 100) / 100);
});

test('CREDIT: the same friend paying twice at once (two sessions) earns the Shared Vouch reward once', async function() {
  const created = await createVouch('green-bowl');
  campaign('green-bowl').maxRewardBudgetPerDay = 50;
  const a = await darren();
  const b = await darren();
  await a.request(created.path + '/claim', {});
  await b.request(created.path + '/claim', {});
  const ja = []; for (const v of [a, b]) { await v.request('/scan', { merchantId: 'green-bowl' }); ja.push((await v.state()).currentScanPayment); }
  await Promise.all([
    a.request('/scan/payment', { journeyId: ja[0].id, amount: '6.00' }),
    b.request('/scan/payment', { journeyId: ja[1].id, amount: '6.00' })
  ]);
  const sources = [(await a.state()).transactions[0].source, (await b.state()).transactions[0].source];
  assert.equal(sources.filter(function(s) { return s === 'SHARED_VOUCH'; }).length, 1, 'the 30-day rule holds under a race');
  const senderKey = 'jia'; // rewards are grouped by the sender's demo persona
  assert.equal((await getSharedVouchStore().listSenderRewards(senderKey)).length, 1);
});

test('CREDIT: a payment that does not qualify releases the 30-day record instead of using it up', async function() {
  const created = await createVouch('green-bowl');
  const d = await darren();
  await d.request(created.path + '/claim', {});
  const small = await pay(d, 'green-bowl', '3.00');
  assert.equal(small.merchantRewardEarned, 0, 'below the minimum spend');
  assert.equal((await d.state()).activeVouchClaim.status, 'CLAIMED');
  await d.request('/vouch/' + small.id, { action: 'skip' });
  const real = await pay(d, 'green-bowl', '6.00');
  assert.equal(real.source, 'SHARED_VOUCH');
  assert.equal(real.merchantRewardEarned, 0.50);
});

function jiaState(holder) {
  return { user: { id: 'jia' }, paymentVerifiedVouches: [{ id: 'vouch-1' }], vouchCredits: {},
    collectedReferralEvents: {}, unconfirmedReferralEvents: {}, rewardHolderId: holder };
}
const copyOf = function(state) { return JSON.parse(JSON.stringify(state)); };
const total = function(states, merchantId) {
  return money(states.reduce(function(sum, st) { return sum + (st.vouchCredits[merchantId] || 0); }, 0));
};

test('CREDIT: collection takes each event once across sessions, survives a lost save, and never doubles', async function() {
  let now = Date.now();
  const store = memoryStore(function() { return now; });
  setSharedVouchStoreForTest(store);
  await store.recordSenderReward('jia', { id: 'tx-1', merchantId: 'green-bowl', amount: 0.2, at: now });
  assert.equal(await store.recordSenderReward('jia', { id: 'tx-1', merchantId: 'green-bowl', amount: 0.2, at: now }), false, 'a retried event is not added twice');
  await store.recordSenderReward('jia', { id: 'tx-2', merchantId: 'green-bowl', amount: 0.2, at: now });

  // Two different sessions as Jia collect at the same moment: each event goes to exactly one.
  const a = jiaState('holder-a');
  const b = jiaState('holder-b');
  const [toConfirmA, toConfirmB] = await Promise.all([collectSenderRewardsForTest(a), collectSenderRewardsForTest(b)]);
  assert.equal(total([a, b], 'green-bowl'), 0.4, 'no reward doubled or lost');
  await confirmSenderRewardsForTest(a, toConfirmA);
  await confirmSenderRewardsForTest(b, toConfirmB);

  // The same session served twice at once: both copies hold the same credit, so whichever copy is
  // saved last carries the reward once.
  const c = jiaState('holder-c');
  await store.recordSenderReward('jia', { id: 'tx-3', merchantId: 'spice-lane', amount: 0.2, at: now });
  const copy1 = copyOf(c);
  const copy2 = copyOf(c);
  await Promise.all([collectSenderRewardsForTest(copy1), collectSenderRewardsForTest(copy2)]);
  assert.equal(copy1.vouchCredits['spice-lane'], 0.2);
  assert.equal(copy2.vouchCredits['spice-lane'], 0.2);

  // Both saves are lost: the state reloads without the credit, and its own holder re-credits it.
  const reloaded = copyOf(c);
  assert.deepEqual(await collectSenderRewardsForTest(reloaded), ['tx-3']);
  assert.equal(reloaded.vouchCredits['spice-lane'], 0.2, 'a lost save does not lose the reward');
  // No other session can take it, however much time passes, while its holder may still apply it.
  now += 24 * 60 * 60 * 1000;
  const other = jiaState('holder-d');
  await collectSenderRewardsForTest(other);
  assert.equal(other.vouchCredits['spice-lane'], undefined, 'an uncertain reward is never issued to another session');
  assert.ok((await store.listSenderRewards('jia')).some(function(e) { return e.id === 'tx-3'; }), 'the event is preserved for reconciliation');

  // A repeat visit by a holder adds nothing.
  await collectSenderRewardsForTest(a);
  await collectSenderRewardsForTest(b);
  assert.equal(total([a, b], 'green-bowl'), 0.4);
  // Events past their 7-day lifetime are no longer offered.
  await store.recordSenderReward('jia', { id: 'tx-old', merchantId: 'green-bowl', amount: 0.2, at: now - REWARD_EVENT_TTL_MS - 1 });
  assert.ok(!(await store.listSenderRewards('jia')).some(function(e) { return e.id === 'tx-old'; }));
});

test('CREDIT: credit saved but confirmation failing for hours is applied exactly once, by the same or any other session', async function() {
  let now = Date.now();
  const store = memoryStore(function() { return now; });
  let confirmDown = true;
  const flaky = Object.assign({}, store, {
    async confirmSenderReward(id, holder) {
      if (confirmDown) throw new Error('store unreachable');
      return store.confirmSenderReward(id, holder);
    }
  });
  setSharedVouchStoreForTest(flaky);
  await store.recordSenderReward('jia', { id: 'tx-9', token: 'vouch-1-x', merchantId: 'green-bowl', amount: 0.2, at: now });

  // 1. Session A takes and credits the reward, and its session save SUCCEEDS.
  const a = jiaState('holder-a');
  const toConfirm = await collectSenderRewardsForTest(a);
  assert.deepEqual(toConfirm, ['tx-9']);
  const savedA = copyOf(a); // what the session store now holds
  // 2. Confirmation fails.
  await confirmSenderRewardsForTest(a, toConfirm);
  assert.deepEqual(Object.keys(a.unconfirmedReferralEvents), ['tx-9'], 'still marked unconfirmed in the session');
  // 3. Time moves well past the old 10-minute lease.
  now += 3 * 60 * 60 * 1000;
  // 4. Collection from the same session (reloaded from its saved state) and from another session.
  const sameAgain = copyOf(savedA);
  const retry = await collectSenderRewardsForTest(sameAgain);
  assert.deepEqual(retry, ['tx-9'], 'the same session only retries the confirmation');
  const b = jiaState('holder-b');
  assert.deepEqual(await collectSenderRewardsForTest(b), [], 'another session receives nothing');
  // 5. Exactly one credit application.
  assert.equal(total([sameAgain, b], 'green-bowl'), 0.2);
  // Once the store is reachable the retry confirms it, and nothing changes afterwards.
  confirmDown = false;
  await confirmSenderRewardsForTest(sameAgain, retry);
  assert.deepEqual(sameAgain.unconfirmedReferralEvents, {});
  now += 3 * 60 * 60 * 1000;
  await collectSenderRewardsForTest(sameAgain);
  await collectSenderRewardsForTest(b);
  await collectSenderRewardsForTest(jiaState('holder-c'));
  assert.equal(total([sameAgain, b], 'green-bowl'), 0.2);
});

test('CREDIT: Jia collects in one session; a fresh Jia session and concurrent requests never add it again', async function() {
  const created = await createVouch('green-bowl');
  campaign('green-bowl').maxRewardBudgetPerDay = 50;
  const fresh = visitor(); // a fresh session as the same persona (Jia is the default persona)
  await fresh.request('/welcome');
  const d = await darren();
  await d.request(created.path + '/claim', {});
  const mei = await friend('mei', 'Mei');
  await mei.request(created.path + '/claim', {});
  await pay(d, 'green-bowl', '6.00');
  await pay(mei, 'green-bowl', '6.00');
  assert.equal((await getSharedVouchStore().listSenderRewards('jia')).length, 2, 'separate rewards for separate friends');

  const first = created.jia;
  const before = credit(await first.state(), 'green-bowl');
  await Promise.all([first.request('/home'), first.request('/profile/rewards'), fresh.request('/home'), fresh.request('/profile')]);
  await Promise.all([first.request('/home'), fresh.request('/home')]);
  const firstGain = money(credit(await first.state(), 'green-bowl') - before);
  const freshGain = credit(await fresh.state(), 'green-bowl');
  assert.equal(money(firstGain + freshGain), 0.4, 'each reward credited once across the persona\'s sessions');
  // Nothing is left pending, and later visits add nothing.
  await first.request('/home'); await fresh.request('/home');
  assert.equal(money(credit(await first.state(), 'green-bowl') - before + credit(await fresh.state(), 'green-bowl')), 0.4);
  const another = visitor();
  await another.request('/home');
  assert.equal(credit(await another.state(), 'green-bowl'), 0, 'a third session finds nothing left to collect');
  // Merchant isolation: the sender's credit is for the same shop only.
  assert.equal(credit(await first.state(), 'spice-lane') + credit(await fresh.state(), 'spice-lane'), 0);
});

test('CREDIT: a failed sender-reward write is retried from the receipt and recorded once', async function() {
  const store = memoryStore();
  let failures = 1;
  const flaky = Object.assign({}, store, {
    async recordSenderReward(key, event) {
      if (failures > 0) { failures -= 1; throw new Error('store down'); }
      return store.recordSenderReward(key, event);
    }
  });
  setSharedVouchStoreForTest(flaky);
  const created = await createVouch('green-bowl');
  const d = await darren();
  await d.request(created.path + '/claim', {});
  const tx = await pay(d, 'green-bowl', '6.00');
  assert.equal(tx.referral.stored, false, 'the payment still went through');
  await d.request('/payment-success/' + tx.id);
  await d.request('/payment-success/' + tx.id);
  assert.equal((await d.state()).transactions[0].referral.stored, true);
  const senderKey = 'jia'; // rewards are grouped by the sender's demo persona
  assert.equal((await store.listSenderRewards(senderKey)).length, 1);
});

// ------------------------------------------------------------------------------------------------
// Cross-instance and restart
// ------------------------------------------------------------------------------------------------

test('STORE: a link created on one instance opens, saves and pays on another through the shared store', async function() {
  const redis = fakeRedis();
  setSharedVouchStoreForTest(upstashStore(redis));
  const created = await createVouch('green-bowl', 'tasty');
  assert.ok(redis.data.has('vouch:link:' + created.vouch.shareToken), 'link written to the shared store');
  // "Another instance": a fresh store object over the same shared data, with no local copy.
  setSharedVouchStoreForTest(upstashStore(redis));
  const d = await darren();
  const page = (await d.request(created.path)).html;
  assert.equal(state(page), 'available');
  assert.match(page, /Tasty/);
  await d.request(created.path + '/claim', {});
  setSharedVouchStoreForTest(upstashStore(redis));
  const tx = await pay(d, 'green-bowl', '6.00');
  assert.equal(tx.source, 'SHARED_VOUCH');
  assert.ok(Array.from(redis.data.keys()).some(function(k) { return k.startsWith('vouch:referral:jia|darren|green-bowl'); }));
  setSharedVouchStoreForTest(upstashStore(redis));
  const before = credit(await created.jia.state(), 'green-bowl');
  await created.jia.request('/home');
  assert.equal(credit(await created.jia.state(), 'green-bowl'), Math.round((before + 0.2) * 100) / 100);
  // Reset Demo (global on this instance, as before): every session here is reset, so their own shared
  // records go too. A record no session here owns (another instance's visitor) stays, as does any
  // data outside the Vouch records.
  redis.data.set('sess:someone-else', '{}');
  redis.data.set('dietary-evidence:x', '{}');
  redis.data.set('vouch:link:vouch-90-elsewhere', JSON.stringify({ token: 'vouch-90-elsewhere', merchantId: 'green-bowl' }));
  await visitor().request('/reset-demo', {});
  assert.deepEqual(Array.from(redis.data.keys()).filter(function(k) { return k.startsWith('vouch:'); }), ['vouch:link:vouch-90-elsewhere']);
  assert.ok(redis.data.has('sess:someone-else') && redis.data.has('dietary-evidence:x'), 'sessions and other data untouched');
});

test('RESET: one visitor\'s reset removes only records reset sessions own; another visitor\'s link, saved offer and pending reward survive', async function() {
  const redis = fakeRedis();
  const store = upstashStore(redis);
  setSharedVouchStoreForTest(store);
  // Visitor B is served by another instance: its link, a pending reward from that link, and the
  // 30-day record its friend's payment made exist only in the shared store.
  await store.saveOffer({ token: 'vouch-88-other', vouchId: 'vouch-88', senderKey: 'kb', senderUserId: 'jia', senderName: 'Jia',
    merchantId: 'spice-lane', merchantName: 'Spice Lane', address: 'Somewhere', directionsUrl: 'https://www.google.com/maps/search/?api=1&query=Spice',
    merchant: null, tag: null, tagLabel: 'Payment-Verified', rewardAmount: 0.5 });
  await store.recordSenderReward('jia', { id: 'tx-other', token: 'vouch-88-other', merchantId: 'spice-lane', amount: 0.2, at: Date.now() });
  await store.reserveReferral('jia|darren|northside-wraps', 4242);

  // Visitor A (this instance): a Vouch, a friend who paid through it, and A's pending sender reward.
  const a = await createVouch('green-bowl');
  const d = await darren();
  await d.request(a.path + '/claim', {});
  await pay(d, 'green-bowl', '6.00');
  assert.ok(redis.data.has('vouch:referral:jia|darren|green-bowl'));
  assert.equal((await store.listSenderRewards('jia')).length, 2);

  // Sessions here are not enumerable (as with the Upstash session store).
  const all = demoStore.all;
  demoStore.all = undefined;
  try {
    await a.jia.request('/reset-demo', {});
  } finally { demoStore.all = all; }

  // A's own records are gone.
  assert.ok(!redis.data.has('vouch:link:' + a.vouch.shareToken), 'A\'s link removed');
  assert.deepEqual((await store.listSenderRewards('jia')).map(function(e) { return e.id; }), ['tx-other'], 'A\'s pending reward removed, B\'s kept');
  // The friend's 30-day record belongs to the friend's session: it goes when that session is reset
  // (lazily, on its next request on this instance), not before.
  assert.ok(redis.data.has('vouch:referral:jia|darren|green-bowl'));
  await d.request('/home');
  assert.ok(!redis.data.has('vouch:referral:jia|darren|green-bowl'), 'removed with the friend\'s own reset');
  // B's records are untouched.
  assert.ok(redis.data.has('vouch:link:vouch-88-other'));
  assert.equal(await store.referralAt('jia|darren|northside-wraps'), 4242);
  // B's pending reward is not lost: A's session had collected it (shared persona), and A's reset
  // wiped that credit, so the marker was handed back. The first live session as Jia to look - here the
  // friend's session, which its own reset returned to Jia - receives it, and no other session does.
  const jiaHere = visitor();
  await jiaHere.request('/home');
  await jiaHere.request('/home');
  const holders = { friend: credit(await d.state(), 'spice-lane'), jiaHere: credit(await jiaHere.state(), 'spice-lane') };
  assert.equal(money(holders.friend + holders.jiaHere), 0.2, 'B\'s reward applied exactly once: ' + JSON.stringify(holders));
  assert.match(redis.data.get('vouch:taken:tx-other'), /^done:/);
  // B's link still opens and can still be saved (B's friend's saved offer keeps working).
  const friendOfB = await darren();
  assert.equal(state((await friendOfB.request('/offers/vouch-88-other')).html), 'available');
  await friendOfB.request('/offers/vouch-88-other/claim', {});
  assert.equal((await friendOfB.state()).activeVouchClaim.token, 'vouch-88-other');
});

test('STORE: a discovered merchant unknown on this instance is recognised from the link, with its offer recovered fail-closed', async function() {
  const redis = fakeRedis();
  const store = upstashStore(redis);
  setSharedVouchStoreForTest(store);
  await store.saveOffer({
    token: 'vouch-7-abc', vouchId: 'vouch-7', senderKey: 'k', senderUserId: 'jia', senderName: 'Jia',
    merchantId: 'google-ChIJnewinstance', merchantName: 'Kopi Corner', address: '1 Example Road, Singapore',
    directionsUrl: 'https://www.google.com/maps/search/?api=1&query=Kopi%20Corner',
    merchant: { id: 'google-ChIJnewinstance', merchantName: 'Kopi Corner', source: 'GOOGLE', address: '1 Example Road, Singapore',
      coordinates: { latitude: 1.44, longitude: 103.78 }, available: true, dietary: [] },
    tag: null, tagLabel: 'Payment-Verified', rewardAmount: 0.5
  });
  const d = await darren();
  const page = await d.request('/offers/vouch-7-abc');
  assert.equal(page.status, 200);
  // Its daily campaign state lives on the instance that created it, so here it fails closed, and is
  // shown as missing state - not as a pause by the merchant.
  assert.equal(state(page.html), 'unavailable');
  assert.match(page.html, /Offer unavailable/);
  assert.match(page.html, /This isn(?:'|&#39;)t a pause by Kopi Corner/);
  assert.match(page.html, /href="\/offers\/vouch-7-abc">Try again</);
  assert.ok(!/isn't offering credit right now|>Save offer</.test(page.html));
  assert.equal(state((await d.request('/offers/vouch-7-abc')).html), 'unavailable', 'still not shown as paused on a second view');
  await d.request('/offers/vouch-7-abc/claim', {});
  assert.equal((await d.state()).activeVouchClaim, null);
  // The merchant is now known here, so the friend can still pay there (no reward promised).
  assert.match((await d.request('/scan', { merchantId: 'google-ChIJnewinstance' })).location, /^\/scan\/payment/);
});

test('STORE: without a shared store, a restart loses the link and it shows as unavailable', async function() {
  setSharedVouchStoreForTest(memoryStore());
  const created = await createVouch('green-bowl');
  assert.equal(state((await (await darren()).request(created.path)).html), 'available');
  setSharedVouchStoreForTest(memoryStore()); // a restarted local process
  const page = await (await darren()).request(created.path);
  assert.equal(page.status, 404);
  assert.match(page.html, /This link isn't available/);
});

test('STORE: link lifetime is enforced by the store', async function() {
  let now = Date.now();
  const store = memoryStore(function() { return now; });
  await store.saveOffer({ token: 'vouch-1-abc', merchantId: 'm' });
  assert.ok(await store.getOffer('vouch-1-abc'));
  now += LINK_TTL_MS + 1;
  assert.equal(await store.getOffer('vouch-1-abc'), null);
});

test('SHARE SCRIPT: native share, cancel, unsupported, WhatsApp, Telegram and copy all use the same link and text', async function() {
  const script = (await visitor().request('/js/script.js')).html;
  assert.match(script, /navigator\.share\(\{ title: [^,]+, text: shareText, url: shareLink \}\)/);
  assert.match(script, /AbortError'\) say\('Sharing cancelled\. Your Vouch is still saved\.'\)/);
  assert.match(script, /'https:\/\/wa\.me\/\?text=' \+ encodeURIComponent\(shareText \+ ' ' \+ shareLink\)/);
  assert.match(script, /'https:\/\/t\.me\/share\/url\?url=' \+ encodeURIComponent\(shareLink\) \+ '&text=' \+ encodeURIComponent\(shareText\)/);
  assert.match(script, /showLinkToCopy/, 'clipboard failure shows the link to copy by hand');
});
