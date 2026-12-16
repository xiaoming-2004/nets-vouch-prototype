// UI only. Preferences, payments and decisions belong to the server session.
function wait(milliseconds) {
  return new Promise(function(resolve) { window.setTimeout(resolve, milliseconds); });
}

(function trackVisualViewport() {
  // Phones: an open keyboard (or collapsing toolbars) shrinks the visual viewport without resizing
  // the layout viewport on iOS Safari and current Chrome. Expose that space to CSS so fixed sheets
  // can stay above the keyboard and size themselves to what is actually visible. Pinch-zoom is
  // ignored, so zooming never squashes a sheet.
  const viewport = window.visualViewport;
  if (!viewport) return;
  const root = document.documentElement;
  let frame = 0;
  function update() {
    frame = 0;
    if (Math.abs(viewport.scale - 1) > 0.01) return;
    const keyboard = Math.max(0, Math.round(window.innerHeight - viewport.height - viewport.offsetTop));
    root.style.setProperty('--vv-height', Math.round(viewport.height) + 'px');
    root.style.setProperty('--keyboard-inset', keyboard + 'px');
  }
  function schedule() { if (!frame) frame = window.requestAnimationFrame(update); }
  viewport.addEventListener('resize', schedule);
  viewport.addEventListener('scroll', schedule);
  update();
})();

(function keepFocusClearOfStickyBars() {
  // Phones scroll the page under a sticky header and tab bar. Chrome honours scroll-padding when
  // focus moves, Safari does not, so a field reached with Tab (or a keyboard's next/previous
  // arrows) could sit hidden behind either bar. Nudge the page just enough to show it.
  const header = document.querySelector('.app-header');
  const nav = document.querySelector('.navigation');
  if (!header || !nav) return;
  document.addEventListener('focusin', function(event) {
    const el = event.target;
    if (!(el instanceof Element) || el.closest('.app-header, .navigation, .result-sheet, .onboard-overlay, dialog')) return;
    if (getComputedStyle(nav).position !== 'sticky') return;
    window.requestAnimationFrame(function() {
      const viewport = window.visualViewport;
      const visibleTop = Math.max(header.getBoundingClientRect().bottom, viewport ? viewport.offsetTop : 0);
      const visibleBottom = Math.min(nav.getBoundingClientRect().top, viewport ? viewport.offsetTop + viewport.height : window.innerHeight);
      const box = el.getBoundingClientRect();
      const gap = 12;
      if (box.top < visibleTop + gap) window.scrollBy(0, box.top - visibleTop - gap);
      else if (box.bottom > visibleBottom - gap && box.height < visibleBottom - visibleTop - 2 * gap) window.scrollBy(0, box.bottom - visibleBottom + gap);
    });
  });
})();

(function initDemoQr() {
  // Demo scan: no camera, no permission prompt. Activating the QR submits the server-rendered
  // merchant to POST /scan, which validates it and opens the existing payment review.
  const form = document.querySelector('[data-demo-scan]');
  const button = form && form.querySelector('[data-demo-qr]');
  if (!form || !button) return;
  const status = document.getElementById('camera-status');
  const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let activated = false;
  form.addEventListener('submit', function(event) {
    event.preventDefault();
    if (activated) return;
    activated = true;
    button.classList.add('is-recognised');
    button.setAttribute('aria-disabled', 'true');
    if (status) status.textContent = 'QR recognised — opening payment review…';
    window.setTimeout(function() { form.submit(); }, reduce ? 150 : 650);
  });
}());

function initMerchantMap() {
  const el = document.querySelector('.match-map:not([data-map-ready])');
  if (!el || typeof L === 'undefined') return;
  const lat = Number(el.dataset.lat);
  const lng = Number(el.dataset.lng);
  if (!lat || !lng) return;
  el.setAttribute('data-map-ready', '1');
  const map = L.map(el, {
    center: [lat, lng], zoom: 17,
    zoomControl: false, scrollWheelZoom: false, attributionControl: true,
    dragging: !L.Browser.mobile, tap: false
  });
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' }).addTo(map);
  const pin = L.divIcon({ html: '<div class="map-pin"></div>', iconSize: [28, 36], iconAnchor: [14, 36], className: '' });
  const label = document.createElement('span');
  label.textContent = el.dataset.name;
  if (el.dataset.address) {
    label.appendChild(document.createElement('br'));
    const address = document.createElement('small');
    address.textContent = el.dataset.address;
    label.appendChild(address);
  }
  // Leaflet's default popup maxWidth is 300px, which with its own padding renders ~329px wide and
  // is centred on the marker - wider than the card's map on a phone, so a long address was cut off
  // at the map's right edge. Bind it to the map's actual width instead, leaving room for the
  // rounded corners and the "Open in Google Maps" control.
  const popupMaxWidth = Math.max(150, Math.round(el.clientWidth) - 48);
  L.marker([lat, lng], { icon: pin }).addTo(map)
    .bindPopup(label, { closeButton: false, className: 'map-popup', maxWidth: popupMaxWidth, autoPan: false })
    .openPopup();
}

// ---------------------------------------------------------------------------
// Google map for a real merchant (Maps JavaScript API). The page holds only the DESTINATION: the visitor's
// origin never goes into the SDK URL, the map or the DOM. The SDK is loaded once and every card - including
// one swapped in later by a match request - is initialised by initGoogleMap(). If the key is missing, the SDK
// fails, auth fails or the quota is spent, the map is hidden and the card keeps its address and Maps link.
//
// Advanced markers need a map ID; Google's documented development ID "DEMO_MAP_ID" is used.
// ---------------------------------------------------------------------------
const GOOGLE_MAP_ID = 'DEMO_MAP_ID';
const GOOGLE_MAPS_SDK_TIMEOUT_MS = 10000;
let googleMapsSdk = null;
let googleMapsFailed = false;

function showMapFallback(el) {
  el.hidden = true;
  if (el.parentNode) el.parentNode.classList.add('map-failed');
  const note = el.parentNode && el.parentNode.querySelector('[data-map-fallback]');
  if (note) note.hidden = false;
}

function failAllGoogleMaps() {
  googleMapsFailed = true;
  document.querySelectorAll('.google-map').forEach(showMapFallback);
}
// Called by the Maps SDK when the key is rejected, restricted or out of quota.
window.gm_authFailure = failAllGoogleMaps;

function loadGoogleMapsSdk(key) {
  if (googleMapsSdk) return googleMapsSdk;
  googleMapsSdk = new Promise(function(resolve, reject) {
    const timer = setTimeout(function() { reject(new Error('Maps SDK timed out')); }, GOOGLE_MAPS_SDK_TIMEOUT_MS);
    window.__vouchGoogleMapsReady = function() { clearTimeout(timer); resolve(window.google.maps); };
    const script = document.createElement('script');
    script.async = true;
    script.src = 'https://maps.googleapis.com/maps/api/js?key=' + encodeURIComponent(key) +
      '&loading=async&v=weekly&callback=__vouchGoogleMapsReady';
    script.onerror = function() { clearTimeout(timer); reject(new Error('Maps SDK failed to load')); };
    document.head.appendChild(script);
  });
  googleMapsSdk.catch(function() { googleMapsFailed = true; });
  return googleMapsSdk;
}

async function initGoogleMap() {
  const el = document.querySelector('.google-map:not([data-map-ready])');
  if (!el) return;
  el.setAttribute('data-map-ready', '1');
  const lat = Number(el.dataset.lat);
  const lng = Number(el.dataset.lng);
  const key = el.dataset.mapKey;
  if (googleMapsFailed || !key || !Number.isFinite(lat) || !Number.isFinite(lng)) return showMapFallback(el);
  try {
    await loadGoogleMapsSdk(key);
    const maps = await google.maps.importLibrary('maps');
    const marker = await google.maps.importLibrary('marker');
    if (!el.isConnected) return;               // the card was replaced while the SDK was loading
    const position = { lat: lat, lng: lng };
    const map = new maps.Map(el, { center: position, zoom: 17, mapId: GOOGLE_MAP_ID, disableDefaultUI: true,
      zoomControl: true, gestureHandling: 'cooperative', clickableIcons: false });
    new marker.AdvancedMarkerElement({ map: map, position: position, title: el.dataset.name || '' });
    el.setAttribute('data-map-state', 'ready');
  } catch (error) {
    if (el.isConnected) showMapFallback(el);
  }
  initGoogleMap();                              // a further uninitialised card, if any
}

// ---------------------------------------------------------------------------
// Optional merchant photo. Only requested when the server marked the card (GOOGLE_PLACE_PHOTOS_ENABLED); the
// card is already on screen with the initial-letter placeholder, which stays on any failure.
// ---------------------------------------------------------------------------
async function initMerchantPhoto() {
  const box = document.querySelector('.result-photo[data-photo-lazy]:not([data-photo-started])');
  if (!box) return;
  box.setAttribute('data-photo-started', '1');
  try {
    const response = await fetch(box.dataset.photoLazy, { credentials: 'same-origin', cache: 'no-store' });
    if (response.status !== 200) return;
    const info = await response.json();
    if (!info || typeof info.src !== 'string' || info.src.indexOf('/smart-match/photo/') !== 0 || !box.isConnected) return;
    const img = document.createElement('img');
    img.alt = box.dataset.photoAlt || '';
    img.width = 72; img.height = 72; img.decoding = 'async';
    img.onload = function() {
      box.classList.remove('is-empty');
      const credit = box.closest('.match-card') && box.closest('.match-card').querySelector('[data-photo-credit]');
      if (credit && Array.isArray(info.attributions) && info.attributions.length) {
        credit.textContent = 'Photo: ';
        info.attributions.forEach(function(a, i) {
          if (i) credit.appendChild(document.createTextNode(', '));
          if (a.uri && /^https:\/\//.test(a.uri)) {
            const link = document.createElement('a');
            link.href = a.uri; link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = a.name;
            credit.appendChild(link);
          } else credit.appendChild(document.createTextNode(a.name));
        });
        credit.hidden = false;
      }
    };
    img.onerror = function() { img.remove(); };
    box.insertBefore(img, box.firstChild);
    img.src = info.src;
  } catch (error) { /* the placeholder stays */ }
}

function initMatchExtras() {
  initMerchantMap();
  initGoogleMap();
  initMerchantPhoto();
}

// Concise, non-blocking client-side trace for diagnosing Smart Match end-to-end (Sprint 1.8
// Step 24). There is no separate popup/modal in this app - the recommendation renders into
// the #smart-match `[data-match-region]` container on the Home page, swapped in below.
function smartMatchDebug(message) { console.info('Smart Match: ' + message); }

const matchRegion = document.querySelector('[data-match-region]');

// The visitor's origin lives ONLY in this page's memory. It is posted in the body of each active
// discovery request and is never stored by the server, put in a URL, or written to storage.
//   { latitude, longitude, accuracy, acquiredAt }  - the device position, or  { demo: true } - the demo location.
let browserOrigin = null;
let pendingOrigin = null;
// Curated fictional merchants are used ONLY after an explicit tap on "Use demo merchants" (page memory only).
let demoMerchantsChosen = false;
// Within this open page a position is reused for this long, if it is accurate enough (or the visitor chose an
// approximate one). Nothing about the location outlives the page.
const ORIGIN_REUSE_MS = 2 * 60 * 1000;

function originIsRecent() {
  if (!browserOrigin) return false;
  if (browserOrigin.demo) return true;
  return Date.now() - browserOrigin.acquiredAt < ORIGIN_REUSE_MS && (browserOrigin.accuracy <= 1000 || browserOrigin.approximateChosen === true);
}

// Only what the server needs: never the acquisition time or page-only flags.
function originPayload() {
  if (!browserOrigin) return {};
  if (browserOrigin.demo) return { demo: true };
  return { latitude: browserOrigin.latitude, longitude: browserOrigin.longitude, accuracy: browserOrigin.accuracy };
}

// Asks the device for its CURRENT position - never a cached one (maximumAge: 0). Resolves the
// coordinates and accuracy, or null on any failure. Never guesses a location on the user's behalf.
function requestCurrentPosition() {
  return new Promise(function(resolve) {
    if (!navigator.geolocation) { smartMatchDebug('geolocation unsupported'); return resolve(null); }
    navigator.geolocation.getCurrentPosition(function(position) {
      smartMatchDebug('geolocation success (accuracy: ' + Math.round(position.coords.accuracy) + 'm)');
      resolve({ latitude: position.coords.latitude, longitude: position.coords.longitude,
        accuracy: Math.round(position.coords.accuracy), acquiredAt: Date.now() });
    }, function() { smartMatchDebug('geolocation denied/failed'); resolve(null); }, {
      enableHighAccuracy: true, maximumAge: 0, timeout: 10000
    });
  });
}

// 'ready' | 'needed' (no position) | 'imprecise' (accuracy worse than 1,000 m: the visitor chooses).
async function prepareOrigin(forceNew) {
  if (originIsRecent() && !forceNew) return 'ready';
  const position = await requestCurrentPosition();
  if (!position) return 'needed';
  if (position.accuracy > 1000) { pendingOrigin = position; return 'imprecise'; }
  browserOrigin = position;
  return 'ready';
}

function stateCard(icon, title, body, buttons) {
  clearMatchingStages();
  matchRegion.innerHTML = '<section class="card state-card reveal"><div class="state-icon" aria-hidden="true">' + icon +
    '</div><h2>' + title + '</h2><p>' + body + '</p>' + buttons + '</section>';
  matchRegion.setAttribute('aria-busy', 'false');
}
const PIN_ICON = '<svg viewBox="0 0 24 24"><path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/></svg>';

function renderLocationImprecise() {
  const metres = pendingOrigin ? pendingOrigin.accuracy : 0;
  const canContinue = metres <= 5000;
  stateCard(PIN_ICON, 'Location not precise enough',
    'Your device could only place you within about ' + metres.toLocaleString('en-US') + ' m, so nearby distances would be unreliable.',
    '<button class="button" type="button" data-retry-location>Try again</button>' +
    (canContinue ? '<button class="text-button" type="button" data-continue-approx>Continue with approximate location</button>' : '') +
    '<button class="text-button" type="button" data-use-demo-location>Use demo location</button>');
}

function renderLocationNeeded() {
  stateCard(PIN_ICON, 'Location needed', 'We use your location to find places nearby.',
    '<button class="button" type="button" data-retry-location>Try again</button>' +
    '<button class="text-button" type="button" data-use-demo-location>Use demo location</button>');
}

// Loading copy only - no fake progress. If the match takes a while (e.g. preference checks),
// the message changes so the app never looks frozen. Backend timing is untouched.
let matchingStageTimer = null;
function clearMatchingStages() {
  if (matchingStageTimer) { window.clearTimeout(matchingStageTimer); matchingStageTimer = null; }
}
function matchingMarkup(again) {
  return '<div class="matching"><div class="matching-spinner" aria-hidden="true"></div><h2 data-matching-title>' +
    (again ? 'Finding something better…' : 'Finding nearby places…') + '</h2><p data-matching-sub>' +
    (again ? 'Using your feedback' : 'Checking what\'s around you right now') +
    '</p><div class="skeleton" aria-hidden="true"><i></i><i></i><i></i></div></div>';
}
function startMatchingStages() {
  clearMatchingStages();
  matchingStageTimer = window.setTimeout(function() {
    const title = matchRegion.querySelector('[data-matching-title]');
    const sub = matchRegion.querySelector('[data-matching-sub]');
    if (title) title.textContent = 'Checking which places fit your preferences…';
    if (sub) sub.textContent = 'Hang tight — this can take a few seconds.';
  }, 4000);
}

// Why a match could not be shown, with actions that restart discovery - never a bare "Return Home".
// status 0 = the request never completed (server unreachable or the connection dropped).
function renderLoadFailure(status) {
  let title = 'We couldn’t load a match';
  let body = 'The request did not complete (' + (status ? 'HTTP ' + status : 'no response from the server') + ').';
  if (status === 0) body = 'Vouch couldn’t reach its server. Check that it is running, then try again.';
  else if (status === 404 || status === 405) body = 'The server did not recognise the match request (HTTP ' + status + '). It may be running an older version of Vouch: restart it, then try again.';
  else if (status === 400) body = 'The server rejected the location sent with the request (HTTP 400). Try again to share your location afresh.';
  else if (status >= 500) body = 'The server hit an error while matching (HTTP ' + status + '). Try again.';
  stateCard('<svg viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 4v5h-5"/></svg>', title, body,
    '<button class="button" type="button" data-retry-search>Try again</button>' +
    '<button class="text-button" type="button" data-use-demo-location>Use demo location</button>' +
    '<button class="text-button" type="button" data-use-demo-merchants>Use demo merchants (fictional)</button>' +
    '<a class="text-button" href="/home">Return Home</a>');
}

// Only an explicit tap on "Use demo location" may put Smart Match at the demo location.
function useDemoLocation() {
  browserOrigin = { demo: true };
  loadMatch(false);
}

// The card on screen while a replacement loads: visibly stale and impossible to act on (inert), with one
// short status line. Without a card, the lightweight skeleton is shown instead.
function markCardStale(again) {
  const card = matchRegion && matchRegion.querySelector('.match-card');
  if (!card) return false;
  closeOpenSheets(null, false);
  card.classList.add('is-stale');
  card.setAttribute('inert', '');
  card.setAttribute('aria-hidden', 'true');
  if (!matchRegion.querySelector('[data-match-refresh]')) {
    matchRegion.insertAdjacentHTML('afterbegin', '<p class="match-refresh" role="status" data-match-refresh><span class="matching-spinner" aria-hidden="true"></span>' +
      (again ? 'Finding something better…' : 'Finding nearby places…') + '</p>');
  }
  return true;
}

function setLoadingNote(text) {
  const sub = matchRegion && matchRegion.querySelector('[data-matching-sub]');
  if (sub) sub.textContent = text;
}

// Only the newest search may change the screen: an older reply is dropped and its request aborted.
let matchGeneration = 0;
let matchController = null;
const PREPARE_WAIT_CAP_MS = 7000;

async function loadMatch(again, extra) {
  if (!matchRegion) return;
  const generation = ++matchGeneration;
  if (matchController) matchController.abort();
  const controller = new AbortController();
  matchController = controller;
  const startedAt = performance.now();
  const timings = {};
  matchRegion.setAttribute('aria-busy', 'true');
  if (!markCardStale(again)) {
    matchRegion.innerHTML = matchingMarkup(again);
    startMatchingStages();
  }
  const needLocation = !demoMerchantsChosen && !originIsRecent();
  // The craving needs no location, so it is interpreted while the device finds the position.
  const prepared = needLocation ? fetch('/smart-match/prepare', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(Object.assign({ fresh: !again }, extra && extra.continueAnyway ? { continueAnyway: true } : {}))
  }).then(function(response) { timings.prepare = Math.round(performance.now() - startedAt); return response.status; }, function() { return 0; }) : null;
  if (needLocation) setLoadingNote('Getting your location…');
  const origin = demoMerchantsChosen ? 'ready' : await prepareOrigin(false);
  timings.location = needLocation ? Math.round(performance.now() - startedAt) : 0;
  if (generation !== matchGeneration) return;
  if (origin === 'needed') { renderLocationNeeded(); return; }
  if (origin === 'imprecise') { renderLocationImprecise(); return; }
  if (needLocation) setLoadingNote('Checking what\'s around you right now');
  if (prepared) await Promise.race([prepared, wait(PREPARE_WAIT_CAP_MS)]);
  if (generation !== matchGeneration) return;
  try {
    const payload = Object.assign({}, demoMerchantsChosen ? {} : originPayload(), { fresh: !again }, demoMerchantsChosen ? { demoMerchants: true } : {}, extra || {});
    const requestStarted = performance.now();
    const response = await fetch('/smart-match/result', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: controller.signal
    });
    smartMatchDebug('result request status: ' + response.status);
    const reply = { ok: response.ok, status: response.status, text: await response.text() };
    timings.server = Math.round(performance.now() - requestStarted);
    if (generation !== matchGeneration) return;
    clearMatchingStages();
    // The server answers a failed match with its own recovery state (HTML with a specific reason and
    // actions), even for a 500. Anything else that is not OK is a transport/version problem.
    if (!reply.ok && reply.text.indexOf('class="card empty') === -1) { renderLoadFailure(reply.status); return; }
    const renderStarted = performance.now();
    matchRegion.innerHTML = reply.text;
    const card = matchRegion.querySelector('[data-merchant-id]');
    timings.render = Math.round(performance.now() - renderStarted);
    smartMatchDebug('recommendation rendered: ' + (card ? 'yes (' + card.dataset.merchantId + ')' : 'no (empty state)'));
    smartMatchDebug('timings: location ' + timings.location + 'ms, prepare ' + (timings.prepare === undefined ? 'skipped' : timings.prepare + 'ms') +
      ', server ' + timings.server + 'ms, insert ' + timings.render + 'ms, total ' + Math.round(performance.now() - startedAt) + 'ms (status ' + reply.status + ')');
    // Optional extras (maps, photo) start after the card has painted, so they never hold it back.
    window.requestAnimationFrame(function() { window.setTimeout(function() { if (generation === matchGeneration) initMatchExtras(); }, 0); });
  } catch (error) {
    if (generation !== matchGeneration) return;   // replaced by a newer search: nothing to show
    smartMatchDebug('load failed: ' + (error && error.name));
    renderLoadFailure(0);
  } finally {
    if (generation === matchGeneration) { matchRegion.setAttribute('aria-busy', 'false'); matchController = null; }
  }
}
if (matchRegion) {
  matchRegion.addEventListener('click', function(event) {
    if (event.target.closest('[data-retry-search]')) loadMatch(false);
    else if (event.target.closest('[data-retry-location]')) { browserOrigin = null; loadMatch(false); }
    else if (event.target.closest('[data-continue-approx]')) { browserOrigin = pendingOrigin && Object.assign({}, pendingOrigin, { approximateChosen: true }); loadMatch(false); }
    else if (event.target.closest('[data-use-demo-location]')) useDemoLocation();
    else if (event.target.closest('[data-use-demo-merchants]')) { demoMerchantsChosen = true; loadMatch(false); }
    else if (event.target.closest('[data-use-live-merchants]')) { demoMerchantsChosen = false; loadMatch(false); }
    else if (event.target.closest('[data-broaden-search]')) {
      demoMerchantsChosen = false;
      fetch('/recommendation/broaden', { method: 'POST', headers: { 'X-Requested-With': 'smart-match' } }).then(function() { loadMatch(true); }, function() { loadMatch(true); });
    }
    else if (event.target.closest('[data-continue-anyway]')) loadMatch(false, { continueAnyway: true });
  });
}
if (document.querySelector('[data-load-match]')) loadMatch(location.search.includes('matching=again'));
initMatchExtras();

// ---------------------------------------------------------------------------
// Result bottom sheets ("Edit filters" / "Not for me"). Plain <details> elements, so they open and
// close from the keyboard with no JavaScript at all; this only adds the behaviour a sheet needs on
// top of that: one sheet at a time, Escape and backdrop close, focus moved into the panel and
// handed back to the trigger afterwards.
// ---------------------------------------------------------------------------
let sheetReturnFocus = null;

function closeSheet(host, restoreFocus) {
  if (!host || !host.open) return;
  host.open = false;
  const trigger = host.querySelector('summary');
  if (restoreFocus && trigger) trigger.focus();
}

function closeOpenSheets(except, restoreFocus) {
  document.querySelectorAll('.sheet-host[open]').forEach(function(host) {
    if (host !== except) closeSheet(host, restoreFocus);
  });
}

// `toggle` does not bubble, so it is captured at the document level instead of bound per sheet -
// this keeps working for a card that Smart Match swaps in later.
document.addEventListener('toggle', function(event) {
  const host = event.target;
  if (!host.matches || !host.matches('.sheet-host')) return;
  if (!host.open) return;
  closeOpenSheets(host, false);
  sheetReturnFocus = host.querySelector('summary');
  const panel = host.querySelector('.result-sheet-panel');
  if (!panel) return;
  // "Looking for … · Edit" opens the filters straight at the craving field.
  const wanted = host.dataset.focusTarget ? panel.querySelector(host.dataset.focusTarget) : null;
  delete host.dataset.focusTarget;
  const first = wanted || panel.querySelector('input, select, textarea, button, a[href]');
  if (first) first.focus({ preventScroll: true });
  if (wanted && wanted.select) wanted.select();
}, true);

document.addEventListener('click', function(event) {
  const target = event.target;
  if (!target.closest) return;
  if (target.closest('[data-edit-craving]')) {
    const host = document.getElementById('refine');
    if (host) { host.dataset.focusTarget = 'input[name="craving"]'; host.open = true; }
    return;
  }
  if (target.closest('[data-sheet-backdrop], [data-sheet-close]')) {
    closeSheet(target.closest('.sheet-host'), true);
  }
});

document.addEventListener('keydown', function(event) {
  if (event.key !== 'Escape') return;
  const open = document.querySelector('.sheet-host[open]');
  if (open) { event.preventDefault(); closeSheet(open, true); }
});

// A reason button both selects and submits feedback. No extra confirmation.
document.addEventListener('submit', async function(event) {
  const form = event.target;
  if (!form.matches('[data-feedback]')) return;
  event.preventDefault();
  if (form.dataset.busy) return;
  const data = new FormData(form);
  data.set('reason', event.submitter.value);
  form.dataset.busy = 'true';
  markCardStale(true);
  try {
    const response = await fetch(form.action, {
      method: 'POST', headers: { 'X-Requested-With': 'smart-match' },
      body: new URLSearchParams(data)
    });
    if (!response.ok) throw new Error('Feedback state changed');
    await loadMatch(true);
  } catch (error) { window.location.assign('/home'); }
});

const paymentForm = document.querySelector('[data-payment]');
if (paymentForm) {
  const amountInput = paymentForm.querySelector('[name="amount"]');
  const checkbox = paymentForm.querySelector('[name="useCashback"]');
  const eligibility = paymentForm.querySelector('[data-reward-eligibility]');
  function updateTotal() {
    const amount = Number(amountInput ? amountInput.value : paymentForm.dataset.amount);
    const valid = Number.isFinite(amount) && amount > 0 && amount <= 1000;
    const cents = valid ? Math.round(amount * 100) : 0;
    const maximumCashback = Math.max(0, cents - 100);
    const used = checkbox && checkbox.checked ? Math.min(Math.round(Number(paymentForm.dataset.balance) * 100), maximumCashback) : 0;
    const paid = (cents - used) / 100;
    paymentForm.querySelector('[data-purchase-amount]').textContent = '$' + (cents / 100).toFixed(2);
    const creditUsed = paymentForm.querySelector('[data-cashback-used]');
    if (creditUsed) creditUsed.textContent = used > 0 ? '−$' + (used / 100).toFixed(2) : 'Not applied';
    paymentForm.querySelector('[data-nets-total]').textContent = '$' + paid.toFixed(2);
    paymentForm.querySelector('[data-pay-button]').textContent = valid ? 'Pay $' + paid.toFixed(2) : 'Pay';
    if (eligibility) {
      const minimum = Number(eligibility.dataset.minimumSpend);
      const reward = Number(eligibility.dataset.rewardAmount).toFixed(2);
      const merchant = eligibility.dataset.merchantName;
      // A saved Shared Vouch offer: its fixed amount, and not subject to the once-daily rule.
      const shared = eligibility.dataset.sharedFrom !== undefined;
      const sharedLabel = 'Shared Vouch' + (eligibility.dataset.sharedFrom ? ' from ' + eligibility.dataset.sharedFrom : '');
      eligibility.classList.toggle('is-ineligible', valid && amount < minimum);
      if (!valid) {
        eligibility.textContent = shared
          ? sharedLabel + ': earn $' + reward + ' ' + merchant + ' Vouch Credit · Spend $' + minimum.toFixed(2) + '+ and keep at least $1 paid with NETS.'
          : 'Earn $' + reward + ' ' + merchant + ' Vouch Credit. Once daily · Spend $' + minimum.toFixed(2) + '+ and keep at least $1 paid with NETS.';
      } else if (amount < minimum) {
        eligibility.textContent = "This payment won't earn Vouch Credit. Minimum spend is $" + minimum.toFixed(2) + '.';
      } else if (paid < 1) {
        eligibility.textContent = "This payment won't earn Vouch Credit. Keep at least $1 paid with NETS.";
      } else {
        eligibility.textContent = "You'll earn $" + reward + ' ' + merchant + ' Vouch Credit' + (shared ? ' (' + sharedLabel + ').' : '.');
      }
    }
  }
  paymentForm.addEventListener('input', updateTotal);
  updateTotal();
}

// Every share action uses the same Vouch link and the same words (data-share-text, set by the server).
// Native sharing where the browser has it; WhatsApp and Telegram open their share pages; Copy link
// copies. If copying is blocked, the link is shown selected so it can be copied by hand. Cancelling
// any of these changes nothing: the Vouch was already created before this page loaded.
const shareGrid = document.querySelector('[data-share-path]');
if (shareGrid) {
  const shareLink = new URL(shareGrid.dataset.sharePath, window.location.origin).href;
  const shareText = shareGrid.dataset.shareText || ('I Vouched for ' + shareGrid.dataset.shareMerchant + ' on Vouch.');
  const shareStatus = shareGrid.querySelector('.share-status');
  const say = function(message) {
    if (!shareStatus) return;
    shareStatus.removeAttribute('data-idle');
    shareStatus.textContent = message;
  };
  function showLinkToCopy() {
    const box = shareGrid.querySelector('[data-share-fallback]');
    const input = shareGrid.querySelector('[data-share-fallback-input]');
    if (!box || !input) return;
    input.value = shareLink;
    box.hidden = false;
    input.focus();
    input.select();
    say('Copy the link below to share it.');
  }
  async function copyShareLink() {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(shareLink);
        return true;
      }
    } catch (error) { /* fall through to the older copy method */ }
    try {
      const input = document.createElement('textarea');
      input.value = shareLink; input.setAttribute('readonly', ''); input.style.position = 'fixed'; input.style.opacity = '0';
      document.body.appendChild(input); input.select();
      const copied = document.execCommand('copy');
      input.remove();
      return Boolean(copied);
    } catch (error) {
      return false;
    }
  }
  async function copyOrShow(doneMessage) {
    if (await copyShareLink()) say(doneMessage);
    else showLinkToCopy();
  }
  shareGrid.addEventListener('click', async function(event) {
    const button = event.target.closest('[data-share-platform]');
    if (!button) return;
    const platform = button.dataset.sharePlatform;
    if (platform === 'native') {
      if (navigator.share) {
        try {
          await navigator.share({ title: shareGrid.dataset.shareTitle || 'Vouch', text: shareText, url: shareLink });
          // The promise only says the link reached the chosen app, not that a friend received it.
          say('Link passed to your chosen app. Your Vouch stays saved.');
        } catch (error) {
          if (error && error.name === 'AbortError') say('Sharing cancelled. Your Vouch is still saved.');
          else await copyOrShow('Sharing isn\u2019t available here, so the link was copied.');
        }
      } else {
        await copyOrShow('Link copied. Paste it to a friend.');
      }
      return;
    }
    if (platform === 'copy') {
      await copyOrShow('Link copied.');
      return;
    }
    const shareUrl = platform === 'whatsapp'
      ? 'https://wa.me/?text=' + encodeURIComponent(shareText + ' ' + shareLink)
      : 'https://t.me/share/url?url=' + encodeURIComponent(shareLink) + '&text=' + encodeURIComponent(shareText);
    // Opened without the 'noopener' feature (which makes window.open return null even on success),
    // then detached from this page by hand.
    const opened = window.open(shareUrl, '_blank');
    if (opened) { try { opened.opener = null; } catch (error) { /* already detached */ } }
    // Opening the app's page is not a share: the message is sent (or not) over there.
    if (opened) say((platform === 'whatsapp' ? 'WhatsApp' : 'Telegram') + ' opened in a new tab. Send the message there.');
    else await copyOrShow('Couldn\u2019t open the app, so the link was copied.');
  });
}

// Capture the clicked action BEFORE disabling controls. Keeps Vouch/Skip values intact.
document.addEventListener('submit', function(event) {
  const form = event.target;
  if (form.matches('[data-confirm-reset]') && !form.dataset.confirmed) {
    event.preventDefault();
    const dialog = document.querySelector('[data-reset-dialog]');
    if (dialog && typeof dialog.showModal === 'function') {
      dialog.addEventListener('close', function() {
        if (dialog.returnValue !== 'confirm') return;
        form.dataset.confirmed = 'true';
        HTMLFormElement.prototype.submit.call(form);
      }, { once: true });
      dialog.showModal();
    } else if (window.confirm('Reset the entire demo? This clears all active visitor sessions and live demo data.')) {
      HTMLFormElement.prototype.submit.call(form);
    }
    return;
  }
  if (!form.matches('[data-single-submit], [data-payment], [data-scan]')) return;
  event.preventDefault();
  if (form.dataset.busy) return;
  if (!form.reportValidity()) return;
  if (form.matches('[data-payment]')) {
    const input = form.querySelector('[name="amount"]');
    if (input && (!/^\d+(\.\d{1,2})?$/.test(input.value.trim()) || Number(input.value) > 1000 || Number(input.value) <= 0)) {
      input.setCustomValidity('Enter $0.01–$1,000 with up to two decimal places.');
      input.reportValidity();
      input.addEventListener('input', function() { input.setCustomValidity(''); }, { once: true });
      return;
    }
  }
  form.dataset.busy = 'true';
  if (event.submitter && event.submitter.name) {
    const action = document.createElement('input');
    action.type = 'hidden'; action.name = event.submitter.name; action.value = event.submitter.value;
    form.appendChild(action);
  }
  form.querySelectorAll('button[type="submit"]').forEach(function(button) { button.disabled = true; });
  let delay = 0;
  if (form.matches('[data-payment], [data-scan]')) {
    form.classList.add('is-processing');
    const status = form.querySelector('.form-status');
    status.textContent = form.matches('[data-scan]') ? 'Scanning...' : 'Processing NETS payment...';
    delay = form.matches('[data-scan]') ? 900 : 800;
  }
  window.setTimeout(function() { HTMLFormElement.prototype.submit.call(form); }, delay);
});

// A cached page must not leave its buttons disabled when the user returns.
window.addEventListener('pageshow', function(event) {
  if (event.persisted) window.location.reload();
});

// Simulated iOS status bar clock (presentation only).
const statusTime = document.querySelector('[data-status-time]');
if (statusTime) {
  const renderTime = function() {
    const now = new Date();
    statusTime.textContent = now.getHours() + ':' + String(now.getMinutes()).padStart(2, '0');
  };
  renderTime();
  window.setInterval(renderTime, 30000);
}

// Close the header account menu when tapping anywhere outside it.
document.addEventListener('click', function(event) {
  document.querySelectorAll('.account-menu[open]').forEach(function(menu) {
    if (!menu.contains(event.target)) menu.removeAttribute('open');
  });
});

// History source filter: changing the dropdown reloads the list straight away (the noscript Show
// button is the fallback).
document.addEventListener('change', function(event) {
  const select = event.target.closest('[data-auto-submit] select');
  if (!select) return;
  const form = select.closest('form');
  if (form) form.submit();
});


// ---------------------------------------------------------------------------
// Merchant area. Every control here works without JavaScript; this only adds conveniences.
// ---------------------------------------------------------------------------
// Change shop: filter the list by name as the merchant types.
document.addEventListener('input', function(event) {
  const input = event.target.closest && event.target.closest('[data-shop-filter]');
  if (!input) return;
  const form = input.closest('[data-shop-chooser]');
  const query = input.value.trim().toLowerCase();
  let shown = 0;
  form.querySelectorAll('.m-shop-option').forEach(function(option) {
    const match = !query || option.dataset.shopName.indexOf(query) !== -1;
    option.hidden = !match;
    if (match) shown += 1;
  });
  const empty = form.querySelector('[data-shop-filter-empty]');
  if (empty) empty.hidden = shown > 0;
});

// Edit offer: the custom description field appears only with "Custom…", and the preview and the
// cost upper bound follow the numbers as they are typed (the server recomputes on save).
function offerMoney(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return '$0';
  return '$' + (Number.isInteger(amount) ? String(amount) : amount.toFixed(2));
}
function refreshOfferForm(form) {
  const field = function(name) { const el = form.elements[name]; return el ? el.value : ''; };
  const preview = form.querySelector('[data-offer-preview]');
  if (preview) preview.textContent = 'Spend ' + offerMoney(field('minimumEligibleSpend')) + ', earn ' + offerMoney(field('rewardAmount')) + ' credit for a future visit.';
  const fee = Number(form.dataset.fee) || 0;
  const budget = Math.max(0, Number(field('maxRewardBudgetPerDay')) || 0);
  const fees = Math.round(Math.max(0, Number(field('maxRewardedPaymentsPerDay')) || 0) * fee * 100) / 100;
  const set = function(selector, value) { const el = form.querySelector(selector); if (el) el.textContent = '$' + value.toFixed(2); };
  set('[data-cost-budget]', budget);
  set('[data-cost-fees]', fees);
  set('[data-cost-total]', Math.round((budget + fees) * 100) / 100);
}
document.addEventListener('input', function(event) {
  const form = event.target.closest && event.target.closest('[data-offer-form]');
  if (form && event.target.type === 'number') refreshOfferForm(form);
});
document.addEventListener('change', function(event) {
  const radio = event.target.closest && event.target.closest('[data-offer-form] input[name="rewardLabel"]');
  if (!radio) return;
  const custom = document.getElementById('rewardCustomInput');
  if (!custom) return;
  custom.hidden = radio.value !== '__custom__';
  if (radio.value === '__custom__') custom.focus();
});
