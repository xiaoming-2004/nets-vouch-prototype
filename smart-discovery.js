'use strict';
// Pure helpers for location-first Smart Match discovery (Task 3A). No I/O, no sessions, no provider
// calls: everything here is deterministic so it can be tested without mocks.

const MAX_DISTANCE_METRES = 10000;
const MIN_DISTANCE_METRES = 100;
const DISCOVERY_RUNGS = [1000, 3000, 10000];
const MAX_DISCOVERY_REQUESTS = 3;
const MIN_QUALIFYING_CANDIDATES = 2;

// Search rungs capped by the user's explicit limit. Automatic mode (limit = 10,000 m) uses the full
// ladder; an explicit limit L keeps every smaller rung and ends exactly at L (800 -> [800]).
function planRungs(limitMetres) {
  const limit = Math.min(MAX_DISTANCE_METRES, Math.max(MIN_DISTANCE_METRES, Number(limitMetres) || MAX_DISTANCE_METRES));
  return DISCOVERY_RUNGS.filter(function(rung) { return rung < limit; }).concat([limit]);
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
  const words = queryContentWords(intent.searchQuery);
  if (words.some(function(word) { return name.indexOf(word) !== -1; })) return 'name';
  return 'search-only';
}

module.exports = {
  MAX_DISTANCE_METRES, MIN_DISTANCE_METRES, DISCOVERY_RUNGS, MAX_DISCOVERY_REQUESTS, MIN_QUALIFYING_CANDIDATES,
  planRungs, distanceLimitMetres, hasExplicitDistanceLimit, straightLineMetres, distanceLabel, boundingRectangle,
  compareByDistance, detectConstraints, findPriceLimits, stripPriceLimits, detectVenuePreference, buildDeterministicIntent, venueEvidence,
  containedInFoodCourt, relevanceEvidence, queryContentWords, UNRESTRICTED_PATTERN, GENERIC_TYPES
};
