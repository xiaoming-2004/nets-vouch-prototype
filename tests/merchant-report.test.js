const { withBrowserOrigin } = require('./origin-client');
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const ejs = require('ejs');
const { app, demoStore, getMerchantCampaigns, resetMerchantCampaigns, resetReferralCooldowns } = require('../app');

// The merchant Overview, History and Sample insights views must never present manufactured activity as real.
// Two kinds of figure exist and may never be added together or mislabelled:
//   LIVE  - only from payments this prototype actually recorded since the last Reset Demo.
//   DEMO  - fixed illustrative sample data, labelled as illustrative wherever it appears.

const isolatedProviderEnv = ['GOOGLE_PLACES_API_KEY', 'PLACES_PROVIDER', 'GROQ_API_KEY', 'OPENAI_API_KEY', 'TAVILY_API_KEY'];
const originalProviderEnv = {};
isolatedProviderEnv.forEach(function(key) { originalProviderEnv[key] = process.env[key]; });
const originalFoursquareKey = process.env.FOURSQUARE_API_KEY;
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
  isolatedProviderEnv.forEach(function(key) {
    if (originalProviderEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalProviderEnv[key];
  });
  if (originalFoursquareKey === undefined) delete process.env.FOURSQUARE_API_KEY;
  else process.env.FOURSQUARE_API_KEY = originalFoursquareKey;
});
test.beforeEach(async function() {
  isolatedProviderEnv.forEach(function(key) { delete process.env[key]; });
  delete process.env.FOURSQUARE_API_KEY;
  resetMerchantCampaigns();
  resetReferralCooldowns();
  await visitor().request('/reset-demo', {});
});

function rawVisitor() {
  let cookie = '';
  return {
    async request(path, body) {
      const response = await fetch(base + path, {
        method: body === undefined ? 'GET' : 'POST', redirect: 'manual',
        headers: { Cookie: cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' }) },
        body: body === undefined ? undefined : new URLSearchParams(body)
      });
      const header = response.headers.get('set-cookie');
      if (header) cookie = header.split(';')[0];
      const html = await response.text();
      assert.ok(response.status < 500, path + ' returned ' + response.status);
      return { status: response.status, location: response.headers.get('location'), html: html };
    },
    async state() {
      const id = decodeURIComponent(cookie.split('=')[1]).slice(2).split('.')[0];
      return new Promise(function(resolve, reject) {
        demoStore.get(id, function(error, data) { if (error) reject(error); else resolve(data); });
      });
    }
  };
}

function campaign(id) {
  return getMerchantCampaigns().find(function(item) { return item.merchantId === id; });
}

async function pay(v, merchantId, amount) {
  await v.request('/scan');
  await v.request('/scan', { merchantId: merchantId });
  const journey = (await v.state()).demo.currentScanPayment;
  await v.request('/scan/payment', { journeyId: journey.id, amount: amount });
  return (await v.state()).demo.transactions[0];
}

// The old Business Report is now split: recorded figures on Overview and Payment history, the fixed
// illustrative baseline on its own Sample business insights page. The merchant is held in the session,
// so each helper first opens that exact shop.
async function report(v, merchantId) {
  await v.request('/merchant?merchantId=' + encodeURIComponent(merchantId));
  return v.request('/merchant/insights');
}
function results(v, merchantId) {
  return v.request('/merchant?merchantId=' + encodeURIComponent(merchantId));
}
async function history(v, merchantId, source) {
  await v.request('/merchant?merchantId=' + encodeURIComponent(merchantId));
  return v.request('/merchant/history' + (source ? '?source=' + source : ''));
}
function liveFeedRowCount(html) {
  return (html.match(/class="m-pay-row"/g) || []).length;
}

// ---------------------------------------------------------------------------
// No fabricated transactions
// ---------------------------------------------------------------------------

test('a report with no recorded payments shows an empty live feed and zeroed live KPIs', async function() {
  const v = visitor();
  await v.request('/home');
  const overview = await results(v, 'felicia-chicken-rice');
  assert.equal(overview.status, 200);
  assert.equal(liveFeedRowCount(overview.html), 0, 'no payment row may exist without a recorded payment');
  assert.match(overview.html, /No payments recorded yet/);
  assert.match(overview.html, /Payments<\/small><b>0<\/b>/);
  assert.match(overview.html, /Sales<\/small><b>\$0\.00<\/b>/);
  assert.match(overview.html, /no customer sources to show/);
  const list = await history(v, 'felicia-chicken-rice');
  assert.equal(liveFeedRowCount(list.html), 0);
  assert.match(list.html, /No payments recorded yet/);
  assert.match(list.html, /Complete a simulated payment in the customer app/);
});

test('neither report nor dashboard ships a script that manufactures feed rows', async function() {
  const v = visitor();
  await v.request('/home');
  for (const html of [(await report(v, 'felicia-chicken-rice')).html, (await results(v, 'felicia-chicken-rice')).html,
                      (await history(v, 'felicia-chicken-rice')).html]) {
    assert.ok(!html.includes('setInterval'), 'no timer may add transactions');
    assert.ok(!html.includes('setTimeout(addRow'), 'no timer may add transactions');
    assert.ok(!html.includes('innerHTML'), 'feed rows must not be built from HTML strings');
    assert.ok(!html.includes('Math.random'), 'feed content must not be randomised in the browser');
    assert.ok(!/var pool = \[/.test(html), 'no sample transaction pool may be sent to the browser');
  }
});

test('the live feed holds exactly the payments that were recorded, in recorded order', async function() {
  const v = visitor();
  await v.request('/home');
  assert.equal(liveFeedRowCount((await history(v, 'felicia-chicken-rice')).html), 0);

  await pay(v, 'felicia-chicken-rice', '6.00');
  let html = (await history(v, 'felicia-chicken-rice')).html;
  assert.equal(liveFeedRowCount(html), 1, 'one payment, one row');

  const second = visitor();
  await second.request('/home');
  await pay(second, 'felicia-chicken-rice', '9.00');
  html = (await history(v, 'felicia-chicken-rice')).html;
  assert.equal(liveFeedRowCount(html), 2, 'two payments, two rows');
  // Newest first, and the amount shown is the NETS-paid portion of each recorded payment.
  assert.ok(html.indexOf('$9.00') < html.indexOf('$6.00'), 'newest recorded payment comes first');
  // Overview shows the same recorded payments, at most three.
  assert.equal(liveFeedRowCount((await results(v, 'felicia-chicken-rice')).html), 2);
});

test('Overview lists at most three recent payments and links to the full history', async function() {
  const v = visitor();
  await v.request('/home');
  for (const amount of ['6.00', '7.00', '8.00', '9.00']) {
    const payer = visitor();
    await payer.request('/home');
    await pay(payer, 'felicia-chicken-rice', amount);
  }
  const overview = (await results(v, 'felicia-chicken-rice')).html;
  assert.equal(liveFeedRowCount(overview), 3);
  assert.ok(!overview.includes('$6.00</b>'), 'the oldest payment is left to the history page');
  assert.match(overview, /href="\/merchant\/history"/);
  assert.equal(liveFeedRowCount((await history(v, 'felicia-chicken-rice')).html), 4);
});

test('illustrative seed rows never appear in a live feed, on the report or the dashboard', async function() {
  const v = visitor();
  await v.request('/home');
  // Felicia ships illustrative seed feed rows dated 2026-09-18/19; none may be rendered as live.
  for (const html of [(await report(v, 'felicia-chicken-rice')).html, (await results(v, 'felicia-chicken-rice')).html,
                      (await history(v, 'felicia-chicken-rice')).html]) {
    assert.equal(liveFeedRowCount(html), 0, 'seed rows must not render as live payments');
    assert.ok(!html.includes('2026-09-19'), 'a seed row date must not appear in a live feed');
    assert.ok(!html.includes('2026-09-18'), 'a seed row date must not appear in a live feed');
  }
});

// ---------------------------------------------------------------------------
// Live and illustrative figures stay separate
// ---------------------------------------------------------------------------

test('live KPIs count only recorded payments and never borrow the illustrative baseline', async function() {
  const v = visitor();
  await v.request('/home');
  const seedPayments = 494; // Felicia's shipped illustrative baseline.
  const overview1 = (await results(v, 'felicia-chicken-rice')).html;
  assert.match(overview1, /Payments<\/small><b>0<\/b>/);
  assert.ok(!overview1.includes('494'), 'recorded figures never include the baseline');
  // The baseline is still shown, but on its own labelled page.
  assert.match((await report(v, 'felicia-chicken-rice')).html, new RegExp('Sample payments</small><b>' + seedPayments + '</b>'));

  await pay(v, 'felicia-chicken-rice', '6.00');
  const overview2 = (await results(v, 'felicia-chicken-rice')).html;
  assert.match(overview2, /Payments<\/small><b>1<\/b>/, 'live count is 1, not 1 + 494');
  assert.match(overview2, /Sales<\/small><b>\$6\.00<\/b>/, 'live sales are the recorded $6.00 only');
  assert.match((await report(v, 'felicia-chicken-rice')).html, new RegExp('Sample payments</small><b>' + seedPayments + '</b>'),
    'the baseline is unchanged by a live payment');
});

test('every illustrative section is labelled as sample data wherever it appears', async function() {
  const v = visitor();
  await v.request('/home');
  const html = (await report(v, 'felicia-chicken-rice')).html;
  assert.match(html, /Sample business insights/);
  assert.match(html, /Sample data/);
  assert.match(html, /Illustrative baseline/);
  assert.match(html, /fixed sample data/i);
  assert.match(html, /never added to your figures/);
  for (const heading of [/Sample totals/, /Typical busy hours/, /Sample week/, /Weekday and hour pattern/, /Sample customer sources/]) {
    assert.match(html, heading);
  }
  // Every section on the page is marked illustrative, so a section read on its own is still honest.
  const illustrativeSections = (html.match(/class="m-panel[^"]*is-illustrative/g) || []).length;
  assert.ok(illustrativeSections >= 5, 'illustrative sections must be marked, found ' + illustrativeSections);
  // And the recorded pages carry none of the sample content.
  const overview = (await results(v, 'felicia-chicken-rice')).html;
  assert.ok(!/is-illustrative/.test(overview));
  assert.ok(!/Sample payments/.test(overview));
});

test('the report claims no date range it cannot support', async function() {
  const v = visitor();
  await v.request('/home');
  const pages = [(await report(v, 'felicia-chicken-rice')).html, (await results(v, 'felicia-chicken-rice')).html,
                 (await history(v, 'felicia-chicken-rice')).html];
  for (const html of pages) {
    // The prototype keeps no dated per-hour or per-weekday history, so these ranges were untrue.
    assert.ok(!html.includes('last 7 days'), 'no "last 7 days" claim without dated history');
    assert.ok(!html.includes('last 4 weeks'), 'no "last 4 weeks" claim without dated history');
    assert.ok(!/Today at a Glance/i.test(html), 'figures since a reset are not "today"');
    assert.ok(!/Revenue today/i.test(html));
  }
  assert.match(pages[1], /Since last demo reset/, 'the live range must say what it actually covers');
  assert.match(pages[2], /since last demo reset/);
  assert.match(pages[0], /no per-hour history/i);
  assert.match(pages[0], /no dated history/i);
});

// ---------------------------------------------------------------------------
// Channel classification
// ---------------------------------------------------------------------------

test('the report keeps Smart Match, Shared Vouch and Direct Scan distinct', async function() {
  const merchantId = 'green-bowl';
  campaign(merchantId).rewardAmount = 0.50;
  campaign(merchantId).minimumEligibleSpend = 5.00;

  // Direct Scan.
  const direct = visitor();
  await direct.request('/home');
  await pay(direct, merchantId, '6.00');

  // Smart Match: accept the recommendation for this merchant before paying.
  const matched = visitor();
  await matched.request('/home');
  await matched.request('/smart-match/result');
  const selected = (await matched.state()).demo.selectedMerchantId;
  await matched.request('/recommendation/accept', { merchantId: selected });
  const smartTx = await pay(matched, selected, '6.00');
  assert.equal(smartTx.source, 'SMART_MATCH');

  const c = campaign(selected);
  const plural = function(n) { return n + ' payment' + (n === 1 ? '' : 's'); };
  const page = await results(matched, selected);
  assert.match(page.html, new RegExp('Smart Match</b><small>' + plural(c.metrics.smartMatchPayments)));
  assert.match(page.html, new RegExp('Direct Scan</b><small>' + plural(c.metrics.directScanPayments)));
  // A Direct Scan must never be counted as a Smart Match conversion.
  const directCampaign = campaign(merchantId);
  assert.equal(directCampaign.metrics.directScanPayments >= 1, true);
  const directPage = await results(direct, merchantId);
  assert.match(directPage.html, /Direct Scan<\/b><small>[1-9]/);

  // The history filter shows one source at a time, and says so when a source has none.
  const smartOnly = (await history(matched, selected, 'SMART_MATCH')).html;
  assert.equal(liveFeedRowCount(smartOnly), c.metrics.smartMatchPayments);
  assert.ok(!smartOnly.includes('Direct Scan ·'), 'a Smart Match filter shows no Direct Scan row');
  if (selected !== merchantId) {
    const none = (await history(matched, selected, 'DIRECT_SCAN')).html;
    assert.equal(liveFeedRowCount(none), 0);
    assert.match(none, /No Direct Scan payments yet/);
  }
  // An unknown source value falls back to every recorded payment rather than erroring.
  const odd = await history(direct, merchantId, 'NOT_A_SOURCE');
  assert.equal(odd.status, 200);
  assert.equal(liveFeedRowCount(odd.html), campaign(merchantId).metrics.payments);
});

// ---------------------------------------------------------------------------
// Payment details: only recorded facts, only for this shop
// ---------------------------------------------------------------------------

test('payment details show recorded facts and stay with the shop that received the payment', async function() {
  const v = visitor();
  await v.request('/home');
  const tx = await pay(v, 'felicia-chicken-rice', '6.00');
  const list = (await history(v, 'felicia-chicken-rice')).html;
  const link = list.match(/href="(\/merchant\/history\/[^"]+)"/);
  assert.ok(link, 'a recorded payment links to its details');
  const detail = await v.request(link[1]);
  assert.equal(detail.status, 200);
  assert.match(detail.html, /Purchase total<\/dt><dd>\$6\.00/);
  assert.match(detail.html, /Amount paid by NETS<\/dt><dd>\$6\.00/);
  assert.match(detail.html, /Direct Scan/);
  assert.match(detail.html, new RegExp('Reference</dt><dd class="m-ref">' + tx.id.replace(/^tx-/, '').slice(0, 8).toUpperCase()));
  // Nothing that was not recorded (such as what was bought) is invented on the detail page.
  assert.ok(!/undefined|NaN/.test(detail.html));
  // Another shop's console cannot open this payment.
  await v.request('/merchant?merchantId=green-bowl');
  assert.equal((await v.request(link[1])).status, 404);
  assert.equal((await v.request('/merchant/history/not-a-payment')).status, 404);
});

// ---------------------------------------------------------------------------
// No observation cards and no unsupported claims
// ---------------------------------------------------------------------------

test('observations are named as rule-based demo heuristics, not AI insights', async function() {
  const v = visitor();
  await v.request('/home');
  // The redesign removed the rule-based observation cards; nothing may call sample figures AI.
  for (const html of [(await report(v, 'felicia-chicken-rice')).html, (await results(v, 'felicia-chicken-rice')).html]) {
    assert.ok(!html.includes('AI Insights'), 'hardcoded figures must not be called AI');
    assert.ok(!/Demo observations/.test(html), 'observation cards are gone');
    assert.ok(!/insight-badge/.test(html));
    assert.ok(!/confidence/i.test(html), 'no confidence claim without a model behind it');
  }
});

test('no observation asserts a sales lift, return-visit or perceived-value figure', async function() {
  const v = visitor();
  await v.request('/home');
  // Check across merchants and every merchant page that shows figures.
  for (const merchantId of ['felicia-chicken-rice', 'green-bowl', 'woodlands-noodle-bar', 'northside-wraps', 'spice-lane']) {
    for (const html of [(await report(v, merchantId)).html, (await results(v, merchantId)).html,
                        (await v.request('/merchant/offer')).html]) {
      for (const claim of [
        /lifts? slow-period sales/i, /15–25%/, /30–40%/, /2–3×/,
        /higher next-visit rate/i, /perceived value/i, /well-positioned for repeat/i,
        /historically/i, /could outperform/i, /drives strong return visits/i
      ]) {
        assert.doesNotMatch(html, claim, merchantId + ' must not assert: ' + claim);
      }
    }
  }
});

test('an observation about live payments reflects what was actually recorded', async function() {
  const v = visitor();
  await v.request('/home');
  const before = (await results(v, 'felicia-chicken-rice')).html;
  assert.match(before, /No payments recorded yet/);
  assert.match(before, /Payments<\/small><b>0<\/b>/);

  await pay(v, 'felicia-chicken-rice', '6.00');
  const after = (await results(v, 'felicia-chicken-rice')).html;
  assert.ok(!after.includes('No payments recorded yet'));
  assert.match(after, /Payments<\/small><b>1<\/b>/);
  assert.match(after, /<b>Direct Scan<\/b><small>1 payment · \$6\.00/);
});

// ---------------------------------------------------------------------------
// Safe rendering of merchant-controlled text
// ---------------------------------------------------------------------------

test('merchant-controlled feed text is escaped, never injected as HTML', async function() {
  const viewsDir = path.join(__dirname, '..', 'views');
  const files = fs.readdirSync(viewsDir).filter(function(name) { return /^merchant-.*\.ejs$/.test(name); })
    .map(function(name) { return path.join(viewsDir, name); })
    .concat(fs.readdirSync(path.join(viewsDir, 'partials')).filter(function(name) { return /^merchant-.*\.ejs$/.test(name); })
      .map(function(name) { return path.join(viewsDir, 'partials', name); }));
  assert.ok(files.length >= 10, 'expected the merchant templates, found ' + files.length);
  // The only unescaped output a merchant template may contain is a partial include.
  for (const file of files) {
    const unescaped = fs.readFileSync(file, 'utf8').match(/<%-[\s\S]*?%>/g) || [];
    for (const tag of unescaped) {
      assert.match(tag, /^<%-\s*include\(/, 'unexpected unescaped output in ' + path.basename(file) + ': ' + tag);
    }
  }
  // Render a payment row with hostile strings and confirm they come back inert.
  const hostile = '<img src=x onerror=alert(1)>';
  const rowFile = path.join(viewsDir, 'partials', 'merchant-payment-row.ejs');
  const rendered = ejs.render(fs.readFileSync(rowFile, 'utf8'), {
    p: { id: hostile, source: 'SMART_MATCH', itemName: hostile, date: hostile, time: hostile, displayAmount: hostile },
    sourceLabels: { SMART_MATCH: 'Smart Match' }, showDate: true
  }, { filename: rowFile });
  assert.ok(!rendered.includes(hostile), 'hostile merchant text must not appear unescaped');
  // The escaped form legitimately contains the words as inert text, so assert on the tag itself:
  // no <img element may be created, which is what an injection would have to produce.
  assert.ok(!/<img\b/i.test(rendered), 'no element may be injected from merchant-controlled text');
  assert.match(rendered, /&lt;img src=x onerror=alert\(1\)&gt;/, 'hostile text must be rendered escaped');
  // The same holds on a live page for a stored reward label.
  const v = visitor();
  await v.request('/home');
  campaign('felicia-chicken-rice').rewardLabel = hostile;
  await v.request('/merchant?merchantId=felicia-chicken-rice');
  const offer = (await v.request('/merchant/offer')).html;
  assert.ok(!offer.includes(hostile));
  assert.ok(!/<img src=x/i.test(offer));
});

// ---------------------------------------------------------------------------
// Reset
// ---------------------------------------------------------------------------

test('Reset Demo clears the live report figures and leaves the illustrative baseline intact', async function() {
  const v = visitor();
  await v.request('/home');
  await pay(v, 'felicia-chicken-rice', '6.00');
  let html = (await results(v, 'felicia-chicken-rice')).html;
  assert.equal(liveFeedRowCount(html), 1);
  assert.match(html, /Payments<\/small><b>1<\/b>/);

  await v.request('/reset-demo', {});
  html = (await results(v, 'felicia-chicken-rice')).html;
  assert.equal(liveFeedRowCount(html), 0, 'reset must clear the live feed');
  assert.equal(liveFeedRowCount((await history(v, 'felicia-chicken-rice')).html), 0);
  assert.match(html, /Payments<\/small><b>0<\/b>/);
  assert.match(html, /Sales<\/small><b>\$0\.00<\/b>/);
  assert.match((await report(v, 'felicia-chicken-rice')).html, /Sample payments<\/small><b>494<\/b>/, 'the illustrative baseline survives reset');
});

function visitor() { return withBrowserOrigin(rawVisitor()); }
