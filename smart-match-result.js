// Smart Match RESULT presentation helpers (UI support only - no discovery, ranking, payment or
// reward logic). Everything here runs AFTER the existing logic has chosen the merchant.
//
//  - demoVouchCount: a stable, clearly-simulated demo Vouch count for display only.
//  - buildWalkingDirections: a universal Google Maps walking-directions URL (no key) opened when the
//    result map is tapped. Google computes the route and time; nothing is estimated here.
//  - merchant photo (OFF unless GOOGLE_PLACE_PHOTOS_ENABLED=true): one Place Details (photos only, Essentials
//    IDs Only) lookup, then one Place Photos media request, only for the displayed Google merchant. Any
//    photo Google returns for that exact Place ID is acceptable (owner or contributor) and its author
//    attribution is shown. Photo names are never cached (Google: "You cannot cache a photo name"). The
//    image is proxied by the server so GOOGLE_PLACES_API_KEY never reaches the browser.
//  - map helpers: the destination (and only the destination) for the browser-side Maps JavaScript map.

const PLACE_DETAILS_URL = 'https://places.googleapis.com/v1/places/';
const PLACES_MEDIA_URL = 'https://places.googleapis.com/v1/';
const MAPS_DIRECTIONS_URL = 'https://www.google.com/maps/dir/';
const PHOTO_LOOKUP_TIMEOUT_MS = 2500;
const PHOTO_MEDIA_TIMEOUT_MS = 5000;
const PHOTO_MAX_PX = 480;
const PHOTO_MAX_BYTES = 2 * 1024 * 1024;
const DEMO_VOUCH_MIN = 20;
const DEMO_VOUCH_SPAN = 281; // 20-300


// ---------------------------------------------------------------------------
// Demo Vouch count. SIMULATED sample social proof for the Open House prototype - not live data,
// not a rating, and never read by ranking. FNV-1a over the stable merchant ID keeps it identical
// across refreshes and sessions (no random numbers). Real Payment-Verified Vouches made in the demo
// are added on top by the caller.
// ---------------------------------------------------------------------------
function demoVouchCount(merchantId) {
  let hash = 0x811c9dc5;
  const text = String(merchantId || '');
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return DEMO_VOUCH_MIN + (hash % DEMO_VOUCH_SPAN);
}

// ---------------------------------------------------------------------------
// Walking directions
// ---------------------------------------------------------------------------
function toLatLng(point) {
  if (!point) return null;
  const latitude = Number(point.latitude);
  const longitude = Number(point.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
      latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return null;
  return latitude + ',' + longitude;
}

// Google documents a Place ID only as "a textual identifier" whose length varies, with no minimum or
// maximum and no stated character set. So there is no length floor and no character whitelist here:
// only what keeps the value safe as a URL path segment and as a resource-name part - a string, non-empty,
// no whitespace, control characters or '/' - plus a generous size bound against abuse (our own limit,
// not Google's).
const PLACE_ID_MAX_LENGTH = 1024;
function isUsablePlaceId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= PLACE_ID_MAX_LENGTH && id !== '.' && id !== '..' &&
    !/[\s\x00-\x1f\x7f\/]/.test(id);
}

// Google's own Place ID - only for Google-sourced merchants, never the app's "google-" prefixed ID.
function googlePlaceIdOf(merchant) {
  if (!merchant || merchant.source !== 'GOOGLE') return null;
  const id = merchant.providerPlaceId;
  return isUsablePlaceId(id) ? id : null;
}

// origin: the visitor's current session coordinates, or null (unknown / demo data) - Google Maps
// then routes from the device's own location. Returns null without valid merchant coordinates.
function buildWalkingDirections(origin, merchant) {
  const destination = toLatLng(merchant && merchant.coordinates);
  if (!destination) return null;
  const from = toLatLng(origin);
  const placeId = googlePlaceIdOf(merchant);
  const maps = new URL(MAPS_DIRECTIONS_URL);
  maps.searchParams.set('api', '1');
  if (from) maps.searchParams.set('origin', from);
  maps.searchParams.set('destination', destination);
  if (placeId) maps.searchParams.set('destination_place_id', placeId);
  maps.searchParams.set('travelmode', 'walking');
  return { mapsUrl: maps.href };
}

// Link to the place on Google Maps by Place ID. It carries no origin and needs no API key; the visitor's
// own Google Maps decides where the route starts.
function buildPlaceLink(merchant) {
  const placeId = googlePlaceIdOf(merchant);
  if (!placeId) return null;
  const maps = new URL('https://www.google.com/maps/search/');
  maps.searchParams.set('api', '1');
  maps.searchParams.set('query', String((merchant && merchant.merchantName) || 'Restaurant'));
  maps.searchParams.set('query_place_id', placeId);
  return { mapsUrl: maps.href };
}

// ---------------------------------------------------------------------------
// Merchant photo (Google Places API (New) - Place Details photos + Place Photos media)
// ---------------------------------------------------------------------------
function isPhotoOfPlace(name, placeId) {
  if (typeof name !== 'string' || !isUsablePlaceId(placeId)) return false;
  const prefix = 'places/' + placeId + '/photos/';
  if (name.indexOf(prefix) !== 0) return false;
  const reference = name.slice(prefix.length);
  return isUsablePlaceId(reference);
}

function cleanAttributions(list) {
  return (Array.isArray(list) ? list : []).map(function(a) {
    const name = a && typeof a.displayName === 'string' ? a.displayName.replace(/[<>]/g, '').trim() : '';
    let uri = a && typeof a.uri === 'string' ? a.uri : '';
    if (uri.indexOf('//') === 0) uri = 'https:' + uri;
    if (!/^https:\/\//.test(uri)) uri = '';
    return name ? { name: name, uri: uri } : null;
  }).filter(Boolean).slice(0, 3);
}

function normaliseName(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Feature gate: with anything other than the exact string "true" there are no photo-related provider calls.
function photosEnabled() {
  return process.env.GOOGLE_PLACE_PHOTOS_ENABLED === 'true';
}

// Browser Maps key (visible to the page by design). Plain key characters only; anything else is ignored.
function browserMapsKey() {
  const key = process.env.GOOGLE_MAPS_BROWSER_KEY;
  return typeof key === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(key) ? key : null;
}

// Destination-only map data for a live Google merchant. Never carries the visitor's origin.
function buildMapData(merchant) {
  const key = browserMapsKey();
  const placeId = googlePlaceIdOf(merchant);
  const point = toLatLng(merchant && merchant.coordinates);
  if (!key || !placeId || !point) return null;
  const parts = point.split(',');
  return { key: key, lat: Number(parts[0]), lng: Number(parts[1]), placeId: placeId };
}

// Any photo Google returns for THIS exact Place ID (owner or customer contributed) is acceptable. The
// first square-friendly one wins, else Google's first. A photo name for another place never qualifies.
function selectPhoto(photos, placeId) {
  const valid = (Array.isArray(photos) ? photos : []).filter(function(p) {
    return p && isPhotoOfPlace(p.name, placeId);
  });
  if (!valid.length) return null;
  const squareFriendly = valid.find(function(p) {
    const w = Number(p.widthPx);
    const h = Number(p.heightPx);
    return w >= 200 && h >= 200 && w / h >= 0.6 && w / h <= 1.8;
  });
  const chosen = squareFriendly || valid[0];
  return { name: chosen.name, attributions: cleanAttributions(chosen.authorAttributions) };
}

// One Place Details request (field mask "photos" only) for the ONE displayed merchant. Nothing is cached:
// the photo name is used immediately and discarded. Never throws; any failure means no photo.
async function lookupMerchantPhoto(merchant, apiKey, timeoutMs) {
  const placeId = googlePlaceIdOf(merchant);
  if (!photosEnabled() || !placeId || !apiKey) return null;
  const controller = new AbortController();
  const timeout = setTimeout(function() { controller.abort(); },
    Math.min(PHOTO_LOOKUP_TIMEOUT_MS, timeoutMs || PHOTO_LOOKUP_TIMEOUT_MS));
  try {
    const response = await fetch(PLACE_DETAILS_URL + encodeURIComponent(placeId), {
      signal: controller.signal,
      headers: { 'X-Goog-Api-Key': apiKey, 'X-Goog-FieldMask': 'photos' }
    });
    if (!response.ok) return null;
    const data = await response.json();
    return selectPhoto(data && data.photos, placeId);
  } catch (error) {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

// A photo name is accepted only when it is a photo of the displayed merchant's own Place ID.
function isPhotoNameForMerchant(name, merchant) {
  return isPhotoOfPlace(name, googlePlaceIdOf(merchant));
}

// Image bytes for one photo of the displayed merchant, fetched server-side. Hosts are fixed: the media
// endpoint on places.googleapis.com, then the https *.googleusercontent.com URL it names. The key is sent
// only to the first.
async function fetchMerchantPhotoBytes(merchant, photoName, apiKey) {
  if (!photosEnabled() || !apiKey || !isPhotoNameForMerchant(photoName, merchant)) return null;
  const controller = new AbortController();
  const timeout = setTimeout(function() { controller.abort(); }, PHOTO_MEDIA_TIMEOUT_MS);
  try {
    const url = PLACES_MEDIA_URL + photoName.split('/').map(encodeURIComponent).join('/') +
      '/media?skipHttpRedirect=true&maxWidthPx=' + PHOTO_MAX_PX + '&maxHeightPx=' + PHOTO_MAX_PX;
    const meta = await fetch(url, { signal: controller.signal, headers: { 'X-Goog-Api-Key': apiKey } });
    if (!meta.ok) return null;
    const info = await meta.json();
    let target;
    try { target = new URL(String(info && info.photoUri || '')); } catch (error) { return null; }
    if (target.protocol !== 'https:' || !/(^|\.)googleusercontent\.com$/.test(target.hostname)) return null;
    const image = await fetch(target.href, { signal: controller.signal, redirect: 'error' });
    const type = image.headers && image.headers.get ? image.headers.get('content-type') || '' : '';
    if (!image.ok || !/^image\//.test(type)) return null;
    const body = Buffer.from(await image.arrayBuffer());
    if (!body.length || body.length > PHOTO_MAX_BYTES) return null;
    return { type: type, body: body };
  } catch (error) {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = {
  demoVouchCount: demoVouchCount,
  buildWalkingDirections: buildWalkingDirections,
  buildPlaceLink: buildPlaceLink,
  buildMapData: buildMapData,
  googlePlaceIdOf: googlePlaceIdOf,
  photosEnabled: photosEnabled,
  browserMapsKey: browserMapsKey,
  selectPhoto: selectPhoto,
  lookupMerchantPhoto: lookupMerchantPhoto,
  isPhotoNameForMerchant: isPhotoNameForMerchant,
  fetchMerchantPhotoBytes: fetchMerchantPhotoBytes,
  clearMerchantPhotoCache: function() {}   // nothing is cached any more; kept so older callers still work
};
