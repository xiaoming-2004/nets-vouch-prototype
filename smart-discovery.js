'use strict';
// Pure helpers for location-first Smart Match discovery (Task 3A). No I/O, no sessions, no provider
// calls: everything here is deterministic so it can be tested without mocks.

const MAX_DISTANCE_METRES = 10000;
const MIN_DISTANCE_METRES = 100;
const DISCOVERY_RUNGS = [1000, 3000, 10000];
// Google discovery requests per search cycle, across every query family and continuation. Failed calls
// count too. The one refinement request after "Doesn't match my request" is separate (REFINEMENT_REQUESTS).
const MAX_DISCOVERY_REQUESTS = 6;
const REFINEMENT_REQUESTS = 1;
const MAX_QUERY_FAMILIES = 3;
const MIN_QUALIFYING_CANDIDATES = 2;

// Search rungs capped by the user's explicit limit. Automatic mode (limit = 10,000 m) uses the full
// ladder; an explicit limit L keeps every smaller rung and ends exactly at L (800 -> [800]).
function planRungs(limitMetres) {
  const limit = Math.min(MAX_DISTANCE_METRES, Math.max(MIN_DISTANCE_METRES, Number(limitMetres) || MAX_DISTANCE_METRES));
  return DISCOVERY_RUNGS.filter(function(rung) { return rung < limit; }).concat([limit]);
}

// The rounds of one search cycle. Every round asks each query family once, at the same radius, so the
// whole schedule always fits MAX_DISCOVERY_REQUESTS and always ends at the selected maximum:
//   1 or 2 families  -> every rung (1 km, 3 km, 10 km: 3 or 6 requests)
//   3 families       -> the first rung, then straight to the maximum (2 rounds x 3 = 6 requests)
// An explicit smaller limit shortens the ladder the same way (800 m -> one round at 800 m).
function planSchedule(limitMetres, familyCount) {
  const rungs = planRungs(limitMetres);
  const families = Math.max(1, Math.min(MAX_QUERY_FAMILIES, Number(familyCount) || 1));
  if (rungs.length * families <= MAX_DISCOVERY_REQUESTS) return rungs;
  return rungs.length > 1 ? [rungs[0], rungs[rungs.length - 1]] : rungs;
}

// Metre limit for a saved profile. `maxDistanceMetres` is authoritative (null = automatic); a legacy
// walking-minutes value is converted at the old 80 m/min only when no metres value exists.
function distanceLimitMetres(profile, metresPerMinute) {
  const perMinute = metresPerMinute || 80;
  if (profile && Number.isFinite(profile.maxDistanceMetres)) {
    return Math.min(MAX_DISTANCE_METRES, Math.max(MIN_DISTANCE_METRES, profile.maxDistanceMetres));
  }
  if (profile && Number.isFinite(profile.maxDistanceMinutes) && profile.maxDistanceMinutes > 0) {
    return Math.min(MAX_DISTANCE_METRES, Math.max(MIN_DISTANCE_METRES, profile.maxDistanceMinutes * perMinute));
  }
  return MAX_DISTANCE_METRES;
}

function hasExplicitDistanceLimit(profile) {
  return distanceLimitMetres(profile) < MAX_DISTANCE_METRES &&
    (Number.isFinite(profile && profile.maxDistanceMetres) || Number.isFinite(profile && profile.maxDistanceMinutes));
}

// Unrounded great-circle distance. Display values are rounded separately; ordering never is.
function straightLineMetres(latitude, longitude, origin) {
  const toRad = Math.PI / 180;
  const dLat = (latitude - origin.latitude) * toRad;
  const dLng = (longitude - origin.longitude) * toRad;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(origin.latitude * toRad) * Math.cos(latitude * toRad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function distanceLabel(metres) {
  const rounded = Math.round(metres);
  return (rounded < 1000 ? rounded + ' m' : (rounded / 1000).toFixed(1) + ' km') + ' straight-line';
}

// Google Text Search only accepts a rectangle as a restriction; this is the box that contains the circle.
function boundingRectangle(origin, radiusMetres) {
  const dLat = radiusMetres / 111320;
  const dLng = radiusMetres / (111320 * Math.max(0.01, Math.cos(origin.latitude * Math.PI / 180)));
  return {
    low: { latitude: origin.latitude - dLat, longitude: origin.longitude - dLng },
    high: { latitude: origin.latitude + dLat, longitude: origin.longitude + dLng }
  };
}

// Closest first by the UNROUNDED distance, then by Place ID so ties are stable.
function compareByDistance(a, b) {
  const da = Number.isFinite(a.distanceExact) ? a.distanceExact : Number.isFinite(a.distanceMetres) ? a.distanceMetres : Infinity;
  const db = Number.isFinite(b.distanceExact) ? b.distanceExact : Number.isFinite(b.distanceMetres) ? b.distanceMetres : Infinity;
  if (da !== db) return da < db ? -1 : 1;
  const ia = String(a.providerPlaceId || a.id || '');
  const ib = String(b.providerPlaceId || b.id || '');
  return ia < ib ? -1 : ia > ib ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Explicit requirements in free text. Deterministic: a model may add detail but can never remove or
// invent a dietary requirement.
// ---------------------------------------------------------------------------
const NEGATORS = '(?:no|not|non|without|never|dont|don\'t|doesn\'t|doesnt|isn\'t|isnt|except|avoid|free of)';
const DIET_TERMS = [
  { diet: 'halal', pattern: '(?:halal|muslim)' },
  { diet: 'vegan', pattern: '(?:vegan|plant[- ]based)' },
  { diet: 'vegetarian', pattern: '(?:vegetarian|veggie|meatless)' }
];
// Constraints this build cannot check against any merchant data.
const UNHANDLED_CONSTRAINT_PATTERN = /\b(allerg\w*|gluten|kosher|lactose|dairy|nut|nuts|peanut|peanuts|shellfish|pescatarian|pescetarian|keto|diabetic|diabetes|sodium|low[- ]carb|sugar[- ]free|diet|dietary)\b/i;
const NO_RESTRICTION_PATTERN = /\b(?:no|without|don'?t have any|dont have any|doesn'?t have any|zero)\s+(?:dietary\s+)?(?:restrictions?|requirements?|preferences?|limits?)\b/gi;
const FILLER_NEGATED_PHRASE = new RegExp('\\b' + NEGATORS + '[\\s-]+(?:\\w+\\s+){0,2}?(?:halal|muslim|vegan|vegetarian|veggie|meatless|plant[- ]based)\\b', 'gi');

const MEAT_EXCLUSION_PATTERN = new RegExp('\\b' + NEGATORS + '[\\s-]+(?:\\w+\\s+){0,2}?(?:pork|beef)\\b|\\b(?:pork|beef)[\\s-]+free\\b', 'gi');

// An EXPLICIT numeric price limit typed by the user ("under $10", "$8 max", "below 15 dollars", "budget S$12").
// A bare number is never read as a price: it needs a currency marker or a budget word. Prices cannot be
// verified for live places, so these are reported to the user and removed from the search words.
const PRICE_LIMIT_PATTERN = new RegExp(
  '(?:\\b(?:under|below|less than|cheaper than|within|up to|upto|at most|no more than|not more than|max(?:imum)?|budget(?: of| is)?)\\s*)?' +
  '(?:(?:s\\$|sgd\\s?|\\$)\\s*\\d+(?:\\.\\d{1,2})?|\\b\\d+(?:\\.\\d{1,2})?\\s*(?:dollars?|bucks?|sgd)\\b)' +
  '(?:\\s*(?:or less|or under|or below|and below|and under|max(?:imum)?|budget|limit))?', 'gi');
const PRICE_BUDGET_WORD_PATTERN = /\b(?:budget(?: of| is)?|max(?:imum)?(?: price)?|price limit)\s*(?:of\s*)?\d+(?:\.\d{1,2})?\b/gi;

function findPriceLimits(rawText) {
  const text = String(rawText || '');
  const found = (text.match(PRICE_LIMIT_PATTERN) || []).concat(text.match(PRICE_BUDGET_WORD_PATTERN) || []);
  return Array.from(new Set(found.map(function(p) { return p.replace(/\s+/g, ' ').trim(); }).filter(Boolean)));
}

function stripPriceLimits(rawText) {
  return String(rawText || '').replace(PRICE_LIMIT_PATTERN, ' ').replace(PRICE_BUDGET_WORD_PATTERN, ' ').replace(/\s+/g, ' ').trim();
}

function detectConstraints(rawText) {
  const text = String(rawText || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const result = { dietary: null, negated: [], unhandled: [], noRestrictions: false, cleanedText: text };
  if (!text) return result;
  let working = text;
  if (NO_RESTRICTION_PATTERN.test(working)) result.noRestrictions = true;
  NO_RESTRICTION_PATTERN.lastIndex = 0;
  working = working.replace(NO_RESTRICTION_PATTERN, ' ');
  // "non-halal", "not halal", "no vegan options": a negated term is NOT a requirement.
  const negatedPhrases = working.match(FILLER_NEGATED_PHRASE) || [];
  negatedPhrases.forEach(function(phrase) {
    DIET_TERMS.forEach(function(entry) {
      if (new RegExp('\\b' + entry.pattern + '\\b', 'i').test(phrase) && result.negated.indexOf(entry.diet) === -1) {
        result.negated.push(entry.diet);
      }
    });
  });
  working = working.replace(FILLER_NEGATED_PHRASE, ' ');
  const found = [];
  DIET_TERMS.forEach(function(entry) {
    if (new RegExp('\\b' + entry.pattern + '\\b', 'i').test(working)) found.push(entry.diet);
  });
  // "vegan" implies vegetarian-suitable; keep the stricter one when both words appear.
  const requirement = found.indexOf('vegan') !== -1 ? 'vegan' : found[0] || null;
  result.dietary = requirement;
  const unhandled = working.match(new RegExp(UNHANDLED_CONSTRAINT_PATTERN.source, 'gi')) || [];
  // Pork and beef are dishes ("roasted pork rice") unless the user is excluding them ("no pork", "beef-free").
  const meatExclusions = working.match(MEAT_EXCLUSION_PATTERN) || [];
  meatExclusions.forEach(function(phrase) { unhandled.push((/pork/i.test(phrase) ? 'pork' : 'beef')); });
  // "diet"/"dietary" alone is not a constraint when the only mention was "no dietary restrictions".
  result.unhandled = Array.from(new Set(unhandled.map(function(w) { return w.toLowerCase(); })));
  result.cleanedText = working.replace(/\s+/g, ' ').trim();
  return result;
}

const UNRESTRICTED_PATTERN = /^(?:any ?thing|some ?thing|whatever|surprise me|i'?m hungry|im hungry|hungry|food|eat|something to eat|anything to eat|anything good|food nearby|anything nearby|something nearby|nearby food|near me|nearby)(?:\s+(?:nearby|near me|is fine|works|please|good|to eat))*$/;
const RESTAURANT_VENUE_PATTERN = /\b(fancy|fine dining|upscale|date night|sit-?down|restaurants?)\b/;
const STALL_VENUE_PATTERN = /\b(hawker|food court|stall|kopitiam|coffee ?shop)\b/;

function detectVenuePreference(text) {
  const t = String(text || '').toLowerCase();
  if (STALL_VENUE_PATTERN.test(t)) return 'stall';
  if (RESTAURANT_VENUE_PATTERN.test(t)) return 'restaurant';
  return 'any';
}

// Deterministic intent used when no interpretation is available. `moodTerm` is the single-select
// food chip (rice, noodles...) or null.
function buildDeterministicIntent(rawText, moodTerm, detected) {
  const info = detected || detectConstraints(rawText);
  const words = info.cleanedText.replace(/[^\p{L}\p{N}\s'-]+/gu, ' ').replace(/\s+/g, ' ').trim();
  const withoutDiet = words.replace(new RegExp('\\b(?:' + NEGATORS + '\\s+)?(?:' + UNHANDLED_CONSTRAINT_PATTERN.source.replace(/^\\b\(|\)\\b$/g, '') + ')\\b(?:[\\s-]+free\\b)?', 'gi'), ' ').replace(/\b(?:halal|muslim|vegan|vegetarian|veggie|meatless|plant[- ]based)\b/gi, ' ')
    .replace(/\s+/g, ' ').trim();
  const parts = [withoutDiet, moodTerm && withoutDiet.indexOf(moodTerm) === -1 ? moodTerm : ''].filter(Boolean);
  const query = parts.join(' ').trim();
  const unrestricted = !moodTerm && (!query || UNRESTRICTED_PATTERN.test(query));
  return {
    searchQuery: unrestricted ? '' : query || 'restaurant',
    cuisineTypes: [],
    dietary: info.dietary,
    venue: detectVenuePreference(words),
    unrestricted: unrestricted,
    source: 'RULES'
  };
}

// ---------------------------------------------------------------------------
// Place classification helpers (evidence only; none of these claims a dish, menu or a stall).
// ---------------------------------------------------------------------------
const FOOD_COURT_NAME_PATTERN = /\b(food court|foodcourt|food centre|food center|hawker centre|hawker center|kopitiam|food republic|koufu|foodfare)\b/i;
const UNIT_NUMBER_PATTERN = /#\s*\d{1,3}\s*-\s*\d{1,4}[a-z]?/i;
const EVIDENCE_STOP_WORDS = new Set(['restaurant', 'restaurants', 'food', 'fancy', 'nearby', 'near', 'me', 'best', 'good', 'place',
  'places', 'cafe', 'shop', 'the', 'a', 'an', 'and', 'or', 'with', 'some', 'something', 'eat', 'meal', 'dining', 'fine', 'upscale']);

function containedInFoodCourt(place) {
  const containers = Array.isArray(place && place.containingPlaceNames) ? place.containingPlaceNames : [];
  return containers.some(function(name) { return FOOD_COURT_NAME_PATTERN.test(String(name || '')); });
}

// Supporting evidence only. A unit number is also normal for mall restaurants, so it never decides.
function venueEvidence(place) {
  const evidence = [];
  if (containedInFoodCourt(place)) evidence.push('inside a food court or hawker centre (Google containing place)');
  else if (Array.isArray(place && place.containingPlaceIds) && place.containingPlaceIds.length) evidence.push('inside another venue (Google containing place)');
  if (UNIT_NUMBER_PATTERN.test(String(place && place.address || ''))) evidence.push('address has a unit number');
  return evidence;
}

function queryContentWords(query) {
  return String(query || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(function(word) {
    return word.length > 2 && !EVIDENCE_STOP_WORDS.has(word);
  });
}

const GENERIC_TYPES = new Set(['restaurant', 'food', 'point_of_interest', 'establishment', 'meal_takeaway',
  'meal_delivery', 'fast_food_restaurant', 'food_court', 'store']);

// How a candidate relates to the search. 'type': Google's own specific type names the cuisine;
// 'name': the place name contains a word of the search; 'search-only': merely returned by the
// search - nothing about the dish or cuisine is confirmed. Generic types never count as evidence.
function relevanceEvidence(merchant, intent) {
  if (!intent || intent.unrestricted) return 'search-only';
  const types = new Set((merchant.placeTypes || []).concat(merchant.primaryType ? [merchant.primaryType] : []));
  const wanted = (intent.cuisineTypes || []).filter(function(type) { return !GENERIC_TYPES.has(type); });
  if (wanted.some(function(type) { return types.has(type); })) return 'type';
  const name = String(merchant.merchantName || '').toLowerCase();
  const queries = Array.isArray(intent.queries) && intent.queries.length ? intent.queries : [intent.searchQuery];
  const words = queryContentWords(queries.join(' '));
  if (words.some(function(word) { return name.indexOf(word) !== -1; })) return 'name';
  return 'search-only';
}

// ---------------------------------------------------------------------------
// Exclusions ("anything except sushi", "noodles, not spicy", "no mushrooms"). Detected deterministically, so
// they hold whether or not the interpretation model answers. A place's name and Google's own specific type
// can show an OBVIOUS contradiction (a sushi restaurant); neither can confirm a menu, so nothing here ever
// claims a place is free of something.
// ---------------------------------------------------------------------------
const EXCLUSION_LEAD = /\b(anything but|anything except|everything but|except(?: for)?|excluding|without|nothing|avoid(?:ing)?|minus|no|not|don'?t want|dont want|do not want|allerg(?:ic|y) to|can'?t eat|cannot eat|can not eat|can'?t have|cannot have|must not have|intolerant to)\s+/gi;
const STRICT_LEAD = /^(?:allerg|can|cannot|must|intolerant)/i;
const EXCLUSION_SKIP = new Set(['too', 'so', 'very', 'any', 'the', 'a', 'an', 'more', 'much', 'really', 'overly', 'super', 'with', 'eating']);
const EXCLUSION_STOP = new Set(['and', 'but', 'please', 'pls', 'plz', 'thanks', 'thank', 'today', 'tonight', 'for', 'in', 'at', 'near', 'nearby',
  'though', 'thx', 'if', 'because', 'since', 'then', 'also', 'just', 'lunch', 'dinner', 'breakfast', 'supper']);
const EXCLUSION_LIST_JOINERS = new Set(['or', 'nor']);
// Words after a negator that do not name a food or quality ("not what I had yesterday"): left unresolved.
const EXCLUSION_UNPARSEABLE = new Set(['what', 'that', 'this', 'which', 'i', 'it', 'like', 'something', 'anything', 'sure', 'sure,', 'one', 'ones',
  'same', 'again', 'there', 'here', 'yet', 'now', 'really', 'me', 'my', 'we', 'you', 'feeling', 'hungry', 'idea', 'clue', 'preference', 'preferences']);
const DIET_OR_PRICE_WORD = /^(?:halal|muslim|vegan|vegetarian|veggie|meatless|plant|dietary|diet|restrictions?|requirements?|limits?|budget|price)$/;

function plainWords(text) {
  return String(text || '').toLowerCase().split(/[^\p{L}\p{N}'-]+/u).map(function(w) { return w.replace(/^['-]+|['-]+$/g, ''); }).filter(Boolean);
}

function singular(word) {
  const w = String(word || '').toLowerCase();
  if (w.length > 4 && /ies$/.test(w)) return w.slice(0, -3) + 'y';
  if (w.length > 4 && /(?:ches|shes|xes|ses|oes)$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && /s$/.test(w) && !/ss$/.test(w)) return w.slice(0, -1);
  return w;
}

// Returns { exclusions: [{ term, strict }], unparsed: [phrase], spans: [[start, end]] } for `text`
// (already lower-cased; negated dietary words and "no restrictions" were removed by detectConstraints).
function detectExclusions(text) {
  const source = String(text || '').toLowerCase();
  const result = { exclusions: [], unparsed: [], spans: [] };
  const seen = new Set();
  EXCLUSION_LEAD.lastIndex = 0;
  let match;
  while ((match = EXCLUSION_LEAD.exec(source))) {
    const lead = match[1];
    const strict = STRICT_LEAD.test(lead);
    const restStart = match.index + match[0].length;
    const tail = source.slice(restStart);
    const boundary = tail.search(/[,.;!?()]|\b(?:and|but)\b/);
    const segment = (boundary === -1 ? tail : tail.slice(0, boundary));
    const tokens = segment.split(/\s+/).filter(Boolean);
    let consumed = 0;
    const terms = [];
    let current = [];
    let unparseable = false;
    for (let i = 0; i < tokens.length; i++) {
      const raw = tokens[i];
      const token = raw.replace(/[^\p{L}\p{N}'-]+/gu, '');
      if (!token) { consumed = i + 1; continue; }
      if (current.length === 0 && terms.length === 0 && EXCLUSION_SKIP.has(token)) { consumed = i + 1; continue; }
      if (EXCLUSION_STOP.has(token)) break;
      if (EXCLUSION_LIST_JOINERS.has(token)) { if (current.length) { terms.push(current); current = []; } consumed = i + 1; continue; }
      if (current.length === 0 && terms.length === 0 && EXCLUSION_UNPARSEABLE.has(token)) { unparseable = true; break; }
      if (current.length >= 2) break;
      current.push(token);
      consumed = i + 1;
    }
    if (current.length) terms.push(current);
    // Leave dietary words, prices and pure negators to the checks that own them.
    const usable = terms.map(function(words) { return words.filter(function(w) { return !DIET_OR_PRICE_WORD.test(w); }); })
      .filter(function(words) { return words.length && words.every(function(w) { return /\p{L}/u.test(w); }); });
    if (unparseable || !usable.length) {
      if (unparseable || terms.length) result.unparsed.push((lead + ' ' + segment).trim());
      continue;
    }
    const end = restStart + tokens.slice(0, consumed).join(' ').length + (segment.length - segment.trimStart().length);
    result.spans.push([match.index, Math.max(end, restStart)]);
    usable.slice(0, 3).forEach(function(words) {
      const term = words.join(' ');
      if (seen.has(term)) return;
      seen.add(term);
      result.exclusions.push({ term: term, strict: strict });
    });
    EXCLUSION_LEAD.lastIndex = Math.max(EXCLUSION_LEAD.lastIndex, end);
  }
  return result;
}

// The text with every recognised exclusion phrase removed (so "no mushrooms" is never searched for).
function stripExclusions(text, spans) {
  const source = String(text || '');
  let out = '';
  let last = 0;
  (spans || []).slice().sort(function(a, b) { return a[0] - b[0]; }).forEach(function(span) {
    if (span[0] < last) return;
    out += source.slice(last, span[0]) + ' ';
    last = span[1];
  });
  out += source.slice(last);
  // "noodles but not spicy" -> "noodles", not "noodles but".
  return out.replace(/\s+,/g, ',').replace(/,\s*(?:,\s*)+/g, ', ').replace(/,\s*(and|but|or)\b/gi, ' $1').replace(/\s+/g, ' ').trim()
    .replace(/(?:[\s,]+(?:but|and|or|though|please|pls))+[\s,]*$/i, '').replace(/^(?:(?:but|and|or)[\s,]+)+/i, '')
    .replace(/^[\s,]+|[\s,]+$/g, '').trim();
}

const TYPE_NOISE = new Set(['restaurant', 'shop', 'store', 'house', 'place', 'bar', 'food', 'stand']);

// The exclusion term this place OBVIOUSLY contradicts by its name or Google's specific type, or null.
function exclusionConflict(place, exclusions) {
  if (!Array.isArray(exclusions) || !exclusions.length) return null;
  // A fictional demo merchant also carries its own category, cuisine tags and featured item.
  const nameWords = plainWords([place && place.merchantName, place && place.itemName].filter(Boolean).join(' ')).map(singular);
  const typeWords = [];
  ((place && place.placeTypes) || []).concat(place && place.primaryType ? [place.primaryType] : [])
    .concat(place && typeof place.category === 'string' ? [place.category.replace(/-/g, '_')] : [])
    .concat(Array.isArray(place && place.cuisineTags) ? place.cuisineTags.map(function(t) { return String(t).replace(/[-\s]/g, '_'); }) : [])
    .forEach(function(type) {
      if (typeof type !== 'string' || GENERIC_TYPES.has(type)) return;
      type.toLowerCase().split('_').forEach(function(w) { if (w && !TYPE_NOISE.has(w)) typeWords.push(singular(w)); });
    });
  for (let i = 0; i < exclusions.length; i++) {
    const words = plainWords(exclusions[i].term).filter(function(w) { return !EVIDENCE_STOP_WORDS.has(w); }).map(singular);
    if (!words.length) continue;
    const inName = words.every(function(w) { return nameWords.indexOf(w) !== -1; });
    const inType = words.every(function(w) { return typeWords.indexOf(w) !== -1; });
    if (inName || inType) return exclusions[i].term;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Structured interpretation checks. A model answer is used only when every typed food word survives:
// each content word must appear in EVERY query (a spelling, plural or spacing variant counts as the same
// word), or be one of several alternative dishes the queries split between, or be a declared quality that
// every query is marked to cover, or be an exclusion. Anything else falls back to the user's own words.
// ---------------------------------------------------------------------------
const INTERPRETATION_FILLER = new Set(['something', 'anything', 'some', 'want', 'wanna', 'like', 'feel', 'feeling', 'craving', 'crave',
  'please', 'pls', 'maybe', 'kind', 'kinda', 'sort', 'really', 'very', 'too', 'bit', 'little', 'not', 'but', 'and', 'quite', 'today', 'tonight',
  'lunch', 'dinner', 'breakfast', 'supper', 'brunch', 'now', 'eat', 'eating', 'food', 'nearby', 'near', 'just', 'can', 'get', 'would', 'have',
  'had', 'for', 'the', 'that', 'this', 'super', 'also', 'mood', 'thing', 'things', 'stuff', 'dish', 'meal', 'with', 'yet', 'though', 'still',
  'more', 'less', 'any', 'kinds', 'option', 'options', 'place', 'spot', 'hawker', 'stall', 'restaurant', 'restaurants', 'fancy', 'upscale',
  'court', 'kopitiam', 'coffee', 'sit', 'down', 'sit-down', 'dining', 'fine', 'date', 'night', 'cheap', 'good', 'nice', 'tasty', 'yummy']);
const QUERY_BLOCKED_WORDS = /^(?:halal|muslim|vegan|vegetarian|veggie|kosher|healthy|healthiest|calorie|calories|kcal|low-fat|lowfat|low-calorie|nutritious|diet|dietary|keto|cheap|cheapest|best|top|rated|popular|famous)$/;

function editDistance(a, b) {
  if (a === b) return 0;
  const m = a.length; const n = b.length;
  if (Math.abs(m - n) > 2) return 3;
  let prev = Array.from({ length: n + 1 }, function(_, j) { return j; });
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

// Same word for search purposes: identical, singular/plural, a short stem ("soupy" ~ "soup") or a close spelling.
function sameWord(a, b) {
  const x = singular(a); const y = singular(b);
  if (x === y) return true;
  const shorter = Math.min(x.length, y.length);
  if (shorter >= 4 && (x.indexOf(y) === 0 || y.indexOf(x) === 0) && Math.abs(x.length - y.length) <= 2) return true;
  const longer = Math.max(x.length, y.length);
  const allowed = longer >= 7 ? 2 : longer >= 5 ? 1 : 0;
  return allowed > 0 && editDistance(x, y) <= allowed;
}

function textHasWord(text, word) {
  const words = plainWords(text);
  if (words.some(function(w) { return sameWord(w, word); })) return true;
  // "kwayteow" vs "kway teow": compare with spaces removed.
  return word.length >= 6 && plainWords(text).join('').indexOf(singular(word)) !== -1;
}

// The typed words an interpretation has to account for.
function interpretationWords(text) {
  return plainWords(text).filter(function(w) {
    return w.length > 2 && !INTERPRETATION_FILLER.has(w) && !EVIDENCE_STOP_WORDS.has(w) && !DIET_OR_PRICE_WORD.test(w) && /\p{L}/u.test(w);
  });
}

function cleanList(value, max, maxChars) {
  return Array.isArray(value) ? value.filter(function(v) { return typeof v === 'string'; })
    .map(function(v) { return v.replace(/\s+/g, ' ').trim().toLowerCase(); })
    .filter(function(v) { return v && v.length <= maxChars && !/[<>\r\n@#&]/.test(v); }).slice(0, max) : [];
}

// parsed: the model's JSON. ctx: { text (typed words without exclusion phrases), exclusions, moodTerm }.
// Returns { queries, dishes, qualities, label, exclusions, clarify } or throws.
function validateStructuredIntent(parsed, ctx) {
  const dishes = cleanList(parsed.dishes, 3, 40);
  const qualities = cleanList(parsed.qualities, 4, 24);
  const exclusionTerms = (ctx.exclusions || []).map(function(e) { return e.term; });
  // Model-reported exclusions are kept only when the user actually typed them.
  const modelExclusions = (Array.isArray(parsed.exclusions) ? parsed.exclusions : []).map(function(e) {
    return typeof e === 'string' ? e : e && typeof e.term === 'string' ? e.term : '';
  }).map(function(t) { return t.replace(/\s+/g, ' ').trim().toLowerCase(); })
    .filter(function(t) { return t && t.length <= 30 && plainWords(t).length <= 3 && exclusionTerms.indexOf(t) === -1 &&
      plainWords(t).every(function(w) { return textHasWord(ctx.rawText || '', w); }); }).slice(0, 3);
  const allExclusions = exclusionTerms.concat(modelExclusions);
  let rawQueries = Array.isArray(parsed.queries) ? parsed.queries : (typeof parsed.searchQuery === 'string' && parsed.searchQuery.trim() ? [parsed.searchQuery] : []);
  const queries = [];
  rawQueries.slice(0, MAX_QUERY_FAMILIES + 2).forEach(function(entry) {
    const text = typeof entry === 'string' ? entry : entry && typeof entry.q === 'string' ? entry.q : '';
    const q = text.replace(/\s+/g, ' ').trim().toLowerCase();
    if (!q) return;
    const covers = entry && typeof entry === 'object' ? cleanList(entry.covers, 6, 24) : [];
    if (queries.some(function(x) { return x.q === q; })) return;
    queries.push({ q: q, covers: covers });
  });
  queries.forEach(function(entry) {
    const words = plainWords(entry.q);
    if (!words.length || words.length > 6 || entry.q.length > 60) throw new Error('query shape');
    if (words.some(function(w) { return QUERY_BLOCKED_WORDS.test(w); })) throw new Error('diet, health or quality word in query');
    allExclusions.forEach(function(term) {
      const termWords = plainWords(term).filter(function(w) { return !EVIDENCE_STOP_WORDS.has(w); });
      if (termWords.length && termWords.every(function(w) { return textHasWord(entry.q, w); })) throw new Error('query contains an exclusion');
    });
  });
  let clarify = null;
  if (parsed.clarify && typeof parsed.clarify === 'object' && typeof parsed.clarify.question === 'string') {
    const question = parsed.clarify.question.replace(/\s+/g, ' ').trim();
    const options = cleanList(parsed.clarify.options, 3, 40);
    if (question && question.length <= 120 && !/[<>\r\n]/.test(question) && options.length >= 2) clarify = { question: question, options: options };
  }
  if (!queries.length) {
    if (clarify) return { queries: [], dishes: dishes, qualities: qualities, label: '', exclusions: modelExclusions, clarify: clarify };
    throw new Error('no query');
  }
  // One specific dish is one search; alternatives ("ramen or pho") get one search each.
  let chosen = queries.slice(0, MAX_QUERY_FAMILIES);
  if (dishes.length === 1 && !qualities.length) chosen = chosen.slice(0, 1);
  const alternatives = dishes.length >= 2;
  if (alternatives) {
    chosen.forEach(function(entry) {
      if (!dishes.some(function(d) { return interpretationWords(d).every(function(w) { return textHasWord(entry.q, w); }); })) throw new Error('query matches none of the dishes');
    });
  }
  // Mixed qualities: every query must stand for the whole combination, not one side of it.
  if (qualities.length) {
    chosen.forEach(function(entry) {
      if (!qualities.every(function(quality) { return entry.covers.indexOf(quality) !== -1 || textHasWord(entry.q, quality); })) throw new Error('query covers only part of the request');
    });
  }
  const accountedByQuality = function(word) {
    return qualities.some(function(quality) { return plainWords(quality).some(function(w) { return sameWord(w, word); }); });
  };
  const accountedByDish = function(word) {
    return alternatives && dishes.some(function(d) { return plainWords(d).some(function(w) { return sameWord(w, word); }); }) &&
      chosen.some(function(entry) { return textHasWord(entry.q, word); });
  };
  interpretationWords(ctx.text).forEach(function(word) {
    if (chosen.every(function(entry) { return textHasWord(entry.q, word); })) return;
    if (accountedByDish(word) || accountedByQuality(word)) return;
    throw new Error('typed word not preserved');
  });
  // The food chip is a broad category ("Bread"), so a combined query may express it ("chicken sandwich").
  const label = typeof parsed.label === 'string' ? parsed.label.replace(/\s+/g, ' ').trim().toLowerCase() : '';
  return { queries: chosen.map(function(e) { return e.q; }), dishes: dishes, qualities: qualities,
    label: label && label.length <= 40 && !/[<>\r\n@#&]/.test(label) && !plainWords(label).some(function(w) { return QUERY_BLOCKED_WORDS.test(w) && !textHasWord(ctx.rawText || '', w); }) ? label : '',
    exclusions: modelExclusions, clarify: clarify };
}

module.exports = {
  MAX_DISTANCE_METRES, MIN_DISTANCE_METRES, DISCOVERY_RUNGS, MAX_DISCOVERY_REQUESTS, REFINEMENT_REQUESTS, MAX_QUERY_FAMILIES,
  MIN_QUALIFYING_CANDIDATES, planRungs, planSchedule, distanceLimitMetres, hasExplicitDistanceLimit, straightLineMetres, distanceLabel, boundingRectangle,
  compareByDistance, detectConstraints, findPriceLimits, stripPriceLimits, detectVenuePreference, buildDeterministicIntent, venueEvidence,
  containedInFoodCourt, relevanceEvidence, queryContentWords, UNRESTRICTED_PATTERN, GENERIC_TYPES,
  detectExclusions, stripExclusions, exclusionConflict, validateStructuredIntent, sameWord, interpretationWords
};
