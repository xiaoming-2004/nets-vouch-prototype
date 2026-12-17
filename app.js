// Import packages
const express = require('express');
const session = require('express-session');
const path = require('path');
const { randomUUID } = require('node:crypto');
const { Redis } = require('@upstash/redis');
// Smart Match RESULT presentation only (photo, demo Vouch count, walking map) - no matching logic.
const smartMatchResult = require('./smart-match-result');
const { createSharedVouchStore } = require('./shared-vouch-store');
// Smart Match request deadline (AsyncLocalStorage) and the shared dietary-evidence store.
const requestBudget = require('./request-budget');
// Pure Smart Match discovery helpers: rung planning, closest-first ordering, explicit-requirement detection.
const searchDiscovery = require('./smart-discovery');

// Load local environment variables when a .env file exists (Node.js 22+).
try {
  process.loadEnvFile(path.join(__dirname, '.env'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

const app = express();
const PORT = process.env.PORT || 3000;
const MINIMUM_ELIGIBLE_PAYMENT = 1.00;
// Smart Match time policy (all configurable). ONE overall deadline covers discovery, dietary research
// and ranking for each /smart-match/result request; every provider call is sized from the time left
// and cancelled at the deadline. Fallback policy when time runs short: Places -> next provider / demo;
// craving intent -> raw inputs; AI ranking -> Groq with the remaining time -> supplied-fact matches only.
function envMs(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}
// No dietary restriction: discovery + ranking only (typical warm run ~1-2 s).
const SMART_MATCH_DEADLINE_MS = envMs('SMART_MATCH_DEADLINE_MS', 6000);
const PLACES_REQUEST_TIMEOUT_MS = envMs('PLACES_REQUEST_TIMEOUT_MS', 3000);
// One shared budget for final ranking: Groq, then deterministic rules.
const AI_RANKING_TIMEOUT_MS = envMs('SMART_MATCH_RANKING_MS', 2500);
const AI_RANKING_MIN_ATTEMPT_MS = 300;
// Minimum time a provider call needs to be worth starting.
const MIN_CALL_MS = 250;
// Google Places API (New). Minimal field mask: identity, name, types, address and location only -
// no ratings, reviews, photos, hours or price, so billing stays predictable.
const GOOGLE_NEARBY_SEARCH_URL = 'https://places.googleapis.com/v1/places:searchNearby';
const GOOGLE_TEXT_SEARCH_URL = 'https://places.googleapis.com/v1/places:searchText';
// Pro-tier fields only (no hours, price or rating, which are Enterprise tier).
const GOOGLE_FIELD_MASK = 'places.id,places.displayName,places.primaryType,places.types,places.formattedAddress,places.location,' +
  'places.businessStatus,places.containingPlaces,places.googleMapsUri';
// Google's per-request maximum for both Nearby Search and Text Search.
const GOOGLE_RESULT_LIMIT = 20;
// Food discovery: cafés are excluded; bakeries remain available for semantic food matching, and
// primary types already seen in live Places (New) responses as non-meal are excluded at the source.
// coffee_shop is deliberately NOT excluded here: Singapore kopitiam stalls are often typed coffee_shop
// with restaurant/meal secondary types, and classifyMealEligibility decides (coffee_shop + strong
// meal-service type -> MEAL; a coffee_shop with only cafe/drink types -> NON_MEAL). A pure coffee
// shop without restaurant/meal types never matches includedTypes anyway.
const GOOGLE_NEARBY_FOOD_TYPES = ['restaurant', 'fast_food_restaurant', 'meal_takeaway'];
const GOOGLE_NEARBY_EXCLUDED_PRIMARY_TYPES = ['food_court', 'shopping_mall', 'cafe',
  'dessert_shop', 'pastry_shop'];
const WALKING_METRES_PER_MINUTE = 80;
// A session holding a saved offer is kept until the offer expires, plus this margin.
const SAVED_OFFER_SESSION_GRACE_MS = 24 * 60 * 60 * 1000;
const REFERRAL_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;

// Configure Express
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
// Every screen renders a reward through this helper so the amount shown always comes from the
// campaign's live rewardAmount rather than from text stored alongside it. See rewardCreditText.
app.locals.rewardCreditText = function(amount, label) { return rewardCreditText(amount, label); };
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Registered before the session middleware, so this end() runs AFTER express-session has saved: the
// cross-instance session lock is released before the response completes (a serverless function may be
// frozen as soon as it does).
app.use(function(req, res, next) {
  const end = res.end;
  res.end = function() {
    const unlock = res.locals && res.locals.unlockSession;
    if (!unlock) return end.apply(this, arguments);
    const response = this;
    const args = arguments;
    res.locals.unlockSession = null;
    unlock().then(function() { end.apply(response, args); });
    return this;
  };
  next();
});

// Configure session
// One Upstash Redis client (when configured) shared by the session store and the dietary-evidence
// research store. Without it: MemoryStore sessions and memory-only research evidence.
function createUpstashClient() {
  // Strip UTF-8 BOM (﻿) that PowerShell echo can prepend when piping to vercel env add.
  const url   = (process.env.UPSTASH_REDIS_REST_URL   || '').replace(/^﻿/, '').trim();
  const token = (process.env.UPSTASH_REDIS_REST_TOKEN || '').replace(/^﻿/, '').trim();
  return url && token ? new Redis({ url, token }) : null;
}
const upstashRedis = createUpstashClient();

// Use Upstash Redis when env vars are present (Vercel multi-instance), fall back to MemoryStore locally.
function buildSessionStore() {
  if (!upstashRedis) return new session.MemoryStore();

  const redis = upstashRedis;
  const TTL   = 60 * 60 * 24; // 24 h

  class UpstashStore extends session.Store {
    async get(sid, cb) {
      try {
        const data = await redis.get(`sess:${sid}`);
        cb(null, data ? (typeof data === 'string' ? JSON.parse(data) : data) : null);
      } catch(e) { cb(e); }
    }
    async set(sid, sess, cb) {
      try {
        const expire = sess.cookie?.maxAge ? Math.floor(sess.cookie.maxAge / 1000) : TTL;
        await redis.setex(`sess:${sid}`, expire, JSON.stringify(sess));
        cb(null);
      } catch(e) { cb(e); }
    }
    async destroy(sid, cb) {
      try { await redis.del(`sess:${sid}`); cb(null); } catch(e) { cb(e); }
    }
  }

  return new UpstashStore();
}

const demoStore = buildSessionStore();
let demoResetGeneration = 0;
app.use(session({
  store: demoStore,
  secret: process.env.SESSION_SECRET || 'nets-vouch-ai-demo-secret',
  resave: false,
  saveUninitialized: false
}));

// Ensure demo session is always initialised before any route renders, even on fresh sessions
// where req.session.reload() in the queue middleware below has not yet fired.
app.use(function(req, res, next) {
  initialiseDemoSession(req);
  res.locals.demoUser = req.session.demo.user;
  next();
});

// Mock data
const merchants = {
  felicia: {
    id: 'felicia-chicken-rice',
    name: "Felicia's Chicken Rice",
    outlet: 'RP North Food Court · Stall 08'
  },
  greenBowl: {
    id: 'green-bowl',
    name: 'Green Bowl',
    outlet: 'Republic Polytechnic · North Food Court'
  },
  toastAndCo: {
    id: 'toast-and-co',
    name: 'Toast & Co.',
    outlet: 'Toast & Co. — Tiong Bahru Demo Outlet'
  },
  hawker88: {
    id: 'hawker-88',
    name: 'Hawker 88',
    outlet: 'Hawker 88 — Central Demo Outlet'
  }
};

// Configurable Open House location. This is a public venue, not Jia's home location.
const demoLocation = {
  name: 'Republic Polytechnic, Woodlands',
  latitude: 1.4428,
  longitude: 103.7854,
  searchRadiusMetres: 2000
};

function validCoordinates(latitude, longitude) {
  return Number.isFinite(latitude) && latitude >= -90 && latitude <= 90 &&
    Number.isFinite(longitude) && longitude >= -180 && longitude <= 180;
}

// The Scan tab's fixed sample merchant. Fictional and placeless: no coordinates, so no distance or
// directions are ever shown for it. It is shipped code, so every instance knows the same identity and
// offer terms. It is never a Smart Match candidate.
const DEMO_CAFE = Object.freeze({
  id: 'vouch-demo-cafe', merchantId: 'vouch-demo-cafe',
  merchantName: 'Vouch Demo Café', name: 'Vouch Demo Café',
  itemName: null, category: 'cafe', address: 'Demo merchant · Simulated payment',
  dietary: [], source: 'demo-sample', demoSample: true, available: true
});

// Local merchants keep the Open House demo working without an API key or internet.
const fallbackMerchants = [
  {
    id: 'felicia-chicken-rice',
    merchantId: merchants.felicia.id,
    merchantName: merchants.felicia.name,
    name: merchants.felicia.name,
    itemName: 'Chicken Rice',
    price: 5.00,
    category: 'chicken-rice',
    address: merchants.felicia.outlet,
    dietary: ['halal'],
    distanceMinutes: 8,
    coordinates: { latitude: 1.4433, longitude: 103.7860 },
    source: 'local-fallback',
    available: true
  },
  {
    id: merchants.greenBowl.id,
    merchantId: merchants.greenBowl.id,
    merchantName: merchants.greenBowl.name,
    name: merchants.greenBowl.name,
    itemName: 'Vegan Grain Bowl',
    price: 9.20,
    category: 'healthy-food',
    address: merchants.greenBowl.outlet,
    dietary: ['vegetarian', 'vegan'],
    distanceMinutes: 6,
    coordinates: { latitude: 1.4409, longitude: 103.7859 },
    source: 'local-fallback',
    available: true
  },
  {
    id: 'woodlands-noodle-bar',
    merchantId: 'woodlands-noodle-bar',
    merchantName: 'Woodlands Noodle Bar',
    name: 'Woodlands Noodle Bar',
    itemName: 'Mushroom Noodles',
    price: 6.80,
    category: 'noodles',
    address: 'Woodlands Demo Outlet',
    dietary: ['vegetarian'],
    distanceMinutes: 4,
    coordinates: { latitude: 1.4418, longitude: 103.7838 },
    source: 'local-fallback',
    available: true
  },
  {
    id: 'northside-wraps',
    merchantId: 'northside-wraps',
    merchantName: 'Northside Wraps',
    name: 'Northside Wraps',
    itemName: 'Vegan Crunch Wrap',
    price: 8.80,
    category: 'wraps',
    address: 'Woodlands Demo Outlet',
    dietary: ['vegetarian', 'vegan'],
    distanceMinutes: 9,
    coordinates: { latitude: 1.4450, longitude: 103.7880 },
    source: 'local-fallback',
    available: true
  },
  {
    id: 'spice-lane',
    merchantId: 'spice-lane',
    merchantName: 'Spice Lane',
    name: 'Spice Lane',
    itemName: 'Chicken Biryani',
    price: 8.50,
    category: 'indian-food',
    address: 'Woodlands Demo Outlet',
    dietary: ['halal'],
    distanceMinutes: 7,
    coordinates: { latitude: 1.4444, longitude: 103.7828 },
    source: 'local-fallback',
    available: true
  }
];

// Visible choices, in order, then two HIDDEN codes kept valid for saved sessions and stale tabs.
//   not-in-mood  "Not craving this"               (existing code, same meaning: different place, same request)
//   ate-recently "Had something similar recently" (existing code; effect now depends on how broad the request is)
//   not-relevant "Doesn’t match my request"       (new)
//   prefer-other "Prefer another place"           (new)
const rejectionReasons = [
  { id: 'not-in-mood', label: 'Not craving this' },
  { id: 'ate-recently', label: 'Had something similar recently' },
  { id: 'not-relevant', label: 'Doesn’t match my request' },
  { id: 'prefer-other', label: 'Prefer another place' },
  { id: 'too-far', label: 'Too far', hidden: true },
  { id: 'too-expensive', label: 'Costs too much', hidden: true }
];

const dietaryPreferenceOptions = [
  { value: 'none', label: 'No dietary restriction' },
  { value: 'halal', label: 'Halal' },
  { value: 'vegetarian', label: 'Vegetarian' },
  { value: 'vegan', label: 'Vegan' }
];

// "Mood today" - the staple the user feels like eating. Values are stable internal identifiers
// stored in the session; labels are the only thing any screen shows.
const moodCuisineOptions = [
  { value: 'any', label: 'Anything' },
  { value: 'rice', label: 'Rice' },
  { value: 'noodles', label: 'Noodles' },
  { value: 'pasta', label: 'Pasta' },
  { value: 'soup', label: 'Soup' },
  { value: 'bread', label: 'Bread' }
];

// Existing demo category identity used only for rejection feedback.
const knownSpecificCategories = ['chicken-rice', 'noodles', 'healthy-food', 'indian-food', 'wraps'];

// Retrieval terms for the one mood-targeted provider search. Like the dietary terms they only
// steer WHICH places are searched for - never what a merchant is claimed to serve.
const MOOD_SEARCH_TERMS = { rice: 'rice', noodles: 'noodles', pasta: 'pasta', soup: 'soup', bread: 'bread' };

// Cravings that mean "no real preference" - these drive the broad nearby food search
// and never produce a craving match/non-match (Issue 1).
const genericCravingPhrases = ['', 'anything', 'any', 'no preference', 'nothing particular', 'whatever', 'surprise me'];

function normaliseCravingQuery(craving) {
  return typeof craving === 'string' ? craving.trim().toLowerCase().replace(/\s+/g, ' ') : '';
}

function isSpecificCraving(craving) {
  const normalized = normaliseCravingQuery(craving);
  return normalized.length > 0 && genericCravingPhrases.indexOf(normalized) === -1;
}

// Craving interpretation is semantic and belongs to the AI ranker (see getAIRanking) - there is
// deliberately NO craving vocabulary here. The only deterministic craving signal is whether the
// user's OWN words literally appear in a merchant's factual name/category data, used to order the
// AI prompt cap and as a small nudge in the non-AI fallback. It never gates eligibility.

// Lower-cases, strips accents and punctuation, and pads with spaces so a term can be matched as
// a whole word/phrase with indexOf(' ' + term + ' ').
function normaliseMatchText(text) {
  return ' ' + String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
}

// Whole word/phrase match, tolerating a simple plural ("noodle" -> "noodles").
function textHasTerm(text, term) {
  const t = normaliseMatchText(term).trim();
  if (!t) return false;
  return text.indexOf(' ' + t + ' ') !== -1 || text.indexOf(' ' + t + 's ') !== -1 ||
    text.indexOf(' ' + t + 'es ') !== -1;
}

function merchantCategoryNames(merchant) {
  if (Array.isArray(merchant.categoryNames) && merchant.categoryNames.length) return merchant.categoryNames;
  return merchant.categoryLabel ? [merchant.categoryLabel] : [];
}

function merchantMentionsCraving(merchant, craving) {
  if (!isSpecificCraving(craving)) return false;
  const text = normaliseMatchText([merchant.merchantName, merchant.itemName || '']
    .concat(merchantCategoryNames(merchant)).join(' '));
  return textHasTerm(text, normaliseCravingQuery(craving));
}

// LEGACY-COMPATIBLE (Foursquare is no longer queried; Google types reuse this map, and saved
// Foursquare-sourced merchants keep their tags). Conservative category-name -> factual cuisine tag mapping. Only obvious
// factual categories are mapped; a generic "Restaurant" is deliberately left unmapped so it
// stays UNKNOWN rather than being guessed. Never infer dietary facts (halal/vegetarian/vegan)
// from a category name - those come only from parseCateringFacts-style explicit data.
const foursquareCategoryCuisineMap = {
  'chinese restaurant': 'chinese',
  'cantonese restaurant': 'chinese',
  'hong kong restaurant': 'chinese',
  'dim sum restaurant': 'chinese',
  'malay restaurant': 'malay',
  'indonesian restaurant': 'malay',
  'indian restaurant': 'indian',
  'north indian restaurant': 'indian',
  'south indian restaurant': 'indian',
  'korean restaurant': 'korean',
  'japanese restaurant': 'japanese',
  'sushi restaurant': 'japanese',
  'ramen restaurant': 'noodles',
  'noodle restaurant': 'noodles',
  'vietnamese restaurant': 'vietnamese',
  'thai restaurant': 'thai',
  'bakery': 'bakery',
  'snack place': 'snacks',
  'coffee shop': 'coffee',
  'café': 'cafe',
  'cafe': 'cafe'
};

function parseFoursquareCuisineTags(categories) {
  const tags = [];
  if (!Array.isArray(categories)) return tags;
  categories.forEach(function(category) {
    const name = category && typeof category.name === 'string' ? category.name.trim().toLowerCase() : '';
    const mapped = foursquareCategoryCuisineMap[name];
    if (mapped && tags.indexOf(mapped) === -1) tags.push(mapped);
  });
  return tags;
}

const vouchTags = [
  { id: 'worth-it', label: 'Worth it' },
  { id: 'tasty', label: 'Tasty' },
  { id: 'hidden-gem', label: 'Hidden gem' },
  { id: 'would-return', label: 'Would return' }
];

// Shared Vouch links, sender reward events and 30-day referral records. Upstash when configured
// (shared by every Vercel instance); otherwise this process's memory, lost on restart. See
// shared-vouch-store.js for each record's lifetime.
let sharedVouchStore = createSharedVouchStore(upstashRedis);

// Prototype identity support: a stable userId per demo persona (no real auth). Lets
// self-referral and cooldown rules key off who someone actually is, not just their browser session.
const demoIdentities = {
  jia: { id: 'jia', name: 'Jia', fullName: 'Jia Yi' },
  darren: { id: 'darren', name: 'Darren', fullName: 'Darren Tan' }
};
function isValidDemoIdentity(id) { return Object.prototype.hasOwnProperty.call(demoIdentities, id); }

// Caps how often the same sender/recipient/merchant referral loop can earn a reward (30 days). The
// record lives in the shared Vouch store, whose lifetime for it is never shorter than the rule.
function referralCooldownKey(senderUserId, recipientUserId, merchantId) {
  return senderUserId + '|' + recipientUserId + '|' + merchantId;
}
async function isReferralOnCooldown(senderUserId, recipientUserId, merchantId) {
  const last = await sharedVouchStore.referralAt(referralCooldownKey(senderUserId, recipientUserId, merchantId));
  return Boolean(last && Date.now() - last < REFERRAL_COOLDOWN_MS);
}

// Illustrative sample baseline, displayed separately from live Open House activity.
// dailyPayments: last 7 days oldest→newest [Sep 14 … Sep 20], shows natural growth trend.
const campaignSeedMetrics = {
  'felicia-chicken-rice': {
    smartMatchShown: 218, smartMatchAccepted: 167, smartMatchPayments: 143, smartMatchSales: 715.00,
    sharedVouchClaims: 89, sharedVouchPayments: 67, sharedVouchSales: 335.00,
    directScanPayments: 284, directScanSales: 1420.00,
    scans: 412, payments: 494, rewardCost: 120.00, platformFeeAccrued: 21.00,
    dailyPayments: [29, 33, 37, 40, 42, 44, 48]
  },
  'green-bowl': {
    smartMatchShown: 84, smartMatchAccepted: 69, smartMatchPayments: 58, smartMatchSales: 533.60,
    sharedVouchClaims: 31, sharedVouchPayments: 24, sharedVouchSales: 220.80,
    directScanPayments: 97, directScanSales: 892.40,
    scans: 145, payments: 179, rewardCost: 45.00, platformFeeAccrued: 8.20,
    dailyPayments: [10, 12, 11, 14, 15, 13, 16]
  },
  'toast-and-co': {
    smartMatchShown: 47, smartMatchAccepted: 36, smartMatchPayments: 31, smartMatchSales: 186.00,
    sharedVouchClaims: 25, sharedVouchPayments: 18, sharedVouchSales: 108.00,
    directScanPayments: 198, directScanSales: 1188.00,
    scans: 287, payments: 247, rewardCost: 33.50, platformFeeAccrued: 4.90,
    dailyPayments: [15, 17, 19, 21, 20, 23, 25]
  },
  'hawker-88': {
    smartMatchShown: 31, smartMatchAccepted: 24, smartMatchPayments: 19, smartMatchSales: 114.00,
    sharedVouchClaims: 15, sharedVouchPayments: 11, sharedVouchSales: 66.00,
    directScanPayments: 89, directScanSales: 534.00,
    scans: 134, payments: 119, rewardCost: 18.00, platformFeeAccrued: 3.00,
    dailyPayments: [7, 8, 9, 9, 10, 11, 12]
  },
  'woodlands-noodle-bar': {
    smartMatchShown: 95, smartMatchAccepted: 74, smartMatchPayments: 61, smartMatchSales: 414.80,
    sharedVouchClaims: 42, sharedVouchPayments: 31, sharedVouchSales: 210.80,
    directScanPayments: 128, directScanSales: 870.40,
    scans: 192, payments: 220, rewardCost: 55.00, platformFeeAccrued: 9.20,
    dailyPayments: [18, 20, 19, 22, 24, 23, 26]
  },
  'northside-wraps': {
    smartMatchShown: 76, smartMatchAccepted: 58, smartMatchPayments: 48, smartMatchSales: 422.40,
    sharedVouchClaims: 35, sharedVouchPayments: 27, sharedVouchSales: 237.60,
    directScanPayments: 109, directScanSales: 959.20,
    scans: 163, payments: 184, rewardCost: 42.00, platformFeeAccrued: 7.50,
    dailyPayments: [14, 16, 15, 18, 20, 22, 19]
  },
  'spice-lane': {
    smartMatchShown: 112, smartMatchAccepted: 88, smartMatchPayments: 74, smartMatchSales: 629.00,
    sharedVouchClaims: 53, sharedVouchPayments: 41, sharedVouchSales: 348.50,
    directScanPayments: 162, directScanSales: 1377.00,
    scans: 244, payments: 277, rewardCost: 69.00, platformFeeAccrued: 11.50,
    dailyPayments: [24, 26, 28, 32, 36, 38, 35]
  }
};

// Each fictional participating merchant owns its own campaign.
// Metrics start at zero so live increments remain testable.
// Per-merchant reward configs — each stall offers something different so the card feels varied.
// Discovered merchants (Foursquare/Google Places) get a deterministic pick from the pool below.
const MERCHANT_REWARD_CONFIGS = {
  'felicia-chicken-rice': { rewardAmount: 0.80, rewardLabel: 'Vouch Credit towards a side dish', minimumEligibleSpend: 5.00 },
  'green-bowl':           { rewardAmount: 1.00, rewardLabel: 'Vouch Credit', minimumEligibleSpend: 9.00 },
  'woodlands-noodle-bar': { rewardAmount: 0.80, rewardLabel: 'Vouch Credit towards a soup add-on', minimumEligibleSpend: 6.00 },
  'northside-wraps':      { rewardAmount: 0.50, rewardLabel: 'Vouch Credit', minimumEligibleSpend: 8.00 },
  'spice-lane':           { rewardAmount: 0.70, rewardLabel: 'Vouch Credit towards an upsize', minimumEligibleSpend: 7.50 },
  // The Scan tab's sample merchant: a fixed demo offer under the same campaign rules as every other merchant.
  'vouch-demo-cafe':      { rewardAmount: 0.80, rewardLabel: 'Vouch Credit', minimumEligibleSpend: 5.00 }
};
const CATEGORY_REWARD_MAPS = [
  { keywords: ['bubble tea', 'boba', 'milk tea', 'teh tarik', 'juice', 'smoothie', 'beverage', 'drinks'],
    rewards: [
      { rewardAmount: 0.70, rewardLabel: 'Vouch Credit towards an upsize', minimumEligibleSpend: 5.00 },
      { rewardAmount: 0.80, rewardLabel: 'Vouch Credit towards a topping', minimumEligibleSpend: 5.00 },
      { rewardAmount: 0.60, rewardLabel: 'Vouch Credit towards a pearl add-on', minimumEligibleSpend: 4.50 },
      { rewardAmount: 0.50, rewardLabel: 'Vouch Credit towards a sugar upgrade', minimumEligibleSpend: 4.00 },
    ]
  },
  { keywords: ['coffee', 'cafe', 'café', 'espresso', 'kopi', 'kopitiam'],
    rewards: [
      { rewardAmount: 0.80, rewardLabel: 'Vouch Credit towards an extra shot', minimumEligibleSpend: 5.00 },
      { rewardAmount: 0.70, rewardLabel: 'Vouch Credit towards an upsize', minimumEligibleSpend: 5.00 },
      { rewardAmount: 1.00, rewardLabel: 'Vouch Credit towards a pastry with any coffee', minimumEligibleSpend: 7.00 },
      { rewardAmount: 0.50, rewardLabel: 'Vouch Credit towards any drink', minimumEligibleSpend: 4.00 },
    ]
  },
  { keywords: ['bakery', 'bread', 'cake', 'pastry', 'dessert', 'waffle', 'crepe', 'gelato', 'ice cream'],
    rewards: [
      { rewardAmount: 0.80, rewardLabel: 'Vouch Credit towards a mini cake slice', minimumEligibleSpend: 8.00 },
      { rewardAmount: 0.60, rewardLabel: 'Vouch Credit towards a bread roll', minimumEligibleSpend: 6.00 },
      { rewardAmount: 0.70, rewardLabel: 'Vouch Credit towards a scoop upgrade', minimumEligibleSpend: 7.00 },
      { rewardAmount: 1.00, rewardLabel: 'Vouch Credit', minimumEligibleSpend: 10.00 },
    ]
  },
  { keywords: ['noodle', 'ramen', 'laksa', 'mee', 'pho', 'ban mian', 'wonton', 'udon'],
    rewards: [
      { rewardAmount: 0.80, rewardLabel: 'Vouch Credit towards a soup add-on', minimumEligibleSpend: 6.00 },
      { rewardAmount: 0.70, rewardLabel: 'Vouch Credit towards extra noodles', minimumEligibleSpend: 6.00 },
      { rewardAmount: 0.60, rewardLabel: 'Vouch Credit towards a soft-boiled egg', minimumEligibleSpend: 5.50 },
      { rewardAmount: 0.50, rewardLabel: 'Vouch Credit towards a fishball add-on', minimumEligibleSpend: 5.00 },
    ]
  },
  { keywords: ['rice', 'nasi', 'cai png', 'economic rice', 'biryani', 'briyani', 'donburi'],
    rewards: [
      { rewardAmount: 0.80, rewardLabel: 'Vouch Credit towards a side dish', minimumEligibleSpend: 5.00 },
      { rewardAmount: 0.60, rewardLabel: 'Vouch Credit towards extra rice', minimumEligibleSpend: 4.50 },
      { rewardAmount: 0.70, rewardLabel: 'Vouch Credit towards soup', minimumEligibleSpend: 5.00 },
      { rewardAmount: 0.50, rewardLabel: 'Vouch Credit towards an egg add-on', minimumEligibleSpend: 4.50 },
    ]
  },
  { keywords: ['indian', 'curry', 'prata', 'thosai', 'dosa', 'masala', 'tandoori'],
    rewards: [
      { rewardAmount: 0.70, rewardLabel: 'Vouch Credit towards an upsize', minimumEligibleSpend: 7.00 },
      { rewardAmount: 0.80, rewardLabel: 'Vouch Credit towards papadom', minimumEligibleSpend: 7.00 },
      { rewardAmount: 0.90, rewardLabel: 'Vouch Credit towards raita', minimumEligibleSpend: 8.00 },
      { rewardAmount: 0.60, rewardLabel: 'Vouch Credit towards a chutney set', minimumEligibleSpend: 6.00 },
    ]
  },
  { keywords: ['sushi', 'japanese', 'tempura', 'bento', 'yakitori', 'teppanyaki', 'tonkatsu'],
    rewards: [
      { rewardAmount: 0.80, rewardLabel: 'Vouch Credit towards miso soup', minimumEligibleSpend: 12.00 },
      { rewardAmount: 1.00, rewardLabel: 'Vouch Credit', minimumEligibleSpend: 15.00 },
      { rewardAmount: 0.70, rewardLabel: 'Vouch Credit towards edamame', minimumEligibleSpend: 12.00 },
      { rewardAmount: 0.60, rewardLabel: 'Vouch Credit towards gyoza (2 pcs)', minimumEligibleSpend: 10.00 },
    ]
  },
  { keywords: ['korean', 'bbq', 'hotpot', 'bibimbap', 'topokki', 'bulgogi', 'kimchi'],
    rewards: [
      { rewardAmount: 1.00, rewardLabel: 'Vouch Credit', minimumEligibleSpend: 15.00 },
      { rewardAmount: 0.80, rewardLabel: 'Vouch Credit towards a banchan set', minimumEligibleSpend: 12.00 },
      { rewardAmount: 0.90, rewardLabel: 'Vouch Credit towards extra rice', minimumEligibleSpend: 12.00 },
      { rewardAmount: 0.70, rewardLabel: 'Vouch Credit towards a kimchi refill', minimumEligibleSpend: 10.00 },
    ]
  },
  { keywords: ['burger', 'fries', 'fried chicken', 'wings', 'nuggets', 'hot dog'],
    rewards: [
      { rewardAmount: 0.70, rewardLabel: 'Vouch Credit towards an upsize combo', minimumEligibleSpend: 8.00 },
      { rewardAmount: 0.80, rewardLabel: 'Vouch Credit towards extra fries', minimumEligibleSpend: 9.00 },
      { rewardAmount: 0.60, rewardLabel: 'Vouch Credit towards a dipping sauce', minimumEligibleSpend: 7.00 },
      { rewardAmount: 1.00, rewardLabel: 'Vouch Credit', minimumEligibleSpend: 12.00 },
    ]
  },
  { keywords: ['pizza', 'pasta', 'italian', 'risotto', 'lasagna', 'carbonara'],
    rewards: [
      { rewardAmount: 0.80, rewardLabel: 'Vouch Credit towards garlic bread', minimumEligibleSpend: 12.00 },
      { rewardAmount: 1.00, rewardLabel: 'Vouch Credit', minimumEligibleSpend: 15.00 },
      { rewardAmount: 0.70, rewardLabel: 'Vouch Credit towards a soft drink', minimumEligibleSpend: 12.00 },
      { rewardAmount: 0.90, rewardLabel: 'Vouch Credit towards a caesar salad (small)', minimumEligibleSpend: 14.00 },
    ]
  },
  { keywords: ['wrap', 'sandwich', 'toast', 'pita', 'burrito', 'sub', 'bagel'],
    rewards: [
      { rewardAmount: 0.60, rewardLabel: 'Vouch Credit towards a side salad', minimumEligibleSpend: 8.00 },
      { rewardAmount: 0.70, rewardLabel: 'Vouch Credit towards an upsize drink', minimumEligibleSpend: 7.00 },
      { rewardAmount: 0.50, rewardLabel: 'Vouch Credit towards any set meal', minimumEligibleSpend: 7.00 },
      { rewardAmount: 0.80, rewardLabel: 'Vouch Credit towards a cookie', minimumEligibleSpend: 9.00 },
    ]
  },
  { keywords: ['malay', 'nasi lemak', 'satay', 'rendang', 'mee rebus', 'mee goreng', 'murtabak'],
    rewards: [
      { rewardAmount: 0.80, rewardLabel: 'Vouch Credit towards extra sambal', minimumEligibleSpend: 6.00 },
      { rewardAmount: 0.70, rewardLabel: 'Vouch Credit towards an upsize', minimumEligibleSpend: 6.00 },
      { rewardAmount: 0.60, rewardLabel: 'Vouch Credit towards an additional satay stick', minimumEligibleSpend: 8.00 },
      { rewardAmount: 1.00, rewardLabel: 'Vouch Credit', minimumEligibleSpend: 10.00 },
    ]
  },
  { keywords: ['chinese', 'dim sum', 'char siew', 'roast', 'congee', 'porridge', 'claypot'],
    rewards: [
      { rewardAmount: 0.80, rewardLabel: 'Vouch Credit towards soup of the day', minimumEligibleSpend: 8.00 },
      { rewardAmount: 0.70, rewardLabel: 'Vouch Credit towards extra dim sum', minimumEligibleSpend: 10.00 },
      { rewardAmount: 0.60, rewardLabel: 'Vouch Credit towards an egg tart', minimumEligibleSpend: 8.00 },
      { rewardAmount: 1.00, rewardLabel: 'Vouch Credit', minimumEligibleSpend: 12.00 },
    ]
  },
  { keywords: ['thai', 'pad thai', 'tom yum', 'green curry', 'mango sticky'],
    rewards: [
      { rewardAmount: 0.80, rewardLabel: 'Vouch Credit towards a spring roll', minimumEligibleSpend: 9.00 },
      { rewardAmount: 0.70, rewardLabel: 'Vouch Credit towards a thai tea upgrade', minimumEligibleSpend: 8.00 },
      { rewardAmount: 1.00, rewardLabel: 'Vouch Credit', minimumEligibleSpend: 12.00 },
      { rewardAmount: 0.60, rewardLabel: 'Vouch Credit towards a prawn cracker', minimumEligibleSpend: 7.00 },
    ]
  },
  { keywords: ['salad', 'healthy', 'grain bowl', 'poke', 'quinoa', 'acai'],
    rewards: [
      { rewardAmount: 1.00, rewardLabel: 'Vouch Credit', minimumEligibleSpend: 12.00 },
      { rewardAmount: 0.80, rewardLabel: 'Vouch Credit towards a protein add-on', minimumEligibleSpend: 10.00 },
      { rewardAmount: 0.70, rewardLabel: 'Vouch Credit towards a dressing upgrade', minimumEligibleSpend: 9.00 },
      { rewardAmount: 0.60, rewardLabel: 'Vouch Credit towards a topping', minimumEligibleSpend: 8.00 },
    ]
  },
];
const GENERIC_REWARD_POOL = [
  { rewardAmount: 0.50, rewardLabel: 'Vouch Credit', minimumEligibleSpend: 5.00 },
  { rewardAmount: 0.80, rewardLabel: 'Vouch Credit towards a side dish', minimumEligibleSpend: 8.00 },
  { rewardAmount: 0.70, rewardLabel: 'Vouch Credit towards an upsize', minimumEligibleSpend: 7.00 },
  { rewardAmount: 1.00, rewardLabel: 'Vouch Credit', minimumEligibleSpend: 10.00 },
  { rewardAmount: 0.80, rewardLabel: 'Vouch Credit towards an add-on', minimumEligibleSpend: 6.00 },
  { rewardAmount: 0.60, rewardLabel: 'Vouch Credit towards a drink', minimumEligibleSpend: 8.00 },
  { rewardAmount: 0.90, rewardLabel: 'Vouch Credit towards a surprise item', minimumEligibleSpend: 9.00 },
];
const discoveredRewardConfigs = new Map();
function getCategoryRewardConfig(merchant) {
  const text = [
    merchant.merchantName || '',
    merchant.categoryLabel || '',
    merchant.category || '',
    ...(merchant.categoryNames || [])
  ].join(' ').toLowerCase();
  for (let i = 0; i < CATEGORY_REWARD_MAPS.length; i++) {
    const map = CATEGORY_REWARD_MAPS[i];
    if (map.keywords.some(function(k) { return text.includes(k); })) {
      let hash = 0;
      const id = merchant.id || '';
      for (let j = 0; j < id.length; j++) hash = (hash * 31 + id.charCodeAt(j)) | 0;
      return map.rewards[Math.abs(hash) % map.rewards.length];
    }
  }
  let hash = 0;
  const id = merchant.id || '';
  for (let j = 0; j < id.length; j++) hash = (hash * 31 + id.charCodeAt(j)) | 0;
  return GENERIC_REWARD_POOL[Math.abs(hash) % GENERIC_REWARD_POOL.length];
}
function getRewardConfig(merchantId) {
  if (Object.prototype.hasOwnProperty.call(MERCHANT_REWARD_CONFIGS, merchantId)) {
    return MERCHANT_REWARD_CONFIGS[merchantId];
  }
  if (discoveredRewardConfigs.has(merchantId)) {
    return discoveredRewardConfigs.get(merchantId);
  }
  let hash = 0;
  for (let i = 0; i < merchantId.length; i++) hash = (hash * 31 + merchantId.charCodeAt(i)) | 0;
  return GENERIC_REWARD_POOL[Math.abs(hash) % GENERIC_REWARD_POOL.length];
}

// A reward is a merchant-funded Vouch Credit: a cash balance usable only at that merchant. There is
// no item-entitlement or in-store redemption mechanism, so a stored label may only describe what the
// credit is *towards* - never promise an item outright. The amount is never stored inside the label;
// it is always rendered from the campaign's live rewardAmount so an edited value cannot go stale.
const REWARD_CREDIT_NOUN = 'Vouch Credit';
function rewardCreditText(amount, label) {
  const value = '$' + Number(amount || 0).toFixed(2);
  const text = String(label || '').trim();
  return text.length > 0 ? value + ' ' + text : value + ' ' + REWARD_CREDIT_NOUN;
}
// Merchant-authored labels are shown to customers next to a cash amount, so they must read as a
// credit description. Reject in-kind wording ("free ...", "complimentary ...", "on the house") and
// any embedded currency amount, which would contradict the live rewardAmount rendered beside it.
const IN_KIND_LABEL_PATTERNS = [
  /\bfree\b/i, /\bcomplimentary\b/i, /\bon the house\b/i, /\bgratis\b/i,
  /\bno charge\b/i, /\bgiveaway\b/i, /\bredeem(?:able)? for\b/i
];
function validateRewardLabel(rawLabel) {
  const label = String(rawLabel || '').trim().replace(/\s+/g, ' ');
  if (label.length === 0 || label.length > 50) return null;
  if (/[<>]/.test(label)) return null;
  if (/\$\s*\d/.test(label) || /\d\s*(?:cents?|dollars?)\b/i.test(label)) return null;
  if (IN_KIND_LABEL_PATTERNS.some(function(pattern) { return pattern.test(label); })) return null;
  // Must state that this is a credit, so the customer is never promised an item.
  if (!new RegExp(REWARD_CREDIT_NOUN.replace(/ /g, '\\s+'), 'i').test(label)) return null;
  return label;
}

// The illustrative baseline is displayed separately; live metrics start at zero.
// The curated demo merchants ship with their own dietary list; it becomes their starting
// declaration. Only the three declarable options are read - any other tag (e.g. "non-halal") is
// ignored, because this build never records a negative claim about a merchant.
function seedDietaryCapabilities(merchantId) {
  const merchant = findMerchantById(fallbackMerchants, merchantId);
  const listed = merchant && Array.isArray(merchant.dietary) ? merchant.dietary : [];
  const capabilities = { halal: false, vegetarian: false, vegan: false };
  listed.forEach(function(entry) {
    if (Object.prototype.hasOwnProperty.call(capabilities, entry)) capabilities[entry] = true;
  });
  return capabilities;
}

function createDemoCampaign(merchantId, participationMode) {
  const reward = getRewardConfig(merchantId);
  return {
      id: merchantId + '-campaign', merchantId: merchantId,
      participationMode: participationMode,
      // What this merchant declares it can serve, saved in this same per-merchant settings record -
      // never a second source of truth. Only honoured for merchants registered on the platform (see
      // merchantDietaryCapabilities). Seeded from the curated demo merchant's own dietary list so the
      // shipped Open House data keeps working; a merchant can change it in its settings at any time.
      dietaryCapabilities: seedDietaryCapabilities(merchantId),
      rewardAmount: reward.rewardAmount, rewardLabel: reward.rewardLabel, minimumEligibleSpend: reward.minimumEligibleSpend,
      maxRewardedPaymentsPerDay: 20, maxRewardBudgetPerDay: 10.00,
      startTime: '00:00', endTime: '23:59',
      senderReferralReward: 0.20, platformFeePerAttributedPayment: 0.10,
      platformFeeAccrued: 0, status: 'ACTIVE', redemptionsToday: 0, rewardBudgetSpentToday: 0, day: singaporeDay(),
      metrics: { smartMatchShown: 0, smartMatchAccepted: 0, smartMatchPayments: 0, smartMatchSales: 0,
        sharedVouchClaims: 0, sharedVouchPayments: 0, sharedVouchSales: 0,
        directScanPayments: 0, directScanSales: 0, scans: 0, payments: 0, rewardCost: 0 }
    };
}

function createCampaigns() {
  const campaigns = [];
  fallbackMerchants.forEach(function(merchant) {
    campaigns.push(createDemoCampaign(merchant.id, 'LOCAL_DEMO'));
  });
  campaigns.push(createDemoCampaign(DEMO_CAFE.id, 'LOCAL_DEMO'));
  return campaigns;
}

// Merchant campaigns (caps, spend, metrics) are commercial state owned by the merchant,
// not by any one visitor's browser. Kept at module scope so every session shares it.
let merchantCampaignStore = createCampaigns();
// Public Places are only demo participants; this registry is merchant data, not user locations.
const discoveredMerchants = new Map();
function registerDemoMerchant(merchant) {
  discoveredMerchants.set(merchant.id, merchant);
  if (!discoveredRewardConfigs.has(merchant.id)) {
    discoveredRewardConfigs.set(merchant.id, getCategoryRewardConfig(merchant));
  }
  if (!merchantCampaignStore.some(function(campaign) { return campaign.merchantId === merchant.id; })) {
    merchantCampaignStore.push(createDemoCampaign(merchant.id, 'DEMO_SIMULATED'));
  }
}

// Transactions deliberately have NO module-level cache: the owning session is the only source of
// truth, so ownership, isolation and Reset Demo invalidation cannot be bypassed. The visitor's
// location is not cached anywhere on the server either: the browser holds it and sends it per request.

// Per-merchant hourly transaction weights (hours 0-23, relative values, normalised at render time).
const MERCHANT_HOURLY_PROFILES = {
  'felicia-chicken-rice': [0,0,0,0,0,0,1,2,3,4,8,10,9,7,4,3,2,2,3,2,1,0,0,0],
  'green-bowl':           [0,0,0,0,0,0,0,1,3,5,8,10,8,6,5,4,3,2,2,1,1,0,0,0],
  'woodlands-noodle-bar': [0,0,0,0,0,0,0,1,2,3,7,10,8,6,3,2,2,2,3,3,2,1,0,0],
  'northside-wraps':      [0,0,0,0,0,0,0,1,3,5,7,9,10,8,6,4,3,3,4,3,2,1,0,0],
  'spice-lane':           [0,0,0,0,0,0,0,0,1,2,4,7,10,8,4,3,3,4,6,8,7,5,2,0],
};
const DEFAULT_HOURLY_PROFILE =  [0,0,0,0,0,0,0,1,2,3,6,10,8,5,4,3,3,4,5,4,2,1,0,0];
const HEATMAP_DAY_WEIGHTS = [0.70, 0.62, 0.76, 0.82, 1.00, 0.92, 0.50];

function getMerchantHourlyProfile(merchantId) {
  return MERCHANT_HOURLY_PROFILES[merchantId] || DEFAULT_HOURLY_PROFILE;
}

function getRewardOptionsForMerchant(merchant) {
  const text = [
    merchant.merchantName || '',
    merchant.categoryLabel || '',
    merchant.category || '',
    ...(merchant.categoryNames || [])
  ].join(' ').toLowerCase();
  for (let i = 0; i < CATEGORY_REWARD_MAPS.length; i++) {
    const map = CATEGORY_REWARD_MAPS[i];
    if (map.keywords.some(function(k) { return text.includes(k); })) {
      return map.rewards.map(function(r) { return r.rewardLabel; });
    }
  }
  return GENERIC_REWARD_POOL.slice(0, 6).map(function(r) { return r.rewardLabel; });
}

// Cross-session payment feed with labelled illustrative examples and live payments.
// Capped at 200 entries; newest live entries are unshifted to the front.
const merchantPaymentFeed = [
  { merchantId: 'felicia-chicken-rice', displayAmount: '$5.00', source: 'SMART_MATCH', date: '2026-09-19', time: '12:47', itemName: 'Chicken Rice' },
  { merchantId: 'felicia-chicken-rice', displayAmount: '$5.00', source: 'DIRECT_SCAN', date: '2026-09-19', time: '12:31', itemName: null },
  { merchantId: 'felicia-chicken-rice', displayAmount: '$10.50', source: 'DIRECT_SCAN', date: '2026-09-19', time: '11:58', itemName: null },
  { merchantId: 'felicia-chicken-rice', displayAmount: '$5.00', source: 'SHARED_VOUCH', date: '2026-09-19', time: '11:22', itemName: 'Chicken Rice Set' },
  { merchantId: 'felicia-chicken-rice', displayAmount: '$8.00', source: 'SMART_MATCH', date: '2026-09-19', time: '10:47', itemName: null },
  { merchantId: 'felicia-chicken-rice', displayAmount: '$5.00', source: 'DIRECT_SCAN', date: '2026-09-18', time: '13:44', itemName: null },
  { merchantId: 'felicia-chicken-rice', displayAmount: '$7.50', source: 'DIRECT_SCAN', date: '2026-09-18', time: '13:11', itemName: null },
  { merchantId: 'felicia-chicken-rice', displayAmount: '$5.00', source: 'SHARED_VOUCH', date: '2026-09-18', time: '12:55', itemName: 'Chicken Rice' },
  { merchantId: 'felicia-chicken-rice', displayAmount: '$5.00', source: 'SMART_MATCH', date: '2026-09-18', time: '12:30', itemName: 'Chicken Rice' },
  { merchantId: 'felicia-chicken-rice', displayAmount: '$6.00', source: 'DIRECT_SCAN', date: '2026-09-18', time: '12:08', itemName: null },
  { merchantId: 'green-bowl', displayAmount: '$9.20', source: 'SMART_MATCH', date: '2026-09-19', time: '13:15', itemName: 'Vegan Grain Bowl' },
  { merchantId: 'green-bowl', displayAmount: '$9.20', source: 'DIRECT_SCAN', date: '2026-09-19', time: '12:50', itemName: null },
  { merchantId: 'green-bowl', displayAmount: '$9.20', source: 'SMART_MATCH', date: '2026-09-19', time: '11:30', itemName: 'Vegan Grain Bowl' },
  { merchantId: 'green-bowl', displayAmount: '$9.20', source: 'DIRECT_SCAN', date: '2026-09-18', time: '13:00', itemName: null },
  { merchantId: 'green-bowl', displayAmount: '$9.20', source: 'SHARED_VOUCH', date: '2026-09-18', time: '12:20', itemName: 'Vegan Grain Bowl' },
  { merchantId: 'green-bowl', displayAmount: '$18.40', source: 'DIRECT_SCAN', date: '2026-09-17', time: '12:45', itemName: null },
  { merchantId: 'green-bowl', displayAmount: '$9.20', source: 'SMART_MATCH', date: '2026-09-17', time: '11:55', itemName: 'Vegan Grain Bowl' },
  { merchantId: 'green-bowl', displayAmount: '$9.20', source: 'DIRECT_SCAN', date: '2026-09-16', time: '13:05', itemName: null },
  { merchantId: 'toast-and-co', displayAmount: '$6.50', source: 'SMART_MATCH', date: '2026-09-19', time: '09:14', itemName: 'Kaya Toast Set' },
  { merchantId: 'toast-and-co', displayAmount: '$4.50', source: 'DIRECT_SCAN', date: '2026-09-19', time: '08:55', itemName: null },
  { merchantId: 'toast-and-co', displayAmount: '$6.50', source: 'DIRECT_SCAN', date: '2026-09-18', time: '09:30', itemName: null },
  { merchantId: 'toast-and-co', displayAmount: '$6.50', source: 'SHARED_VOUCH', date: '2026-09-18', time: '09:05', itemName: 'Kaya Toast Set' },
  { merchantId: 'toast-and-co', displayAmount: '$13.00', source: 'DIRECT_SCAN', date: '2026-09-17', time: '08:50', itemName: null },
  { merchantId: 'hawker-88', displayAmount: '$7.00', source: 'SMART_MATCH', date: '2026-09-19', time: '12:40', itemName: 'Char Kway Teow' },
  { merchantId: 'hawker-88', displayAmount: '$7.00', source: 'DIRECT_SCAN', date: '2026-09-18', time: '13:20', itemName: null },
  { merchantId: 'hawker-88', displayAmount: '$14.00', source: 'DIRECT_SCAN', date: '2026-09-17', time: '12:35', itemName: null },
  { merchantId: 'hawker-88', displayAmount: '$7.00', source: 'SHARED_VOUCH', date: '2026-09-16', time: '12:55', itemName: 'Char Kway Teow' },
  { merchantId: 'hawker-88', displayAmount: '$7.00', source: 'DIRECT_SCAN', date: '2026-09-15', time: '13:10', itemName: null },
  // Woodlands Noodle Bar — vegetarian-friendly, lunch-heavy
  { merchantId: 'woodlands-noodle-bar', displayAmount: '$6.80', source: 'SMART_MATCH', date: '2026-09-19', time: '12:22', itemName: 'Mushroom Noodles' },
  { merchantId: 'woodlands-noodle-bar', displayAmount: '$6.80', source: 'DIRECT_SCAN', date: '2026-09-19', time: '12:05', itemName: null },
  { merchantId: 'woodlands-noodle-bar', displayAmount: '$13.60', source: 'DIRECT_SCAN', date: '2026-09-18', time: '12:40', itemName: null },
  { merchantId: 'woodlands-noodle-bar', displayAmount: '$6.80', source: 'SHARED_VOUCH', date: '2026-09-18', time: '12:15', itemName: 'Mushroom Noodles' },
  { merchantId: 'woodlands-noodle-bar', displayAmount: '$6.80', source: 'SMART_MATCH', date: '2026-09-17', time: '13:00', itemName: 'Mushroom Noodles' },
  { merchantId: 'woodlands-noodle-bar', displayAmount: '$6.80', source: 'DIRECT_SCAN', date: '2026-09-16', time: '12:50', itemName: null },
  { merchantId: 'woodlands-noodle-bar', displayAmount: '$6.80', source: 'SMART_MATCH', date: '2026-09-15', time: '12:30', itemName: 'Mushroom Noodles' },
  // Northside Wraps — vegan-friendly, lunch and afternoon
  { merchantId: 'northside-wraps', displayAmount: '$8.80', source: 'SMART_MATCH', date: '2026-09-19', time: '13:05', itemName: 'Vegan Crunch Wrap' },
  { merchantId: 'northside-wraps', displayAmount: '$8.80', source: 'DIRECT_SCAN', date: '2026-09-19', time: '12:35', itemName: null },
  { merchantId: 'northside-wraps', displayAmount: '$17.60', source: 'DIRECT_SCAN', date: '2026-09-18', time: '12:45', itemName: null },
  { merchantId: 'northside-wraps', displayAmount: '$8.80', source: 'SHARED_VOUCH', date: '2026-09-18', time: '12:10', itemName: 'Vegan Crunch Wrap' },
  { merchantId: 'northside-wraps', displayAmount: '$8.80', source: 'SMART_MATCH', date: '2026-09-17', time: '13:20', itemName: 'Vegan Crunch Wrap' },
  { merchantId: 'northside-wraps', displayAmount: '$8.80', source: 'DIRECT_SCAN', date: '2026-09-16', time: '12:55', itemName: null },
  // Spice Lane — halal, lunch and dinner
  { merchantId: 'spice-lane', displayAmount: '$8.50', source: 'SMART_MATCH', date: '2026-09-19', time: '12:55', itemName: 'Chicken Biryani' },
  { merchantId: 'spice-lane', displayAmount: '$8.50', source: 'DIRECT_SCAN', date: '2026-09-19', time: '19:20', itemName: null },
  { merchantId: 'spice-lane', displayAmount: '$17.00', source: 'DIRECT_SCAN', date: '2026-09-18', time: '12:30', itemName: null },
  { merchantId: 'spice-lane', displayAmount: '$8.50', source: 'SHARED_VOUCH', date: '2026-09-18', time: '19:45', itemName: 'Chicken Biryani' },
  { merchantId: 'spice-lane', displayAmount: '$8.50', source: 'SMART_MATCH', date: '2026-09-17', time: '12:50', itemName: 'Chicken Biryani' },
  { merchantId: 'spice-lane', displayAmount: '$8.50', source: 'DIRECT_SCAN', date: '2026-09-16', time: '19:10', itemName: null },
  { merchantId: 'spice-lane', displayAmount: '$8.50', source: 'SMART_MATCH', date: '2026-09-15', time: '13:05', itemName: 'Chicken Biryani' }
];
merchantPaymentFeed.forEach(function(payment) { payment.illustrative = true; });
const initialMerchantPaymentFeed = merchantPaymentFeed.map(function(payment) { return { ...payment }; });

const seedPromotionalRedemptions = [
  { transactionId: 'tx-h1', merchantName: "Felicia's Chicken Rice", itemName: 'Chicken Rice', rewardAmount: 0.50, date: '2026-09-13', status: 'Redeemed' },
  { transactionId: 'tx-h2', merchantName: 'Green Bowl', itemName: 'Vegan Grain Bowl', rewardAmount: 0.50, date: '2026-09-12', status: 'Redeemed' },
  { transactionId: 'tx-h3', merchantName: "Felicia's Chicken Rice", itemName: 'In-store purchase', rewardAmount: 0.50, date: '2026-09-10', status: 'Redeemed' },
  { transactionId: 'tx-h4', merchantName: "Felicia's Chicken Rice", itemName: 'Chicken Rice', rewardAmount: 0.50, date: '2026-09-08', status: 'Redeemed' }
];

function createInitialDemo(userId) {
  const identityId = isValidDemoIdentity(userId) ? userId : 'jia';
  return {
    version: 18,
    user: { ...demoIdentities[identityId] },
    profile: { dietaryPreference: 'none', moodCuisine: 'any', craving: '', budget: 10, budgetActive: false,
      includeUnknownPrice: false, maxDistanceMetres: null, notifications: true },
    hasSetPreferences: false,
    vouchCredits: {}, dailyMerchantRewards: {},
    nearbyMerchants: [], selectedMerchantId: null, selectedMerchantReason: null, selectedMerchantRelevance: null,
    recommendationAccepted: false, rejectedMerchantIds: [],
    // The visitor's coordinates are never stored: the browser holds them and sends them with each request.
    nearbySource: null, nearbyDemoFallback: false, searchState: null,
    nearbyRefreshAttempted: false, matchContinuation: null,
    // The shop being managed in the merchant area, chosen there only (never from the customer's match).
    merchantConsoleId: null, offerDraft: null,
    recommendationFeedback: [], shownMerchantIds: [],
    currentScanPayment: null, activeVouchClaim: null,
    transactions: [], paymentVerifiedVouches: [], promotionalRedemptions: [],
    nextScanNumber: 1, nextTransactionNumber: 1, nextVouchNumber: 1,
    processedPaymentAttempts: {}
  };
}

function initialiseDemoSession(req) {
  // Only a session OLDER than this instance's last reset is reset. A higher generation comes from another
  // instance (or one that has since restarted) and must not wipe the session, saved offers included.
  if ((req.session.demoResetGeneration || 0) < demoResetGeneration) {
    // This session is being reset now (lazily, after a Reset Demo elsewhere on this instance), so its
    // own shared Vouch records go with it - and only those.
    forgetSessionVouchRecords(req.session);
    req.session.demo = createInitialDemo('jia');
    req.session.demoUserStates = {};
  }
  req.session.demoResetGeneration = Math.max(req.session.demoResetGeneration || 0, demoResetGeneration);
  if (!req.session.demo || req.session.demo.version !== 18) {
    req.session.demo = createInitialDemo('jia');
    req.session.demoUserStates = {};
  }
  if (!req.session.demoUserStates) req.session.demoUserStates = {};
  retainSessionForSavedOffers(req);
  if (!req.session.demo.processedPaymentAttempts) req.session.demo.processedPaymentAttempts = {};
  // A mood stored by an older build (or any value no longer offered) safely becomes "Anything"
  // rather than silently matching nothing; an unrecognised dietary value becomes "none" rather
  // than an active restriction nothing can ever satisfy.
  if (req.session.demo.profile) {
    req.session.demo.profile.moodCuisine = normaliseMoodCuisine(req.session.demo.profile.moodCuisine);
    req.session.demo.profile.dietaryPreference =
      normaliseDietaryPreference(req.session.demo.profile.dietaryPreference);
    migrateSavedProfile(req.session.demo);
  }
}

// Saved sessions from before the metres-based control. Unavoidable ambiguity: 10 minutes (and a
// budget of 10) were the OLD DEFAULTS, so a stored 10 cannot be told apart from a deliberately chosen
// 10. They are read as "not set" (automatic distance, no budget limit); every other stored value is an
// explicit choice and is kept (minutes x 80 m, budget active).
function migrateSavedProfile(demo) {
  const profile = demo.profile;
  if (!Object.prototype.hasOwnProperty.call(profile, 'maxDistanceMetres')) {
    const minutes = Number(profile.maxDistanceMinutes);
    profile.maxDistanceMetres = Number.isFinite(minutes) && minutes > 0 && minutes !== 10
      ? Math.min(searchDiscovery.MAX_DISTANCE_METRES, Math.max(searchDiscovery.MIN_DISTANCE_METRES, minutes * WALKING_METRES_PER_MINUTE))
      : null;
    delete profile.maxDistanceMinutes;
  }
  if (typeof profile.budgetActive !== 'boolean') {
    // Every valid saved budget is preserved, including S$10: a stored value cannot be told apart from a
    // deliberate choice, and silently dropping a spending limit is the worse error.
    profile.budgetActive = Number.isFinite(profile.budget) && profile.budget > 0;
  }
  if (!Number.isFinite(profile.budget)) profile.budget = 10;
  if (typeof profile.includeUnknownPrice !== 'boolean') profile.includeUnknownPrice = false;
  // Origin coordinates are no longer kept anywhere durable; drop any a previous build saved.
  delete demo.discoveryLocation;
  delete demo.locationAttempted;
  if (!('searchState' in demo)) demo.searchState = null;
  if (Array.isArray(demo.nearbyMerchants)) {
    demo.nearbyMerchants = demo.nearbyMerchants.map(function(m) { return isLiveMerchant(m) ? stripOriginFields(m) : m; });
  }
  if (Array.isArray(demo.recommendationFeedback)) {
    demo.recommendationFeedback.forEach(function(item) {
      const merchant = findMerchantById(demo.nearbyMerchants || [], item.merchantId);
      if (merchant && isLiveMerchant(merchant)) { item.distanceMetres = null; item.distanceMinutes = null; item.distanceLabel = null; }
    });
  }
}

function copyObjects(items) {
  return items.map(function(item) { return { ...item }; });
}

function getMerchantCredit(demo, merchantId) {
  return money(demo.vouchCredits[merchantId] || 0);
}

function addMerchantCredit(demo, merchantId, amount) {
  demo.vouchCredits[merchantId] = money(getMerchantCredit(demo, merchantId) + amount);
}

function useMerchantCredit(demo, merchantId, amount) {
  demo.vouchCredits[merchantId] = money(Math.max(0, getMerchantCredit(demo, merchantId) - amount));
}

function getRewardCredits(demo) {
  const credits = [];
  fallbackMerchants.concat([DEMO_CAFE]).forEach(function(merchant) {
    const amount = getMerchantCredit(demo, merchant.id);
    if (amount > 0) credits.push({ merchantId: merchant.id, merchantName: merchant.merchantName, amount: amount });
  });
  discoveredMerchants.forEach(function(merchant) {
    const amount = getMerchantCredit(demo, merchant.id);
    if (amount > 0) credits.push({ merchantId: merchant.id, merchantName: merchant.merchantName, amount: amount });
  });
  // A discovered merchant this instance has never seen is still named by the visitor's own payment.
  demo.transactions.forEach(function(transaction) {
    const amount = getMerchantCredit(demo, transaction.merchantId);
    if (amount > 0 && !credits.some(function(credit) { return credit.merchantId === transaction.merchantId; })) {
      credits.push({ merchantId: transaction.merchantId, merchantName: transaction.merchantName, amount: amount });
    }
  });
  return credits;
}

function findMerchantById(merchantList, merchantId) {
  for (let i = 0; i < merchantList.length; i++) {
    if (merchantList[i].id === merchantId) return merchantList[i];
  }
  return null;
}

function findMerchantForDemo(demo, merchantId) {
  const nearbyMerchant = findMerchantById(demo.nearbyMerchants, merchantId);
  if (nearbyMerchant) return nearbyMerchant;
  if (merchantId === DEMO_CAFE.id) return DEMO_CAFE;
  return findMerchantById(fallbackMerchants, merchantId) || discoveredMerchants.get(merchantId) || null;
}

function findTransactionById(transactions, transactionId) {
  for (let i = 0; i < transactions.length; i++) {
    if (transactions[i].id === transactionId) return transactions[i];
  }
  return null;
}

function getOwnedTransaction(demo, transactionId) {
  const transaction = findTransactionById(demo.transactions, transactionId);
  return transaction && transaction.ownerUserId === demo.user.id ? transaction : null;
}

function isCompletedActivityTransaction(transaction) {
  return transaction && transaction.status === 'Successful' && transaction.paymentMethod === 'NETS' &&
    typeof transaction.merchantName === 'string' && transaction.merchantName.length > 0 &&
    Number.isFinite(transaction.netsPaid) && transaction.netsPaid > 0 &&
    Number.isFinite(Date.parse(transaction.createdAt));
}

function getActivityTransactions(demo) {
  return demo.transactions.filter(function(transaction) {
    return transaction && transaction.ownerUserId === demo.user.id && isCompletedActivityTransaction(transaction);
  }).sort(function(a, b) { return Date.parse(b.createdAt) - Date.parse(a.createdAt); });
}

// Already newest-first; one group per recorded (Singapore) payment date.
function groupByPaymentDate(transactions) {
  const today = getCurrentDateAndTime().date;
  const groups = new Map();
  transactions.forEach(function(transaction) {
    const date = transaction.date || '';
    if (!groups.has(date)) groups.set(date, { date: date, today: date === today, transactions: [] });
    groups.get(date).transactions.push(transaction);
  });
  return Array.from(groups.values());
}

function transactionNotFound(res) {
  return res.status(404).send('Payment not found');
}

function isValidRejectionReason(reason) {
  for (let i = 0; i < rejectionReasons.length; i++) {
    if (rejectionReasons[i].id === reason) return true;
  }
  return false;
}

function getRejectionReasonLabel(reason) {
  for (let i = 0; i < rejectionReasons.length; i++) {
    if (rejectionReasons[i].id === reason) return rejectionReasons[i].label;
  }
  return '';
}

function isValidDietaryPreference(preference) {
  for (let i = 0; i < dietaryPreferenceOptions.length; i++) {
    if (dietaryPreferenceOptions[i].value === preference) return true;
  }
  return false;
}

function isValidVouchTag(tag) {
  for (let i = 0; i < vouchTags.length; i++) {
    if (vouchTags[i].id === tag) return true;
  }
  return false;
}

function getVouchTagLabel(tag) {
  for (let i = 0; i < vouchTags.length; i++) {
    if (vouchTags[i].id === tag) return vouchTags[i].label;
  }
  return '';
}

// Any value that is not one of the four options - an empty profile, or a restriction stored by an
// older build - safely means "no dietary restriction". Falling back to a LOOSER setting is safe
// here only because suitability itself is still proved by evidence per merchant, never by this
// value (see getDietaryMatchState).
function normaliseDietaryPreference(value) {
  return isValidDietaryPreference(value) ? value : 'none';
}

// The capabilities a platform merchant can declare, as independent checkboxes. All off by default -
// an unchecked box means the merchant has said nothing, never an implied negative.
const merchantDietaryOptions = [
  { value: 'halal', label: 'Halal' },
  { value: 'vegetarian', label: 'Vegetarian options available' },
  { value: 'vegan', label: 'Vegan options available' }
];

function getDietaryPreferenceLabel(preference) {
  for (let i = 0; i < dietaryPreferenceOptions.length; i++) {
    if (dietaryPreferenceOptions[i].value === preference) {
      return dietaryPreferenceOptions[i].label;
    }
  }
  return 'No dietary restriction';
}

function isValidMoodCuisine(value) {
  for (let i = 0; i < moodCuisineOptions.length; i++) {
    if (moodCuisineOptions[i].value === value) return true;
  }
  return false;
}

// Any value that is not one of today's six options - an empty profile, or a mood stored by an
// older build of this prototype - safely means "Anything".
function normaliseMoodCuisine(value) {
  return isValidMoodCuisine(value) ? value : 'any';
}

function getMoodCuisineLabel(value) {
  const mood = normaliseMoodCuisine(value);
  for (let i = 0; i < moodCuisineOptions.length; i++) {
    if (moodCuisineOptions[i].value === mood) return moodCuisineOptions[i].label;
  }
  return 'Anything';
}

// Partial-update guard: only a field the form actually submitted may change a saved setting. A
// missing field is never an instruction to reset the value behind it.
function hasField(body, name) {
  return Boolean(body) && Object.prototype.hasOwnProperty.call(body, name) && body[name] !== undefined;
}

function sanitizeCraving(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[<>]/g, '').trim().slice(0, 100);
}

// A budget only ever compares against a factual price. Unknown price never satisfies an ACTIVE budget;
// it is offered only behind the user's explicit "include unknown price" choice and then labelled.
// A profile without the flag (older callers) is read as before: a finite budget is active.
function budgetIsActive(profile) {
  if (typeof profile.budgetActive === 'boolean') return profile.budgetActive && Number.isFinite(profile.budget);
  return Number.isFinite(profile.budget);
}

// A saved budget only ever applies to the fictional demo merchants, which carry factual prices. Live Google
// results have no price, so no budget can be checked against them and a saved budget never excludes one.
function budgetAllows(merchant, profile) {
  if (isLiveMerchant(merchant)) return true;
  if (!budgetIsActive(profile)) return true;
  if (merchant.price === null || merchant.price === undefined) return profile.includeUnknownPrice === true;
  return merchant.price <= profile.budget;
}

function profileDistanceLimit(profile) {
  return searchDiscovery.distanceLimitMetres(profile, WALKING_METRES_PER_MINUTE);
}

function merchantDistanceForLimit(merchant) {
  if (Number.isFinite(merchant.distanceExact)) return merchant.distanceExact;
  if (Number.isFinite(merchant.distanceMetres)) return merchant.distanceMetres;
  // Curated demo merchants only carry a walking-minute ESTIMATE.
  return merchant.distanceMinutes * WALKING_METRES_PER_MINUTE;
}

// `ignoreDistance` is for steps that run without the visitor's origin (Accept): the distance rule was
// enforced when the match was selected, and the server holds no origin to re-check it with.
function merchantMatchesProfile(merchant, profile, options) {
  if (!budgetAllows(merchant, profile)) return false;
  if (!(options && options.ignoreDistance) && !(merchantDistanceForLimit(merchant) <= profileDistanceLimit(profile))) return false;
  // Only a known dietary NON_MATCH is excluded here; strict declaration gating happens in applyDietaryPolicy.
  return getDietaryMatchState(merchant, profile.dietaryPreference) !== MATCH_STATE.NON_MATCH;
}

function calculateDistanceMetres(latitude, longitude, origin) {
  const earthRadiusKm = 6371;
  const latitudeDifference = (latitude - origin.latitude) * Math.PI / 180;
  const longitudeDifference = (longitude - origin.longitude) * Math.PI / 180;
  const firstLatitude = origin.latitude * Math.PI / 180;
  const secondLatitude = latitude * Math.PI / 180;
  const a = Math.sin(latitudeDifference / 2) * Math.sin(latitudeDifference / 2) +
    Math.cos(firstLatitude) * Math.cos(secondLatitude) *
    Math.sin(longitudeDifference / 2) * Math.sin(longitudeDifference / 2);
  const distanceKm = earthRadiusKm * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(distanceKm * 1000);
}

// Obvious Singapore container venue names, matched only as whole words/phrases so a brand such
// as "The Coffee Bean & Tea Leaf" is never caught just for containing "Coffee". A "Coffee Shop"
// CATEGORY alone is deliberately not enough - many standalone cafés carry it.
// Includes major Singapore food court operators (Food Republic, Koufu, Foodfare) that would not
// be caught by the generic "food court" keyword since they use branded names.
// "food mall" / "foodcourt" are generic container phrases (e.g. a Google result typed only as
// `restaurant` whose name shows the place itself is a food mall).
const containerNamePattern = /\b(food court|foodcourt|food centre|food center|food mall|hawker centre|hawker center|kopitiam|coffeeshop|coffee shop|food republic|koufu|foodfare)\b/i;

function isContainerName(name) {
  return typeof name === 'string' && containerNamePattern.test(name);
}

// Google types that mean the place itself IS a container venue. `coffee_shop` is deliberately
// absent: many coffee shops are real single merchants. Only the place's own type/name is used -
// an address that mentions a mall or food court never makes the merchant a container.
const googleContainerTypes = ['food_court', 'shopping_mall', 'market'];
const googleGenericTypes = ['food', 'point_of_interest', 'establishment'];

function isGoogleContainerPlace(place) {
  if (googleContainerTypes.indexOf(place.primaryType) !== -1) return true;
  // Without a primary type, fall back to the place's own type list.
  if (!place.primaryType && Array.isArray(place.types) &&
      place.types.some(function(type) { return googleContainerTypes.indexOf(type) !== -1; })) return true;
  return isContainerName(place.displayName && place.displayName.text);
}

// Text Search can surface non-food places for an unusual craving; Google's own `food` marker or a
// restaurant/café type is the factual signal, never the place name.
function isGoogleFoodPlace(place) {
  const types = Array.isArray(place.types) ? place.types.slice() : [];
  if (typeof place.primaryType === 'string') types.push(place.primaryType);
  return types.some(function(type) {
    return type === 'food' || type === 'restaurant' || type === 'cafe' || type === 'bakery' ||
      type === 'meal_takeaway' || /_restaurant$/.test(type);
  });
}

function humaniseGoogleType(type) {
  return type.split('_').map(function(word) { return word.charAt(0).toUpperCase() + word.slice(1); }).join(' ');
}

// Normalises Google Places (New) results into the app's merchant shape. When an origin is supplied
// the straight-line distance is calculated for THIS request only; stored merchants never keep it.
// Places Google reports as anything but OPERATIONAL are dropped. Google has no parent-venue
// relationship, so containingPlaces is only supporting evidence for stall-versus-venue decisions.
function parseGooglePlaces(places, origin) {
  const merchants = [];
  const suppressed = [];
  if (!Array.isArray(places)) return { merchants: merchants, containersRemoved: 0 };
  // A place named as another place's container (a food court, a mall) is never itself a merchant.
  const containerIds = new Set();
  places.forEach(function(place) {
    (place && Array.isArray(place.containingPlaces) ? place.containingPlaces : []).forEach(function(c) {
      if (c && typeof c.id === 'string') containerIds.add(c.id);
    });
  });
  places.forEach(function(place) {
    const name = place && place.displayName && typeof place.displayName.text === 'string'
      ? place.displayName.text.trim() : '';
    if (!place || typeof place.id !== 'string' || !place.id.trim() || !name) return;
    if (!isGoogleFoodPlace(place)) return;
    if (typeof place.businessStatus === 'string' && place.businessStatus !== 'OPERATIONAL') {
      suppressed.push({ name: name, reason: 'business status ' + place.businessStatus });
      return;
    }
    if (isGoogleContainerPlace(place) || containerIds.has(place.id)) {
      suppressed.push({ name: name, reason: 'container type/name' });
      return;
    }
    const latitude = place.location && Number(place.location.latitude);
    const longitude = place.location && Number(place.location.longitude);
    if (!validCoordinates(latitude, longitude)) return;
    const types = Array.isArray(place.types) ? place.types.filter(function(type) {
      return typeof type === 'string' && googleGenericTypes.indexOf(type) === -1;
    }) : [];
    const primaryType = typeof place.primaryType === 'string' && place.primaryType ? place.primaryType : null;
    const categoryNames = types.map(humaniseGoogleType);
    const merchantId = 'google-' + place.id;
    const containing = Array.isArray(place.containingPlaces) ? place.containingPlaces.filter(function(c) {
      return c && typeof c.id === 'string';
    }) : [];
    const merchant = {
      id: merchantId,
      merchantId: merchantId,
      externalPlaceId: place.id,
      providerPlaceId: place.id,
      merchantName: name,
      name: name,
      itemName: null,
      price: null,
      category: 'google.place',
      categoryLabel: primaryType ? humaniseGoogleType(primaryType) : (categoryNames[0] || 'Food & drink'),
      website: null,
      categoryNames: categoryNames,
      primaryType: primaryType,
      // Raw Google type identifiers (generic markers removed) - used only for meal-merchant eligibility.
      placeTypes: types,
      address: typeof place.formattedAddress === 'string' && place.formattedAddress.trim()
        ? place.formattedAddress.trim() : 'Address unavailable',
      dietary: [],
      cuisineTags: parseFoursquareCuisineTags(categoryNames.map(function(n) { return { name: n }; })),
      priceLevel: null,
      coordinates: { latitude: latitude, longitude: longitude },
      containingPlaceIds: containing.map(function(c) { return c.id; }),
      containingPlaceNames: containing.map(function(c) {
        return c.name && typeof c.name === 'object' ? String(c.name.text || '') : String(c.name || '');
      }).filter(Boolean),
      googleMapsUri: typeof place.googleMapsUri === 'string' && /^https:\/\/(www\.)?google\.com\/maps\//.test(place.googleMapsUri)
        ? place.googleMapsUri : null,
      businessStatus: typeof place.businessStatus === 'string' ? place.businessStatus : null,
      source: 'GOOGLE', participationMode: 'DEMO_SIMULATED',
      rating: null,
      available: true,
      parentVenueName: null
    };
    merchants.push(origin ? withOrigin(merchant, origin) : merchant);
  });
  if (suppressed.length) {
    logDiscovery('Places suppressed: ' + suppressed.length + '\n' +
      suppressed.map(function(s) { return '- ' + s.name + ' (' + s.reason + ')'; }).join('\n'));
  }
  return { merchants: merchants, containersRemoved: suppressed.length };
}

// ---------------------------------------------------------------------------
// Origin-relative fields. The visitor's origin lives in their browser and arrives in each POST body;
// a stored (session / module) Google merchant never keeps a distance, so none can leak between
// requests, users or the durable session store.
// ---------------------------------------------------------------------------
const ORIGIN_RELATIVE_FIELDS = ['distanceMetres', 'distanceMinutes', 'distanceExact', 'distanceLabel'];

function isLiveMerchant(merchant) {
  return Boolean(merchant) && (merchant.source === 'GOOGLE' || merchant.source === 'FOURSQUARE');
}

function stripOriginFields(merchant) {
  const copy = Object.assign({}, merchant);
  ORIGIN_RELATIVE_FIELDS.forEach(function(field) { delete copy[field]; });
  return copy;
}

function withOrigin(merchant, origin) {
  if (!merchant.coordinates || !validCoordinates(merchant.coordinates.latitude, merchant.coordinates.longitude)) return merchant;
  const exact = searchDiscovery.straightLineMetres(merchant.coordinates.latitude, merchant.coordinates.longitude, origin);
  return Object.assign({}, merchant, {
    distanceExact: exact,
    distanceMetres: Math.round(exact),
    distanceMinutes: Math.max(1, Math.round(exact / WALKING_METRES_PER_MINUTE)),
    distanceLabel: searchDiscovery.distanceLabel(exact)
  });
}

function hydratePool(pool, origin) {
  return (pool || []).map(function(merchant) {
    return isLiveMerchant(merchant) && origin ? withOrigin(merchant, origin) : merchant;
  });
}

// ---------------------------------------------------------------------------
// Meal-merchant eligibility. Smart Match recommends somewhere to eat a proper meal, so a place whose
// PRIMARY business is coffee, tea, drinks, bakery/pastry, desserts, snacks or retail never reaches
// ranking. Decided only from provider type/category metadata - never from merchant names or food
// words - and applied to every provider. Discovery still returns such places (e.g. for Scan).
// ---------------------------------------------------------------------------
// Classification is TRI-STATE so an unfamiliar provider type is never silently lost:
//   MEAL      - known meal evidence (restaurant family, stable meal-service type, or strong secondary type)
//   NON_MEAL  - the place's own primary identity is explicitly outside proper-meal scope (wins over
//               any weaker secondary "restaurant"/"food" metadata)
//   UNCERTAIN - food-related but no strong evidence either way (see mealEligibilityAllows)
const MEAL_ELIGIBILITY = { MEAL: 'MEAL', NON_MEAL: 'NON_MEAL', UNCERTAIN: 'UNCERTAIN' };

// Google Places (New) type identifiers. Deny list: coffee/tea/drinks, pastry/desserts, snacks,
// bars and retail. Containers (food_court, shopping_mall, market) are removed earlier by parseGooglePlaces.
const GOOGLE_NON_MEAL_TYPES = ['cafe', 'coffee_shop', 'coffee_stand', 'coffee_roastery', 'cat_cafe', 'dog_cafe',
  'tea_house', 'juice_shop', 'acai_shop', 'pastry_shop', 'donut_shop', 'dessert_shop',
  'dessert_restaurant', 'ice_cream_shop', 'confectionery', 'candy_store', 'chocolate_shop', 'snack_bar', 'bar',
  'pub', 'wine_bar', 'convenience_store', 'grocery_store', 'supermarket', 'liquor_store', 'store'];
// A small stable set of meal-service formats that do not follow the "_restaurant" naming.
const GOOGLE_MEAL_SERVICE_TYPES = ['restaurant', 'meal_takeaway', 'meal_delivery', 'bar_and_grill', 'cafeteria',
  'deli', 'diner', 'sandwich_shop', 'salad_shop', 'noodle_shop'];
// Secondary types strong enough to promote an unfamiliar or generic primary type to MEAL.
const GOOGLE_STRONG_SECONDARY_MEAL_TYPES = ['restaurant', 'meal_takeaway', 'meal_delivery'];

function isGoogleRestaurantFamily(type) {
  return typeof type === 'string' && /_restaurant$/.test(type) && GOOGLE_NON_MEAL_TYPES.indexOf(type) === -1;
}

// Meal-service types (stable set or the "_restaurant" family) - strong evidence of serving meals.
function isGoogleStrongMealType(type) {
  return GOOGLE_MEAL_SERVICE_TYPES.indexOf(type) !== -1 || isGoogleRestaurantFamily(type);
}

function classifyGoogleMealEligibility(merchant) {
  const primary = merchant.primaryType || null;
  const types = Array.isArray(merchant.placeTypes) ? merchant.placeTypes : [];
  // Singapore exception, coffee_shop ONLY: Google labels many kopitiam food stalls "coffee_shop", so
  // strong meal-service evidence in its own types makes it a meal merchant. Generic cafe/food/store
  // types are not evidence. Every other explicit non-meal primary type (cafe, bakery...) still wins.
  if (primary === 'coffee_shop' && types.some(isGoogleStrongMealType)) return MEAL_ELIGIBILITY.MEAL;
  if (primary === 'bakery' || primary === 'bagel_shop') return MEAL_ELIGIBILITY.MEAL;
  if (primary && GOOGLE_NON_MEAL_TYPES.indexOf(primary) !== -1) return MEAL_ELIGIBILITY.NON_MEAL;
  if (primary && (GOOGLE_MEAL_SERVICE_TYPES.indexOf(primary) !== -1 || isGoogleRestaurantFamily(primary))) {
    return MEAL_ELIGIBILITY.MEAL;
  }
  // Unfamiliar primary (e.g. a type Google adds tomorrow), the generic food_store, or no primary at
  // all: strong secondary meal evidence decides.
  const strongSecondary = types.some(function(type) {
    return GOOGLE_STRONG_SECONDARY_MEAL_TYPES.indexOf(type) !== -1 || isGoogleRestaurantFamily(type);
  });
  if (strongSecondary) return MEAL_ELIGIBILITY.MEAL;
  if (primary === 'food_store') return MEAL_ELIGIBILITY.NON_MEAL;
  if (!primary && types.some(function(type) { return GOOGLE_NON_MEAL_TYPES.indexOf(type) !== -1; })) {
    return MEAL_ELIGIBILITY.NON_MEAL;
  }
  return MEAL_ELIGIBILITY.UNCERTAIN;
}

// LEGACY: meal eligibility for saved Foursquare-sourced merchants (source 'FOURSQUARE'); no new ones
// are created. Foursquare category names: the first category is the place's primary identity. Letter lookarounds
// (not \b) so accented names such as "Café" match as whole words. These describe provider CATEGORY
// names - never merchant names.
const foursquareMealCategoryPattern = /(?<![a-zà-ÿ])(restaurant|joint|diner|steakhouse|eatery|bistro|grill|noodles?|ramen|sushi|pizzeria|pizza|burger|sandwich|bakery|bakeries|bagel|deli|buffet|cafeteria|canteen|hawker|food stall|food truck|soup|bbq|dim sum|breakfast spot|salad|poke|wings|dumplings?)(?![a-zà-ÿ])/i;
const foursquareNonMealCategoryPattern = /(?<![a-zà-ÿ])(caf[eé]|coffee|tea|bubble tea|bakery|bakeries|dessert|ice cream|gelato|frozen yogurt|juice|smoothie|donut|doughnut|cupcake|pastry|patisserie|chocolate|candy|confectionery|snack|bar|pub|brewery|lounge|convenience)(?![a-zà-ÿ])/i;

function classifyFoursquareMealEligibility(merchant) {
  const categories = merchant.categoryNames || [];
  const primary = categories[0];
  if (!primary) return MEAL_ELIGIBILITY.UNCERTAIN;
  if (foursquareMealCategoryPattern.test(primary)) return MEAL_ELIGIBILITY.MEAL;
  if (foursquareNonMealCategoryPattern.test(primary)) return MEAL_ELIGIBILITY.NON_MEAL;
  // Unfamiliar primary category: a clear meal category elsewhere promotes it; otherwise uncertain.
  if (categories.slice(1).some(function(name) { return foursquareMealCategoryPattern.test(name); })) {
    return MEAL_ELIGIBILITY.MEAL;
  }
  return MEAL_ELIGIBILITY.UNCERTAIN;
}

function classifyMealEligibility(merchant) {
  if (!merchant) return MEAL_ELIGIBILITY.NON_MEAL;
  if (merchant.source === 'GOOGLE') return classifyGoogleMealEligibility(merchant);
  if (merchant.source === 'FOURSQUARE') return classifyFoursquareMealEligibility(merchant);
  // Curated demo merchants are all meal merchants (chicken rice, bowls, noodles, wraps, curry).
  return MEAL_ELIGIBILITY.MEAL;
}

function isMealMerchant(merchant) {
  return classifyMealEligibility(merchant) === MEAL_ELIGIBILITY.MEAL;
}

// Which UNCERTAIN merchants may join a Smart Match pool. With a specific craving, only those the
// provider's craving search itself returned; with no craving, only when the MEAL pool would otherwise
// be smaller than MIN_CRAVING_POOL_SIZE. NON_MEAL never qualifies. List order is preserved.
function filterByMealEligibility(merchantList, profile) {
  const classified = merchantList.map(function(m) { return { m: m, state: classifyMealEligibility(m) }; });
  const mealCount = classified.filter(function(c) { return c.state === MEAL_ELIGIBILITY.MEAL; }).length;
  const specific = isSpecificCraving(profile && profile.craving);
  return classified.filter(function(c) {
    if (c.state === MEAL_ELIGIBILITY.MEAL) return true;
    if (c.state !== MEAL_ELIGIBILITY.UNCERTAIN) return false;
    return specific ? Boolean(c.m.fromCravingSearch || c.m.fromExpandedSearch) : mealCount < MIN_CRAVING_POOL_SIZE;
  }).map(function(c) { return c.m; });
}

// Two entries are the same real place only when both the normalised name matches AND the
// coordinates are very close - sharing an address (e.g. two stalls in the same food court)
// must never be treated as a duplicate on its own (Step 13).
function isSameMerchant(a, b) {
  if (normaliseMerchantName(a.merchantName) !== normaliseMerchantName(b.merchantName)) return false;
  if (!a.coordinates || !b.coordinates) return false;
  return calculateDistanceMetres(a.coordinates.latitude, a.coordinates.longitude, b.coordinates) < 50;
}

// Keeps the first-seen record's identity (so rejection/campaign history stays stable) and
// fills in any gaps from the duplicate.
function mergeMerchantFacts(primary, secondary) {
  return Object.assign({}, primary, mergeRetrievalContext(primary, secondary), {
    cuisineTags: primary.cuisineTags && primary.cuisineTags.length ? primary.cuisineTags : secondary.cuisineTags,
    dietary: primary.dietary && primary.dietary.length ? primary.dietary : secondary.dietary,
    parentVenueName: primary.parentVenueName || secondary.parentVenueName
  });
}

function dedupeMerchantPool(merchantList) {
  const result = [];
  for (let i = 0; i < merchantList.length; i++) {
    const candidate = merchantList[i];
    const existingIndex = result.findIndex(function(m) { return isSameMerchant(m, candidate); });
    if (existingIndex === -1) { result.push(candidate); continue; }
    result[existingIndex] = mergeMerchantFacts(result[existingIndex], candidate);
  }
  return result;
}

function normaliseMerchantName(name) {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function combineMerchantLists(localMerchants, apiMerchants) {
  const combined = copyObjects(localMerchants);
  for (let i = 0; i < apiMerchants.length; i++) {
    let alreadyAdded = false;
    for (let j = 0; j < combined.length; j++) {
      if (normaliseMerchantName(combined[j].merchantName) ===
          normaliseMerchantName(apiMerchants[i].merchantName)) {
        alreadyAdded = true;
      }
    }
    if (!alreadyAdded) combined.push(apiMerchants[i]);
  }
  return combined;
}

// Minimum useful pool size before we bother with a broader fallback search (Issue 1's
// "if that produces too few useful merchant candidates, perform at most ONE broader fallback").
const MIN_CRAVING_POOL_SIZE = 5;

// No discovery cache: results depend on the visitor's position, so nothing coordinate-keyed is kept.
function clearDiscoveryCache() {}

// One Google Places (New) request. 'nearby': circle of radius `detail`, distance-ranked food types
// (documented: distance from the circle centre, max 20, no paging). 'text': the query in `detail`,
// restricted to the bounding rectangle of options.radius, distance-ranked (Google documents no origin
// for distance ranking of Text Search, so results are re-sorted locally by unrounded distance).
// Every request is counted by the caller against the per-cycle budget.
async function fetchGooglePlaces(mode, origin, detail, options) {
  const radius = mode === 'nearby' ? detail : (options && options.radius) || demoLocation.searchRadiusMetres;
  const center = { latitude: origin.latitude, longitude: origin.longitude };
  const body = mode === 'text' ? {
    textQuery: detail, pageSize: GOOGLE_RESULT_LIMIT, rankPreference: 'DISTANCE',
    locationRestriction: { rectangle: searchDiscovery.boundingRectangle(center, radius) }
  } : {
    includedTypes: GOOGLE_NEARBY_FOOD_TYPES, excludedPrimaryTypes: GOOGLE_NEARBY_EXCLUDED_PRIMARY_TYPES,
    maxResultCount: GOOGLE_RESULT_LIMIT, rankPreference: 'DISTANCE',
    locationRestriction: { circle: { center: center, radius: radius } }
  };
  const timeoutMs = requestBudget.callTimeout(PLACES_REQUEST_TIMEOUT_MS);
  if (timeoutMs < MIN_CALL_MS) {
    requestBudget.markDeadlineHit('google ' + mode + ' search skipped');
    // Never sent, so it does not use up the cycle's request budget.
    return { ok: false, merchants: [], note: 'deadline', notSent: true };
  }
  const controller = new AbortController();
  const timeout = setTimeout(function() { controller.abort(); }, timeoutMs);
  const startedAt = Date.now();
  let callOk = false;
  try {
    const response = await fetch(mode === 'text' ? GOOGLE_TEXT_SEARCH_URL : GOOGLE_NEARBY_SEARCH_URL, {
      method: 'POST',
      signal: requestBudget.withBudgetSignal(controller.signal),
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': process.env.GOOGLE_PLACES_API_KEY,
        'X-Goog-FieldMask': GOOGLE_FIELD_MASK
      },
      body: JSON.stringify(body)
    });
    if (!response.ok) return { ok: false, merchants: [], note: 'HTTP ' + response.status };
    const data = await response.json();
    // Google omits `places` entirely when nothing matches - that is an empty result, not malformed.
    if (!data || typeof data !== 'object' || (data.places !== undefined && !Array.isArray(data.places))) {
      return { ok: false, merchants: [], note: 'malformed response' };
    }
    const places = data.places || [];
    const parsed = parseGooglePlaces(places, origin);
    callOk = true;
    return { ok: true, rawCount: places.length, merchants: parsed.merchants, containersRemoved: parsed.containersRemoved };
  } catch (error) {
    return { ok: false, merchants: [],
      note: controller.signal.aborted || (error && error.name === 'AbortError') ? 'timeout' : error.message };
  } finally {
    clearTimeout(timeout);
    requestBudget.recordProviderCall('google-' + mode, startedAt, callOk);
  }
}

// Dietary retrieval terms: they only steer WHICH places are searched for. Suitability is decided
// solely by evidence-based merchant research - never by a search query, name, cuisine or type.
const DIETARY_SEARCH_TERMS = { halal: 'halal', vegetarian: 'vegetarian', vegan: 'vegan' };

function isActiveRestriction(restriction) {
  return Object.prototype.hasOwnProperty.call(DIETARY_SEARCH_TERMS, restriction);
}

// "<diet> <raw craving>" or "<diet> food"; null without an active restriction, or when the craving
// already asks for that diet in the user's own words (the raw search is then already targeted).
function dietarySearchQuery(restriction, craving) {
  if (!isActiveRestriction(restriction)) return null;
  const term = DIETARY_SEARCH_TERMS[restriction];
  if (!isSpecificCraving(craving)) return term + ' food';
  const words = normaliseCravingQuery(craving).split(' ');
  return words.indexOf(term) !== -1 ? null : term + ' ' + craving.trim();
}

// ---------------------------------------------------------------------------
// "Mood today" discovery (retrieval only). The selected staple becomes ONE food search term for
// Google Text Search, inside the existing per-provider call budget.
// It never proves what a merchant serves and never proves dietary suitability - exactly like the
// dietary retrieval terms above.
// ---------------------------------------------------------------------------
function isActiveMood(mood) {
  return Object.prototype.hasOwnProperty.call(MOOD_SEARCH_TERMS, normaliseMoodCuisine(mood));
}

// True when the user's own craving words already ask for this staple, so a separate mood search
// would just repeat the raw craving search.
function cravingCoversMood(craving, mood) {
  return isActiveMood(mood) && textHasTerm(normaliseMatchText(craving), mood);
}

function moodSearchQuery(mood, craving) {
  return isActiveMood(mood) && !isSpecificCraving(craving) ? normaliseMoodCuisine(mood) : null;
}

// Mood + dietary with no typed craving: compose ONE query ("halal rice") instead of spending a
// second provider call, so the dietary-targeted retrieval and the mood hint share one search.
// Dietary verification is untouched - the query words never prove suitability.
function dietaryMoodSearchQuery(restriction, craving, mood) {
  const dietaryQuery = dietarySearchQuery(restriction, craving);
  const moodQuery = moodSearchQuery(mood, craving);
  if (!dietaryQuery || !moodQuery || isSpecificCraving(craving)) return dietaryQuery;
  return DIETARY_SEARCH_TERMS[restriction] + ' ' + moodQuery;
}

// True when the single dietary query above carries the mood staple too, so its results are flagged
// as mood-targeted as well - still retrieval relevance only.
function dietarySearchIncludesMood(restriction, craving, mood) {
  return Boolean(dietarySearchQuery(restriction, craving)) && !isSpecificCraving(craving) &&
    Boolean(moodSearchQuery(mood, craving));
}

function markSearchResults(merchants, kind, query) {
  merchants.forEach(function(m) {
    if (kind === 'mood' || kind === 'combined') m.fromMoodSearch = true;
    if (kind === 'craving' || kind === 'combined') m.fromCravingSearch = true;
    if (kind === 'expanded') m.fromExpandedSearch = true;
    if (kind === 'nearby') m.fromNearbySearch = true;
    m.searchQueries = (m.searchQueries || []).concat({ kind: kind, query: query });
  });
  return merchants;
}

function mergeRetrievalContext(primary, secondary) {
  const merged = {};
  ['fromMoodSearch', 'fromCravingSearch', 'fromExpandedSearch', 'fromNearbySearch',
    'fromDietarySearch', 'fromGeneralSearch'].forEach(function(flag) {
    merged[flag] = Boolean(primary[flag] || secondary[flag]);
  });
  const seen = new Set();
  merged.searchQueries = (primary.searchQueries || []).concat(secondary.searchQueries || []).filter(function(q) {
    const key = q.kind + ':' + q.query;
    if (seen.has(key)) return false;
    seen.add(key); return true;
  });
  return merged;
}

function mergeByProviderPlaceId(first, second) {
  const result = first.slice();
  second.forEach(function(m) {
    const existing = result.find(function(p) { return p.providerPlaceId === m.providerPlaceId; });
    if (existing) Object.assign(existing, mergeRetrievalContext(existing, m));
    else result.push(m);
  });
  return result;
}

// ---------------------------------------------------------------------------
// Craving search intent (discovery only). One small Groq call turns the user's raw craving into ONE
// compact food query, interpreting craving and optional mood semantically without a dictionary.
// Craving-only expansions preserve the original words; combined queries may rephrase both inputs.
// Ranking always receives the actual inputs. Intent failures use the raw inputs, cached by craving
// and mood
// (no location or user data); failures are never cached.
// ---------------------------------------------------------------------------
const SEARCH_INTENT_SYSTEM_MARKER = 'You turn a free-text food craving into ONE Google Maps search query';
const SEARCH_INTENT_TIMEOUT_MS = envMs('SEARCH_INTENT_TIMEOUT_MS', 1500);
const SEARCH_INTENT_MAX_CHARS = 80;
const SEARCH_INTENT_MAX_WORDS = 10;
const SEARCH_INTENT_PROVIDER = { id: 'groq', label: 'GROQ', keyEnv: 'GROQ_API_KEY',
  url: 'https://api.groq.com/openai/v1/chat/completions',
  model: function() {
    return process.env.GROQ_SEARCH_INTENT_MODEL || process.env.GROQ_RANKING_MODEL || 'openai/gpt-oss-20b';
  },
  extra: { reasoning_effort: 'low', max_tokens: 400 } };
// Added words that would turn a food search into a location, dietary or quality search.
const SEARCH_INTENT_BLOCKED_ADDITIONS = /^(near|nearby|around|in|at|singapore|sg|street|st|road|rd|avenue|ave|lane|drive|mall|plaza|centre|center|junction|mrt|station|halal|vegetarian|vegan|kosher|gluten|muslim|plant|best|top|cheap|cheapest|popular|rated|famous|open|now)$/;

// Interpretations live in the session's search cycle and in the per-session, bounded intentCache below.
function clearSearchIntentCache() { clearIntentCache(); }

function searchIntentWords(text) {
  return String(text).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

// Throws on anything unsafe; the caller then uses the raw craving.
function validateSearchIntent(content, rawCraving, combined) {
  const parsed = JSON.parse(String(content).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, ''));
  if (!parsed || typeof parsed.searchQuery !== 'string') throw new Error('missing searchQuery');
  const query = parsed.searchQuery.replace(/\s+/g, ' ').trim();
  if (!query || query.length > SEARCH_INTENT_MAX_CHARS || /[<>\r\n@#&]/.test(query)) throw new Error('unsafe query text');
  const words = searchIntentWords(query);
  if (words.length > SEARCH_INTENT_MAX_WORDS) throw new Error('query too long');
  const rawWords = searchIntentWords(rawCraving);
  if (!combined && !rawWords.every(function(word) { return words.indexOf(word) !== -1; })) throw new Error('raw craving not preserved');
  // Every ADDED word must be a plain lowercase word (no proper nouns, brands or numbers) and must not
  // add a location, dietary or quality constraint the user did not write.
  const addedTokens = query.split(/[\s,/]+/).filter(function(token) {
    return token && rawWords.indexOf(searchIntentWords(token)[0]) === -1;
  });
  addedTokens.forEach(function(token) {
    if (!/^[\p{Ll}][\p{Ll}\p{M}'-]*$/u.test(token)) throw new Error('added proper noun, number or symbol');
    if (SEARCH_INTENT_BLOCKED_ADDITIONS.test(token.toLowerCase())) throw new Error('added location, dietary or quality term');
  });
  const concepts = Array.isArray(parsed.concepts) ? parsed.concepts.filter(function(c) {
    return typeof c === 'string' && c.trim() && c.length <= 40 && !/[<>\r\n]/.test(c);
  }).map(function(c) { return c.trim(); }).slice(0, 6) : [];
  return { searchQuery: query, concepts: concepts };
}

// ---------------------------------------------------------------------------
// Smart Match interpretation (ONE Groq call per search cycle, only when free text is present).
// Explicit requirements are detected deterministically first: the model may add search detail but can
// never remove, weaken or invent a dietary requirement. On failure the raw text is used only when its
// explicit constraints can be preserved safely; otherwise the visitor gets a recoverable clarification.
// ---------------------------------------------------------------------------
const UNRESOLVED_NEGATION_PATTERN = /\b(?:no|not|non|without|never|except|avoid|don'?t|dont)\b/i;

function clarification(code, message, canContinue) {
  return { code: code, message: message, canContinue: Boolean(canContinue) };
}

// saved Profile restriction + text restriction -> the one that must hold (vegan satisfies vegetarian).
function mergeDietaryRequirements(saved, fromText) {
  if (!fromText || fromText === saved) return { dietary: saved || null, conflict: false };
  if (!saved) return { dietary: fromText, conflict: false };
  if ((saved === 'vegetarian' && fromText === 'vegan') || (saved === 'vegan' && fromText === 'vegetarian')) {
    return { dietary: 'vegan', conflict: false };
  }
  return { dietary: null, conflict: true };
}

// Exclusions as the card shows them ("avoiding sushi").
function exclusionLabel(exclusions) {
  return (exclusions || []).length ? 'avoiding ' + exclusions.map(function(e) { return e.term; }).join(', ') : '';
}

function shortLabel(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= 40) return clean;
  const cut = clean.slice(0, 40);
  return (cut.lastIndexOf(' ') > 20 ? cut.slice(0, cut.lastIndexOf(' ')) : cut) + '…';
}

// ctx: { text (typed words minus exclusion phrases), exclusions (deterministic) }.
function validateIntentResponse(content, raw, mood, rules, merged, ctx) {
  const parsed = JSON.parse(String(content).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, ''));
  if (!parsed || typeof parsed !== 'object') throw new Error('not an object');
  const cuisineTypes = Array.isArray(parsed.cuisineTypes) ? parsed.cuisineTypes.filter(function(type) {
    return typeof type === 'string' && /^[a-z][a-z_]{2,40}$/.test(type);
  }).slice(0, 5) : [];
  const venue = rules.venue !== 'any' ? rules.venue : (parsed.venue === 'stall' || parsed.venue === 'restaurant' ? parsed.venue : 'any');
  const hasQueries = (Array.isArray(parsed.queries) && parsed.queries.length) || (typeof parsed.searchQuery === 'string' && parsed.searchQuery.trim());
  if (parsed.unrestricted === true && !hasQueries && !mood && rules.unrestricted) {
    return Object.assign({}, rules, { cuisineTypes: [], venue: venue, source: 'GROQ' });
  }
  const checked = searchDiscovery.validateStructuredIntent(parsed, { text: ctx.text, rawText: raw, exclusions: ctx.exclusions, moodTerm: mood });
  // The same safety checks as before for every query: no places, brands, numbers or symbols added.
  const queries = checked.queries.map(function(q) { return validateSearchIntent(JSON.stringify({ searchQuery: q }), raw, true).searchQuery; });
  const exclusions = ctx.exclusions.concat(checked.exclusions.map(function(term) { return { term: term, strict: false }; }));
  return { searchQuery: queries[0] || '', queries: queries, label: checked.label || shortLabel(ctx.text || rules.label),
    dishes: checked.dishes, qualities: checked.qualities, exclusions: exclusions, clarify: checked.clarify,
    cuisineTypes: cuisineTypes, dietary: merged.dietary, venue: venue, unrestricted: false, source: 'GROQ' };
}

async function callIntentProvider(raw, mood, detected) {
  const messages = [
    { role: 'system', content: [
      SEARCH_INTENT_SYSTEM_MARKER + ' (or up to 3 for a broad mood) for finding places to eat a meal, and report what the customer explicitly asked for.',
      'queries: 1 to 3 short Google Maps food searches (each at most 6 plain lowercase words). A specific dish is ONE query that keeps the dish (fix spelling if needed). Several dishes ("ramen or pho") get one query each.',
      'For a mood or quality ("light but filling", "something warm") interpret it directly as concrete foods, e.g. "light but filling" -> ["poke bowl","sliced fish soup","grain bowl"]. Each query must satisfy EVERY quality at once; list them in covers. Never split a combination into one query per quality.',
      'qualities: the quality words the customer typed (e.g. ["light","filling"]). dishes: dishes the customer typed. exclusions: foods or qualities the customer said no to; never put them in a query.',
      'Never add locations, merchant names, brands, prices, ratings, health or calorie words, or words like "best". Do NOT put dietary words (halal, vegetarian, vegan) in any query; report them only in "dietary". Never invent a dietary requirement. A negated phrase ("not halal") is NOT a requirement.',
      'label: at most 5 words describing what you understood, e.g. "light but filling meal".',
      'clarify: only when the request has two clearly different meanings, give {"question":"","options":["",""]} (2-3 short options); otherwise null.',
      'cuisineTypes: up to 5 Google Places type identifiers (e.g. ramen_restaurant) only if clearly implied, otherwise []. venue: "stall" for hawker/food court/stall wording, "restaurant" for restaurant/fancy/sit-down wording, otherwise "any".',
      'Use unrestricted=true with no queries only when the customer asks for anything nearby.',
      'Reply with JSON only: {"queries":[{"q":"","covers":[]}],"dishes":[],"qualities":[],"exclusions":[],"label":"","clarify":null,"cuisineTypes":[],"dietary":null,"venue":"any","unrestricted":false}'
    ].join('\n') },
    { role: 'user', content: (mood ? 'Food chip: ' + getMoodCuisineLabel(mood) + '\n' : '') + 'Craving: ' + raw }
  ];
  const timeoutMs = requestBudget.callTimeout(SEARCH_INTENT_TIMEOUT_MS, PLACES_REQUEST_TIMEOUT_MS);
  if (timeoutMs < MIN_CALL_MS) throw new Error('deadline');
  return callResearchProvider(SEARCH_INTENT_PROVIDER, messages, timeoutMs);
}

// Returns { intent } or { clarification }. At most one provider call.
async function interpretSearchIntent(profile, options) {
  const typed = typeof profile.craving === 'string' ? profile.craving.trim() : '';
  // An explicit price limit in the typed words cannot be verified; it is asked about, then left out of the search.
  const priceLimits = searchDiscovery.findPriceLimits(typed);
  const raw = priceLimits.length ? searchDiscovery.stripPriceLimits(typed) : typed;
  const detected = searchDiscovery.detectConstraints(raw);
  // Exclusions hold on every path (model answer, model failure, fictional fallback). Strict wording
  // ("allergic to", "can't eat") is a need Vouch cannot check, so it is asked about like other such needs.
  const excluded = searchDiscovery.detectExclusions(detected.cleanedText);
  excluded.exclusions.filter(function(e) { return e.strict; }).forEach(function(e) {
    if (detected.unhandled.indexOf(e.term) === -1) detected.unhandled.push(e.term);
  });
  let searchText = searchDiscovery.stripExclusions(detected.cleanedText, excluded.spans);
  // "No mushrooms please": with the exclusion taken out nothing food-like is left, so it is any food, minus that.
  if (excluded.exclusions.length && !searchDiscovery.interpretationWords(searchText).length) searchText = '';
  const mood = isActiveMood(profile.moodCuisine) ? normaliseMoodCuisine(profile.moodCuisine) : null;
  const saved = isActiveRestriction(profile.dietaryPreference) ? profile.dietaryPreference : null;
  const merged = mergeDietaryRequirements(saved, detected.dietary);
  if (merged.conflict) {
    return { clarification: clarification('diet-conflict', 'Your Profile says ' + getDietaryPreferenceLabel(saved) +
      ' but your craving asks for ' + getDietaryPreferenceLabel(detected.dietary) + '. Change one of them to continue.', false) };
  }
  if (priceLimits.length && !(options && options.continueAnyway)) {
    return { clarification: clarification('price-limit', 'Vouch cannot verify prices for nearby places, so it cannot check "' +
      priceLimits.join('", "') + '"' + (detected.unhandled.length ? ' or "' + detected.unhandled.join('", "') + '"' : '') +
      '. Edit your craving, or continue and we will search without the price limit.', true) };
  }
  if (detected.unhandled.length && !(options && options.continueAnyway)) {
    return { clarification: clarification('unverifiable-constraint', 'Vouch can only check halal, vegetarian and vegan, and only from what merchants declare. It cannot check "' +
      detected.unhandled.join('", "') + '". Edit your craving, or continue and check with the merchant yourself.', true) };
  }
  const rules = searchDiscovery.buildDeterministicIntent(raw, mood, Object.assign({}, detected, { cleanedText: searchText }));
  rules.dietary = merged.dietary;
  rules.exclusions = excluded.exclusions;
  rules.queries = rules.unrestricted ? [] : [rules.searchQuery];
  rules.label = shortLabel(searchText && !searchDiscovery.UNRESTRICTED_PATTERN.test(searchText) ? searchText :
    mood ? getMoodCuisineLabel(mood).toLowerCase() : 'any food nearby');
  const hasText = Boolean(searchText) && !searchDiscovery.UNRESTRICTED_PATTERN.test(searchText);
  if (!hasText) return { intent: rules };
  try {
    if (!process.env[SEARCH_INTENT_PROVIDER.keyEnv]) throw new Error('no interpretation key');
    const content = await callIntentProvider(raw, mood, detected);
    const intent = validateIntentResponse(content, raw, mood, rules, merged, { text: searchText, exclusions: excluded.exclusions });
    logDiscovery('Smart Match interpretation: GROQ' + (intent.unrestricted ? ' (unrestricted)' : ' (' + intent.queries.length + ' quer' +
      (intent.queries.length === 1 ? 'y' : 'ies') + (intent.clarify ? ', ambiguous' : '') + ')'));
    if (intent.clarify && !(options && options.continueAnyway)) {
      // Two clearly different readings: ask. Continuing uses the model's queries, or the user's own words.
      return { clarification: Object.assign(clarification('ambiguous', intent.clarify.question, true), { options: intent.clarify.options }),
        continueIntent: intent.queries.length ? intent : rules };
    }
    return { intent: intent.queries.length ? intent : rules };
  } catch (error) {
    // The raw words are safe to search only when no negation is left unresolved.
    if (excluded.unparsed.length || UNRESOLVED_NEGATION_PATTERN.test(rules.searchQuery)) {
      logDiscovery('Interpretation unavailable (' + safeErrorLabel(error) + '): negation cannot be preserved safely');
      return { clarification: clarification('interpretation-unavailable', 'We could not interpret that request just now ("' +
        raw + '"), and it contains a "no/not/without". Rephrase it without the negative, or try again.', false) };
    }
    logDiscovery('Interpretation unavailable (' + safeErrorLabel(error) + '): using the raw words');
    return { intent: rules };
  }
}

function searchSignature(profile) {
  return JSON.stringify([normaliseCravingQuery(profile.craving), normaliseMoodCuisine(profile.moodCuisine),
    normaliseDietaryPreference(profile.dietaryPreference), profileDistanceLimit(profile)]);
}

// ---------------------------------------------------------------------------
// Interpretation cache. A validated model answer is reused for an UNCHANGED request, so a fresh "Find my
// match", a retry or a page reload does not pay for the same Groq call again. In process memory only (never in
// the session store, never shared between sessions): the key is the session ID plus every input that affects
// interpretation (craving, food chip, dietary profile, distance limit, the "continue anyway" choice, model and
// prompt version). Bounded to INTENT_CACHE_MAX entries, each living INTENT_CACHE_TTL_MS. Only answers that came
// from a successful model call are kept; failures and rule-only intents (which cost nothing) are not.
// Concurrent requests for the same key share one in-flight call.
// ---------------------------------------------------------------------------
const INTENT_CACHE_MAX = 500;
const INTENT_CACHE_TTL_MS = 15 * 60 * 1000;
const INTENT_PROMPT_VERSION = 'task8-v1';
const intentCache = new Map();
const intentInflight = new Map();

function intentCacheKey(scope, demo, allowUnhandled) {
  return JSON.stringify([String(scope), searchSignature(demo.profile), Boolean(allowUnhandled), SEARCH_INTENT_PROVIDER.model(), INTENT_PROMPT_VERSION]);
}

function readIntentCache(key) {
  const entry = intentCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > INTENT_CACHE_TTL_MS) { intentCache.delete(key); return null; }
  intentCache.delete(key); intentCache.set(key, entry);   // most recently used last
  return JSON.parse(JSON.stringify(entry.interpreted));   // a copy: session state never shares the cached object
}

function writeIntentCache(key, interpreted) {
  const fromModel = (interpreted.intent && interpreted.intent.source === 'GROQ') ||
    (interpreted.clarification && interpreted.clarification.code === 'ambiguous');
  if (!fromModel) return;
  intentCache.set(key, { at: Date.now(), interpreted: JSON.parse(JSON.stringify(interpreted)) });
  while (intentCache.size > INTENT_CACHE_MAX) intentCache.delete(intentCache.keys().next().value);
}

function clearIntentCache() { intentCache.clear(); intentInflight.clear(); }

// The interpretation for this request: from the cache, from a call already in flight, or a new call.
async function interpretWithCache(demo, allowUnhandled, scope) {
  if (!scope) return interpretSearchIntent(demo.profile, { continueAnyway: allowUnhandled });
  const key = intentCacheKey(scope, demo, allowUnhandled);
  const cached = readIntentCache(key);
  if (cached) { requestBudget.traceNote('interpretation reused'); return cached; }
  if (intentInflight.has(key)) return intentInflight.get(key).then(function(r) { return JSON.parse(JSON.stringify(r)); });
  const pending = interpretSearchIntent(demo.profile, { continueAnyway: allowUnhandled }).then(function(interpreted) {
    writeIntentCache(key, interpreted);
    return interpreted;
  }).finally(function() { intentInflight.delete(key); });
  intentInflight.set(key, pending);
  return pending;
}

// Builds this request's search context, reusing the interpretation of an unchanged search (so one
// Groq call per cycle). A new signature starts a new cycle: empty pool, no rungs searched.
async function prepareSearch(demo, options) {
  const signature = searchSignature(demo.profile);
  if (options && options.continueAnyway) demo.allowUnhandledFor = signature;
  const allowUnhandled = demo.allowUnhandledFor === signature;
  const existing = demo.searchState && demo.searchState.signature === signature ? demo.searchState : null;
  let intent = existing && existing.intent;
  if (!intent) {
    // An ambiguity question already cost the cycle's one interpretation call; continuing reuses its answer.
    const pending = demo.pendingIntent && demo.pendingIntent.signature === signature ? demo.pendingIntent.intent : null;
    if (pending && allowUnhandled) {
      intent = pending;
    } else {
      const interpreted = await requestBudget.timed('interpret', function() {
        return interpretWithCache(demo, allowUnhandled, options && options.cacheScope);
      });
      if (interpreted.clarification) {
        demo.pendingIntent = interpreted.continueIntent ? { signature: signature, intent: interpreted.continueIntent } : null;
        return { clarification: interpreted.clarification };
      }
      intent = interpreted.intent;
    }
    demo.pendingIntent = null;
    demo.searchState = { signature: signature, intent: intent, rungsDone: [], requestsUsed: 0, failedRequests: 0,
      familyRadius: {}, excludedCount: 0, lastError: null };
    demo.nearbyMerchants = [];
    demo.nearbySource = null;
  }
  const effectiveProfile = Object.assign({}, demo.profile, { dietaryPreference: intent.dietary || 'none' });
  return { state: demo.searchState, intent: intent, profile: effectiveProfile, limit: profileDistanceLimit(demo.profile) };
}

// ---------------------------------------------------------------------------
// Live discovery ladder: 1,000 m -> 3,000 m -> 10,000 m (capped by the user's explicit limit), stopping
// as soon as enough candidates qualify, with at most MAX_DISCOVERY_REQUESTS Google requests per cycle.
// A short page is never treated as proof that nothing else exists.
// ---------------------------------------------------------------------------
function markIntentResults(merchants, intent, profile, useNearby, rung, query) {
  const specific = isSpecificCraving(profile.craving);
  const mood = isActiveMood(profile.moodCuisine);
  const kind = useNearby ? 'nearby' : specific && mood ? 'combined' : specific ? 'craving' : mood ? 'mood' : 'craving';
  markSearchResults(merchants, kind, useNearby ? 'Nearby food (' + rung + ' m)' : query || intent.searchQuery);
  merchants.forEach(function(m) {
    m.relevanceEvidence = searchDiscovery.relevanceEvidence(m, intent);
    m.venueEvidence = searchDiscovery.venueEvidence(m);
  });
  return merchants;
}

function liveQualifyingCount(demo, search, origin) {
  const excluded = (demo.rejectedMerchantIds || []).concat(demo.shownMerchantIds || []);
  // Live places carry no price and are never filtered by budget, so the count is just the eligible places.
  const profile = search.profile;
  return getEligibleMerchants(profile, hydratePool(demo.nearbyMerchants, origin), excluded, demo).length;
}

// Dietary eligibility for live results: a Google place passes an active restriction only when a merchant
// declared it for THAT SAME Place ID (the declaration lives on the campaign keyed by 'google-<placeId>').
// Curated fictional merchants never enter a live pool, so they can neither outrank nor accompany it.

// The searches of one cycle: one Nearby family for "anything nearby", otherwise one Text Search family per
// interpreted query (1-3).
function searchFamilies(intent) {
  if (intent.unrestricted) return [{ key: 'nearby', mode: 'nearby', query: null }];
  const queries = Array.isArray(intent.queries) && intent.queries.length ? intent.queries : [intent.searchQuery];
  return queries.slice(0, searchDiscovery.MAX_QUERY_FAMILIES).map(function(q) { return { key: 'q:' + q, mode: 'text', query: q }; });
}

function discoverySchedule(search) {
  return searchDiscovery.planSchedule(search.limit, searchFamilies(search.intent).length);
}

// Adds new places to the pool. A place that obviously contradicts an exclusion (by name or specific type)
// or a sit-down request (inside a food court) is left out; Place IDs already pooled only gain evidence.
function poolDiscovered(demo, search, merchants, extra) {
  const state = search.state;
  const byPlace = new Map(demo.nearbyMerchants.map(function(m) { return [m.providerPlaceId, m]; }));
  let added = 0;
  merchants.forEach(function(m) {
    if (search.intent.venue === 'restaurant' && searchDiscovery.containedInFoodCourt(m)) return;
    if (searchDiscovery.exclusionConflict(m, search.intent.exclusions)) {
      if (!byPlace.has(m.providerPlaceId)) { state.excludedIds = (state.excludedIds || []).concat([m.providerPlaceId]).slice(-60); }
      return;
    }
    const existing = byPlace.get(m.providerPlaceId);
    if (existing) {
      if (extra) Object.assign(existing, extra);
      if (existing.relevanceEvidence === 'search-only' && m.relevanceEvidence !== 'search-only') existing.relevanceEvidence = m.relevanceEvidence;
      return;
    }
    const stored = Object.assign(stripOriginFields(m), extra || {});
    registerDemoMerchant(stored);
    demo.nearbyMerchants.push(stored);
    byPlace.set(stored.providerPlaceId, stored);
    added += 1;
  });
  state.excludedCount = new Set(state.excludedIds || []).size;
  return added;
}

// One round = every query family that has not yet searched this far, in parallel, at the same radius, so the
// nearest result is chosen across all families. Requests that were sent count against the cycle's budget
// whether they succeed or fail; a call skipped for the deadline was never sent and does not. The budget lives
// in the search state, so continuation ("Next closest") can never renew it.
async function advanceDiscovery(demo, search, origin, needed, limits) {
  const state = search.state;
  state.familyRadius = state.familyRadius || {};
  state.failedRequests = state.failedRequests || 0;
  demo.nearbySource = 'google';
  const families = searchFamilies(search.intent);
  const schedule = discoverySchedule(search);
  let requests = 0;
  let rounds = 0;
  for (let i = 0; i < schedule.length; i++) {
    const rung = schedule[i];
    if (state.rungsDone.indexOf(rung) !== -1) continue;
    const due = families.filter(function(f) { return !(state.familyRadius[f.key] >= rung); });
    // A family that failed here is not retried at the same radius when a wider round follows: it joins that round.
    const laterRound = i < schedule.length - 1;
    if (!due.length || (laterRound && due.length < families.length)) { state.rungsDone.push(rung); continue; }
    const remaining = searchDiscovery.MAX_DISCOVERY_REQUESTS - state.requestsUsed;
    if (remaining <= 0) break;
    if (liveQualifyingCount(demo, search, origin) >= needed) break;
    if (limits && limits.maxRounds && rounds >= limits.maxRounds) break;
    const batch = due.slice(0, remaining);
    state.requestsUsed += batch.length;   // reserved before sending, so nothing can overshoot the cap
    rounds += 1;
    const roundStarted = Date.now();
    const results = await Promise.all(batch.map(function(f) {
      return fetchGooglePlaces(f.mode, origin, f.mode === 'nearby' ? rung : f.query, { radius: rung });
    }));
    requestBudget.recordTiming('google round ' + rung + 'm x' + batch.length, Date.now() - roundStarted);
    let succeeded = 0;
    let failure = null;
    let returned = 0;
    results.forEach(function(result, index) {
      const family = batch[index];
      if (result.notSent) { state.requestsUsed -= 1; failure = failure || result.note; return; }
      requests += 1;
      if (!result.ok) { state.failedRequests += 1; failure = failure || result.note; return; }
      succeeded += 1;
      returned += result.rawCount;
      state.familyRadius[family.key] = rung;
      markIntentResults(result.merchants, search.intent, search.profile, family.mode === 'nearby', rung, family.query);
      poolDiscovered(demo, search, result.merchants);
    });
    logDiscovery('GOOGLE DISCOVERY round ' + rung + ' m: ' + batch.length + ' ' + (batch[0].mode === 'nearby' ? 'nearby' : 'text') +
      ' request(s), ' + succeeded + ' ok, ' + returned + ' returned, pool ' + demo.nearbyMerchants.length +
      ', requests used ' + state.requestsUsed + '/' + searchDiscovery.MAX_DISCOVERY_REQUESTS +
      (state.excludedCount ? ', ' + state.excludedCount + ' left out by exclusion' : ''));
    if (!succeeded) {
      state.lastError = failure;
      logDiscovery('Google discovery failed at ' + rung + ' m: ' + failure);
      return { ok: false, note: failure, requests: requests };
    }
    state.lastError = null;
    if (families.every(function(f) { return state.familyRadius[f.key] >= rung; })) state.rungsDone.push(rung);
  }
  state.rungsDone.sort(function(a, b) { return a - b; });
  return { ok: true, requests: requests };
}

// "Doesn't match my request" on a specific search: ONE bounded refinement per search cycle. Groq may only make the
// existing query more specific (every original word kept, at most a few plain lowercase words added; no places,
// brands, prices, dietary or quality words - validateSearchIntent). It then costs one extra Google text request, on
// top of the ladder's own limit. Any failure (no key, timeout, invalid output, Google error) is non-fatal: selection
// simply falls back to tightening with the facts already in the pool, and it is never retried this cycle.
const REFINEMENT_MAX_ADDED_WORDS = 3;
async function refineAfterRejection(demo, search, origin, feedback) {
  const state = search.state;
  state.refinement = state.refinement || { attempts: 0, query: null, failed: false };
  if (state.refinement.attempts >= 1) return;
  state.refinement.attempts += 1;
  try {
    if (!process.env[SEARCH_INTENT_PROVIDER.keyEnv]) throw new Error('no refinement key');
    const timeoutMs = requestBudget.callTimeout(SEARCH_INTENT_TIMEOUT_MS, PLACES_REQUEST_TIMEOUT_MS);
    if (timeoutMs < MIN_CALL_MS) throw new Error('deadline');
    const current = search.intent.searchQuery;
    const mood = isActiveMood(demo.profile.moodCuisine) ? getMoodCuisineLabel(demo.profile.moodCuisine) : 'none';
    const content = await callResearchProvider(SEARCH_INTENT_PROVIDER, [
      { role: 'system', content: [
        'You tighten ONE Google Maps text-search query after the customer said a suggested place does not match their request.',
        'Keep EVERY word of the current query. You may add at most ' + REFINEMENT_MAX_ADDED_WORDS + ' plain lowercase words that make the same dish or cuisine more specific.',
        'Never add locations, merchant names, brands, prices, ratings, dietary words or a different food. Do not invent a menu. If it cannot be tightened, return the query unchanged.',
        'Reply with JSON only: {"searchQuery":""}'
      ].join('\n') },
      { role: 'user', content: 'Current query: ' + current + '\nFood chip: ' + mood +
        '\nRejected place type: ' + (feedback.specificType || 'unknown') + '\nRelevance evidence for it: ' + (feedback.relevanceEvidence || 'unknown') }
    ], timeoutMs);
    const refined = validateSearchIntent(content, current, false).searchQuery;
    const added = searchIntentWords(refined).filter(function(w) { return searchIntentWords(current).indexOf(w) === -1; });
    if (refined === current || !added.length || added.length > REFINEMENT_MAX_ADDED_WORDS) throw new Error('not a valid tightening');
    if (added.some(function(w) { return (search.intent.exclusions || []).some(function(e) { return searchDiscovery.sameWord(e.term, w); }); })) {
      throw new Error('tightening adds an excluded word');
    }
    // The one refinement request has its own allowance, separate from the discovery budget, and is spent once.
    state.refinementRequests = state.refinementRequests || 0;
    if (state.refinementRequests >= searchDiscovery.REFINEMENT_REQUESTS) throw new Error('refinement budget used');
    const rung = Math.max.apply(null, Object.keys(state.familyRadius || {}).map(function(k) { return state.familyRadius[k]; })
      .concat(state.rungsDone).concat([discoverySchedule(search)[0]]));
    state.refinementRequests += 1;
    const result = await fetchGooglePlaces('text', origin, refined, { radius: rung });
    if (result.notSent) state.refinementRequests -= 1;
    if (!result.ok) throw new Error('google ' + result.note);
    markIntentResults(result.merchants, Object.assign({}, search.intent, { searchQuery: refined, queries: [refined] }), search.profile, false, rung, refined);
    poolDiscovered(demo, search, result.merchants, { refinedMatch: true });
    state.refinement.query = refined;
    logDiscovery('Refinement applied: ' + added.length + ' word(s) added, ' + result.rawCount + ' returned, pool ' + demo.nearbyMerchants.length);
  } catch (error) {
    state.refinement.failed = true;
    logDiscovery('Refinement unavailable (' + safeErrorLabel(error) + '): tightening with the facts already in the pool');
  }
}

function canExtendDiscovery(demo, search) {
  if (!search) return false;
  const state = search.state;
  return state.requestsUsed < searchDiscovery.MAX_DISCOVERY_REQUESTS &&
    discoverySchedule(search).some(function(rung) { return state.rungsDone.indexOf(rung) === -1; });
}

// Programmatic one-shot discovery (kept for callers and tests that want a merchant list): no origin,
// or no Google key, returns the curated demo merchants.
async function getNearbyMerchants(location, sessionLabel, craving, maxDistanceMinutes, dietaryPreference, moodCuisine) {
  if (arguments.length === 0 || !process.env.GOOGLE_PLACES_API_KEY) {
    return { merchants: copyObjects(fallbackMerchants), source: 'local-fallback', demoFallback: true };
  }
  const origin = location && validCoordinates(location.latitude, location.longitude) ? location : demoLocation;
  const temp = { profile: { dietaryPreference: normaliseDietaryPreference(dietaryPreference), moodCuisine: normaliseMoodCuisine(moodCuisine),
      craving: sanitizeCraving(craving), budget: 10, budgetActive: false, includeUnknownPrice: false,
      maxDistanceMetres: Number.isFinite(maxDistanceMinutes) && maxDistanceMinutes > 0 ? maxDistanceMinutes * WALKING_METRES_PER_MINUTE : null },
    searchState: null, nearbyMerchants: [], rejectedMerchantIds: [], shownMerchantIds: [] };
  const search = await prepareSearch(temp, {});
  if (search.clarification) return { merchants: copyObjects(fallbackMerchants), source: 'local-fallback', demoFallback: true };
  const outcome = await advanceDiscovery(temp, search, origin, searchDiscovery.MIN_QUALIFYING_CANDIDATES);
  if (!outcome.ok || temp.nearbyMerchants.length === 0) {
    return { merchants: copyObjects(fallbackMerchants), source: 'local-fallback', demoFallback: true };
  }
  return { merchants: hydratePool(temp.nearbyMerchants, origin), source: 'google', demoFallback: false };
}

function resetMatchContinuation(demo) {
  demo.matchContinuation = null;
}

// Error name or HTTP-style code only: never a message that could echo a request or response body.
function safeErrorLabel(error) {
  const text = String(error && error.message || '');
  const status = /\b([45]\d\d)\b/.exec(text);
  return (error && error.name || 'Error') + (status ? ' ' + status[1] : '');
}

function logDiscovery(message) {
  if (process.env.NODE_ENV !== 'production') console.info(message);
}

function findCampaign(demo, merchantId) {
  for (let i = 0; i < merchantCampaignStore.length; i++) {
    const campaign = merchantCampaignStore[i];
    if (campaign.merchantId === merchantId) {
      if (campaign.day !== singaporeDay()) {
        campaign.day = singaporeDay();
        campaign.redemptionsToday = 0;
        campaign.rewardBudgetSpentToday = 0;
      }
      return campaign;
    }
  }
  return null;
}

function findCampaignForMerchant(merchant, demo) {
  if (!merchant) return null;
  const campaign = findCampaign(demo, merchant.id);
  if (!campaign || !getCampaignAvailability(campaign, false).available) return null;
  return campaign;
}

function bumpCampaignMetric(demo, merchantId, key) {
  const campaign = findCampaign(demo, merchantId);
  if (campaign) campaign.metrics[key] += 1;
  return Boolean(campaign);
}

// Explicit recovery of a merchant's campaign after the in-memory campaign store was lost (restart).
// It never runs inside findCampaign, so a plain lookup cannot change state. Only trusted data may seed
// it: the shipped catalogue or this session's own discovered pool. The offer TERMS come from the same
// deterministic reward configuration as at first enrolment. The daily counters are unknowable after a
// restart, so they are NOT recreated at zero: the recovered campaign starts with today's reward slots
// and budget treated as used up (fail closed). Payment still works; no reward is promised until
// tomorrow's counters reset.
// trustedMerchant: a merchant record this server wrote itself (a shared Vouch link's snapshot).
function recoverCampaignFailClosed(demo, merchantId, trustedMerchant) {
  const existing = findCampaign(demo, merchantId);
  if (existing) return existing;
  const merchant = findMerchantById(fallbackMerchants, merchantId) ||
    findMerchantById(demo.nearbyMerchants || [], merchantId) ||
    (trustedMerchant && trustedMerchant.id === merchantId ? trustedMerchant : null);
  if (!merchant) return null;
  if (isLiveMerchant(merchant)) {
    discoveredMerchants.set(merchant.id, stripOriginFields(merchant));
    if (!discoveredRewardConfigs.has(merchant.id)) discoveredRewardConfigs.set(merchant.id, getCategoryRewardConfig(merchant));
  }
  const campaign = createDemoCampaign(merchant.id, isLiveMerchant(merchant) ? 'DEMO_SIMULATED' : 'LOCAL_DEMO');
  campaign.redemptionsToday = campaign.maxRewardedPaymentsPerDay;
  campaign.rewardBudgetSpentToday = campaign.maxRewardBudgetPerDay;
  campaign.recoveredAfterRestart = true;
  merchantCampaignStore.push(campaign);
  logDiscovery('Campaign recovered fail-closed for ' + merchant.id);
  return campaign;
}

function parsePaymentAmount(value) {
  if (typeof value !== 'string' || !/^\d+(\.\d{1,2})?$/.test(value.trim())) return null;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000) return null;
  return money(amount);
}

function wasMerchantRejected(merchantId, rejectedMerchantIds) {
  for (let i = 0; i < rejectedMerchantIds.length; i++) {
    if (rejectedMerchantIds[i] === merchantId) return true;
  }
  return false;
}

function getLastFeedback(feedbackItems) {
  if (feedbackItems.length === 0) return null;
  return feedbackItems[feedbackItems.length - 1];
}

const AI_RELEVANCE_LEVELS = ['high', 'medium', 'low'];
const LOW_RELEVANCE_REASON = 'This is the closest available fit from the nearby options.';

// Conservative guard on the AI's free-text reason - not an NLP validator. A reason that asserts
// dietary, price, menu or rating facts the merchant record does not carry is discarded, so the
// card falls back to its deterministic "Why this match" copy instead of an invented claim.
// Dietary claim word -> the existing preference value that must be a verified MATCH to say it.
const dietaryClaimTerms = [['halal', 'halal'], ['muslim friendly', 'halal'], ['vegetarian', 'vegetarian'],
  ['veggie', 'vegetarian'], ['meat free', 'vegetarian'], ['meatless', 'vegetarian'], ['vegan', 'vegan'],
  ['plant based', 'vegan'], ['kosher', null], ['gluten free', null]];

// Travel-time wording ("10-minute walk", "5 mins away", "a few minutes' walk"). Places merchants only
// carry straight-line metres, so any duration is unsupported; a curated demo merchant supplies its own
// minutes estimate, so only that exact figure may be quoted. The user's maxWalkingMinutes is a limit,
// never a travel time.
const TRAVEL_TIME_PATTERN = /(?:\b[\w']+[\s\-\u2010-\u2015]+)?\b(?:minutes?|mins?)\b/gi;
const SMALL_NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];

function aiReasonClaimsUnsupportedTravelTime(reason, merchant) {
  const mentions = reason.match(TRAVEL_TIME_PATTERN);
  if (!mentions) return false;
  if (Number.isFinite(merchant.distanceMetres)) return true;
  return mentions.some(function(mention) {
    const token = mention.toLowerCase().split(/[\s\-\u2010-\u2015]+/)[0];
    const value = /^\d+$/.test(token) ? Number(token) : SMALL_NUMBER_WORDS.indexOf(token);
    return value !== merchant.distanceMinutes;
  });
}

function aiReasonClaimsUnsupportedFacts(reason, merchant, profile) {
  if (aiReasonClaimsUnsupportedTravelTime(reason, merchant)) return true;
  const text = normaliseMatchText(reason);
  if (dietaryClaimTerms.some(function(entry) {
    return textHasTerm(text, entry[0]) &&
      (!entry[1] || getDietaryMatchState(merchant, entry[1]) !== MATCH_STATE.MATCH);
  })) return true;
  if ((textHasTerm(text, 'dietary') || textHasTerm(text, 'diet')) &&
      (!profile || profile.dietaryPreference === 'none' || isDietaryUnverified(merchant, profile))) return true;
  if (merchant.price === null &&
      /\$\s?\d|\b(cheap|cheapest|affordable|inexpensive|budget|pric(e|ed|es|ey)|value for money)\b/i.test(reason)) return true;
  if (!merchant.itemName &&
      /\b(menu|serves?|serving|offers?|signature|famous for|known for|speciali[sz]es in|dish(es)?)\b/i.test(reason)) return true;
  return /\b(rated|ratings?|reviews?|popular|best[- ]?sell(er|ers|ing)|must[- ]try|award(s|-winning)?|famous|favou?rites?|well[- ]known)\b/i.test(reason);
}

// Server-side acceptance of an AI ranking that already passed the eligible-ID check: a "low"
// relevance pick keeps honest fixed wording; an unsupported factual claim drops the AI reason.
// An unverified dietary pick keeps an explicit note so it is never read as verified.
function safeAIReason(ranking, merchant, profile) {
  let reason = ranking.relevance === 'low' ? LOW_RELEVANCE_REASON :
    aiReasonClaimsUnsupportedFacts(ranking.reason, merchant, profile) ? null : ranking.reason;
  if (reason && isDietaryUnverified(merchant, profile)) reason += ' ' + DIETARY_UNVERIFIED_NOTE;
  return reason;
}

// ---------------------------------------------------------------------------
// Dietary capabilities (merchant-declared)
//
// Dietary suitability comes from ONE place: what a registered NETS Vouch merchant has declared in
// its own settings (campaign.dietaryCapabilities). There is no web research, no AI dietary analysis,
// no certification evidence and no external lookup - those were removed deliberately.
//
// An EXTERNAL Places merchant can never be a dietary match: nobody has declared anything about it,
// and a merchant name, cuisine, Google category or search query is never a declaration.
// ---------------------------------------------------------------------------
const DIETARY_CAPABILITY_KEYS = ['halal', 'vegetarian', 'vegan'];
// Timeout cap for the remaining AI calls (craving search intent and final ranking size their own).
const AI_CALL_TIMEOUT_MS = envMs('AI_CALL_TIMEOUT_MS', 30000);

// Normalises whatever is stored on the merchant's settings record into the three flags. Also accepts
// the single-value `dietaryDeclaration` written by the previous build, so an existing declaration is
// migrated in place rather than silently dropped (one source of truth, read through here).
function normaliseDietaryCapabilities(record) {
  const stored = record && record.dietaryCapabilities;
  if (stored && typeof stored === 'object') {
    const capabilities = {};
    DIETARY_CAPABILITY_KEYS.forEach(function(key) { capabilities[key] = stored[key] === true; });
    return capabilities;
  }
  const legacy = record && record.dietaryDeclaration;
  const capabilities = { halal: false, vegetarian: false, vegan: false };
  if (DIETARY_CAPABILITY_KEYS.indexOf(legacy) !== -1) capabilities[legacy] = true;
  return capabilities;
}

// The capabilities a merchant has declared in its own settings. In this prototype an externally
// discovered Google/Foursquare merchant is a manageable merchant account too, so it can declare for
// itself exactly like a registered one. Nothing is ever inferred: a merchant that has saved nothing
// comes back all-false, whatever it is called or however it was found.
function merchantDietaryCapabilities(merchant) {
  if (!merchant) return { halal: false, vegetarian: false, vegan: false };
  return normaliseDietaryCapabilities(findCampaign(null, merchant.id));
}

// Customer matching rules:
//   halal      -> halal declared
//   vegetarian -> vegetarian OR vegan declared (a vegan kitchen satisfies a vegetarian diner)
//   vegan      -> vegan declared
function capabilitiesSatisfy(capabilities, dietaryPreference) {
  if (dietaryPreference === 'halal') return capabilities.halal === true;
  if (dietaryPreference === 'vegetarian') return capabilities.vegetarian === true || capabilities.vegan === true;
  if (dietaryPreference === 'vegan') return capabilities.vegan === true;
  return false;
}

function merchantDeclaresDiet(merchant, dietaryPreference) {
  if (!isActiveRestriction(dietaryPreference)) return false;
  return capabilitiesSatisfy(merchantDietaryCapabilities(merchant), dietaryPreference);
}

// The dietary gate, applied to the deterministically-constrained candidates BEFORE ranking: with an
// active restriction only merchants that declared the matching capability survive. No provider call
// of any kind is made here.
function applyDietaryPolicy(candidates, restriction) {
  if (!isActiveRestriction(restriction)) return { candidates: candidates, noDeclaredMatch: false };
  const declared = candidates.filter(function(merchant) { return merchantDeclaresDiet(merchant, restriction); });
  logDiscovery(getDietaryPreferenceLabel(restriction) + ' declared by ' + declared.length + ' of ' +
    candidates.length + ' eligible merchant(s) (merchant declarations only - no research)');
  return { candidates: declared, noDeclaredMatch: declared.length === 0 };
}

// One OpenAI-compatible chat completions call returning the raw JSON text; throws on any failure.
// Shared by the craving search-intent call and the final Smart Match ranking - the only two AI uses
// left. Nothing here decides dietary suitability: that comes solely from merchant declarations.
async function callResearchProvider(provider, messages, timeoutMs) {
  const controller = new AbortController();
  const timeout = setTimeout(function() { controller.abort(); }, timeoutMs || AI_CALL_TIMEOUT_MS);
  const startedAt = Date.now();
  let callOk = false;
  try {
    const response = await fetch(provider.url, {
      method: 'POST',
      // Also cancelled when the Smart Match request deadline passes.
      signal: requestBudget.withBudgetSignal(controller.signal),
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + process.env[provider.keyEnv] },
      body: JSON.stringify(Object.assign({ model: provider.model(), messages: messages,
        response_format: { type: 'json_object' } }, provider.extra))
    });
    if (!response.ok) {
      const failure = await response.json().catch(function() { return null; });
      const detail = failure && failure.error && typeof failure.error.message === 'string' ? failure.error.message.slice(0, 500) : '';
      throw new Error('HTTP ' + response.status + (detail ? ': ' + detail : ''));
    }
    const data = await response.json();
    const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (typeof content !== 'string' || !content.trim()) throw new Error('empty response');
    callOk = true;
    return content;
  } catch (error) {
    throw new Error(controller.signal.aborted || (error && error.name === 'AbortError') ? 'timeout' : error.message);
  } finally {
    clearTimeout(timeout);
    requestBudget.recordProviderCall(provider.id, startedAt, callOk);
  }
}



function rankingFacts(m) {
  return { id: m.id, name: m.merchantName, categories: merchantCategoryNames(m),
    cuisine: merchantCuisineTags(m), dish: m.itemName || null,
    price: Number.isFinite(m.price) ? '$' + m.price.toFixed(2) : 'unknown',
    distance: m.distanceLabel || null, distanceMetres: merchantDistanceMetres(m),
    fromMoodSearch: Boolean(m.fromMoodSearch), fromCravingSearch: Boolean(m.fromCravingSearch),
    fromExpandedSearch: Boolean(m.fromExpandedSearch), fromNearbySearch: Boolean(m.fromNearbySearch || m.fromGeneralSearch),
    mealEligibility: classifyMealEligibility(m) };
}

function buildRankingMessages(profile, eligible, feedbackItems, demo) {
  return [{ role: 'system', content: [
    'You are Smart Match. Select the strongest plausible food match from the eligible IDs. Interpret the actual craving and Mood today semantically. Anything means no mood requirement.',
    'EVIDENCE: supplied merchant name, provider categories, cuisine tags or known dish can support high or medium fit. Direct targeted mood/craving search membership can support a cautious MEDIUM fit, even with generic categories, when facts do not clearly conflict.',
    'Targeted retrieval alone cannot support HIGH fit, prove a specific menu item, or establish dietary suitability. Expanded-search membership is supporting context for the expanded food query. Broad Nearby membership provides NO food-fit evidence.',
    'An obvious semantic conflict is LOW, even if retrieved by a targeted search. For example a Mala merchant from broad Nearby with no bread-related facts is low for Bread. This illustrates reasoning, not a food mapping.',
    'Do not return null merely because categories are generic. When direct targeted candidates exist, choose the strongest plausible one unless ALL are clearly semantically conflicting. Null is permitted when no targeted candidate exists and no supplied facts support a food match, or all targeted candidates clearly conflict.',
    'With both inputs prefer fitting BOTH. If none fits both, choose the strongest fitting EITHER input and clearly state which input could not be confirmed. Never require both to be proven. With only one active input, it must have high or medium fit.',
    'Fit fields: high = clear supplied food facts; medium = plausible supplied facts or cautious targeted retrieval; low = semantic conflict or no food-fit support; not_applicable = absent input. overallFit is high, medium or low. With neither input choose a suitable nearby food business, with overallFit high or medium.',
    'Relevance outranks distance; distance breaks ties among similarly relevant candidates. Never prefer a nearer unrelated broad Nearby result. Prefer confirmed MEAL eligibility to UNCERTAIN with comparable relevance.',
    'Use the last rejection only within similarly relevant food matches: Too far requires strictly closer; Costs too much prefers a cheaper KNOWN price (unknown is not cheaper); Had something similar recently prefers meaningfully different supplied cuisine facts ONLY when no craving or mood is set (otherwise keep the same food and pick another merchant); Not craving this means a different merchant with the SAME active food inputs and not the same narrow cuisine; Does not match my request means tighten relevance to the actual craving and mood; Prefer another place means simply another eligible merchant with no extra preference. Never infer what the customer ate.',
    'Every candidate already passed distance, budget and merchant-declared dietary constraints. Never judge dietary suitability yourself.',
    'REASON: one short factual sentence, max 160 characters. Cite supplied categories/name/cuisine/dish or the targeted search and uncertainty. Never invent menu items, ratings, prices or travel times. Unknown price remains unknown; the walking limit is not a travel time. Do not claim that food is sold unless the supplied known dish states it. For category/name evidence say it suggests a fit; for retrieval evidence say it was found in the targeted search with limited details. Do not say offers or serves without a known dish.',
    'Reason templates: Its supplied name/category suggests a fit for your food preference. Or: Found in the targeted food search; merchant details are limited. These are wording templates, not food mappings.',
    'Return ONLY one JSON object with merchantId (eligible ID or null), cravingFit, moodFit, overallFit, reason. Do not classify every candidate or return evidence arrays.'
  ].join('\n') }, { role: 'user', content:
    'User profile:\n- Specific craving: ' + (profile.craving || 'none') +
    '\n- Food mood today: ' + getMoodCuisineLabel(profile.moodCuisine) +
    (!isSpecificCraving(profile.craving) ? '\n- cravingFit MUST be not_applicable: no craving was supplied.' : '') +
    (!isActiveMood(profile.moodCuisine) ? '\n- moodFit MUST be not_applicable: Anything means no mood requirement.' : '') +
    (eligible.every(isLiveMerchant) ? '' : '\n- Budget: $' + profile.budget) + '\nDiscovery queries: ' + JSON.stringify(mergeRetrievalContext({}, { searchQueries: eligible.flatMap(function(m) { return m.searchQueries || []; }) }).searchQueries) + '\n' +
    (demo && demo.transactions ? 'Recent completed-payment outcomes: ' + JSON.stringify(demo.transactions.filter(function(t) { return t.ownerUserId === demo.user.id && t.status === 'Successful'; }).slice(0, 3).map(function(t) { return { merchant: t.merchantName, outcome: t.source === 'SMART_MATCH' ? 'recommended, accepted, payment completed' : 'payment completed' }; })) + '\n' : '') +
    'Last rejection: ' + JSON.stringify(getLastFeedback(feedbackItems)) + '\n' +
    'Eligible merchants:\n' + JSON.stringify(eligible.map(rankingFacts)) + '\n\n' +
    'Output: {"merchantId":"<eligible ID or JSON null>","cravingFit":"high|medium|low|not_applicable","moodFit":"high|medium|low|not_applicable","overallFit":"high|medium|low","reason":"<short factual explanation>"}'  }];
}

// Final Smart Match ranking provider: Groq, over its OpenAI-compatible chat completions endpoint
// (see callResearchProvider). With no key, or on an HTTP failure, 429, timeout or output that fails
// validation, Smart Match uses the deterministic rules - never a retry. Models are overridable
// without a code change.
const RANKING_PROVIDERS = [
  { id: 'groq', label: 'GROQ', keyEnv: 'GROQ_API_KEY', url: 'https://api.groq.com/openai/v1/chat/completions',
    model: function() { return process.env.GROQ_RANKING_MODEL || 'openai/gpt-oss-20b'; },
    extra: { reasoning_effort: 'low', max_tokens: 600 } }
];

function availableRankingProviders() {
  return RANKING_PROVIDERS.filter(function(provider) { return Boolean(process.env[provider.keyEnv]); });
}

// Validate one selection, not an exhaustive classification of the candidate pool.
function validateRankingResponse(content, candidates, profile) {
  const parsed = JSON.parse(String(content).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, ''));
  const fields = ['merchantId', 'cravingFit', 'moodFit', 'overallFit', 'reason'];
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
      Object.keys(parsed).some(function(k) { return !fields.includes(k); }) ||
      fields.some(function(k) { return !(k in parsed); }) ||
      typeof parsed.reason !== 'string' || !parsed.reason.trim() || parsed.reason.length > 160 || /[<>\r\n]/.test(parsed.reason)) {
    throw new Error('malformed ranking');
  }
  const craving = isSpecificCraving(profile.craving);
  const mood = isActiveMood(profile.moodCuisine);
  for (const input of ['craving', 'mood']) {
    const active = input === 'craving' ? craving : mood;
    if (!(active ? AI_RELEVANCE_LEVELS : ['not_applicable']).includes(parsed[input + 'Fit'])) throw new Error('invalid ' + input + 'Fit');
  }
  if (!AI_RELEVANCE_LEVELS.includes(parsed.overallFit)) throw new Error('invalid overallFit');
  if (parsed.merchantId === null) {
    if ((craving && parsed.cravingFit !== 'low') || (mood && parsed.moodFit !== 'low') || parsed.overallFit !== 'low') throw new Error('inconsistent no-match fits');
    return parsed;
  }
  const merchant = findMerchantById(candidates, parsed.merchantId);
  if (typeof parsed.merchantId !== 'string' || !merchant) throw new Error('merchantId outside the candidate list');
  if (!merchantMatchesProfile(merchant, profile) || merchant.available === false ||
      (isActiveRestriction(profile.dietaryPreference) && !merchantDeclaresDiet(merchant, profile.dietaryPreference))) throw new Error('selected merchant violates constraints');
  if (parsed.overallFit === 'low' || ((craving || mood) &&
      !(craving && ['high', 'medium'].includes(parsed.cravingFit)) &&
      !(mood && ['high', 'medium'].includes(parsed.moodFit)))) throw new Error('selected merchant has no applicable fit');
  const prices = parsed.reason.match(/\$\s?\d+(?:\.\d{1,2})?/g) || [];
  const unsupportedReason = aiReasonClaimsUnsupportedFacts(parsed.reason, merchant, profile) ||
    prices.some(function(price) { return !Number.isFinite(merchant.price) || Number(price.replace(/[$\s]/g, '')) !== merchant.price; });
  if (unsupportedReason) {
    // Keep the factual-claim guard: discard the AI sentence, never render its unsupported claims.
    // An eligible direct search result can still support medium confidence using trusted retrieval
    // facts. Non-targeted unsupported responses remain invalid; an explicit AI null is untouched.
    const cravingSupported = craving && merchant.fromCravingSearch && parsed.cravingFit !== 'low';
    const moodSupported = mood && merchant.fromMoodSearch && parsed.moodFit !== 'low';
    if (!cravingSupported && !moodSupported) throw new Error('unsupported reason');
    parsed.cravingFit = craving ? cravingSupported ? 'medium' : 'low' : 'not_applicable';
    parsed.moodFit = mood ? moodSupported ? 'medium' : 'low' : 'not_applicable';
    parsed.overallFit = 'medium';
    parsed.reason = getTargetedFallback([merchant], profile).reason;
    logDiscovery('Ranking reason replaced with cautious targeted-search copy; confidence limited to medium.');
  }
  const missing = craving && mood ? (parsed.cravingFit === 'low' ? 'craving' : parsed.moodFit === 'low' ? 'mood' : null) : null;
  return Object.assign({}, parsed, { relevance: parsed.overallFit,
    budgetFit: Number.isFinite(merchant.price) ? 'within' : 'unknown',
    reason: missing && !parsed.reason.includes('Your ' + missing + ' could not be confirmed.')
      ? parsed.reason.trim() + ' Your ' + missing + ' could not be confirmed.' : parsed.reason.trim() });
}

function rankingResponseFormat(profile, candidates) {
  const properties = {
    merchantId: { type: ['string', 'null'], enum: candidates.map(function(m) { return m.id; }).concat(null) },
    cravingFit: { type: 'string', enum: isSpecificCraving(profile.craving) ? AI_RELEVANCE_LEVELS : ['not_applicable'] },
    moodFit: { type: 'string', enum: isActiveMood(profile.moodCuisine) ? AI_RELEVANCE_LEVELS : ['not_applicable'] },
    overallFit: { type: 'string', enum: AI_RELEVANCE_LEVELS }, reason: { type: 'string' }
  };
  return { type: 'json_schema', json_schema: { name: 'smart_match', strict: true, schema: {
    type: 'object', additionalProperties: false, required: Object.keys(properties), properties: properties
  } } };
}

function selectedFits(ranking) {
  return { cravingFit: ranking.cravingFit, moodFit: ranking.moodFit, overallFit: ranking.overallFit };
}

// This fallback makes a retrieval claim, not a claim that any menu item is sold.
function getTargetedFallback(candidates, profile, feedbackItems) {
  const craving = isSpecificCraving(profile.craving);
  const mood = isActiveMood(profile.moodCuisine);
  if (!craving && !mood) return { merchant: getFallbackRecommendation(candidates, [], profile), reason: null };
  const targeted = candidates.filter(function(m) { return (craving && m.fromCravingSearch) || (mood && m.fromMoodSearch); });
  targeted.sort(function(a, b) {
    const covered = function(m) { return Number(craving && Boolean(m.fromCravingSearch)) + Number(mood && Boolean(m.fromMoodSearch)); };
    const literalSupport = function(m) { return Number(craving && supportedLiteralFit(m, profile.craving)) + Number(mood && supportedLiteralFit(m, profile.moodCuisine)); };
    return covered(b) - covered(a) || literalSupport(b) - literalSupport(a) ||
      Number(classifyMealEligibility(b) === MEAL_ELIGIBILITY.MEAL) - Number(classifyMealEligibility(a) === MEAL_ELIGIBILITY.MEAL) ||
      rejectionPreference(b, getLastFeedback(feedbackItems || []), { keepFood: isSpecificCraving(profile.craving) || isActiveMood(profile.moodCuisine) }) - rejectionPreference(a, getLastFeedback(feedbackItems || []), { keepFood: isSpecificCraving(profile.craving) || isActiveMood(profile.moodCuisine) }) ||
      merchantDistanceMetres(a) - merchantDistanceMetres(b);
  });
  const merchant = targeted[0] || null;
  if (!merchant) return { merchant: null, reason: null };
  const source = (merchant.searchQueries || []).find(function(q) { return ['combined', 'craving', 'mood'].includes(q.kind); });
  const query = source ? source.query : craving && merchant.fromCravingSearch ? profile.craving : getMoodCuisineLabel(profile.moodCuisine);
  let reason = 'Found from your nearby ' + query + ' search; merchant details are limited.';
  if (craving && mood && !(merchant.fromCravingSearch && merchant.fromMoodSearch)) {
    reason += ' Your ' + (merchant.fromCravingSearch ? 'mood' : 'craving') + ' could not be confirmed.';
  }
  return { merchant: merchant, reason: reason };
}

// Groq ranking over the prepared candidates. Ranking only reads the
// already-prepared candidate data - no web search, discovery or research calls. Throws when no
// provider yields a valid ranking so the caller uses the deterministic fallback.
async function getAIRanking(profile, eligible, feedbackItems, demo) {
  const messages = buildRankingMessages(profile, eligible, feedbackItems, demo);
  logDiscovery('Ranking input: ' + eligible.length + ' candidates');
  const providers = availableRankingProviders();
  const deadline = Date.now() + requestBudget.callTimeout(AI_RANKING_TIMEOUT_MS);
  for (let i = 0; i < providers.length; i++) {
    const provider = providers[i];
    const remaining = deadline - Date.now();
    if (remaining < AI_RANKING_MIN_ATTEMPT_MS) {
      logDiscovery('Ranking time budget spent - skipping ' + provider.label);
      break;
    }
    try {
      const structured = /^openai\/gpt-oss-/.test(provider.model());
      const rankingProvider = structured ? Object.assign({}, provider, { extra: Object.assign({}, provider.extra,
        { response_format: rankingResponseFormat(profile, eligible) }) }) : provider;
      const content = await callResearchProvider(rankingProvider, messages, remaining);
      logDiscovery('Ranking response (' + provider.label + '): received');
      const ranking = validateRankingResponse(content, eligible, profile);
      logDiscovery('Smart Match ranker: ' + provider.label + '\nFits: ' + JSON.stringify(selectedFits(ranking)));
      ranking.provider = provider.label;
      return ranking;
    } catch (error) {
      logDiscovery('Groq ranking failed: ' + safeErrorLabel(error));
    }
  }
  throw new Error(providers.length ? 'no ranking provider returned a valid ranking' : 'no ranking provider key');
}

// Safe diagnostics: why discovered merchants did not reach ranking (counts only).
function eligibilityDiagnostics(profile, nearbyMerchants, excludedIds, demo) {
  const counts = { total: nearbyMerchants.length, shownOrRejected: 0, outsideDistanceOrBudget: 0, noCampaign: 0, nonMeal: 0 };
  nearbyMerchants.forEach(function(m) {
    if (wasMerchantRejected(m.id, excludedIds)) counts.shownOrRejected += 1;
    else if (!merchantMatchesProfile(m, profile)) counts.outsideDistanceOrBudget += 1;
    else if (!findCampaignForMerchant(m, demo)) counts.noCampaign += 1;
    else if (classifyMealEligibility(m) !== MEAL_ELIGIBILITY.MEAL) counts.nonMeal += 1;
  });
  return Object.keys(counts).map(function(k) { return k + ' ' + counts[k]; }).join(', ');
}

// Sanitised funnel for development diagnostics: how many returned places each rule removed. Counts only -
// no names, IDs, coordinates or text.
function funnelCounts(profile, pool, excludedIds, demo) {
  const c = { pool: pool.length, closedOrUnavailable: 0, rejectedOrShown: 0, distance: 0, budget: 0, dietary: 0,
    noCampaign: 0, notAMeal: 0, remaining: 0 };
  pool.forEach(function(m) {
    if (!m.available) c.closedOrUnavailable += 1;
    else if (wasMerchantRejected(m.id, excludedIds)) c.rejectedOrShown += 1;
    else if (!budgetAllows(m, profile)) c.budget += 1;
    else if (!(merchantDistanceForLimit(m) <= profileDistanceLimit(profile))) c.distance += 1;
    else if (getDietaryMatchState(m, profile.dietaryPreference) === MATCH_STATE.NON_MATCH) c.dietary += 1;
    else if (!findCampaignForMerchant(m, demo)) c.noCampaign += 1;
  });
  c.remaining = getEligibleMerchants(profile, pool, excludedIds, demo).length;
  c.notAMeal = Math.max(0, pool.length - c.closedOrUnavailable - c.rejectedOrShown - c.budget - c.distance -
    c.dietary - c.noCampaign - c.remaining);
  return Object.keys(c).map(function(k) { return k + ' ' + c[k]; }).join(', ');
}

function getEligibleMerchants(profile, nearbyMerchants, rejectedMerchantIds, demo) {
  return filterByMealEligibility(nearbyMerchants.filter(function(merchant) {
    return merchant.available &&
      !wasMerchantRejected(merchant.id, rejectedMerchantIds) &&
      merchantMatchesProfile(merchant, profile) &&
      Boolean(findCampaignForMerchant(merchant, demo));
  }), profile);
}

// Real metres give far more meaningful resolution than the derived walking-minute bucket -
// e.g. two food court stalls 180m and 650m apart both round to a handful of minutes.
// Local demo merchants only carry distanceMinutes, so they keep the original coarse scale.
function distancePenalty(merchant) {
  return Number.isFinite(merchant.distanceMetres) ? merchant.distanceMetres / 20 : merchant.distanceMinutes;
}

function merchantDistanceMetres(merchant) {
  return Number.isFinite(merchant.distanceMetres) ? merchant.distanceMetres : merchant.distanceMinutes * 80;
}

function merchantCuisineTags(merchant) {
  return Array.isArray(merchant.cuisineTags) ? merchant.cuisineTags : [];
}

// Step 4: every factual comparison distinguishes MATCH / NON_MATCH / UNKNOWN - unknown data
// must never collapse into a mismatch.
const MATCH_STATE = { MATCH: 'match', NON_MATCH: 'non-match', UNKNOWN: 'unknown' };

// Mood is a retrieval and ranking signal, never an eligibility rule (see getEligibleMerchants):
// NON_MATCH only orders candidates, and incomplete provider category data stays UNKNOWN.
function getMoodMatchState(merchant, moodCuisine) {
  const mood = normaliseMoodCuisine(moodCuisine);
  if (mood === 'any') return MATCH_STATE.UNKNOWN;
  return supportedLiteralFit(merchant, mood) ? MATCH_STATE.MATCH : MATCH_STATE.UNKNOWN;
}

// Offline support is deliberately narrow: literal categories, cuisine tags or known dishes only.
// Semantic equivalents belong to the AI, not a food dictionary or retrieval flag.
function supportedLiteralFit(merchant, input) {
  const facts = merchantCategoryNames(merchant).concat(merchantCuisineTags(merchant), merchant.itemName || '');
  return Boolean(normaliseCravingQuery(input)) && facts.some(function(fact) {
    return textHasTerm(normaliseMatchText(fact), normaliseCravingQuery(input));
  });
}

// Dietary state for filtering/ranking/reasons. For a real (Foursquare) merchant it comes ONLY from
// validated web research of that merchant - never from its name, category or cuisine words.
// Curated local demo merchants (the offline/no-key Open House fallback) carry complete records.
function getDietaryMatchState(merchant, dietaryPreference) {
  if (!dietaryPreference || dietaryPreference === 'none') return MATCH_STATE.UNKNOWN;
  // A registered merchant's own declaration is the only thing that can satisfy a restriction.
  if (merchantDeclaresDiet(merchant, dietaryPreference)) return MATCH_STATE.MATCH;
  // Everything else is UNKNOWN - never a confirmed mismatch. Nobody has declared anything about an
  // external listing, and a name, cuisine or category is not a declaration.
  return MATCH_STATE.UNKNOWN;
}

function isDietaryUnverified(merchant, profile) {
  return profile.dietaryPreference !== 'none' &&
    getDietaryMatchState(merchant, profile.dietaryPreference) !== MATCH_STATE.MATCH;
}
const DIETARY_UNVERIFIED_NOTE = 'This merchant has not listed this dietary option.';

// Kept for the "Why this match" copy, which only needs a yes/no.
function merchantMatchesMood(merchant, moodCuisine) {
  return getMoodMatchState(merchant, moodCuisine) === MATCH_STATE.MATCH;
}

// Step 5-9: a rejection reason with an obvious deterministic meaning must actually constrain
// the next candidate pool, not just nudge a score. Only "too-far" has a hard, unambiguous
// meaning (strictly closer than the rejected merchant); the others stay soft/scoring signals
// because "cheaper"/"different cuisine" cannot be enforced without risking a fabricated
// comparison against unknown data.
function applyDeterministicRejectionConstraint(eligible, lastFeedback, pool) {
  if (!lastFeedback || lastFeedback.reason !== 'too-far') {
    return { candidates: eligible, noCloserMatch: false };
  }
  // A live merchant's distance is never stored with the feedback; it is recomputed from the pool for
  // THIS request's origin.
  const rejectedMerchant = pool && lastFeedback.merchantId ? findMerchantById(pool, lastFeedback.merchantId) : null;
  const rejectedMetres = rejectedMerchant && Number.isFinite(rejectedMerchant.distanceExact) ? rejectedMerchant.distanceExact :
    Number.isFinite(lastFeedback.distanceMetres) ? lastFeedback.distanceMetres :
    Number.isFinite(lastFeedback.distanceMinutes) ? lastFeedback.distanceMinutes * WALKING_METRES_PER_MINUTE : null;
  if (rejectedMetres === null) return { candidates: eligible, noCloserMatch: false };
  const closer = eligible.filter(function(merchant) { return merchantDistanceForLimit(merchant) < rejectedMetres; });
  return { candidates: closer, noCloserMatch: closer.length === 0 };
}

// ---------------------------------------------------------------------------
// Rejection reasons that steer LIVE (Google) selection. Every rejection removes that place from this search
// (rejectedMerchantIds). Beyond that the qualifying pool is only RE-ORDERED, never widened or narrowed:
//   not-in-mood   a place of a different, known specific Google type comes first (same-type places go last)
//   ate-recently  broad search ("Anything"): same as above; dish/mood search: no change, the food is kept
//   not-relevant  relevance tightening changes ELIGIBILITY only: when the pool holds refined-query results (or,
//                 without a refinement, places with name/type evidence), only those stay eligible for this cycle.
//                 It never re-orders: a farther tightened place is never placed ahead of a nearer eligible one.
//   prefer-other  nothing - plain closest-first among everything that still qualifies
// Within each group the order is always closest-first (straight-line metres, then Place ID).
// A "specific type" is Google's own primaryType when it is not a generic marker; unknown never counts as a match.
// ---------------------------------------------------------------------------
function specificPlaceType(merchant) {
  const type = merchant && merchant.primaryType;
  return typeof type === 'string' && type && !searchDiscovery.GENERIC_TYPES.has(type) ? type : null;
}

// Which places tightening keeps, decided from the WHOLE pool (shown and rejected places included), so the
// rule cannot quietly loosen as the tightened places are used up: 'refined', 'evidence' or null (no change).
function tightenedSet(pool, context) {
  const ctx = context || {};
  if (!ctx.tighten) return null;
  if (ctx.refined && pool.some(function(m) { return m.refinedMatch; })) return 'refined';
  if (pool.some(function(m) { return m.relevanceEvidence === 'type' || m.relevanceEvidence === 'name'; })) return 'evidence';
  return null;
}

function keptByTightening(merchant, set) {
  if (set === 'refined') return Boolean(merchant.refinedMatch);
  if (set === 'evidence') return merchant.relevanceEvidence === 'type' || merchant.relevanceEvidence === 'name';
  return true;
}

function orderLiveCandidates(candidates, feedback, context) {
  const ctx = context || {};
  const reason = feedback && feedback.reason;
  const rejectedType = feedback && typeof feedback.specificType === 'string' ? feedback.specificType : null;
  const demoteSameType = Boolean(rejectedType) && (reason === 'not-in-mood' || (reason === 'ate-recently' && ctx.broad === true) ||
    (reason === 'not-relevant' && feedback.relevanceEvidence === 'search-only'));
  const kept = candidates.filter(function(m) { return keptByTightening(m, ctx.tightenSet || null); });
  const demoted = function(m) { return demoteSameType && specificPlaceType(m) === rejectedType; };
  const list = kept.sort(function(a, b) {
    return Number(demoted(a)) - Number(demoted(b)) || searchDiscovery.compareByDistance(a, b);
  });
  return { list: list, topDemoted: list.length > 0 && demoted(list[0]) };
}

// Preferences break relevance ties; unknown prices never count as cheaper.
function rejectionPreference(merchant, feedback, options) {
  if (!feedback) return 0;
  if (feedback.reason === 'too-expensive') return Number(Number.isFinite(feedback.price) && Number.isFinite(merchant.price) && merchant.price < feedback.price);
  if (feedback.reason === 'ate-recently' && !(options && options.keepFood)) {
    const tags = Array.isArray(feedback.cuisineTags) ? feedback.cuisineTags : [];
    const sameCategory = knownSpecificCategories.includes(feedback.category) && merchant.category === feedback.category;
    return Number(!sameCategory && tags.length > 0 && !merchantCuisineTags(merchant).some(function(tag) { return tags.includes(tag); }));
  }
  return 0;
}

function getFallbackRecommendation(candidates, feedbackItems, profile) {
  let bestMerchant = null;
  let bestScore = -1000;
  const lastFeedback = getLastFeedback(feedbackItems);
  for (let i = 0; i < candidates.length; i++) {
    const merchant = candidates[i];
    // Proximity: a HIGH-priority signal (Step 10/12), not merely decorative context.
    let score = 150 - distancePenalty(merchant);
    // An UNCERTAIN merchant type never beats a confirmed meal merchant merely by being nearer.
    if (classifyMealEligibility(merchant) === MEAL_ELIGIBILITY.UNCERTAIN) score -= 60;
    if (merchant.price !== null) score += Math.max(0, profile.budget - merchant.price);
    // No semantic craving understanding here (that is the AI's job) - only the user's own words
    // literally appearing in the merchant's factual name/category data earn a nudge.
    if (merchantMentionsCraving(merchant, profile.craving)) score += 100;
    // Explicit factual preference match only - unknown/non-match dietary data stays neutral.
    if (getDietaryMatchState(merchant, profile.dietaryPreference) === MATCH_STATE.MATCH) score += 35;
    // Current mood outranks historical preference for this session (Step 11). A typed craving is
    // still the stronger signal, so with one the supported mood match only breaks ties (+15 against
    // the craving's +100) and never outweighs distance, budget or dietary evidence.
    if (getMoodMatchState(merchant, profile.moodCuisine) === MATCH_STATE.MATCH) {
      score += isSpecificCraving(profile.craving) ? 15 : 45;
    }
    if (lastFeedback && lastFeedback.reason === 'too-far') {
      // The hard constraint already removed farther merchants; this only orders what remains.
      score += Math.max(0, 40 - distancePenalty(merchant));
    }
    if (lastFeedback && lastFeedback.reason === 'too-expensive' && merchant.price !== null &&
        lastFeedback.price !== null) {
      score += Math.max(0, 20 - merchant.price);
    }
    // "Had something similar recently" only steers a BROAD request; a dish or mood request keeps its food.
    // "Doesn't match my request" tightens relevance: places like the rejected one are less likely to fit.
    const broadRequest = !isSpecificCraving(profile.craving) && !isActiveMood(profile.moodCuisine);
    if (lastFeedback && (lastFeedback.reason === 'not-in-mood' || lastFeedback.reason === 'not-relevant' ||
        (lastFeedback.reason === 'ate-recently' && broadRequest))) {
      // Foursquare's generic internal category ('foursquare.place') is not cuisine-specific, so a
      // category match there is meaningless - only a specific local-demo category (e.g.
      // 'chicken-rice') or an actual shared factual cuisine tag counts as "the same thing again".
      const sameSpecificCategory = merchant.category === lastFeedback.category &&
        knownSpecificCategories.indexOf(merchant.category) !== -1;
      const rejectedTags = Array.isArray(lastFeedback.cuisineTags) ? lastFeedback.cuisineTags : [];
      const overlapsCuisine = rejectedTags.length > 0 &&
        merchantCuisineTags(merchant).some(function(tag) { return rejectedTags.indexOf(tag) !== -1; });
      if (sameSpecificCategory || overlapsCuisine) score -= 30;
    }
    if (score > bestScore) { bestMerchant = merchant; bestScore = score; }
  }
  return bestMerchant;
}

function matchStateLabel(state) {
  return state === MATCH_STATE.MATCH ? 'true' : state === MATCH_STATE.NON_MATCH ? 'false' : 'unknown';
}

// Step 1: development-only visibility into what Smart Match actually ranked. Never runs in
// production and never prints API keys or payment data.
function logSmartMatchDebug(profile, feedbackItems, candidates, noCloserMatch, excludedCount, recycled) {
  if (process.env.NODE_ENV === 'production') return;
  const lastFeedback = getLastFeedback(feedbackItems);
  // Counts and labels only: no merchant names or IDs, no typed text, no coordinates.
  const lines = ['=== SMART MATCH DEBUG ==='];
  lines.push('Preferences: dietary=' + profile.dietaryPreference + ', mood=' + (isActiveMood(profile.moodCuisine) ? 'set' : 'any') +
    ', craving=' + (isSpecificCraving(profile.craving) ? 'specific' : 'none'));
  lines.push('Previously shown/rejected excluded: ' + excludedCount + (recycled ? ' (pool exhausted - recycling oldest-shown)' : ''));
  lines.push('Eligible candidates: ' + candidates.length);
  lines.push('Last rejection reason: ' + (lastFeedback ? lastFeedback.reason : 'none'));
  if (noCloserMatch) lines.push('Too-far constraint: no eligible candidate is closer than the rejected merchant');
  logDiscovery(lines.join('\n'));
}

// Bounds the AI prompt's candidate list only - never the deterministic eligible pool itself.
// Literal craving mentions are kept first. For a specific craving the remaining order is the
// discovery order (craving-query results before any broad "food" fallback results), so nearby
// generic places cannot crowd out what Foursquare returned for the craving; otherwise nearest.
function capCandidatesForPrompt(candidates, profile, limit, preferredIds) {
  if (candidates.length <= limit) return candidates;
  const specific = isSpecificCraving(profile.craving);
  const scored = candidates.map(function(m, index) {
    return { m: m, fresh: preferredIds && preferredIds.includes(m.id) ? 1 : 0,
      targeted: (m.fromMoodSearch || m.fromCravingSearch) ? 2 : m.fromExpandedSearch ? 1 : 0, mention: merchantMentionsCraving(m, profile.craving) ? 1 : 0,
      order: specific ? index : merchantDistanceMetres(m) };
  });
  scored.sort(function(a, b) { return (b.targeted - a.targeted) || (b.fresh - a.fresh) || (b.mention - a.mention) || (a.order - b.order); });
  return scored.slice(0, limit).map(function(s) { return s.m; });
}
// Keeps the ranking request small and fast; Google returns at most 20 per request anyway.
const AI_PROMPT_CANDIDATE_LIMIT = 12;

async function getSmartRecommendation(profile, nearbyMerchants, rejectedMerchantIds, feedbackItems, demo, shownMerchantIds, options) {
  const shown = shownMerchantIds || [];
  // A merchant is excluded once it has been shown OR rejected - shown alone already prevents an
  // immediate repeat even outside an explicit rejection (Issue 3).
  const excludedIds = rejectedMerchantIds.concat(
    shown.filter(function(id) { return rejectedMerchantIds.indexOf(id) === -1; }));
  let eligible = getEligibleMerchants(profile, nearbyMerchants, excludedIds, demo);
  let recycled = false;
  // Pool exhaustion: only when there are truly no unseen eligible merchants left do we allow a
  // previously-shown (but never the just-rejected) merchant back in, preferring the one shown
  // longest ago so normal usage never bounces between the same 2-3 merchants.
  if (eligible.length === 0 && shown.length > 0 && !(options && options.allowRecycle === false)) {
    const recyclable = filterByMealEligibility(nearbyMerchants.filter(function(m) {
      return m.available && !rejectedMerchantIds.includes(m.id) &&
        shown.indexOf(m.id) !== -1 && merchantMatchesProfile(m, profile) && Boolean(findCampaignForMerchant(m, demo));
    }), profile);
    recyclable.sort(function(a, b) { return shown.indexOf(a.id) - shown.indexOf(b.id); });
    if (recyclable.length > 0) { eligible = recyclable; recycled = true; }
  }
  if (eligible.length === 0) {
    logDiscovery('Smart Match empty: no candidates inside the current constraints (' +
      eligibilityDiagnostics(profile, nearbyMerchants, excludedIds, demo) + ')');
    return { merchant: null, reason: null, noCloserMatch: !(options && options.skipTooFar) && Boolean(getLastFeedback(feedbackItems) && getLastFeedback(feedbackItems).reason === 'too-far') };
  }

  const lastFeedback = getLastFeedback(feedbackItems);
  // "Too far" means: look for something CLOSER than that place, from the pool actually returned. No radius
  // is inferred or learned from it. "Show other nearby options" (skipTooFar) lifts that one-step rule.
  const constraint = options && options.skipTooFar ? { candidates: eligible, noCloserMatch: false }
    : applyDeterministicRejectionConstraint(eligible, lastFeedback, nearbyMerchants);
  if (constraint.candidates.length === 0) return { merchant: null, reason: null, noCloserMatch: constraint.noCloserMatch };
  // Dietary gate BEFORE ranking: with an active restriction only merchants that declared the
  // matching capability survive. No provider call, so this costs nothing and never delays the card.
  const dietary = applyDietaryPolicy(constraint.candidates, profile.dietaryPreference);
  const candidates = dietary.candidates;
  logDiscovery('SMART MATCH POOL: ' + candidates.length + ' candidates');
  logSmartMatchDebug(profile, feedbackItems, candidates, constraint.noCloserMatch, excludedIds.length, recycled);
  if (candidates.length === 0) {
    return { merchant: null, reason: null, noCloserMatch: false,
      noDeclaredDietary: dietary.noDeclaredMatch };
  }

  // Live Google results are chosen purely by distance: nearest qualifying place first (unrounded
  // straight-line metres, then Place ID). No ranking model can promote a farther place.
  // `useRanker` exists only so the ranking machinery (still used for the curated demo pool) can be
  // exercised with live-shaped fixtures; no route ever sets it.
  if ((options && options.deterministic) || (!(options && options.useRanker) && candidates.every(isLiveMerchant))) {
    const ordered = orderLiveCandidates(candidates, lastFeedback, options && options.rejectionContext);
    const nearest = ordered.list[0] || null;
    logDiscovery('Selection source: DISTANCE -> selected' + (lastFeedback ? ' (after ' + lastFeedback.reason + ')' : ''));
    return { merchant: nearest, reason: null, relevance: null, selectionSource: 'DISTANCE', noCloserMatch: false, topDemoted: ordered.topDemoted };
  }

  // Step 13/14: AI only ever sees the deterministically-constrained subset, and its choice is
  // validated against that same subset - it cannot resurrect a merchant the "too far" rule or
  // the seen/rejected history removed.
  if (availableRankingProviders().length) {
    try {
      const promptCandidates = capCandidatesForPrompt(candidates, profile, AI_PROMPT_CANDIDATE_LIMIT, options && options.fallbackCandidateIds);
      const ranking = await getAIRanking(profile, promptCandidates, feedbackItems, demo);
      if (ranking.merchantId === null) return { merchant: null, reason: ranking.reason, aiFits: selectedFits(ranking), selectionSource: ranking.provider, noSuitableMatch: true, noCloserMatch: false };
      const aiMerchant = findMerchantById(promptCandidates, ranking.merchantId);
      if (aiMerchant) {
        logDiscovery('Selection source: ' + ranking.provider +
          ' (relevance: ' + ranking.relevance + ')');
        // A budget verdict needs a real price behind it.
        const budgetFit = aiMerchant.price === null ? 'unknown' : ranking.budgetFit;
        return { merchant: aiMerchant, reason: ranking.reason, budgetFit: budgetFit,
          relevance: ranking.relevance, aiFits: selectedFits(ranking), selectionSource: ranking.provider, noCloserMatch: false };
      }
    } catch (error) {
      console.log('AI ranking unavailable, checking supplied food facts:', error.message);
    }
  }

  // Cached candidates that failed semantic ranking must not be resurrected by a later AI outage.
  const fallbackCandidates = options && options.fallbackCandidateIds
    ? candidates.filter(function(m) { return options.fallbackCandidateIds.includes(m.id); }) : candidates;
  const fallback = getTargetedFallback(fallbackCandidates, profile, feedbackItems);
  // With no food input retain the existing preference/feedback ranking.
  if (!isSpecificCraving(profile.craving) && !isActiveMood(profile.moodCuisine)) {
    fallback.merchant = getFallbackRecommendation(fallbackCandidates, feedbackItems, profile);
  }
  logDiscovery('Smart Match ranker: RULES');
  logDiscovery('Selection source: FALLBACK (' + (fallback.merchant ? 'selected' : 'none') + ')');
  return { merchant: fallback.merchant, reason: fallback.reason, noCloserMatch: false,
    aiFits: null, selectionSource: 'FALLBACK', noSuitableMatch: !fallback.merchant };
}

// Server-generated "Why this match" reasons, shown whenever there is no (safe) AI reason. Every line
// is a checkable fact: craving fit only from the user's own words in the merchant's name/categories
// or the AI ranker's own high/medium relevance judgement for this pick; dietary only when verified;
// "Why this match", assembled at the PRESENTATION layer only. It makes no new AI or provider call:
// it reuses the ranking reason that already passed safeAIReason, or composes one short sentence
// from facts this recommendation already established. Every clause is evidence-backed - a verified
// dietary verdict, the user's own craving words, a mood the supplied facts support, a factual
// provider category, a measured distance, a real price, or a live campaign. It never claims a
// walking time, a menu item, unverified dietary suitability, budget fit without a price, or any
// quality/popularity judgement, and it never suggests the Vouch count influenced ranking.
function joinClauses(parts) {
  const text = parts.length < 2 ? (parts[0] || '') :
    parts.slice(0, -1).join(', ') + ' and ' + parts[parts.length - 1];
  return text ? text.charAt(0).toUpperCase() + text.slice(1) + '.' : '';
}

function buildMatchExplanation(profile, merchant, campaign, aiReason, aiRelevance) {
  const validated = typeof aiReason === 'string' ? aiReason.replace(/\s+/g, ' ').trim() : '';
  if (validated) return validated;
  const parts = [];
  if (profile.dietaryPreference !== 'none' &&
      getDietaryMatchState(merchant, profile.dietaryPreference) === MATCH_STATE.MATCH) {
    // The merchant listed this option itself; the wording says so rather than claiming a check.
    parts.push('listed as ' + getDietaryPreferenceLabel(profile.dietaryPreference).toLowerCase() + ' by the merchant');
  }
  if (isLiveMerchant(merchant) && merchant.relevanceEvidence && isSpecificCraving(profile.craving)) {
    // Conservative: only what Google's own data shows. A generic type never confirms a dish.
    if (merchant.relevanceEvidence === 'type') parts.push('listed by Google as ' + String(merchant.categoryLabel || 'a restaurant').toLowerCase());
    else if (merchant.relevanceEvidence === 'name') parts.push('its name matches your search');
    // Otherwise nothing is added: the card's own "Found for your search" line already says it.
  } else if (isSpecificCraving(profile.craving)) {
    if (aiRelevance === 'high' || merchantMentionsCraving(merchant, profile.craving)) {
      parts.push('matches your ' + normaliseCravingQuery(profile.craving) + ' craving');
    } else if (aiRelevance === 'medium') {
      parts.push('a likely fit for your ' + normaliseCravingQuery(profile.craving) + ' craving');
    }
  }
  if (getMoodMatchState(merchant, profile.moodCuisine) === MATCH_STATE.MATCH) {
    parts.push('matches your ' + getMoodCuisineLabel(profile.moodCuisine).toLowerCase() + ' mood');
  }
  // The provider's own category, only when nothing above has already described the food.
  const categoryName = merchantCategoryNames(merchant)[0];
  if (parts.length === 0 && categoryName) parts.push('a ' + categoryName.toLowerCase() + (isLiveMerchant(merchant) ? ' nearby' : ''));
  // A measured distance may be quoted; a demo minute estimate may not, so that case states the
  // walking-range rule that actually applied instead.
  // Live cards already show the distance beside the name, so it is not repeated here.
  if (parts.length < 3 && !isLiveMerchant(merchant)) {
    parts.push(Number.isFinite(merchant.distanceMetres) && merchant.distanceLabel
      ? merchant.distanceLabel : 'within your walking range');
  }
  if (parts.length < 3 && merchant.price !== null && merchant.price <= profile.budget) {
    parts.push('fits your $' + profile.budget + ' budget');
  }
  // A live card's simulated-offer panel already states the offer, so only curated cards mention it here.
  if (parts.length < 3 && campaign && !isLiveMerchant(merchant)) parts.push('has a Vouch Credit today');
  if (!parts.length) parts.push('the closest option that fits your filters');
  return joinClauses(parts);
}

// budget only from a real price; distance from the hard walking-range rule already applied.
function getMatchReasons(profile, merchant, feedbackItems, aiRelevance) {
  const reasons = [];
  const lastFeedback = getLastFeedback(feedbackItems);
  if (isSpecificCraving(profile.craving)) {
    if (aiRelevance === 'high' || merchantMentionsCraving(merchant, profile.craving)) {
      reasons.push('Matches your current craving');
    } else if (aiRelevance === 'medium') {
      reasons.push('A likely fit for your craving');
    }
  }
  if (profile.dietaryPreference !== 'none') {
    reasons.push(isDietaryUnverified(merchant, profile) ? DIETARY_UNVERIFIED_NOTE
      : getDietaryPreferenceLabel(profile.dietaryPreference) + ' — listed by the merchant');
  }
  if (budgetIsActive(profile) && merchant.price !== null && merchant.price <= profile.budget) {
    reasons.push('Within your budget');
  }
  if (merchantMatchesMood(merchant, profile.moodCuisine)) {
    reasons.push('Matches your mood today');
  }
  if (lastFeedback && lastFeedback.reason === 'too-far' &&
      merchantDistanceMetres(merchant) < merchantDistanceMetres(lastFeedback)) {
    reasons.push('Closer than your last match');
  } else if (merchantDistanceForLimit(merchant) <= profileDistanceLimit(profile)) {
    reasons.push('Within your walking range');
  }
  if (lastFeedback && lastFeedback.reason === 'too-expensive' &&
      merchant.price !== null && lastFeedback.price !== null &&
      merchant.price < lastFeedback.price) {
    reasons.push('Costs less than your last match');
  }
  if (reasons.length === 0) reasons.push('Best available match from the eligible nearby options');
  return reasons.slice(0, 3);
}

function getCurrentDateAndTime() {
  const now = new Date();
  return {
    iso: now.toISOString(),
    date: now.toLocaleDateString('en-SG', {
      day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Singapore'
    }),
    time: now.toLocaleTimeString('en-SG', {
      hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Singapore'
    })
  };
}

function getHomeGreeting() {
  const hour = Math.floor(getSingaporeMinutesNow() / 60);
  if (hour < 12) return { greeting: 'Good morning', prompt: 'Finding something nearby?' };
  if (hour < 17) return { greeting: 'Good afternoon', prompt: 'Lunch in 10 minutes?' };
  return { greeting: 'Good evening', prompt: 'Looking for a quick bite?' };
}

function timeToMinutes(timeText) {
  if (typeof timeText !== 'string') return null;
  const parts = timeText.split(':');
  if (parts.length !== 2) return null;
  const hours = Number(parts[0]);
  const minutes = Number(parts[1]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return null;
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return hours * 60 + minutes;
}

function getSingaporeMinutesNow() {
  const parts = new Intl.DateTimeFormat('en-SG', {
    hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Singapore'
  }).formatToParts(new Date());
  let hours = 0;
  let minutes = 0;
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].type === 'hour') hours = Number(parts[i].value);
    if (parts[i].type === 'minute') minutes = Number(parts[i].value);
  }
  if (hours === 24) hours = 0;
  return hours * 60 + minutes;
}

function getCampaignAvailability(campaign, alreadyRedeemed) {
  if (campaign.status !== 'ACTIVE') {
    return { code: 'UNAVAILABLE', title: 'Vouch Currently Unavailable', available: false };
  }
  const startMinutes = timeToMinutes(campaign.startTime);
  const endMinutes = timeToMinutes(campaign.endTime);
  if (startMinutes === null || endMinutes === null) {
    return { code: 'UNAVAILABLE', title: 'Vouch Currently Unavailable', available: false };
  }
  const currentMinutes = getSingaporeMinutesNow();
  let withinWindow = false;
  if (startMinutes <= endMinutes) {
    withinWindow = currentMinutes >= startMinutes && currentMinutes <= endMinutes;
    if (currentMinutes > endMinutes) {
      return { code: 'ENDED', title: 'Campaign Ended', available: false };
    }
  } else {
    withinWindow = currentMinutes >= startMinutes || currentMinutes <= endMinutes;
  }
  if (!withinWindow) {
    return { code: 'UNAVAILABLE', title: 'Vouch Currently Unavailable', available: false };
  }
  if (campaign.redemptionsToday >= campaign.maxRewardedPaymentsPerDay) {
    return { code: 'FULLY_REDEEMED', title: 'Fully Redeemed Today', available: false };
  }
  if (campaign.rewardBudgetSpentToday >= campaign.maxRewardBudgetPerDay) {
    return { code: 'BUDGET_REACHED', title: 'Reward Budget Reached Today', available: false };
  }
  if (alreadyRedeemed) {
    return { code: 'ALREADY_REDEEMED', title: 'Already Redeemed', available: false };
  }
  return { code: 'AVAILABLE', title: 'Vouch Available', available: true };
}

// Worst-case daily spend if every reward slot were used - illustrative only, not a profit/ROI claim.
function getMaxDailyCostEstimate(campaign) {
  const platformFee = money(campaign.maxRewardedPaymentsPerDay * campaign.platformFeePerAttributedPayment);
  return {
    rewardBudget: campaign.maxRewardBudgetPerDay,
    platformFee: platformFee,
    total: money(campaign.maxRewardBudgetPerDay + platformFee)
  };
}

// Money is calculated in cents so offsets and rewards never drift.
function money(value) { return Math.round(value * 100) / 100; }
function singaporeDay() { return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Singapore' }); }
function receiptUrl(transaction) { return '/payment-success/' + transaction.id; }
function countVouches(demo, merchantId) {
  let count = 0;
  demo.paymentVerifiedVouches.forEach(function(vouch) {
    if (vouch.merchantId === merchantId) count += 1;
  });
  return count;
}

function paymentBreakdown(merchantCredit, amount, useCredit) {
  const purchaseCents = Math.round(amount * 100);
  const maximumCashbackCents = Math.max(0, purchaseCents - 100);
  const usedCents = useCredit ? Math.min(Math.round(merchantCredit * 100), maximumCashbackCents) : 0;
  return { merchantCreditUsed: usedCents / 100, netsPaid: (purchaseCents - usedCents) / 100 };
}

function hasEarnedNormalRewardToday(demo, merchantId) {
  return demo.dailyMerchantRewards[merchantId] === singaporeDay();
}

// Both journeys use this function; the routes choose the journey explicitly.
// options.referralOnCooldown is looked up from the shared store by the caller before this runs, so
// the reward decision itself stays synchronous within the session's serialised request.
function recordPayment(demo, journey, amount, useCashback, options) {
  const referralOnCooldown = Boolean(options && options.referralOnCooldown);
  const referralAt = options && options.referralAt ? options.referralAt : Date.now();
  if (journey.transactionId) return getOwnedTransaction(demo, journey.transactionId);
  const merchantCredit = getMerchantCredit(demo, journey.merchantId);
  const breakdown = paymentBreakdown(merchantCredit, amount, useCashback);
  const date = getCurrentDateAndTime();
  const campaign = findCampaign(demo, journey.merchantId);
  const eligible = breakdown.netsPaid >= MINIMUM_ELIGIBLE_PAYMENT;
  const effectiveClaim = getEffectiveVouchClaim(demo);
  const matchingClaim = effectiveClaim && effectiveClaim.status === 'CLAIMED' &&
    effectiveClaim.merchantId === journey.merchantId &&
    effectiveClaim.senderUserId !== effectiveClaim.recipientUserId && !referralOnCooldown ?
    effectiveClaim : null;
  // The acquisition channel is a fact about how this visit happened, not about reward eligibility -
  // a Direct Scan must never be counted as a Smart Match conversion just because it was also eligible.
  const acquisitionSource = matchingClaim ? 'SHARED_VOUCH' :
    journey.attributionSource === 'smart-match' ? 'SMART_MATCH' : 'DIRECT_SCAN';
  const potentialReward = matchingClaim ? matchingClaim.rewardAmount : (campaign ? campaign.rewardAmount : 0);
  const meetsMinimumSpend = Boolean(campaign) && amount >= campaign.minimumEligibleSpend;
  const withinRewardBudget = Boolean(campaign) &&
    money(campaign.rewardBudgetSpentToday + potentialReward) <= campaign.maxRewardBudgetPerDay;
  const dailyNormalRewardAvailable = matchingClaim || !hasEarnedNormalRewardToday(demo, journey.merchantId);
  const rewardEligible = eligible && campaign && meetsMinimumSpend && withinRewardBudget && dailyNormalRewardAvailable &&
    getCampaignAvailability(campaign, false).available;
  let senderReferralReward = 0;
  const remainingBudgetAfterCustomerReward = campaign ? money(
    campaign.maxRewardBudgetPerDay - campaign.rewardBudgetSpentToday - potentialReward
  ) : 0;
  if (rewardEligible && matchingClaim && campaign.senderReferralReward > 0 &&
      campaign.senderReferralReward <= remainingBudgetAfterCustomerReward) {
    senderReferralReward = campaign.senderReferralReward;
  }
  const transaction = {
    id: 'tx-' + randomUUID(), ownerUserId: demo.user.id,
    journeyId: journey.id, source: acquisitionSource, journeySource: journey.source,
    merchantId: journey.merchantId, merchantName: journey.merchantName, outlet: journey.outlet,
    itemName: journey.source === 'smart-match' ? journey.itemName : null,
    purchaseAmount: amount, merchantCreditUsed: breakdown.merchantCreditUsed,
    cashbackUsed: breakdown.merchantCreditUsed, netsPaid: breakdown.netsPaid,
    merchantRewardEarned: 0, cashbackAwarded: 0,
    promisedReward: rewardEligible ? potentialReward : 0,
    normalDailyRewardAwarded: rewardEligible && !matchingClaim,
    rewardReleased: false, status: 'Successful', eligible: eligible,
    collected: false, vouchDecision: eligible ? 'pending' : 'not-eligible', vouchCreated: false,
    campaignId: campaign ? campaign.id : null,
    date: date.date, time: date.time, createdAt: date.iso,
    displayAmount: '$' + breakdown.netsPaid.toFixed(2), paymentMethod: 'NETS',
    rewardLabel: campaign ? campaign.rewardLabel : null,
    merchantSnapshot: journey.merchantSnapshot || null
  };
  demo.transactions.unshift(transaction);
  demo.processedPaymentAttempts[journey.id] = transaction.id;
  // Snapshot of facts known at payment time, for the merchant's History. Credit earned is added when
  // the reward is actually released (releaseMerchantReward), never assumed.
  merchantPaymentFeed.unshift({ id: transaction.id, merchantId: transaction.merchantId, displayAmount: transaction.displayAmount,
    source: acquisitionSource, date: date.date, time: date.time, itemName: transaction.itemName || null,
    purchaseAmount: amount, creditUsed: breakdown.merchantCreditUsed, netsPaid: breakdown.netsPaid, creditEarned: null,
    illustrative: false });
  if (merchantPaymentFeed.length > 200) merchantPaymentFeed.length = 200;
  useMerchantCredit(demo, journey.merchantId, breakdown.merchantCreditUsed);
  journey.transactionId = transaction.id;
  journey.paymentRecorded = true;
  journey.status = 'PAID';
  journey.cashbackUsed = breakdown.merchantCreditUsed;
  journey.netsPaid = breakdown.netsPaid;
  journey.vouchDecision = transaction.vouchDecision;
  if (campaign) {
    campaign.metrics.payments += 1;
    if (acquisitionSource === 'SMART_MATCH') {
      campaign.metrics.smartMatchPayments += 1;
      campaign.metrics.smartMatchSales = money(campaign.metrics.smartMatchSales + amount);
    } else if (acquisitionSource === 'SHARED_VOUCH') {
      campaign.metrics.sharedVouchPayments += 1;
      campaign.metrics.sharedVouchSales = money(campaign.metrics.sharedVouchSales + amount);
    } else {
      campaign.metrics.directScanPayments += 1;
      campaign.metrics.directScanSales = money(campaign.metrics.directScanSales + amount);
    }
    if (rewardEligible) {
      campaign.redemptionsToday += 1;
      if (!matchingClaim) demo.dailyMerchantRewards[journey.merchantId] = singaporeDay();
      // The daily reward budget genuinely caps merchant-funded spend: the customer reward and
      // any sender referral bonus both count against it, not just the payment count.
      campaign.rewardBudgetSpentToday = money(campaign.rewardBudgetSpentToday + potentialReward);
      // Illustrative campaign success fee: only Smart Match and Shared Vouch are attributed
      // acquisition channels. A Direct Scan is not a campaign conversion, so no fee applies.
      if (acquisitionSource === 'SMART_MATCH' || acquisitionSource === 'SHARED_VOUCH') {
        campaign.platformFeeAccrued = money(campaign.platformFeeAccrued + campaign.platformFeePerAttributedPayment);
      }
      if (matchingClaim) {
        matchingClaim.status = 'REDEEMED';
        matchingClaim.transactionId = transaction.id;
        // Written to the shared store by persistReferral once this synchronous step finishes: the
        // 30-day record, and the sender's reward event keyed by THIS payment so it is added once.
        transaction.referral = {
          token: matchingClaim.token, senderKey: matchingClaim.senderKey || null,
          senderUserId: matchingClaim.senderUserId, recipientUserId: matchingClaim.recipientUserId,
          merchantId: journey.merchantId, merchantName: journey.merchantName,
          senderReward: senderReferralReward, at: referralAt, stored: false
        };
        if (senderReferralReward > 0) {
          campaign.rewardBudgetSpentToday = money(campaign.rewardBudgetSpentToday + senderReferralReward);
          campaign.metrics.rewardCost = money(campaign.metrics.rewardCost + senderReferralReward);
        }
      }
    }
  }
  if (journey.source === 'scan') releaseMerchantReward(demo, transaction, journey);
  return transaction;
}

function releaseMerchantReward(demo, transaction, journey) {
  if (transaction.rewardReleased) return;
  transaction.rewardReleased = true;
  transaction.merchantRewardEarned = transaction.promisedReward;
  transaction.cashbackAwarded = transaction.merchantRewardEarned;
  journey.cashbackReleased = true;
  journey.cashbackAwarded = transaction.merchantRewardEarned;
  addMerchantCredit(demo, transaction.merchantId, transaction.merchantRewardEarned);
  const feedEntry = merchantPaymentFeed.find(function(p) { return p.id === transaction.id; });
  if (feedEntry) feedEntry.creditEarned = transaction.merchantRewardEarned;
  if (transaction.merchantRewardEarned > 0) {
    const campaign = findCampaign(demo, transaction.merchantId);
    if (campaign) campaign.metrics.rewardCost = money(campaign.metrics.rewardCost + transaction.merchantRewardEarned);
    demo.promotionalRedemptions.unshift({
      transactionId: transaction.id, merchantName: transaction.merchantName,
      itemName: transaction.itemName || 'In-store purchase',
      rewardAmount: transaction.merchantRewardEarned, date: transaction.date, status: 'Redeemed'
    });
  }
}

function canVouch(transaction) {
  return transaction && transaction.status === 'Successful' && transaction.eligible &&
    transaction.journeySource === 'scan';
}

// The same day and time one calendar month later, on the Singapore calendar (UTC+8, no daylight saving).
// A day the next month does not have becomes that month's last day: 31 Jan -> 28 (or 29) Feb.
function oneCalendarMonthAfter(ms) {
  const offset = 8 * 60 * 60 * 1000;
  const local = new Date(ms + offset);
  const year = local.getUTCFullYear();
  const month = local.getUTCMonth() + 1;
  const day = Math.min(local.getUTCDate(), new Date(Date.UTC(year, month + 1, 0)).getUTCDate());
  return Date.UTC(year, month, day, local.getUTCHours(), local.getUTCMinutes(), local.getUTCSeconds(),
    local.getUTCMilliseconds()) - offset;
}

// The session store (and its cookie) must outlive every saved offer the session holds, in any demo identity.
function retainSessionForSavedOffers(req) {
  let latest = 0;
  [req.session.demo].concat(Object.values(req.session.demoUserStates || {})).forEach(function(demo) {
    const claim = demo && getEffectiveVouchClaim(demo);
    if (claim && claim.status === 'CLAIMED') latest = Math.max(latest, claim.expiresAt);
  });
  if (latest) req.session.cookie.maxAge = latest - Date.now() + SAVED_OFFER_SESSION_GRACE_MS;
}

// A saved offer can be redeemed until its stored expiry. Checked lazily wherever the claim is read,
// so nothing needs a background timer to expire it.
function getEffectiveVouchClaim(demo) {
  const claim = demo.activeVouchClaim;
  if (claim && claim.expiryRule !== 'calendar-month' && claim.status !== 'REDEEMED' && Date.parse(claim.claimedAt)) {
    // Saved under the earlier short window: it now lasts a month from when it was saved.
    claim.expiresAt = oneCalendarMonthAfter(Date.parse(claim.claimedAt));
    claim.expiryRule = 'calendar-month';
    claim.status = 'CLAIMED';
  }
  if (claim && claim.status === 'CLAIMED' && Date.now() >= claim.expiresAt) {
    claim.status = 'EXPIRED';
  }
  return claim;
}

function setVouchDecision(demo, transaction, decision) {
  transaction.vouchDecision = decision;
  const journey = transaction.journeySource === 'scan' ? demo.currentScanPayment :
    findOrderByTransactionId(demo, transaction.id);
  if (journey && journey.transactionId === transaction.id) {
    journey.vouchDecision = decision;
    if (transaction.journeySource === 'scan') {
      journey.status = 'COMPLETE';
      if (demo.selectedMerchantId === transaction.merchantId) {
        demo.selectedMerchantId = null;
        demo.recommendationAccepted = false;
      }
    }
  }
}

// Legacy chip retained for curated demo records that carry their own dietary list. A merchant
// declaration is already shown by the dietary badge, so it is never repeated here.
function getResearchDietaryTagLabel(merchant, profile) {
  if (!merchant || profile.dietaryPreference === 'none') return null;
  if (merchantDeclaresDiet(merchant, profile.dietaryPreference)) return null;
  if (merchant.dietary && merchant.dietary.length) {
    return getDietaryPreferenceLabel(merchant.dietary[merchant.dietary.length - 1]);
  }
  return null;
}

// "Looking for: light but filling meal · avoiding sushi · Edit": how the request was understood, shown for a
// typed craving or a food chip (live search or the automatic fictional fallback that kept its constraints).
function lookingForLine(demo) {
  const intent = demo.searchState && demo.searchState.intent;
  const source = intent || (demo.autoFallback && demo.autoFallback.label !== undefined ? demo.autoFallback : null);
  if (!source) return null;
  const exclusions = source.exclusions || [];
  if (!isSpecificCraving(demo.profile.craving) && !isActiveMood(demo.profile.moodCuisine) && !exclusions.length) return null;
  const label = source.label || describeFoodInput(demo.profile) || 'any food nearby';
  return { label: label, avoiding: exclusionLabel(exclusions) };
}

function matchView(demo, recommendation, extras) {
  const context = extras || {};
  const accuracy = Number.isFinite(context.accuracyMetres) ? context.accuracyMetres : null;
  return {
    recommendation: recommendation,
    // "Using demo location" covers an explicit demo location and the curated demo merchants, so
    // curated Woodlands merchants never pass as live results elsewhere.
    locationNotice: Boolean(context.usingDemoLocation) || demo.nearbySource !== 'google' || Boolean(demo.nearbyDemoFallback),
    demoMerchants: demo.nearbySource === 'local-fallback' || Boolean(demo.nearbyDemoFallback),
    autoFallback: Boolean(demo.autoFallback),
    autoFallbackReason: demo.autoFallback && demo.autoFallback.reason || null,
    canBroaden: isSpecificCraving(demo.profile.craving),
    // What the live result is: the closest qualifying place Google returned for this search. Menu availability
    // is never confirmed, so the label says so.
    searchLabel: recommendation && isLiveMerchant(recommendation) ? {
      closest: (demo.rejectedMerchantIds || []).length ? 'Next closest matching result found' : 'Closest matching result found',
      foundFor: describeFoodInput(demo.profile) || 'nearby food'
    } : null,
    lookingFor: recommendation ? lookingForLine(demo) : null,
    accuracyNote: accuracy !== null && accuracy > 100 ? 'Location accuracy about ' + Math.round(accuracy) + ' m, so distances are approximate.' : null,
    campaign: recommendation ? findCampaignForMerchant(recommendation, demo) : null,
    // This server has no (or only fail-closed recovered) offer data for the merchant: not an ended offer.
    offerMissing: recommendation ? campaignDataMissing(findCampaign(demo, recommendation.id)) : false,
    matchReasons: recommendation ? getMatchReasons(demo.profile, recommendation, demo.recommendationFeedback,
      demo.selectedMerchantRelevance) : [],
    // 'too-far' and 'too-expensive' stay valid server-side (saved sessions, stale tabs) but are no longer offered.
    rejectionReasons: rejectionReasons.filter(function(reason) { return !reason.hidden; }),
    // After "Had something similar recently" on a dish request the dish is kept; changing it is the user's explicit choice.
    keepDishNote: (function() {
      const last = getLastFeedback(demo.recommendationFeedback || []);
      return last && last.reason === 'ate-recently' && isSpecificCraving(demo.profile.craving) ? describeFoodInput(demo.profile) : null;
    })(),
    recommendationAccepted: demo.recommendationAccepted,
    dailyRewardEarned: recommendation ? hasEarnedNormalRewardToday(demo, recommendation.id) : false,
    vouchCount: recommendation ? countVouches(demo, recommendation.id) : 0,
    dietaryTagLabel: recommendation ? getResearchDietaryTagLabel(recommendation, demo.profile) : null,
    aiReason: demo.selectedMerchantReason || null,
    matchExplanationGeneric: recommendation ? isGenericExplanation(buildMatchExplanation(demo.profile, recommendation,
      findCampaignForMerchant(recommendation, demo), demo.selectedMerchantReason, demo.selectedMerchantRelevance)) : false,
    matchExplanation: recommendation ? buildMatchExplanation(demo.profile, recommendation,
      findCampaignForMerchant(recommendation, demo), demo.selectedMerchantReason,
      demo.selectedMerchantRelevance) : null,
    profile: demo.profile,
    budgetActive: budgetIsActive(demo.profile),
    showBudget: !isLiveMerchant(recommendation),
    distanceLimitMetres: profileDistanceLimit(demo.profile),
    distanceAutomatic: !searchDiscovery.hasExplicitDistanceLimit(demo.profile),
    dietaryLabel: getDietaryPreferenceLabel(demo.profile.dietaryPreference),
    dietaryPreferenceOptions: dietaryPreferenceOptions,
    moodCuisineLabel: getMoodCuisineLabel(demo.profile.moodCuisine || 'any'),
    moodCuisineOptions: moodCuisineOptions,
    resultDisplay: recommendation ? smartMatchResultDisplay(demo, recommendation) : null
  };
}

// Display-only extras for the Smart Match result card; computed after the merchant is chosen and
// never fed back into matching. demoVouches is SIMULATED sample social proof (stable per merchant)
// plus the real Payment-Verified Vouches made in this demo.
// One distance label for the card header. A live distance is straight-line and approximate, so it is shown
// with "≈"; a curated demo merchant keeps its own walking-minute label.
function approximateDistanceText(merchant) {
  if (!isLiveMerchant(merchant)) return merchant.distanceLabel || merchant.distanceMinutes + ' min away';
  const metres = Number.isFinite(merchant.distanceExact) ? merchant.distanceExact : merchant.distanceMetres;
  if (!Number.isFinite(metres)) return merchant.distanceLabel || '';
  return metres >= 1000 ? '≈' + (Math.round(metres / 100) / 10) + ' km away' : '≈' + Math.round(metres) + ' m away';
}

// The card's single address line: the same address without the country/postcode tail. The full address is
// kept under Details.
function shortAddressText(address) {
  const text = String(address || '').trim();
  return text.replace(/,?\s*Singapore(?:\s+\d{6})?\s*$/i, '').trim() || text;
}

// The fallback explanations ("a X nearby", "the closest option that fits your filters") say nothing the card
// does not already show, so the card omits them.
function isGenericExplanation(text) {
  return !text || /^an? .+ nearby\.$/i.test(text) || /^the closest option that fits your filters\.$/i.test(text);
}

function smartMatchResultDisplay(demo, recommendation) {
  return {
    // What the registered merchant itself listed for the customer's active restriction, plus every
    // option it listed. Display only - the dietary gate already ran before ranking, and no lookup
    // of any kind happens here.
    dietary: resultDietaryTag(recommendation, demo.profile.dietaryPreference),
    dietaryBadges: merchantDietaryBadges(recommendation),
    // A simulated sample count is shown only on curated demo merchants, never on a real Google place.
    demoVouches: isLiveMerchant(recommendation) ? 0 : smartMatchResult.demoVouchCount(recommendation.id) + countVouches(demo, recommendation.id),
    // Photos load lazily in the browser (never block the card) and only when the feature flag is on.
    photoLazy: isLiveMerchant(recommendation) && smartMatchResult.photosEnabled() && Boolean(smartMatchResult.googlePlaceIdOf(recommendation)),
    // Browser-side Google map: destination only, only with GOOGLE_MAPS_BROWSER_KEY configured.
    googleMap: isLiveMerchant(recommendation) ? smartMatchResult.buildMapData(recommendation) : null,
    // Live Google results are shown as attributed text with a Place ID link (no map from another
    // provider next to Google content, and no origin in the URL). Curated demo merchants keep the map.
    liveGoogle: isLiveMerchant(recommendation),
    distanceText: approximateDistanceText(recommendation),
    shortAddress: shortAddressText(recommendation.address),
    walking: isLiveMerchant(recommendation) ? smartMatchResult.buildPlaceLink(recommendation)
      : smartMatchResult.buildWalkingDirections(null, recommendation),
    hoursNote: isLiveMerchant(recommendation) ? 'Hours not checked' : null,
    priceNote: null
  };
}

// Writes the sender's reward event for a Shared Vouch payment to the shared store. Its durable
// identity is the payment ID, added with an atomic set-if-absent, so a retry after a failure or a
// replayed request adds nothing twice. It carries the link token so the link's owner can remove it on
// reset. (The 30-day record was already reserved atomically before the payment.)
async function persistReferral(transaction) {
  const referral = transaction && transaction.referral;
  if (!referral || referral.stored) return;
  try {
    if (referral.senderReward > 0 && referral.senderUserId) {
      await sharedVouchStore.recordSenderReward(referral.senderUserId, {
        id: transaction.id, token: referral.token || null, merchantId: referral.merchantId,
        merchantName: referral.merchantName, amount: referral.senderReward, at: referral.at
      });
    }
    referral.stored = true;
  } catch (error) {
    logDiscovery('Shared Vouch store write failed; will retry on the next visit to this payment');
  }
}

// How often a session state with no Vouches of its own looks for sender rewards for its persona
// (a fresh session as Jia picks up Jia's rewards). States that have shared a Vouch look every request.
const SENDER_REWARD_IDLE_CHECK_MS = 60 * 1000;

// Adds the persona's sender rewards to this session state's balance. Balances stay per session: a
// reward is credited to whichever session as that persona takes it first, and to no other.
//   1. Rewards are grouped by the sender's demo persona, so any session as that persona can collect.
//   2. Each event (durable ID: the friend's payment ID) is TAKEN atomically by one session state's
//      holder ID, which was saved in the session before any take. The marker never passes to another
//      holder, however much time passes.
//   3. The credit, the "collected" mark and the "unconfirmed" mark are written in the same session
//      object, and the session is saved BEFORE the take is confirmed.
//        - Save failed: the session reloads without the credit; its holder takes the event again
//          (allowed for the same holder) and re-credits it.
//        - Save succeeded, confirmation failed: the session has the credit and the "unconfirmed"
//          mark, so it never re-credits; it retries the confirmation on later requests.
//        - Holder never returns: the event stays pending for reconciliation. No other session
//          receives it - an uncertain reward is held, never issued twice.
//   4. Events are never deleted on collection.
// Returns the events whose takes need confirming once the session is saved.
async function collectSenderRewards(demo, now) {
  const at = now || Date.now();
  if (!demo || !demo.user || !demo.user.id || !demo.rewardHolderId) return [];
  if (!demo.collectedReferralEvents) demo.collectedReferralEvents = {};
  if (!demo.unconfirmedReferralEvents) demo.unconfirmedReferralEvents = {};
  const toConfirm = Object.keys(demo.unconfirmedReferralEvents);
  const sharing = demo.paymentVerifiedVouches && demo.paymentVerifiedVouches.length;
  if (!sharing && demo.senderRewardsCheckedAt && at - demo.senderRewardsCheckedAt < SENDER_REWARD_IDLE_CHECK_MS) return toConfirm;
  demo.senderRewardsCheckedAt = at;
  let events;
  try {
    events = await sharedVouchStore.listSenderRewards(demo.user.id);
  } catch (error) {
    logDiscovery('Shared Vouch rewards could not be read; they stay pending');
    return toConfirm;
  }
  for (const event of events) {
    if (!event || typeof event.id !== 'string' || demo.collectedReferralEvents[event.id]) continue;
    const amount = money(Number(event.amount) || 0);
    if (!(amount > 0) || typeof event.merchantId !== 'string') continue;
    let mine;
    try { mine = await sharedVouchStore.takeSenderReward(event.id, demo.rewardHolderId); }
    catch (error) { logDiscovery('Shared Vouch reward could not be taken; it stays pending'); continue; }
    if (!mine) continue; // another session as this persona has it
    addMerchantCredit(demo, event.merchantId, amount);
    demo.collectedReferralEvents[event.id] = true;
    demo.unconfirmedReferralEvents[event.id] = true;
    toConfirm.push(event.id);
  }
  return toConfirm;
}

// Marks the takes done now that the session holding their credit is saved. On failure the
// "unconfirmed" mark stays in the session and the confirmation is retried on a later request.
async function confirmSenderRewards(demo, eventIds) {
  for (const id of eventIds) {
    try {
      await sharedVouchStore.confirmSenderReward(id, demo.rewardHolderId);
      delete demo.unconfirmedReferralEvents[id];
    } catch (error) {
      logDiscovery('Shared Vouch reward confirmation failed; it is retried on the next request');
    }
  }
}

function collectSenderRewardsForRequest(req, done) {
  const demo = req.session.demo;
  // The holder ID must be in the saved session before it takes anything; otherwise a lost save
  // would leave a marker no session can ever claim back.
  if (!demo.rewardHolderId) {
    demo.rewardHolderId = randomUUID();
    return req.session.save(function(error) {
      if (error) { delete demo.rewardHolderId; return done(); }
      collectSenderRewardsForRequest(req, done);
    });
  }
  collectSenderRewards(demo).then(function(toConfirm) {
    if (!toConfirm.length) return done();
    req.session.save(function(error) {
      if (error) {
        logDiscovery('Session save failed after collecting sender rewards; this session re-collects them');
        return done();
      }
      confirmSenderRewards(demo, toConfirm).then(function() { done(); }, function() { done(); });
    });
  }, function() { done(); });
}

// --- Shared Vouch links --------------------------------------------------------------------------

// "3:42 pm" and "16 Jan 2027" in Singapore time, for a saved offer's expiry.
function singaporeClock(ms) {
  return new Date(ms).toLocaleTimeString('en-SG', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Singapore' });
}
function singaporeDate(ms) {
  return new Date(ms).toLocaleDateString('en-SG', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Singapore' });
}

// Directions to the merchant only: the destination, never an origin, so opening a link asks for no location.
function destinationDirections(merchant, name, address) {
  const walking = merchant ? smartMatchResult.buildWalkingDirections(null, merchant) : null;
  if (walking) return walking.mapsUrl;
  const place = merchant ? smartMatchResult.buildPlaceLink(merchant) : null;
  if (place) return place.mapsUrl;
  const maps = new URL('https://www.google.com/maps/search/');
  maps.searchParams.set('api', '1');
  maps.searchParams.set('query', [name, address].filter(Boolean).join(' '));
  return maps.href;
}

function buildSharedLink(demo, transaction, vouch, token) {
  const journey = demo.currentScanPayment && demo.currentScanPayment.transactionId === transaction.id ? demo.currentScanPayment : null;
  const merchant = findMerchantForDemo(demo, transaction.merchantId) || transaction.merchantSnapshot ||
    (journey && journey.merchantSnapshot) || null;
  const address = (merchant && merchant.address) || transaction.outlet || null;
  return {
    token: token, vouchId: vouch.id, senderKey: demo.vouchSenderKey,
    senderUserId: demo.user.id, senderName: demo.user.name,
    merchantId: transaction.merchantId, merchantName: transaction.merchantName,
    address: address, area: address ? shortAddressText(address) : null,
    // The fictional sample merchant has no place, so it gets no directions.
    directionsUrl: merchant && merchant.demoSample ? null : destinationDirections(merchant, transaction.merchantName, address),
    // A discovered (Google) merchant may be unknown on another instance; this lets it be recognised.
    merchant: merchant && isLiveMerchant(merchant) ? stripOriginFields(merchant) : null,
    tag: vouch.tag, tagLabel: vouch.tagLabel, rewardAmount: vouch.rewardAmount,
    createdAt: getCurrentDateAndTime().iso
  };
}

async function storeSharedLink(vouch) {
  try {
    await sharedVouchStore.saveOffer(vouch.link);
    vouch.linkStored = true;
  } catch (error) {
    logDiscovery('Shared Vouch link could not be stored; it will be retried from the share page');
  }
}

async function loadSharedLink(token) {
  if (typeof token !== 'string' || !/^vouch-[a-z0-9-]{1,80}$/i.test(token)) return null;
  try {
    const offer = await sharedVouchStore.getOffer(token);
    return offer && offer.token === token && typeof offer.merchantId === 'string' ? offer : null;
  } catch (error) {
    logDiscovery('Shared Vouch link could not be read');
    return null;
  }
}

// What a Shared Vouch can promise right now. recordedAmount is the friend's reward fixed on the Vouch when
// it was created (0 when the merchant had no valid offer then) - never a default, never anyone's balance.
// 'open': that amount, subject to the usual eligibility at payment time. 'paused': the merchant itself
// paused its offer. 'none': no reward offer - including when this server is missing the campaign or only
// has it recovered fail-closed, which is never presented as a pause or an ended offer.
function vouchRewardState(campaign, recordedAmount) {
  if (!(Number(recordedAmount) > 0) || !campaign) return 'none';
  if (getCampaignAvailability(campaign, false).available) return 'open';
  return campaign.status !== 'ACTIVE' && !campaign.recoveredAfterRestart ? 'paused' : 'none';
}
function campaignDataMissing(campaign) {
  return !campaign || Boolean(campaign.recoveredAfterRestart && !getCampaignAvailability(campaign, false).available);
}

// The same words and URL for every share method.
function shareContent(merchantName, rewardAmount) {
  return {
    title: 'A Vouch for ' + merchantName,
    // Never the payment amount. "Can earn": the credit depends on a qualifying payment.
    text: rewardAmount > 0
      ? 'I Vouched for ' + merchantName + ' on Vouch. Save the offer and you can earn $' +
        rewardAmount.toFixed(2) + ' credit there with a qualifying NETS payment. A saved offer is valid for one month.'
      : 'I Vouched for ' + merchantName + ' on Vouch.'
  };
}

async function referralCooldownSafe(senderUserId, recipientUserId, merchantId) {
  try { return await isReferralOnCooldown(senderUserId, recipientUserId, merchantId); }
  catch (error) { return false; }
}

// Which state the friend's page is in, using only the existing rules.
async function sharedOfferView(demo, offer) {
  const claim = getEffectiveVouchClaim(demo);
  const mine = claim && claim.token === offer.token ? claim : null;
  // On an instance that has never seen a discovered merchant, the link's own snapshot (written by this
  // server when the Vouch was created) is what identifies it; its campaign is recovered fail-closed.
  const campaign = findCampaign(demo, offer.merchantId) ||
    recoverCampaignFailClosed(demo, offer.merchantId, offer.merchant || null);
  const rewardState = vouchRewardState(campaign, offer.rewardAmount);
  const running = rewardState === 'open';
  let state;
  if (offer.senderUserId === demo.user.id) state = 'own';
  else if (mine && mine.status === 'REDEEMED') state = 'earned';
  else if (await referralCooldownSafe(offer.senderUserId, demo.user.id, offer.merchantId)) state = 'rewarded';
  // Missing state is not a pause: no campaign at all, or one recovered fail-closed because this
  // server lost (or never had) the merchant's offer state. A Vouch made without an offer is 'no-offer'.
  else if (rewardState === 'none') state = Number(offer.rewardAmount) > 0 && campaignDataMissing(campaign) ? 'unavailable' : 'no-offer';
  else if (rewardState === 'paused') state = 'paused';
  else if (mine && mine.status === 'CLAIMED') state = 'saved';
  else if (mine && mine.status === 'EXPIRED') state = 'ended';
  else state = 'available';
  const other = claim && claim.status === 'CLAIMED' && claim.token !== offer.token ? claim : null;
  return {
    state: state, campaign: campaign, running: running, rewardState: rewardState,
    minimumSpend: campaign ? campaign.minimumEligibleSpend : null,
    senderReward: campaign && running ? campaign.senderReferralReward : 0,
    validUntil: mine && mine.expiresAt ? singaporeDate(mine.expiresAt) : null,
    validUntilTime: mine && mine.expiresAt ? singaporeClock(mine.expiresAt) : null,
    replaces: other && (state === 'available' || state === 'ended') ? other : null,
    share: shareContent(offer.merchantName, running ? offer.rewardAmount : 0)
  };
}

// The saved offer, for the rewards page, so it can be found again without the link.
function savedOfferSummary(demo) {
  const claim = getEffectiveVouchClaim(demo);
  if (!claim || (claim.status !== 'CLAIMED' && claim.status !== 'EXPIRED') || !claim.token) return null;
  const campaign = findCampaign(demo, claim.merchantId);
  const rewardState = vouchRewardState(campaign, claim.rewardAmount);
  return {
    token: claim.token, merchantId: claim.merchantId, merchantName: claim.merchantName,
    senderName: claim.senderName || null, rewardAmount: claim.rewardAmount, status: claim.status,
    validUntil: singaporeDate(claim.expiresAt), running: rewardState === 'open',
    paused: rewardState === 'paused', unknown: campaignDataMissing(campaign)
  };
}

// Serialise requests from the same demo session, including double-clicked payments.
// Reload after waiting so two requests cannot spend the same cashback balance.
// The next request runs once this one has finished. A client that left early never sees 'finish', so then the
// queue moves on once the response has ended and any session save it started is complete: an abandoned Smart
// Match request (cancelled when its page moved on) can neither block the session nor be overtaken before its
// spent request budget is saved. A safety timeout guarantees the queue can never stay blocked.
const sessionQueues = new Map();
const SESSION_QUEUE_SAFETY_MS = 15000;

// The queue above only orders requests inside ONE instance, and a session is saved whole. On Vercel an
// older request finishing on another instance would overwrite a newer selection, review or payment, so a
// short shared lock serialises each session across instances too.
const SESSION_LOCK_TTL_MS = 20000;
const SESSION_LOCK_RETRY_MS = 60;
async function lockSession(sessionId) {
  if (!upstashRedis) return null;
  const key = 'lock:sess:' + sessionId;
  const owner = randomUUID();
  // Waiting past the TTL means a holder that died can never fail the next request.
  const giveUpAt = Date.now() + SESSION_LOCK_TTL_MS + 2000;
  for (;;) {
    const result = await upstashRedis.set(key, owner, { nx: true, px: SESSION_LOCK_TTL_MS });
    if (result === 'OK' || result === true) break;
    if (Date.now() >= giveUpAt) throw new Error('Session is busy');
    await new Promise(function(resolve) { setTimeout(resolve, SESSION_LOCK_RETRY_MS); });
  }
  let released = null;
  return function unlock() {
    if (!released) {
      released = (async function() {
        try { if (await upstashRedis.get(key) === owner) await upstashRedis.del(key); }
        catch (error) { console.error('session unlock failed:', error && error.name); }
      }());
    }
    return released;
  };
}

// Shown instead of carrying on with state that could not be read or saved. A payment keeps its amount and
// its journey ID, so trying again can never charge twice.
function sessionRecovery(req, res) {
  const body = req.body || {};
  const payment = req.method === 'POST' && req.path === '/scan/payment' && typeof body.journeyId === 'string';
  res.status(503).set('Cache-Control', 'no-store').render('session-error', {
    payment: payment ? { journeyId: body.journeyId, amount: String(body.amount || ''), useCashback: body.useCashback === 'on' } : null,
    retryUrl: req.method === 'GET' ? req.originalUrl : '/scan'
  });
}

function saveSession(req) {
  return new Promise(function(resolve) {
    req.session.save(function(error) {
      if (error) console.error('session save failed:', error && error.name);
      resolve(!error);
    });
  });
}
app.use(function(req, res, next) {
  const key = req.sessionID;
  if (!sessionQueues.has(key)) sessionQueues.set(key, []);
  const queue = sessionQueues.get(key);
  const queuedAt = Date.now();
  queue.push(run);
  if (queue.length === 1) run();
  function run() {
    let released = false;
    let safety = null;
    let unlock = null;
    function release() {
      if (released) return;
      released = true;
      if (unlock) unlock();
      if (safety) clearTimeout(safety);
      queue.shift();
      if (queue.length) queue[0]();
      else sessionQueues.delete(key);
    }
    res.locals.queueWaitMs = Date.now() - queuedAt;
    let ended = false;
    let saving = null;
    const originalEnd = res.end;
    res.end = function() {
      ended = true;
      const result = originalEnd.apply(this, arguments);
      if (res.destroyed && !res.writableFinished) Promise.resolve(saving).then(release);
      return result;
    };
    res.once('finish', release);
    res.once('close', function() {
      if (res.writableFinished) return release();
      // The client left: wait for this request's own end and save, but never forever.
      safety = setTimeout(release, SESSION_QUEUE_SAFETY_MS);
      if (typeof safety.unref === 'function') safety.unref();
      if (ended) Promise.resolve(saving).then(release);
    });
    lockSession(key).then(function(acquired) {
      unlock = acquired;
      res.locals.unlockSession = acquired;
      req.session.reload(reloaded);
    }).catch(function(error) {
      console.error('session lock failed:', error && error.message);
      sessionRecovery(req, res);
    });
    function reloaded(error) {
      // A new session has nothing to reload; any other failure would leave state read before the lock.
      if (error && error.message !== 'failed to load session') return sessionRecovery(req, res);
      initialiseDemoSession(req);
      const originalSave = req.session.save;
      req.session.save = function(callback) {
        const session = this;
        saving = new Promise(function(resolve) {
          originalSave.call(session, function(error) { resolve(); if (callback) callback(error); });
        });
        return this;
      };
      // A redirect after a change must not overtake the save, or hide that it failed.
      if (req.method === 'POST') {
        const redirect = res.redirect;
        res.redirect = function() {
          const args = arguments;
          saveSession(req).then(function(saved) {
            if (saved) redirect.apply(res, args);
            else sessionRecovery(req, res);
          });
        };
      }
      collectSenderRewardsForRequest(req, function() {
        res.locals.demoUser = req.session.demo.user;
        res.set('Cache-Control', 'no-store');
        next();
      });
    }
  }
});

// Home and persistent Smart Match
app.get('/', function(req, res) { res.redirect('/welcome'); });
// Basic health check: confirms the app is running. Makes no external provider requests.
app.get('/health', function(req, res) {
  // Basic liveness only: no provider requests and no configuration details.
  res.json({ status: 'ok', ts: new Date().toISOString() });
});

app.get('/welcome', function(req, res) { res.render('welcome'); });
app.get('/home', function(req, res) {
  const demo = req.session.demo;
  let recommendation = findMerchantForDemo(demo, demo.selectedMerchantId);
  // A live result needs the browser's origin for its distance, so it is rendered by the result
  // request rather than server-side here; the page shows the loader and the browser posts its origin.
  if (recommendation && isLiveMerchant(recommendation)) recommendation = null;
  res.render('home', {
    ...matchView(demo, recommendation), user: demo.user,
    matchingAgain: req.query.matching === 'again', resetComplete: req.query.reset === 'done',
    homeGreeting: getHomeGreeting(),
    showOnboarding: !demo.hasSetPreferences, locationAttempted: false,
    settingsError: req.query.error === 'invalid'
  });
});

// Onboarding is the CURRENT meal decision only: craving and "Mood today". Dietary restrictions are
// a saved Profile setting and are deliberately not asked here, so an absent dietaryPreference field
// must never be read as "reset it to none" - the saved restriction is kept untouched.
app.post('/setup-preferences', function(req, res) {
  const demo = req.session.demo;
  const mood = req.body.moodCuisine || 'any';
  demo.profile.moodCuisine = normaliseMoodCuisine(mood);
  if (hasField(req.body, 'dietaryPreference') && isValidDietaryPreference(req.body.dietaryPreference)) {
    demo.profile.dietaryPreference = req.body.dietaryPreference;
  } else {
    demo.profile.dietaryPreference = normaliseDietaryPreference(demo.profile.dietaryPreference);
  }
  demo.profile.craving = sanitizeCraving(req.body.craving);
  demo.hasSetPreferences = true;
  demo.selectedMerchantId = null;
  demo.recommendationAccepted = false;
  demo.nearbyMerchants = [];
  demo.nearbyRefreshAttempted = false;
  demo.searchState = null;
  resetMatchContinuation(demo);
  res.redirect('/home');
});

// The visitor's coordinates are never stored by the server. The browser keeps them in memory and posts
// them with each active discovery request (POST /smart-match/result); there is no location endpoint.

// Safe one-line diagnostics for a finished matching request (no keys, no user data).
function logMatchDiagnostics(budget, outcome, extra) {
  const providers = Object.keys(budget.trace.providers).map(function(name) {
    const p = budget.trace.providers[name];
    return name + ' ' + p.calls + 'x/' + p.ms + 'ms' + (p.failed ? ' (' + p.failed + ' failed)' : '');
  }).join(', ') || 'none';
  logDiscovery('SMART MATCH REQUEST ' + budget.elapsed() + 'ms of ' + budget.totalMs + 'ms budget' +
    '\nOutcome: ' + outcome +
    (extra ? '\n' + extra : '') +
    '\nProvider calls: ' + providers +
    (budget.trace.deadlineHit ? '\nDeadline reached: ' + budget.trace.notes.filter(function(n) { return n.indexOf('deadline') === 0; }).join('; ') : ''));
}

// One sanitised line per Smart Match response: stage durations, provider call counts and the status code only.
function logMatchTimings(budget, status) {
  const stages = budget.trace.timings.map(function(t) { return t.name + ' ' + t.ms + 'ms'; }).join(', ');
  logDiscovery('SMART MATCH TIMINGS ' + budget.elapsed() + 'ms, status ' + status + (stages ? ': ' + stages : ''));
}

// Coordinates never travel in a URL: a GET (old bookmarks, prefetch) just returns Home.
app.get('/smart-match/result', function(req, res) { res.redirect('/home'); });

function unknownPriceWouldAdd(profile, pool, demo) {
  if (!budgetIsActive(profile) || profile.includeUnknownPrice === true) return 0;
  if (!pool.some(function(m) { return m.price === null || m.price === undefined; })) return 0;
  const withUnknown = Object.assign({}, profile, { includeUnknownPrice: true });
  const excluded = demo.rejectedMerchantIds.concat(demo.shownMerchantIds);
  const without = getEligibleMerchants(profile, pool, excluded, demo).length;
  return getEligibleMerchants(withUnknown, pool, excluded, demo).length - without;
}

// Plain-language reason for a failed Google request. Only the sanitised note is used (an HTTP status,
// 'timeout', 'deadline' or 'malformed response') - never a key, header, coordinate or response body.
// What the user actually asked for, for empty-state copy: null for "Anything" (no craving, no mood chip).
function skipCloserFlag(demo) { return Boolean(demo.matchContinuation && demo.matchContinuation.skipCloser); }

// Fictional merchants are evaluated in a separate pool and only adopted when one actually satisfies the
// diet, budget and rejection history. Live and fictional pools are never mixed.
// Curated demo merchants that keep this search's exclusions (by their own name, category and featured item).
function curatedPoolFor(exclusions) {
  return copyObjects(fallbackMerchants).filter(function(m) { return !searchDiscovery.exclusionConflict(m, exclusions); });
}

// The fictional fallback keeps the search's constraints: the interpreted dietary requirement and every
// exclusion stay in force for the fallback card and for any "Next closest" inside the fallback pool.
async function tryAutoDemoFallback(demo, origin, profile, reason, intent) {
  const exclusions = intent && intent.exclusions || [];
  const curated = curatedPoolFor(exclusions);
  const result = await getSmartRecommendation(profile, hydratePool(curated, origin), demo.rejectedMerchantIds,
    demo.recommendationFeedback, demo, demo.shownMerchantIds, { skipTooFar: true, deterministic: true, allowRecycle: !demo.matchContinuation });
  if (!result.merchant) return null;
  demo.nearbyMerchants = curated;
  demo.nearbySource = 'local-fallback';
  demo.nearbyDemoFallback = true;
  demo.searchState = null;
  demo.autoFallback = { reason: reason, exclusions: exclusions, dietary: profile.dietaryPreference,
    label: intent && intent.label || null };
  return result;
}

function describeFoodInput(profile) {
  const parts = [];
  if (isSpecificCraving(profile.craving)) parts.push('“' + profile.craving + '”');
  if (isActiveMood(profile.moodCuisine)) parts.push(getMoodCuisineLabel(profile.moodCuisine));
  return parts.length ? parts.join(' · ') : null;
}

function searchDiagnostics(demo, search, origin) {
  const state = search && search.state;
  if (!state) return 'Search: none (curated demo pool or no live search)';
  const intent = search.intent || {};
  const pool = hydratePool(demo.nearbyMerchants, origin);
  return 'Search: ' + (intent.unrestricted ? 'nearby' : 'text') + (intent.source ? ' (' + intent.source + ')' : '') +
    ', rungs done [' + state.rungsDone.join(',') + '] m, requests ' + state.requestsUsed + '/' + searchDiscovery.MAX_DISCOVERY_REQUESTS +
    ', last provider status ' + (state.lastError || 'ok') +
    '\nFunnel: ' + funnelCounts(search.profile, pool, (demo.rejectedMerchantIds || []).concat(demo.shownMerchantIds || []), demo);
}

function describeDiscoveryFailure(note) {
  const text = String(note || '');
  const status = /^HTTP (\d{3})$/.exec(text);
  if (text === 'timeout') return 'Google did not answer in time.';
  if (text === 'deadline') return 'The search ran out of time before Google could be asked again.';
  if (text === 'malformed response') return 'Google sent a reply Vouch could not read.';
  if (status && (status[1] === '401' || status[1] === '403')) return 'Google rejected the request (HTTP ' + status[1] + '). The Places API (New) key may be missing, restricted or not enabled.';
  if (status && status[1] === '429') return 'Google is limiting requests right now (HTTP 429).';
  if (status && status[1] === '400') return 'Google rejected the search request as invalid (HTTP 400).';
  if (status) return 'Google returned an error (HTTP ' + status[1] + ').';
  return 'The request to Google failed before a reply arrived.';
}

function renderMatchEmpty(demo, res, view) {
  return res.render('smart-match-empty', Object.assign({ profile: demo.profile,
    budgetActive: budgetIsActive(demo.profile), showBudget: demo.nearbySource === 'local-fallback' || Boolean(demo.nearbyDemoFallback),
    distanceLimitMetres: profileDistanceLimit(demo.profile),
    distanceAutomatic: !searchDiscovery.hasExplicitDistanceLimit(demo.profile),
    dietaryPreferenceOptions: dietaryPreferenceOptions, moodCuisineOptions: moodCuisineOptions,
    dietaryLabel: getDietaryPreferenceLabel(demo.profile.dietaryPreference),
    continuationExhausted: false, noSuitableMatch: false, noCloserMatch: false, noDeclaredDietary: false,
    unknownPriceExcluded: 0, searchNote: null, discoveryError: false, clarification: null,
    providerUnavailable: false, offerDemo: false, failureReason: null, poolCount: 0, foodSummary: describeFoodInput(demo.profile), serverError: false, budgetBlocked: 0, budgetValue: null,
    locationNotice: false, accuracyNote: null }, view));
}

// Body fields arrive as JSON from the app; plain form encoding delivers the same values as strings.
function bodyNumber(value) {
  if (typeof value === 'number') return value;
  return typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
}
function bodyFlag(value) { return value === true || value === 'true'; }

app.post('/smart-match/result', function(req, res) { return handleMatchResult(req, res, { waitedMs: res.locals.queueWaitMs || 0 }); });

// Interpretation warm-up, sent by the page WHILE it is still acquiring the location (the craving needs no
// coordinates). It fills the per-session intentCache and changes nothing in the session, so the result request
// that follows reuses the answer instead of waiting for Groq after the location arrives. It is skipped whenever
// the result request would not interpret (no live search, a continuation of the current cycle, an accepted or
// already selected card, or staying in an automatic fictional fallback). It is not cancelled when the page
// moves on: a newer request for the same inputs may already be sharing its in-flight call.
app.post('/smart-match/prepare', async function(req, res) {
  const demo = req.session.demo;
  const body = req.body || {};
  const fresh = bodyFlag(body.fresh);
  const signature = searchSignature(demo.profile);
  const live = Boolean(process.env.GOOGLE_PLACES_API_KEY) && !bodyFlag(body.demoMerchants);
  const stayInFallback = Boolean(demo.autoFallback) && !fresh && !demo.recommendationAccepted;
  const continuing = !fresh && demo.searchState && demo.searchState.signature === signature;
  const selected = Boolean(demo.selectedMerchantId) && (!fresh || demo.recommendationAccepted);
  if (!live || stayInFallback || continuing || selected) return res.sendStatus(204);
  const allowUnhandled = bodyFlag(body.continueAnyway) || demo.allowUnhandledFor === signature;
  const budget = requestBudget.createBudget(SMART_MATCH_DEADLINE_MS, 'smart-match-prepare');
  try {
    await requestBudget.runWithBudget(budget, function() { return interpretWithCache(demo, allowUnhandled, req.sessionID); });
  } catch (error) {
    logDiscovery('SMART MATCH PREPARE failed (' + safeErrorLabel(error) + ')');
  } finally {
    budget.finish();
  }
  const groq = budget.trace.providers.groq;
  logDiscovery('SMART MATCH PREPARE ' + budget.elapsed() + 'ms: ' + (groq ? 'interpretation ' + (groq.failed ? 'failed' : 'called') :
    budget.trace.notes.indexOf('interpretation reused') !== -1 ? 'interpretation reused' : 'no model call needed'));
  res.sendStatus(204);
});

async function handleMatchResult(req, res, lock) {
  const demo = req.session.demo;
  const body = req.body || {};
  // After an automatic fictional fallback, continuation requests stay in that pool until the user starts a
  // deliberate new search (Find my match / Retry live search), which sends fresh:true and tries live again.
  const stayInFallback = Boolean(demo.autoFallback) && !bodyFlag(body.fresh) && !demo.recommendationAccepted;
  const demoMerchants = bodyFlag(body.demoMerchants) || stayInFallback;
  const usingDemoLocation = bodyFlag(body.demo) || demoMerchants;
  const latitude = bodyNumber(body.latitude);
  const longitude = bodyNumber(body.longitude);
  const origin = usingDemoLocation ? { latitude: demoLocation.latitude, longitude: demoLocation.longitude } :
    validCoordinates(latitude, longitude) ? { latitude: latitude, longitude: longitude } : null;
  if (!origin) return res.sendStatus(400);
  const accuracy = bodyNumber(body.accuracy);
  const extras = { usingDemoLocation: usingDemoLocation, accuracyMetres: Number.isFinite(accuracy) ? accuracy : null };
  // ONE overall deadline for this request: discovery + interpretation + ranking + card extras.
  const budget = requestBudget.createBudget(SMART_MATCH_DEADLINE_MS);
  if (lock && lock.waitedMs) budget.trace.timings.push({ name: 'lock wait', ms: lock.waitedMs });
  // A client that leaves (a newer search replaced this one) cancels outstanding provider work.
  res.on('close', function() { if (!res.writableEnded) budget.cancel(); });
  // Every response of this route: render, save the session, then send - each stage timed (milliseconds only).
  const renderView = res.render.bind(res);
  res.render = function(view, locals) {
    const renderStarted = Date.now();
    renderView(view, locals, function(error, html) {
      budget.trace.timings.push({ name: 'render', ms: Date.now() - renderStarted });
      if (error) {
        console.error('smart-match/result render error:', error && error.name);
        if (!res.headersSent) res.status(500).send('');
        return;
      }
      const saveStarted = Date.now();
      req.session.save(function() {
        budget.trace.timings.push({ name: 'session save', ms: Date.now() - saveStarted });
        logMatchTimings(budget, res.statusCode);
        res.send(html);
      });
    });
  };
  try {
    await requestBudget.runWithBudget(budget, async function() {
      const live = Boolean(process.env.GOOGLE_PLACES_API_KEY) && !demoMerchants;
      let diagLine = null;   // sanitised funnel counts for development logs
      // Switching between live Google results and the curated demo merchants (an explicit user choice)
      // starts a new cycle: the two pools are never mixed.
      const modeSwitch = !demo.recommendationAccepted && demo.nearbySource !== null &&
        (demoMerchants ? demo.nearbySource === 'google' : demo.nearbySource === 'local-fallback');
      if (modeSwitch) {
        demo.autoFallback = null;
        demo.selectedMerchantId = null; demo.selectedMerchantReason = null; demo.selectedMerchantRelevance = null;
        demo.nearbyMerchants = []; demo.searchState = null; demo.nearbySource = null;
        resetMatchContinuation(demo);
      }
      // A deliberate new "Find my match" starts a fresh search cycle (the origin may have changed);
      // a rejection or "Next closest" continues the current pool.
      if (bodyFlag(body.fresh) && !demo.recommendationAccepted) {
        demo.autoFallback = null;
        demo.selectedMerchantId = null; demo.selectedMerchantReason = null; demo.selectedMerchantRelevance = null;
        demo.nearbyMerchants = []; demo.searchState = null; demo.nearbySource = null;
        resetMatchContinuation(demo);
      }
      let recommendation = hydratePool([findMerchantForDemo(demo, demo.selectedMerchantId)].filter(Boolean), origin)[0] || null;
      let emptyState = demo.matchContinuation && demo.matchContinuation.emptyState || null;
      if (!recommendation && !emptyState) {
        let search = null;
        let matchProfile = demo.profile;
        let discoveryError = false;
        if (!live && !demoMerchants) {
          // No Google key: nothing is substituted. The user may explicitly choose the demo merchants.
          logMatchDiagnostics(budget, 'live discovery not configured');
          return renderMatchEmpty(demo, res, { providerUnavailable: true, offerDemo: true, locationNotice: usingDemoLocation });
        }
        if (!live) {
          const kept = demo.autoFallback || null;
          if (!demo.nearbyMerchants.length || demo.nearbySource !== 'local-fallback') {
            demo.nearbyMerchants = curatedPoolFor(kept && kept.exclusions);
            demo.nearbySource = 'local-fallback';
          }
          // Inside an automatic fallback the original search's requirements still hold.
          if (kept && isActiveRestriction(kept.dietary)) matchProfile = Object.assign({}, demo.profile, { dietaryPreference: kept.dietary });
          demo.nearbyDemoFallback = true;
        } else {
          search = await prepareSearch(demo, { continueAnyway: bodyFlag(body.continueAnyway), cacheScope: req.sessionID });
          if (search.clarification) {
            logMatchDiagnostics(budget, 'clarification - ' + search.clarification.code);
            return renderMatchEmpty(demo, res, { clarification: search.clarification, locationNotice: usingDemoLocation, offerDemo: true,
              accuracyNote: matchView(demo, null, extras).accuracyNote });
          }
          demo.nearbyDemoFallback = false;
          matchProfile = search.profile;
          if (!search.state.rungsDone.length && !demo.nearbyMerchants.length) {
            const outcome = await advanceDiscovery(demo, search, origin, searchDiscovery.MIN_QUALIFYING_CANDIDATES);
            if (!outcome.ok && !demo.nearbyMerchants.length) discoveryError = true;
          }
        }
        let result = { merchant: null };
        if (!discoveryError) {
          const skipTooFar = Boolean(demo.matchContinuation && demo.matchContinuation.skipCloser);
          // What the last rejection means for THIS search (see orderLiveCandidates).
          const lastRejection = getLastFeedback(demo.recommendationFeedback);
          if (search && lastRejection && lastRejection.reason === 'not-relevant' && !lastRejection.handled && demo.matchContinuation) {
            lastRejection.handled = true;
            search.state.tighten = true;
            if (!search.intent.unrestricted) await refineAfterRejection(demo, search, origin, lastRejection);
          }
          const rejectionContext = search ? { broad: Boolean(search.intent.unrestricted), tighten: Boolean(search.state.tighten),
            refined: Boolean(search.state.refinement && search.state.refinement.query) } : null;
          const recommend = function(options) {
            // Re-read for every attempt: a discovery round in between can add tightened places to the pool.
            if (rejectionContext) rejectionContext.tightenSet = tightenedSet(demo.nearbyMerchants, rejectionContext);
            return requestBudget.timed('filter+sort', function() {
              return getSmartRecommendation(matchProfile, hydratePool(demo.nearbyMerchants, origin),
                demo.rejectedMerchantIds, demo.recommendationFeedback, demo, demo.shownMerchantIds,
                Object.assign({ skipTooFar: skipTooFar, rejectionContext: rejectionContext }, options));
            });
          };
          result = await recommend({ allowRecycle: !demo.matchContinuation, deterministic: Boolean(search) });
          recommendation = result.merchant;
          // The nearest candidate repeats the rejected place's narrow type: look once further (within the ladder's limit).
          if (recommendation && result.topDemoted && search && canExtendDiscovery(demo, search)) {
            const outcome = await advanceDiscovery(demo, search, origin, Infinity, { maxRounds: 1 });
            if (outcome.ok) { result = await recommend({ allowRecycle: false, deterministic: true }); recommendation = result.merchant; }
          }
          // Next closest: the existing pool is used first; only then is the remaining request budget spent.
          if (!recommendation && search && !result.noCloserMatch && canExtendDiscovery(demo, search)) {
            const outcome = await advanceDiscovery(demo, search, origin, 1);
            if (!outcome.ok && !demo.nearbyMerchants.length) discoveryError = true;
            else {
              result = await recommend({ allowRecycle: false, deterministic: true });
              recommendation = result.merchant;
            }
          }
        }
        // Automatic, clearly labelled fictional fallback. Real Google results always come first; this only runs
        // when live discovery failed or has nothing left that qualifies. A closer-only dead end, an unknown-price
        // blocker (one-tap opt-in) and a dietary gap among real results keep their own specific screens.
        // Replaced by a newer search: keep what was paid for (pool, requests used), choose nothing, show nothing.
        if (budget.cancelled) {
          if (search && search.state && !search.state.requestsUsed && demo.searchState === search.state) demo.searchState = null;
          logMatchDiagnostics(budget, 'cancelled - the client left before a result');
          await new Promise(function(resolve) { req.session.save(function() { resolve(); }); });
          return res.end();
        }
        let fallbackTried = false;
        if (!recommendation && live && search) {
          const livePool = hydratePool(demo.nearbyMerchants, origin);
          const closerOnly = !skipCloserFlag(demo) && Boolean(result.noCloserMatch);
          const priceBlocked = !discoveryError && unknownPriceWouldAdd(matchProfile, livePool, demo) > 0;
          const dietBlocked = !discoveryError && matchProfile.dietaryPreference !== 'none' && livePool.length > 0;
          if (!closerOnly && !priceBlocked && !dietBlocked) {
            fallbackTried = true;
            logMatchDiagnostics(budget, 'live ' + (discoveryError ? 'discovery failed' : 'results exhausted') + ' - trying fictional demo fallback',
              searchDiagnostics(demo, search, origin));
            const fb = await tryAutoDemoFallback(demo, origin, matchProfile, discoveryError ?
              describeDiscoveryFailure(search.state && search.state.lastError) :
              'Google returned no places that qualify for this search within your distance and filters.', search.intent);
            if (fb) { result = fb; recommendation = fb.merchant; discoveryError = false; }
          }
        }
        if (search) diagLine = searchDiagnostics(demo, search, origin);
        if (recommendation) {
          resetMatchContinuation(demo);
          demo.selectedMerchantId = recommendation.id;
          demo.selectedMerchantReason = result.reason;
          demo.selectedMerchantRelevance = result.relevance || null;
          if (!demo.shownMerchantIds.includes(recommendation.id)) {
            demo.shownMerchantIds.push(recommendation.id);
            bumpCampaignMetric(demo, recommendation.id, 'smartMatchShown');
          }
        } else if (discoveryError) {
          logMatchDiagnostics(budget, 'discovery failed', searchDiagnostics(demo, search, origin));
          return renderMatchEmpty(demo, res, { discoveryError: true, offerDemo: !fallbackTried, fallbackTried: fallbackTried, locationNotice: usingDemoLocation,
            failureReason: describeDiscoveryFailure(search && search.state && search.state.lastError) });
        } else {
          const lastFeedback = getLastFeedback(demo.recommendationFeedback);
          const state = search && search.state;
          
          const skipCloser = Boolean(demo.matchContinuation && demo.matchContinuation.skipCloser);
          const searched = state ? Math.max.apply(null, state.rungsDone.concat(Object.keys(state.familyRadius || {})
            .map(function(k) { return state.familyRadius[k]; })).concat([0])) : 0;
          const limitMetres = profileDistanceLimit(demo.profile);
          emptyState = {
            continuationExhausted: Boolean(demo.matchContinuation),
            noSuitableMatch: Boolean(result.noSuitableMatch),
            noCloserMatch: !skipCloser && Boolean(result.noCloserMatch || (lastFeedback && lastFeedback.reason === 'too-far')),
            noDeclaredDietary: Boolean(result.noDeclaredDietary || (search && matchProfile.dietaryPreference !== 'none')),
            unknownPriceExcluded: unknownPriceWouldAdd(matchProfile, hydratePool(demo.nearbyMerchants, origin), demo),
            budgetValue: budgetIsActive(matchProfile) ? matchProfile.budget : null,
            poolCount: demo.nearbyMerchants.length,
            fallbackTried: fallbackTried,
            canBroaden: isSpecificCraving(demo.profile.craving),
            foodSummary: describeFoodInput(demo.profile),
            // Accurate metadata, and never a claim of completeness: Google returns at most 20 places per request.
            // What was asked, never what exists: a radius searched is not proof of coverage.
            searchNote: state && state.requestsUsed
              ? 'Asked Google up to ' + searched.toLocaleString('en-US') + ' m (' + state.requestsUsed + ' request' +
                (state.requestsUsed === 1 ? '' : 's') + '). ' +
                (searched < limitMetres ? 'Your distance limit allows up to ' + limitMetres.toLocaleString('en-US') + ' m. ' : '') +
                'Google returns at most 20 places per request, so this is not a complete list.' : null
          };
          // A terminal continuation result survives refreshes until the inputs or sequence change.
          if (demo.matchContinuation) demo.matchContinuation.emptyState = emptyState;
        }
        if (recommendation) recommendation = hydratePool([findMerchantForDemo(demo, recommendation.id) || recommendation], origin)[0];
      }
      if (!recommendation) {
        logMatchDiagnostics(budget, emptyState.noCloserMatch ? 'empty - no closer match' :
          emptyState.noDeclaredDietary ? 'empty - no merchant has listed this dietary option' :
          'empty - no candidates in constraints', diagLine);
        return renderMatchEmpty(demo, res, Object.assign({ locationNotice: matchView(demo, null, extras).locationNotice, offerDemo: !demoMerchants && !emptyState.fallbackTried,
          accuracyNote: matchView(demo, null, extras).accuracyNote }, emptyState));
      }
      logMatchDiagnostics(budget, 'selected (' + (isLiveMerchant(recommendation) ? 'live' : 'demo') + ')', diagLine);
      res.render('smart-match-card', matchView(demo, recommendation, extras));
    });
  } catch (err) {
    // Name, message and the first stack frames only: no request body, so no coordinates or keys.
    console.error('smart-match/result error:', err && err.name, err && err.message,
      String(err && err.stack || '').split('\n').slice(1, 3).join(' | '));
    if (!res.headersSent) {
      res.status(500);
      renderMatchEmpty(req.session.demo, res, { serverError: true, offerDemo: true });
    }
  } finally {
    budget.finish();
  }
}

// Customer-facing dietary badges. They state ONLY what the registered merchant itself listed. All
// verification and certification wording was removed along with the research system, deliberately:
// nothing here is checked on the merchant's behalf. Returns null when the merchant listed nothing
// relevant to the customer's active restriction.
const DIETARY_BADGES = { halal: 'Halal', vegetarian: 'Vegetarian options', vegan: 'Vegan options' };
const DIETARY_SOURCE_NOTE = 'Dietary information provided by the merchant.';

// Every capability this merchant listed, strongest-first, for the result card.
function merchantDietaryBadges(merchant) {
  const capabilities = merchantDietaryCapabilities(merchant);
  return DIETARY_CAPABILITY_KEYS.filter(function(key) { return capabilities[key]; })
    .map(function(key) { return { tone: key, label: DIETARY_BADGES[key] }; });
}

// The badge for the customer's ACTIVE restriction, shown with the merchant-provided note.
function resultDietaryTag(merchant, dietaryPreference) {
  if (!merchant || !isActiveRestriction(dietaryPreference)) return null;
  if (!merchantDeclaresDiet(merchant, dietaryPreference)) return null;
  const capabilities = merchantDietaryCapabilities(merchant);
  // A vegetarian diner matched by a vegan kitchen sees the capability actually listed.
  const key = capabilities[dietaryPreference] ? dietaryPreference :
    (dietaryPreference === 'vegetarian' && capabilities.vegan ? 'vegan' : dietaryPreference);
  return { tone: key, label: DIETARY_BADGES[key], note: DIETARY_SOURCE_NOTE };
}

// Optional merchant photo (GOOGLE_PLACE_PHOTOS_ENABLED=true only; otherwise 204 with no provider call).
// Both routes serve the visitor's CURRENTLY selected live merchant only. The photo name is never stored: the
// info route looks it up, the browser passes it straight to the image route, which re-checks that it
// belongs to the selected merchant's own Place ID.
// Google's caching rules for photo content are unverified, so neither photo route is ever cached.
app.use(['/smart-match/photo-info', '/smart-match/photo'], function(req, res, next) {
  res.set('Cache-Control', 'no-store');
  next();
});

function selectedPhotoMerchant(req) {
  const merchant = findMerchantForDemo(req.session.demo, req.session.demo.selectedMerchantId);
  return merchant && merchant.id === req.params.merchantId && isLiveMerchant(merchant) ? merchant : null;
}

app.get('/smart-match/photo-info/:merchantId', async function(req, res) {
  const merchant = selectedPhotoMerchant(req);
  if (!merchant) return res.sendStatus(404);
  if (!smartMatchResult.photosEnabled()) return res.sendStatus(204);
  const photo = await smartMatchResult.lookupMerchantPhoto(merchant, process.env.GOOGLE_PLACES_API_KEY);
  if (!photo) return res.sendStatus(204);
  res.json({ src: '/smart-match/photo/' + encodeURIComponent(merchant.id) + '?n=' + encodeURIComponent(photo.name),
    attributions: photo.attributions });
});

app.get('/smart-match/photo/:merchantId', async function(req, res) {
  const merchant = selectedPhotoMerchant(req);
  if (!merchant) return res.sendStatus(404);
  if (!smartMatchResult.photosEnabled()) return res.sendStatus(204);
  const name = typeof req.query.n === 'string' ? req.query.n : '';
  const image = await smartMatchResult.fetchMerchantPhotoBytes(merchant, name, process.env.GOOGLE_PLACES_API_KEY);
  if (!image) return res.sendStatus(404);
  res.set({ 'Content-Type': image.type, 'X-Content-Type-Options': 'nosniff' });
  res.send(image.body);
});

// Plain HTML fallback for visitors with JavaScript disabled.
app.get('/smart-match/static', async function(req, res) {
  const demo = req.session.demo;
  if (!demo.selectedMerchantId) {
    demo.nearbyMerchants = copyObjects(fallbackMerchants);
    demo.nearbySource = 'local-fallback';
    demo.nearbyDemoFallback = true;
    demo.searchState = null;
    const result = await getSmartRecommendation(demo.profile, demo.nearbyMerchants,
      demo.rejectedMerchantIds, demo.recommendationFeedback, demo, demo.shownMerchantIds);
    const merchant = result.merchant;
    if (merchant) {
      demo.selectedMerchantId = merchant.id;
      demo.selectedMerchantReason = result.reason;
      demo.selectedMerchantRelevance = result.relevance || null;
      if (!demo.shownMerchantIds.includes(merchant.id)) {
        demo.shownMerchantIds.push(merchant.id);
        bumpCampaignMetric(demo, merchant.id, 'smartMatchShown');
      }
    }
  }
  res.redirect('/home');
});

app.get('/recommendation', function(req, res) { res.redirect('/home'); });
app.get('/recommendation/reject', function(req, res) { res.redirect('/home#feedback'); });
app.post('/recommendation/reject', function(req, res) {
  const demo = req.session.demo;
  const merchant = findMerchantForDemo(demo, demo.selectedMerchantId);
  if (!merchant || req.body.merchantId !== merchant.id ||
      !isValidRejectionReason(req.body.reason)) {
    if (req.get('X-Requested-With') === 'smart-match') return res.status(409).send('Refresh Home and try again.');
    return res.redirect('/home');
  }
  if (!demo.rejectedMerchantIds.includes(merchant.id)) demo.rejectedMerchantIds.push(merchant.id);
  demo.matchContinuation = { rejectedId: merchant.id, attempted: false };
  demo.recommendationFeedback.push({ merchantId: merchant.id, reason: req.body.reason,
    category: merchant.category, price: merchant.price,
    // A live merchant's distance depends on the visitor's origin, so it is recomputed, never stored.
    distanceMinutes: isLiveMerchant(merchant) ? null : merchant.distanceMinutes,
    distanceMetres: !isLiveMerchant(merchant) && Number.isFinite(merchant.distanceMetres) ? merchant.distanceMetres : null,
    distanceLabel: isLiveMerchant(merchant) ? null : merchant.distanceLabel || null, cuisineTags: merchantCuisineTags(merchant),
    specificType: specificPlaceType(merchant), relevanceEvidence: merchant.relevanceEvidence || null });
  demo.selectedMerchantId = null;
  demo.recommendationAccepted = false;
  logDiscovery('Rejected: ' + merchant.id + '\nReason: ' + req.body.reason +
    '\nShown history size: ' + demo.shownMerchantIds.length + '\nContinuation: rerank unseen, then at most one uncached search');
  if (req.get('X-Requested-With') === 'smart-match') return res.sendStatus(204);
  res.redirect('/home?matching=again');
});

function restartMatch(req, res) {
  const demo = req.session.demo;
  demo.selectedMerchantId = null;
  demo.recommendationAccepted = false;
  // Issue 3: session-level shown history survives a restart - a merchant already shown must not
  // immediately reappear just because the user pressed "Try again". Pool-exhaustion recycling
  // (in getSmartRecommendation) is what allows a controlled repeat, not clearing this array.
  if (req.path === '/recommendation/try-again') {
    demo.nearbyRefreshAttempted = false;
    resetMatchContinuation(demo);
  }
  if (req.path === '/recommendation/widen-distance') {
    // Doubles an explicit limit, up to the 10,000 m maximum; the automatic limit is already the maximum.
    const limit = profileDistanceLimit(demo.profile);
    if (limit < searchDiscovery.MAX_DISTANCE_METRES) {
      const wider = Math.min(searchDiscovery.MAX_DISTANCE_METRES, limit * 2);
      demo.profile.maxDistanceMetres = wider >= searchDiscovery.MAX_DISTANCE_METRES ? null : wider;
    }
    resetMatchContinuation(demo);
    demo.nearbyMerchants = [];
    demo.searchState = null;
    demo.nearbyRefreshAttempted = false;
  }
  res.redirect('/home?matching=again');
}
// After "Too far" found nothing closer: carry on with the remaining nearby options (farther ones), then
// permitted expansion. The pool, rejections and every filter are kept; only the closer-only rule is lifted.
app.post('/recommendation/other-options', function(req, res) {
  const demo = req.session.demo;
  const previous = demo.matchContinuation || {};
  demo.matchContinuation = { rejectedId: previous.rejectedId || null, attempted: false, skipCloser: true };
  demo.selectedMerchantId = null;
  demo.recommendationAccepted = false;
  res.redirect('/home?matching=again');
});
// Explicit broader search for a specific dish: the dish is dropped, every other filter (diet, budget, unknown-price
// opt-in, distance, rejections) is kept. The changed search signature starts a new discovery cycle.
app.post('/recommendation/broaden', function(req, res) {
  const demo = req.session.demo;
  demo.profile.craving = '';
  demo.autoFallback = null;
  demo.selectedMerchantId = null;
  demo.recommendationAccepted = false;
  demo.nearbyMerchants = []; demo.searchState = null; demo.nearbySource = null;
  resetMatchContinuation(demo);
  res.redirect('/home?matching=again');
});
app.post('/recommendation/next', restartMatch);
app.post('/recommendation/try-again', restartMatch);
app.post('/recommendation/widen-distance', restartMatch);

// ---------------------------------------------------------------------------
// Payment selection: WHO is being paid. Smart Match "Choose this" (and a saved Shared Vouch offer) select
// a merchant; with no selection the Scan tab shows the fixed sample merchant. Everything downstream
// (generic demo QR, payment review, receipt, Vouch) is the same for both. The merchant is a snapshot kept in the session itself - the durable,
// shared session store on Vercel - so a request reaching another instance, whose process-local
// discovered-merchant registry and campaigns may never have seen this place, still pays the right
// merchant. Distances are origin-relative and are never stored.
// ---------------------------------------------------------------------------
const PAYMENT_SELECTION_TTL_MS = 30 * 60 * 1000;

function selectPaymentMerchant(demo, merchant, source) {
  demo.paymentSelection = { merchant: stripOriginFields(merchant), source: source, selectedAt: Date.now() };
  // A review left open for a DIFFERENT merchant is dropped, so switching merchants never pays the old one.
  // So is a finished journey (left without Done or Vouch): it would answer Scan with the old receipt.
  const pending = demo.currentScanPayment;
  if (pending && (pending.status !== 'MERCHANT_FOUND' || pending.merchantId !== merchant.id)) demo.currentScanPayment = null;
}

function claimMerchant(demo, claim) {
  return findMerchantForDemo(demo, claim.merchantId) || claim.merchant ||
    { id: claim.merchantId, merchantName: claim.merchantName, address: claim.address || '' };
}

// The merchant this visitor is paying now: { merchant, source }, { expired: true } or null.
// A saved Shared Vouch offer counts as a selection of its merchant; whichever was chosen last wins.
function currentPaymentSelection(demo) {
  const claim = getEffectiveVouchClaim(demo);
  const activeClaim = claim && claim.status === 'CLAIMED' &&
    Date.now() - Date.parse(claim.claimedAt) <= PAYMENT_SELECTION_TTL_MS ? claim : null;
  const selection = demo.paymentSelection;
  const fresh = selection && selection.merchant && Date.now() - selection.selectedAt <= PAYMENT_SELECTION_TTL_MS ? selection : null;
  if (activeClaim && (!fresh || Date.parse(activeClaim.claimedAt) >= fresh.selectedAt)) {
    return { merchant: claimMerchant(demo, activeClaim), source: 'shared-vouch' };
  }
  if (fresh) return fresh;
  if (selection && selection.merchant) return { expired: true };
  // Sessions from before payment selections existed: an accepted Smart Match is still honoured.
  if (selection === undefined && demo.recommendationAccepted && demo.selectedMerchantId) {
    const merchant = findMerchantForDemo(demo, demo.selectedMerchantId);
    if (merchant) return { merchant: merchant, source: 'smart-match' };
  }
  return null;
}

// A merchant this visitor can pay by id: the sample merchant, their own Smart Match pool, the shipped
// demo merchants, or a place this server itself recorded (discovery, or a shared Vouch link).
function selectableMerchant(demo, merchantId) {
  if (typeof merchantId !== 'string' || !merchantId) return null;
  return findMerchantForDemo(demo, merchantId);
}

// The merchant a QR tap / payment review is for, and how the visitor got here.
function resolvePaymentMerchant(demo, merchantId) {
  const selection = currentPaymentSelection(demo);
  if (selection && selection.merchant && selection.merchant.id === merchantId) {
    return { merchant: selection.merchant, source: selection.source };
  }
  // "Scan to pay" on a saved offer, any time before it expires: the offer itself says who is paid.
  const claim = getEffectiveVouchClaim(demo);
  if (claim && claim.status === 'CLAIMED' && claim.merchantId === merchantId) {
    return { merchant: claimMerchant(demo, claim), source: 'shared-vouch' };
  }
  const merchant = selectableMerchant(demo, merchantId);
  if (!merchant) return { error: selection && selection.expired ? 'expired' : 'invalid' };
  const legacySmartMatch = demo.paymentSelection === undefined && demo.recommendationAccepted && demo.selectedMerchantId === merchant.id;
  return { merchant: merchant, source: legacySmartMatch ? 'smart-match' : 'scan' };
}

function newScanJourney(merchant, source) {
  return {
    id: 'scan-' + randomUUID(), source: 'scan',
    attributionSource: source === 'smart-match' ? 'smart-match' : 'scan',
    merchantId: merchant.id, merchantName: merchant.merchantName, outlet: merchant.address,
    // Kept so the Vouch link can carry a discovered merchant's identity to other instances.
    merchantSnapshot: isLiveMerchant(merchant) ? stripOriginFields(merchant) : null,
    enteredAmount: null, status: 'MERCHANT_FOUND', transactionId: null,
    cashbackUsed: 0, netsPaid: 0, cashbackAwarded: 0, vouchDecision: 'pending'
  };
}

// Reward terms are only ever this instance's own campaign, or one recovered fail-closed from the
// selection snapshot (today's reward slots treated as used). Never invented, never reset.
function paymentCampaign(demo, merchant) {
  return findCampaign(demo, merchant.id) || recoverCampaignFailClosed(demo, merchant.id, merchant);
}

app.post('/recommendation/accept', function(req, res) {
  const demo = req.session.demo;
  const merchant = findMerchantForDemo(demo, demo.selectedMerchantId);
  if (!merchant || merchant.id !== req.body.merchantId ||
      !merchantMatchesProfile(merchant, demo.profile, { ignoreDistance: isLiveMerchant(merchant) })) {
    return res.redirect('/home?error=offer');
  }
  // The merchant is valid, so the visitor can always go on to pay. Whether a reward is still on offer is
  // decided on the payment review from this instance's own campaign (or none: no reward promised).
  if (!demo.recommendationAccepted) bumpCampaignMetric(demo, merchant.id, 'smartMatchAccepted');
  demo.recommendationAccepted = true;
  selectPaymentMerchant(demo, merchant, 'smart-match');
  res.redirect('/scan');
});

// Preorder payment is retired. In-store Scan is the only payment entry.
app.get('/payment', function(req, res) { res.redirect('/scan'); });
app.post('/payment', function(req, res) { res.redirect('/scan'); });

// Standalone scan: merchant identity -> amount and cashback -> Pay.
app.get('/scan', function(req, res) {
  const demo = req.session.demo;
  const scan = demo.currentScanPayment;
  if (scan && scan.status === 'MERCHANT_FOUND') return res.redirect('/scan/payment');
  if (scan && scan.status === 'PAID') {
    const transaction = getOwnedTransaction(demo, scan.transactionId);
    if (!transaction) return transactionNotFound(res);
    return res.redirect(receiptUrl(transaction));
  }
  // The merchant chosen on Home (or a saved Shared Vouch offer); otherwise the fixed sample merchant.
  const selection = currentPaymentSelection(demo);
  const expired = Boolean(selection && selection.expired);
  if (expired) demo.paymentSelection = null;
  const chosen = selection && selection.merchant ? selection : { merchant: DEMO_CAFE, source: 'sample' };
  const errorMessages = {
    invalid: 'We couldn’t find that merchant. Choose again from Home, or pay the demo merchant below.',
    expired: 'Your merchant selection expired. Choose again from Home, or pay the demo merchant below.',
    stale: 'That payment screen was out of date, so nothing was paid. Check the merchant below.',
    offer: 'Please choose a merchant again from Home, or pay the demo merchant below.'
  };
  res.render('scan', {
    errorMessage: errorMessages[req.query.error] || (expired ? errorMessages.expired : null),
    selected: chosen.merchant,
    selectionSource: chosen.source,
    demoSample: chosen.merchant.id === DEMO_CAFE.id
  });
});
// The generic demo QR: it only simulates scanning. WHO is paid is the selected merchant, posted back
// as merchantId and checked against the selection. Tapping never confirms a payment.
app.post('/scan', function(req, res) {
  const demo = req.session.demo;
  const resolved = resolvePaymentMerchant(demo, req.body.merchantId);
  if (resolved.error) return res.redirect('/scan?error=' + resolved.error);
  const merchant = resolved.merchant;
  if (req.body.campaignId && req.body.campaignId !== merchant.id + '-campaign') return res.redirect('/scan?error=invalid');
  const existing = demo.currentScanPayment;
  if (existing && existing.status === 'PAID' && existing.merchantId === merchant.id) return res.redirect('/vouch/' + existing.transactionId);
  if (existing && existing.status === 'MERCHANT_FOUND' && existing.merchantId === merchant.id) return res.redirect('/scan/payment');
  const campaign = paymentCampaign(demo, merchant);
  demo.currentScanPayment = newScanJourney(merchant, resolved.source);
  if (campaign) campaign.metrics.scans += 1;
  res.redirect('/scan/payment?m=' + encodeURIComponent(merchant.id));
});
app.get('/scan/payment', async function(req, res) {
  const demo = req.session.demo;
  let scan = demo.currentScanPayment;

  // A review whose session state was lost (or already completed) is rebuilt from ?m= - but only for the
  // merchant this visitor actually selected, never a substitute.
  if ((!scan || scan.status === 'COMPLETE') && req.query.m) {
    const resolved = resolvePaymentMerchant(demo, String(req.query.m));
    if (resolved.error) return res.redirect('/scan?error=' + resolved.error);
    paymentCampaign(demo, resolved.merchant);
    scan = newScanJourney(resolved.merchant, resolved.source);
    demo.currentScanPayment = scan;
    if (!await saveSession(req)) return sessionRecovery(req, res);
  }

  if (!scan || scan.status === 'COMPLETE') return res.redirect('/scan');
  if (scan.transactionId) {
    const existingTransaction = getOwnedTransaction(demo, scan.transactionId);
    if (existingTransaction) return res.redirect(receiptUrl(existingTransaction));
  }
  const claim = getEffectiveVouchClaim(demo);
  const matchingSharedClaim = claim && claim.status === 'CLAIMED' && claim.merchantId === scan.merchantId;
  const sharedClaim = matchingSharedClaim && claim.senderUserId !== claim.recipientUserId &&
    !(await referralCooldownSafe(claim.senderUserId, claim.recipientUserId, scan.merchantId)) ? claim : null;
  res.render('payment', { journey: scan, scan: true,
    merchantCredit: getMerchantCredit(demo, scan.merchantId),
    campaign: findCampaignForMerchant({ id: scan.merchantId }, demo),
    sharedClaim: sharedClaim,
    dailyRewardEarned: hasEarnedNormalRewardToday(demo, scan.merchantId) && !sharedClaim,
    error: req.query.error === 'amount' ? 'Enter $0.01–$1,000 with no more than two decimal places.' :
      req.query.error === 'stale' ? 'That payment screen was out of date, so nothing was paid. Check the merchant below.' : null });
});
app.post('/scan/payment', async function(req, res) {
  const demo = req.session.demo;
  // The unique scan journey ID is the payment-attempt token submitted by the form.
  const processedId = demo.processedPaymentAttempts[req.body.journeyId];
  if (processedId) {
    const processed = getOwnedTransaction(demo, processedId);
    if (processed) {
      await persistReferral(processed);
      return res.redirect(receiptUrl(processed));
    }
  }
  const scan = demo.currentScanPayment;
  // An out-of-date screen pays nothing, and says so.
  if (!scan || req.body.journeyId !== scan.id) {
    return res.redirect(scan && scan.status === 'MERCHANT_FOUND' ? '/scan/payment?error=stale' : '/scan?error=stale');
  }
  if (scan.transactionId) {
    const existingTransaction = getOwnedTransaction(demo, scan.transactionId);
    if (!existingTransaction) return transactionNotFound(res);
    return res.redirect(receiptUrl(existingTransaction));
  }
  const amount = parsePaymentAmount(req.body.amount);
  if (amount === null) {
    scan.amountDraft = String(req.body.amount || '').slice(0, 12);
    return res.redirect('/scan/payment?error=amount');
  }
  delete scan.amountDraft;
  scan.enteredAmount = amount;
  // The 30-day sender/friend/merchant record is RESERVED atomically before the payment is recorded,
  // so two payments racing in different sessions or instances cannot both earn the Shared Vouch
  // reward. If this payment then doesn't earn it (spend too low, budget, paused), the reservation is
  // released. If the store can't be reached the payment still goes through, failing closed: no
  // Shared Vouch reward on an unknown record.
  const claim = getEffectiveVouchClaim(demo);
  let referralOnCooldown = false;
  let reservation = null;
  if (claim && claim.status === 'CLAIMED' && claim.merchantId === scan.merchantId &&
      claim.senderUserId !== claim.recipientUserId) {
    const key = referralCooldownKey(claim.senderUserId, claim.recipientUserId, scan.merchantId);
    const at = Date.now();
    try {
      if (await sharedVouchStore.reserveReferral(key, at)) reservation = { key: key, at: at };
      else referralOnCooldown = true;
    } catch (error) {
      logDiscovery('Shared Vouch referral record unavailable; this payment earns no Shared Vouch reward');
      referralOnCooldown = true;
    }
  }
  const transaction = recordPayment(demo, scan, amount, req.body.useCashback === 'on',
    { referralOnCooldown: referralOnCooldown, referralAt: reservation ? reservation.at : null });
  if (reservation && !transaction.referral) {
    try { await sharedVouchStore.releaseReferral(reservation.key, reservation.at); }
    catch (error) { logDiscovery('Shared Vouch referral reservation could not be released; it stays in place'); }
  }
  // The selection has been paid: the next Scan starts from the sample merchant.
  if (demo.paymentSelection && demo.paymentSelection.merchant && demo.paymentSelection.merchant.id === scan.merchantId) demo.paymentSelection = null;
  // Home offers "Choose this" again rather than "Scan when you arrive" for a visit already paid.
  if (demo.selectedMerchantId === scan.merchantId) demo.recommendationAccepted = false;
  // The payment must be saved before anything about it is written to the shared store or promised.
  if (!await saveSession(req)) {
    if (reservation && transaction.referral) {
      try { await sharedVouchStore.releaseReferral(reservation.key, reservation.at); }
      catch (error) { logDiscovery('Shared Vouch referral reservation could not be released; it stays in place'); }
    }
    return sessionRecovery(req, res);
  }
  await persistReferral(transaction);
  res.redirect(receiptUrl(transaction));
});
// "Scan another merchant": drops the open review and the selection, back to the sample merchant.
// A paid journey is never touched.
app.post('/scan/cancel', function(req, res) {
  const demo = req.session.demo;
  const pending = demo.currentScanPayment;
  if (pending && pending.status === 'MERCHANT_FOUND' && (!req.body.journeyId || req.body.journeyId === pending.id)) demo.currentScanPayment = null;
  if (!pending || pending.status !== 'PAID') {
    const selection = demo.paymentSelection;
    // Leaving the Home pick: Home offers "Choose this" again, rather than a "Scan when you arrive" that
    // would now open the sample merchant.
    if (selection && selection.source === 'smart-match' && selection.merchant && selection.merchant.id === demo.selectedMerchantId) {
      demo.recommendationAccepted = false;
    }
    demo.paymentSelection = null;
  }
  res.redirect('/scan');
});

// Receipts always identify a transaction, never a global latest payment.
app.get('/payment-success', function(req, res) { res.redirect('/home'); });
app.get('/payment-success/:id', async function(req, res) {
  const demo = req.session.demo;
  const transaction = getOwnedTransaction(demo, req.params.id);
  if (!transaction) return transactionNotFound(res);
  await persistReferral(transaction);
  res.render('payment-success', { transaction: transaction, canVouch: canVouch(transaction), vouchTags: vouchTags });
});

app.get('/order', function(req, res) { res.redirect('/home'); });
app.get('/order/state', function(req, res) { res.json({ id: null, status: null }); });
app.get('/collection', function(req, res) { res.redirect('/home'); });
app.post('/collection', function(req, res) { res.redirect('/home'); });

// Payment-Verified Vouches: one decision per transaction.
app.get('/vouch', function(req, res) { res.redirect('/home'); });
app.get('/vouch/:id', function(req, res) {
  const transaction = getOwnedTransaction(req.session.demo, req.params.id);
  if (!transaction) return transactionNotFound(res);
  if (!canVouch(transaction) || transaction.vouchDecision === 'skipped') return res.redirect('/home');
  if (transaction.vouchDecision === 'created') return res.redirect('/vouch/' + transaction.id + '/success');
  res.render('vouch', { transaction: transaction, vouchTags: vouchTags,
    tagError: req.query.error === 'tag' });
});
app.post('/vouch/:id', async function(req, res) {
  const demo = req.session.demo;
  const transaction = getOwnedTransaction(demo, req.params.id);
  if (!transaction) return transactionNotFound(res);
  if (!canVouch(transaction)) return res.redirect('/home');
  if (transaction.vouchDecision === 'pending' && req.body.action === 'create') {
    const number = demo.nextVouchNumber++;
    const shareToken = 'vouch-' + number + '-' + Date.now().toString(36);
    const tag = isValidVouchTag(req.body.tag) ? req.body.tag : null;
    const vouch = {
      id: 'vouch-' + number, user: demo.user.name,
      merchantId: transaction.merchantId, merchantName: transaction.merchantName,
      transactionId: transaction.id, date: getCurrentDateAndTime().date,
      status: 'Completed', verifiedStatus: 'Payment-Verified (Simulated)',
      tag: tag, tagLabel: tag ? getVouchTagLabel(tag) : 'Payment-Verified', shareToken: shareToken
    };
    const campaign = findCampaign(demo, transaction.merchantId);
    if (!demo.vouchSenderKey) demo.vouchSenderKey = randomUUID();
    // The link carries everything the friend's page needs, fixed at creation: the reward amount,
    // the merchant's identity and destination. No payment amount, and no location of the sender.
    // The friend's reward is this merchant's own offer terms, recorded now - or none (0) when this server
    // has no verified campaign for it (missing, or only recovered fail-closed). Never a default amount,
    // never anyone's balance. Whether it can be earned (running, limits, minimum spend) is checked later.
    vouch.rewardAmount = campaign && !campaign.recoveredAfterRestart ? campaign.rewardAmount : 0;
    vouch.link = buildSharedLink(demo, transaction, vouch, shareToken);
    vouch.linkStored = false;
    demo.paymentVerifiedVouches.unshift(vouch);
    transaction.vouchCreated = true;
    setVouchDecision(demo, transaction, 'created');
    await storeSharedLink(vouch);
  } else if (transaction.vouchDecision === 'pending' && req.body.action === 'skip') {
    setVouchDecision(demo, transaction, 'skipped');
  }
  if (transaction.vouchDecision === 'created') return res.redirect('/vouch/' + transaction.id + '/success');
  if (transaction.vouchDecision === 'pending') return res.redirect('/vouch/' + transaction.id);
  res.redirect('/home');
});
app.get('/vouch/:id/success', async function(req, res) {
  const demo = req.session.demo;
  const transaction = getOwnedTransaction(demo, req.params.id);
  if (!transaction) return transactionNotFound(res);
  if (transaction.vouchDecision !== 'created') return res.redirect('/home');
  let vouch = null;
  for (let i = 0; i < demo.paymentVerifiedVouches.length; i++) {
    if (demo.paymentVerifiedVouches[i].transactionId === transaction.id) vouch = demo.paymentVerifiedVouches[i];
  }
  if (!vouch) return res.redirect('/home');
  if (vouch.link && !vouch.linkStored) await storeSharedLink(vouch);
  const campaign = findCampaign(demo, transaction.merchantId);
  // Only the amount recorded on this Vouch is ever offered to the friend.
  const rewardAmount = typeof vouch.rewardAmount === 'number' ? vouch.rewardAmount : 0;
  const rewardState = vouchRewardState(campaign, rewardAmount);
  const running = rewardState === 'open';
  res.render('vouch-success', { transaction: transaction, vouch: vouch,
    sharePath: '/offers/' + vouch.shareToken,
    linkReady: !vouch.link || vouch.linkStored,
    rewardAmount: rewardAmount, running: running, rewardState: rewardState,
    senderReward: campaign && running ? campaign.senderReferralReward : 0,
    minimumSpend: campaign ? campaign.minimumEligibleSpend : null,
    area: vouch.link ? vouch.link.area : null,
    share: shareContent(transaction.merchantName, running ? rewardAmount : 0) });
});

// A saved offer outlives its share link: once the link has gone, the offer page is built from the claim.
function savedOfferLink(demo, token) {
  const claim = getEffectiveVouchClaim(demo);
  if (!claim || claim.token !== token) return null;
  return Object.assign({ token: claim.token, merchantId: claim.merchantId, merchantName: claim.merchantName,
    rewardAmount: claim.rewardAmount, senderUserId: claim.senderUserId, senderName: claim.senderName,
    merchant: claim.merchant, address: claim.address }, claim.link, { linkExpired: true });
}

// A shared Vouch link can be opened in any demo session. "Save offer" stores an offer valid for one
// calendar month on the friend's own session; credit is only added after a qualifying payment (recordPayment).
app.get('/offers/:token', async function(req, res) {
  const offer = await loadSharedLink(req.params.token) || savedOfferLink(req.session.demo, req.params.token);
  if (!offer) return res.status(404).render('shared-offer', { offer: null });
  res.render('shared-offer', Object.assign({ offer: offer }, await sharedOfferView(req.session.demo, offer)));
});
app.post('/offers/:token/claim', async function(req, res) {
  const demo = req.session.demo;
  const offer = await loadSharedLink(req.params.token);
  if (!offer) return res.redirect('/offers/' + encodeURIComponent(req.params.token));
  const view = await sharedOfferView(demo, offer);
  // Saving is allowed only from these states; every other state (own link, already saved, earned,
  // already rewarded, paused) leaves the session untouched, so repeat taps and refreshes are no-ops.
  // One saved offer per person: saving this one replaces any other saved offer, as before.
  if (view.state === 'available' || view.state === 'ended') {
    // Saving again an offer that was only replaced by another keeps its original expiry.
    if (!demo.savedOfferExpiries) demo.savedOfferExpiries = {};
    const earlier = demo.savedOfferExpiries[offer.token];
    const stillValid = earlier > Date.now();
    const expiresAt = stillValid ? earlier : oneCalendarMonthAfter(Date.now());
    demo.savedOfferExpiries[offer.token] = expiresAt;
    demo.activeVouchClaim = {
      vouchId: offer.vouchId, token: offer.token, merchantId: offer.merchantId,
      merchantName: offer.merchantName, rewardAmount: offer.rewardAmount, status: 'CLAIMED',
      // Who the friend will pay, even on an instance that never discovered this place.
      merchant: offer.merchant || null, address: offer.address || null,
      senderUserId: offer.senderUserId, senderName: offer.senderName, senderKey: offer.senderKey || null,
      recipientUserId: demo.user.id,
      claimedAt: getCurrentDateAndTime().iso, expiresAt: expiresAt, expiryRule: 'calendar-month',
      link: offer, transactionId: null
    };
    if (!stillValid) view.campaign.metrics.sharedVouchClaims += 1;
    if (demo.currentScanPayment && demo.currentScanPayment.status === 'PAID') demo.currentScanPayment = null;
    retainSessionForSavedOffers(req);
  }
  res.redirect('/offers/' + encodeURIComponent(offer.token));
});
app.post('/transactions/:id/done', function(req, res) {
  const demo = req.session.demo;
  const transaction = getOwnedTransaction(demo, req.params.id);
  if (!transaction) return transactionNotFound(res);
  if (transaction && transaction.journeySource === 'scan' && transaction.vouchDecision !== 'pending' &&
      demo.currentScanPayment && demo.currentScanPayment.transactionId === transaction.id) {
    demo.currentScanPayment.status = 'COMPLETE';
  }
  res.redirect('/home');
});

// Profile and history
app.get('/profile', function(req, res) {
  if (req.query.tab === 'vouches') return res.redirect('/profile/vouches');
  if (req.query.tab === 'transactions') return res.redirect('/profile/activity');
  const demo = req.session.demo;
  res.render('profile', { user: demo.user, profile: demo.profile, budgetActive: budgetIsActive(demo.profile),
    rewardCredits: getRewardCredits(demo), dietaryLabel: getDietaryPreferenceLabel(demo.profile.dietaryPreference),
    moodCuisineLabel: getMoodCuisineLabel(demo.profile.moodCuisine || 'any'),
    dietarySaved: req.query.saved === 'dietary' });
});
app.get('/profile/rewards', function(req, res) {
  const demo = req.session.demo;
  res.render('profile-rewards', { rewardCredits: getRewardCredits(demo), savedOffer: savedOfferSummary(demo) });
});
// "Dietary restrictions": the ONLY place a saved restriction is chosen. Craving, mood, budget and
// walking distance are current-meal inputs and live in Home / the Smart Match refine controls.
// /profile/preferences is the previous URL for this screen and keeps rendering it, so bookmarks and
// existing links never break.
function renderDietaryRestrictions(req, res) {
  const demo = req.session.demo;
  res.render('profile-dietary', { profile: demo.profile,
    dietaryPreferenceOptions: dietaryPreferenceOptions,
    dietaryLabel: getDietaryPreferenceLabel(demo.profile.dietaryPreference),
    settingsError: req.query.error === 'invalid', saved: req.query.saved === '1' });
}
app.get('/profile/dietary', renderDietaryRestrictions);
app.get('/profile/preferences', renderDietaryRestrictions);

// Saves ONLY the dietary restriction. Every other profile value (craving, mood, budget, walking
// distance, notifications), and all session state - location, recommendation history, transactions,
// Vouches and rewards - is left exactly as it was.
app.post('/profile/dietary', function(req, res) {
  const demo = req.session.demo;
  if (!isValidDietaryPreference(req.body.dietaryPreference)) {
    return res.redirect('/profile/dietary?error=invalid');
  }
  // Only a real CHANGE resets anything: re-saving the same value leaves the session untouched.
  const changed = demo.profile.dietaryPreference !== req.body.dietaryPreference;
  demo.profile.dietaryPreference = req.body.dietaryPreference;
  if (changed) {
    // Changing the restriction changes which merchants are even eligible, so the "already shown"
    // history from the previous filter would hide merchants the customer has never seen under this
    // one. It is cleared, and matching restarts under the new filter.
    //
    // Explicit REJECTIONS survive: "not for me" is the customer's own judgement about that merchant,
    // not an artefact of the old filter. So do payments, Vouches, rewards and analytics - nothing
    // below touches them, and merchant dietary declarations live on the merchant's own record.
    demo.shownMerchantIds = [];
  }
  // A merchant already selected under the OLD restriction must never be relabelled as compliant
  // with the new one: drop the current selection and the discovered batch so the next Smart Match
  // is discovered and ranked under the restriction just saved.
  demo.selectedMerchantId = null;
  demo.selectedMerchantReason = null;
  demo.selectedMerchantRelevance = null;
  demo.recommendationAccepted = false;
  demo.nearbyMerchants = [];
  demo.nearbyRefreshAttempted = false;
  resetMatchContinuation(demo);
  demo.locationAttempted = false;
  res.redirect('/profile/dietary?saved=1');
});

// Notifications stay a saved Profile setting, toggled from Profile itself now that this screen
// manages dietary restrictions only.
app.post('/profile/notifications', function(req, res) {
  const demo = req.session.demo;
  demo.profile.notifications = !demo.profile.notifications;
  res.redirect('/profile');
});
app.get('/profile/vouches', function(req, res) {
  res.render('profile-vouches', { paymentVerifiedVouches: req.session.demo.paymentVerifiedVouches });
});
app.get('/profile/activity', function(req, res) {
  res.render('profile-activity', { groups: groupByPaymentDate(getActivityTransactions(req.session.demo)) });
});
// The Smart Match refine form: craving, mood, budget and walking distance for THIS meal. It no
// longer offers a dietary selector, so an omitted dietaryPreference keeps the saved restriction;
// a submitted one is still honoured for compatibility with existing links and tests, and must
// still be valid.
app.post('/profile', function(req, res) {
  const demo = req.session.demo;
  const saved = demo.profile;
  const mood = hasField(req.body, 'moodCuisine') ? req.body.moodCuisine : saved.moodCuisine;
  const dietarySubmitted = hasField(req.body, 'dietaryPreference');
  const dietary = dietarySubmitted ? req.body.dietaryPreference : normaliseDietaryPreference(saved.dietaryPreference);
  let invalid = (dietarySubmitted && !isValidDietaryPreference(dietary)) || !isValidMoodCuisine(mood);
  // Budget: blank means "no budget limit"; a value makes the budget active.
  let budget = saved.budget;
  let budgetActive = budgetIsActive(saved);
  if (hasField(req.body, 'budget')) {
    const raw = String(req.body.budget).trim();
    if (raw === '') budgetActive = false;
    else {
      const amount = parsePaymentAmount(raw);
      if (amount === null || amount > 100) invalid = true;
      else { budget = amount; budgetActive = true; }
    }
  }
  // Distance in metres (100-10,000; blank or 10,000 = automatic). A legacy walking-minutes field is still
  // accepted as an explicit limit (minutes x 80 m).
  let maxDistanceMetres = saved.maxDistanceMetres === undefined ? null : saved.maxDistanceMetres;
  if (hasField(req.body, 'maxDistanceMetres')) {
    const raw = String(req.body.maxDistanceMetres).trim();
    if (raw === '') maxDistanceMetres = null;
    else {
      const metres = Number(raw);
      if (!Number.isInteger(metres) || metres < searchDiscovery.MIN_DISTANCE_METRES || metres > searchDiscovery.MAX_DISTANCE_METRES) invalid = true;
      else maxDistanceMetres = metres >= searchDiscovery.MAX_DISTANCE_METRES ? null : metres;
    }
  } else if (hasField(req.body, 'maxDistanceMinutes')) {
    const minutes = Number(req.body.maxDistanceMinutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60) invalid = true;
    else maxDistanceMetres = Math.min(searchDiscovery.MAX_DISTANCE_METRES, minutes * WALKING_METRES_PER_MINUTE);
  }
  if (invalid) return res.redirect('/home?error=invalid');
  const previousSignature = searchSignature(saved);
  // Only fields this submission actually carried are replaced; the rest keep their saved values.
  demo.profile = { dietaryPreference: dietary, moodCuisine: mood,
    craving: hasField(req.body, 'craving') ? sanitizeCraving(req.body.craving) : saved.craving,
    budget: budget, budgetActive: budgetActive,
    includeUnknownPrice: hasField(req.body, 'includeUnknownPrice') ? [].concat(req.body.includeUnknownPrice).indexOf('on') !== -1 : saved.includeUnknownPrice === true,
    maxDistanceMetres: maxDistanceMetres,
    notifications: hasField(req.body, 'notifications') ? req.body.notifications === 'on' : saved.notifications };
  demo.hasSetPreferences = true;
  demo.selectedMerchantId = null;
  demo.recommendationAccepted = false;
  // Issue 3 (Edit filters): session-level shown/rejected history survives a filter/craving edit.
  // A new search may legitimately run, but a merchant already shown must not reappear immediately.
  demo.nearbyMerchants = [];
  demo.searchState = null;
  demo.nearbyRefreshAttempted = false;
  // A changed search is a new request: it is interpreted and tried live again, so an automatic fictional
  // fallback never carries the previous search's constraints (or misses the new ones).
  if (demo.autoFallback && searchSignature(demo.profile) !== previousSignature) demo.autoFallback = null;
  resetMatchContinuation(demo);
  res.redirect('/home?matching=again');
});

// The explicit opt-in to unknown-price places: they are then shown labelled "Price unavailable".
app.post('/profile/include-unknown-price', function(req, res) {
  const demo = req.session.demo;
  demo.profile.includeUnknownPrice = true;
  demo.selectedMerchantId = null;
  demo.recommendationAccepted = false;
  resetMatchContinuation(demo);
  res.redirect('/home?matching=again');
});

app.get('/transactions/:id', function(req, res) {
  const transaction = getOwnedTransaction(req.session.demo, req.params.id);
  // Unknown, unfinished and someone else's payments all get the same page, so nothing is revealed.
  if (!isCompletedActivityTransaction(transaction)) return res.status(404).render('transaction-detail', { transaction: null });
  res.render('transaction-detail', { transaction: transaction });
});

app.get('/demo', function(req, res) {
  res.render('demo', { user: req.session.demo.user, identities: demoIdentities });
});
app.post('/demo/identity', function(req, res) {
  if (isValidDemoIdentity(req.body.userId)) {
    const currentUserId = req.session.demo.user.id;
    req.session.demoUserStates[currentUserId] = req.session.demo;
    if (!req.session.demoUserStates[req.body.userId]) {
      req.session.demoUserStates[req.body.userId] = createInitialDemo(req.body.userId);
    }
    req.session.demo = req.session.demoUserStates[req.body.userId];
  }
  res.redirect('/demo');
});

// ---------------------------------------------------------------------------
// Merchant area: Overview · My offer · History · Settings.
// The shop being managed is held in THIS session (demo.merchantConsoleId). It changes only when the
// merchant picks another shop (Change shop / Switch demo merchant) or opens a link that names one -
// never because of the customer's location or a new Smart Match result. Every write still names the
// exact merchant ID in the submitted form, so a stale page can never write to another shop.
// ---------------------------------------------------------------------------
const PAYMENT_SOURCE_LABELS = { SMART_MATCH: 'Smart Match', SHARED_VOUCH: 'Shared Vouch', DIRECT_SCAN: 'Direct Scan' };
const MERCHANT_PAGES = { overview: '/merchant', offer: '/merchant/offer', history: '/merchant/history', settings: '/merchant/settings' };

function merchantConsoleList() {
  return fallbackMerchants.concat(Array.from(discoveredMerchants.values()));
}

function consoleMerchant(req) {
  const demo = req.session.demo;
  const list = merchantConsoleList();
  let missing = false;
  const requested = typeof req.query.merchantId === 'string' ? req.query.merchantId.trim() : '';
  if (requested) {
    const chosen = findMerchantById(list, requested);
    if (chosen) demo.merchantConsoleId = chosen.id;
    else missing = true;
  }
  let merchant = demo.merchantConsoleId ? findMerchantById(list, demo.merchantConsoleId) : null;
  // A discovered shop can disappear from the list (server restart, Reset Demo): say so, then fall back.
  if (!merchant) {
    if (demo.merchantConsoleId) missing = true;
    merchant = list[0];
    demo.merchantConsoleId = merchant.id;
  }
  if (!findCampaign(demo, merchant.id)) registerDemoMerchant(merchant);
  return { merchant: merchant, campaign: findCampaign(demo, merchant.id), merchants: list, merchantMissing: missing };
}

// "$12" for whole amounts, "$12.50" otherwise - plain wording for the offer summary.
function plainMoney(value) {
  const amount = Number(value || 0);
  return '$' + (Number.isInteger(amount) ? String(amount) : amount.toFixed(2));
}

function clockText(hhmm) {
  const minutes = timeToMinutes(hhmm);
  if (minutes === null) return hhmm;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return (h % 12 === 0 ? 12 : h % 12) + ':' + String(m).padStart(2, '0') + (h < 12 ? ' am' : ' pm');
}

// What the offer is doing right now, in plain words, with the reason when it is not giving credit.
function offerState(campaign) {
  const running = campaign.status === 'ACTIVE';
  const availability = getCampaignAvailability(campaign, false);
  const notes = {
    ENDED: 'Outside today’s offer hours, so no credit is being given right now.',
    UNAVAILABLE: 'Outside today’s offer hours, so no credit is being given right now.',
    FULLY_REDEEMED: 'Today’s reward limit has been reached. Credit starts again tomorrow.',
    BUDGET_REACHED: 'Today’s reward budget has been used. Credit starts again tomorrow.'
  };
  return {
    running: running,
    label: running ? 'Running' : 'Paused',
    note: running && !availability.available ? notes[availability.code] || null : null,
    summary: 'Spend ' + plainMoney(campaign.minimumEligibleSpend) + ', earn ' + plainMoney(campaign.rewardAmount) + ' credit',
    budgetLeft: money(Math.max(0, campaign.maxRewardBudgetPerDay - campaign.rewardBudgetSpentToday)),
    rewardsLeft: Math.max(0, campaign.maxRewardedPaymentsPerDay - campaign.redemptionsToday),
    hours: clockText(campaign.startTime) + ' – ' + clockText(campaign.endTime)
  };
}

function recordedPayments(merchantId) {
  return merchantPaymentFeed.filter(function(p) { return p.merchantId === merchantId && !p.illustrative; });
}

function sourceMix(metrics) {
  const rows = [
    { key: 'smart', label: 'Smart Match', count: metrics.smartMatchPayments, sales: metrics.smartMatchSales || 0 },
    { key: 'vouch', label: 'Shared Vouch', count: metrics.sharedVouchPayments, sales: metrics.sharedVouchSales || 0 },
    { key: 'direct', label: 'Direct Scan', count: metrics.directScanPayments, sales: metrics.directScanSales || 0 }
  ];
  const total = rows.reduce(function(sum, row) { return sum + row.count; }, 0);
  rows.forEach(function(row) { row.width = total > 0 ? Math.round(100 * row.count / total) : 0; });
  return { total: total, rows: rows };
}

function renderMerchant(res, view, ctx, extra) {
  res.render(view, Object.assign({
    merchant: ctx.merchant, campaign: ctx.campaign, merchants: ctx.merchants, merchantMissing: ctx.merchantMissing,
    offer: offerState(ctx.campaign), sourceLabels: PAYMENT_SOURCE_LABELS, plainMoney: plainMoney
  }, extra || {}));
}

// Old addresses (?tab=campaign / ?tab=results, /merchant/report) still work.
app.get('/merchant', function(req, res) {
  const ctx = consoleMerchant(req);
  if (req.query.tab === 'campaign') {
    return res.redirect(req.query.error ? '/merchant/offer/edit?error=' + encodeURIComponent(String(req.query.error)) : '/merchant/offer');
  }
  if (req.query.tab === 'results') return res.redirect('/merchant');
  const metrics = ctx.campaign.metrics;
  renderMerchant(res, 'merchant-overview', ctx, {
    stats: {
      sales: money(metrics.smartMatchSales + metrics.sharedVouchSales + metrics.directScanSales),
      payments: metrics.payments, creditIssued: metrics.rewardCost, fees: ctx.campaign.platformFeeAccrued
    },
    sources: sourceMix(metrics),
    recentPayments: recordedPayments(ctx.merchant.id).slice(0, 3)
  });
});
app.get('/merchant/report', function(req, res) {
  consoleMerchant(req);
  res.redirect('/merchant/insights');
});

app.get('/merchant/shops', function(req, res) {
  const ctx = consoleMerchant(req);
  const back = MERCHANT_PAGES[req.query.from] ? req.query.from : 'settings';
  renderMerchant(res, 'merchant-shops', ctx, { returnTo: back });
});
app.post('/merchant/select', function(req, res) {
  const demo = req.session.demo;
  const merchant = findMerchantById(merchantConsoleList(), typeof req.body.merchantId === 'string' ? req.body.merchantId.trim() : '');
  if (merchant) demo.merchantConsoleId = merchant.id;
  const back = MERCHANT_PAGES[req.body.returnTo] || '/merchant';
  res.redirect(back + (merchant ? '' : '?error=shop'));
});

app.get('/merchant/offer', function(req, res) {
  const ctx = consoleMerchant(req);
  const saved = ['offer', 'paused', 'resumed'].indexOf(req.query.saved) !== -1 ? req.query.saved : null;
  renderMerchant(res, 'merchant-offer', ctx, { saved: saved, maxDailyCost: getMaxDailyCostEstimate(ctx.campaign) });
});

app.get('/merchant/offer/edit', function(req, res) {
  const ctx = consoleMerchant(req);
  const demo = req.session.demo;
  // Entered values survive a rejected save, for the same shop only, and are shown once.
  const draft = req.query.error && demo.offerDraft && demo.offerDraft.merchantId === ctx.merchant.id ? demo.offerDraft : null;
  demo.offerDraft = null;
  const c = ctx.campaign;
  const values = draft ? draft.values : {
    rewardAmount: c.rewardAmount.toFixed(2), minimumEligibleSpend: c.minimumEligibleSpend.toFixed(2),
    maxRewardBudgetPerDay: c.maxRewardBudgetPerDay.toFixed(2), maxRewardedPaymentsPerDay: String(c.maxRewardedPaymentsPerDay),
    startTime: c.startTime, endTime: c.endTime, rewardLabel: c.rewardLabel, rewardLabelCustom: ''
  };
  const options = getRewardOptionsForMerchant(ctx.merchant);
  const chosenLabel = values.rewardLabel === '__custom__' ? '__custom__' : values.rewardLabel;
  const isCustom = chosenLabel === '__custom__' || options.indexOf(chosenLabel) === -1;
  renderMerchant(res, 'merchant-offer-edit', ctx, {
    values: values, fieldErrors: draft ? draft.errors : {},
    error: req.query.error === 'label' ? 'label' : req.query.error ? 'invalid' : null,
    rewardOptions: options, isCustomLabel: isCustom,
    customLabelValue: isCustom ? (chosenLabel === '__custom__' ? values.rewardLabelCustom || '' : chosenLabel) : '',
    feePerPayment: c.platformFeePerAttributedPayment
  });
});

app.post('/merchant/offer', function(req, res) {
  const demo = req.session.demo;
  const campaign = findCampaign(demo, req.body.merchantId);
  const reward = Number(req.body.rewardAmount);
  const minimumSpend = Number(req.body.minimumEligibleSpend);
  const paymentsCap = Number(req.body.maxRewardedPaymentsPerDay);
  const budgetCap = Number(req.body.maxRewardBudgetPerDay);
  const query = '?merchantId=' + encodeURIComponent(req.body.merchantId || '');
  // An empty label leaves the current one in place; anything else must pass credit-label validation
  // before any field is written, so a rejected submission never half-applies.
  const rawLabel = req.body.rewardLabel === '__custom__'
    ? String(req.body.rewardLabelCustom || '').trim()
    : String(req.body.rewardLabel || '').trim();
  const validatedLabel = rawLabel.length === 0 ? '' : validateRewardLabel(rawLabel);
  const errors = {};
  if (!Number.isFinite(reward) || String(req.body.rewardAmount || '').trim() === '' || reward < 0 || reward > 50) errors.rewardAmount = 'Enter a credit between $0 and $50.';
  if (!Number.isFinite(minimumSpend) || String(req.body.minimumEligibleSpend || '').trim() === '' || minimumSpend < 0 || minimumSpend > 1000) errors.minimumEligibleSpend = 'Enter a spend between $0 and $1,000.';
  if (!Number.isFinite(budgetCap) || String(req.body.maxRewardBudgetPerDay || '').trim() === '' || budgetCap < 0 || budgetCap > 100000) errors.maxRewardBudgetPerDay = 'Enter a valid reward budget.';
  if (!Number.isInteger(paymentsCap) || paymentsCap < 1 || paymentsCap > 1000) errors.maxRewardedPaymentsPerDay = 'Enter a whole number from 1 to 1,000.';
  if (timeToMinutes(req.body.startTime) === null) errors.startTime = 'Choose a start time.';
  if (timeToMinutes(req.body.endTime) === null) errors.endTime = 'Choose an end time.';
  if (validatedLabel === null) errors.rewardLabel = 'This description cannot be used.';
  if (!campaign || Object.keys(errors).length) {
    if (campaign) {
      const keep = ['rewardAmount', 'minimumEligibleSpend', 'maxRewardBudgetPerDay', 'maxRewardedPaymentsPerDay', 'startTime', 'endTime', 'rewardLabel', 'rewardLabelCustom'];
      const values = {};
      keep.forEach(function(key) { values[key] = typeof req.body[key] === 'string' ? req.body[key].slice(0, 60) : ''; });
      demo.offerDraft = { merchantId: campaign.merchantId, values: values, errors: errors };
    }
    return res.redirect('/merchant/offer/edit' + query + '&error=' + (errors.rewardLabel ? 'label' : 'invalid'));
  }
  campaign.rewardAmount = money(reward);
  campaign.minimumEligibleSpend = money(minimumSpend);
  campaign.maxRewardedPaymentsPerDay = paymentsCap;
  campaign.maxRewardBudgetPerDay = money(budgetCap);
  campaign.startTime = req.body.startTime;
  campaign.endTime = req.body.endTime;
  // Pausing and resuming have their own action; an edit without a status keeps the current one.
  if (hasField(req.body, 'status')) campaign.status = req.body.status === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE';
  if (validatedLabel) campaign.rewardLabel = validatedLabel;
  res.redirect('/merchant/offer' + query + '&saved=offer');
});

// Pause stops NEW credit (and Smart Match suggestions, which need a running offer). Terms, limits,
// metrics and credit customers already hold are untouched; resume restores exactly the same offer.
app.post('/merchant/offer/status', function(req, res) {
  const campaign = findCampaign(req.session.demo, req.body.merchantId);
  const action = req.body.action === 'resume' ? 'resume' : req.body.action === 'pause' ? 'pause' : null;
  const query = '?merchantId=' + encodeURIComponent(req.body.merchantId || '');
  if (!campaign || !action) return res.redirect('/merchant/offer' + query);
  campaign.status = action === 'pause' ? 'INACTIVE' : 'ACTIVE';
  res.redirect('/merchant/offer' + query + '&saved=' + (action === 'pause' ? 'paused' : 'resumed'));
});

app.get('/merchant/offer/qr', function(req, res) {
  renderMerchant(res, 'merchant-qr', consoleMerchant(req));
});

app.get('/merchant/history', function(req, res) {
  const ctx = consoleMerchant(req);
  const source = PAYMENT_SOURCE_LABELS[req.query.source] ? req.query.source : 'ALL';
  const all = recordedPayments(ctx.merchant.id);
  const shown = source === 'ALL' ? all : all.filter(function(p) { return p.source === source; });
  // Grouped by the recorded date, newest first (the feed is already newest first).
  const groups = [];
  shown.forEach(function(p) {
    const last = groups[groups.length - 1];
    if (last && last.date === p.date) last.payments.push(p);
    else groups.push({ date: p.date, payments: [p] });
  });
  renderMerchant(res, 'merchant-history', ctx, { groups: groups, source: source, totalRecorded: all.length });
});

app.get('/merchant/history/:paymentId', function(req, res) {
  const ctx = consoleMerchant(req);
  const payment = recordedPayments(ctx.merchant.id).find(function(p) { return p.id && p.id === req.params.paymentId; }) || null;
  res.status(payment ? 200 : 404);
  renderMerchant(res, 'merchant-payment', ctx, { payment: payment });
});

app.get('/merchant/insights', function(req, res) {
  const ctx = consoleMerchant(req);
  const merchant = ctx.merchant;
  const seedMetrics = campaignSeedMetrics[merchant.id] || null;
  // Everything on this page is fixed SAMPLE data shipped with the prototype. The prototype keeps no
  // per-hour, per-weekday or dated history, so none of it is a measurement of this shop.
  const profile = getMerchantHourlyProfile(merchant.id);
  const profileMax = Math.max.apply(null, profile) || 1;
  const profileSum = profile.reduce(function(s, v) { return s + v; }, 0) || 1;
  const baselineDailyPayments = seedMetrics ? Math.round(seedMetrics.payments / 7) : 20;
  const chartHours = profile.slice(8, 22).map(function(weight, i) {
    const h = i + 8;
    return { label: h < 12 ? h + 'am' : h === 12 ? '12pm' : (h - 12) + 'pm',
      count: Math.round(baselineDailyPayments * weight / profileSum), height: Math.round(100 * weight / profileMax) };
  });
  const rawDaily = seedMetrics ? seedMetrics.dailyPayments : [15, 14, 16, 18, 20, 22, 12];
  const maxDaily = Math.max.apply(null, rawDaily) || 1;
  const weeklyData = rawDaily.map(function(v, i) { return { label: 'Day ' + (i + 1), payments: v, height: Math.round(100 * v / maxDaily) }; });
  const peakIdx = profile.indexOf(profileMax);
  const hourLabel = function(h) { return h < 12 ? h + 'am' : h === 12 ? '12pm' : (h - 12) + 'pm'; };
  const baselineSales = seedMetrics ? money(seedMetrics.smartMatchSales + seedMetrics.sharedVouchSales + seedMetrics.directScanSales) : 0;
  const baselineKpis = seedMetrics ? {
    payments: seedMetrics.payments, sales: baselineSales.toFixed(2),
    avgBasket: seedMetrics.payments > 0 ? (baselineSales / seedMetrics.payments).toFixed(2) : null,
    dailyAverage: baselineDailyPayments, peakHour: hourLabel(peakIdx) + '–' + hourLabel(peakIdx + 1)
  } : null;
  const heatmapHourLabels = ['9am', '10am', '11am', '12pm', '1pm', '2pm', '3pm', '4pm', '5pm', '6pm', '7pm', '8pm'];
  const heatWeekLabels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const heatMax = profileMax * Math.max.apply(null, HEATMAP_DAY_WEIGHTS);
  const heatmapData = heatWeekLabels.map(function(day, d) {
    return { day: day, cells: heatmapHourLabels.map(function(hlabel, hi) {
      const intensity = Math.round(100 * profile[hi + 9] * HEATMAP_DAY_WEIGHTS[d] / heatMax);
      return { hourLabel: hlabel, intensity: intensity,
        level: intensity < 20 ? 'Quiet' : intensity < 45 ? 'Moderate' : intensity < 70 ? 'Busy' : 'Peak',
        cls: intensity < 15 ? 'heat-0' : intensity < 35 ? 'heat-1' : intensity < 55 ? 'heat-2' : intensity < 75 ? 'heat-3' : 'heat-4' };
    }) };
  });
  const sampleSources = seedMetrics ? sourceMix({ smartMatchPayments: seedMetrics.smartMatchPayments,
    sharedVouchPayments: seedMetrics.sharedVouchPayments, directScanPayments: seedMetrics.directScanPayments }) : null;
  renderMerchant(res, 'merchant-insights', ctx, { baselineKpis: baselineKpis, chartHours: chartHours, weeklyData: weeklyData,
    heatmapData: heatmapData, heatmapHourLabels: heatmapHourLabels, sampleSources: sampleSources });
});

app.get('/merchant/settings', function(req, res) {
  const ctx = consoleMerchant(req);
  renderMerchant(res, 'merchant-settings', ctx, {
    merchantDietaryOptions: merchantDietaryOptions,
    dietaryCapabilities: merchantDietaryCapabilities(ctx.merchant),
    dietarySaved: req.query.saved === 'dietary',
    error: req.query.error === 'dietary' ? 'dietary' : req.query.error === 'shop' ? 'shop' : null
  });
});

app.post('/merchant/start-preparing', function(req, res) { res.redirect('/merchant'); });
app.post('/merchant/mark-ready', function(req, res) { res.redirect('/merchant'); });
// The merchant's own dietary capabilities, saved into its existing settings record as three
// independent flags. The merchant states what it can serve; nothing is verified on its behalf.
app.post('/merchant/dietary', function(req, res) {
  const demo = req.session.demo;
  // The submitted ID is the only thing that decides which record is written. It is a stable merchant
  // ID ("<provider>-<placeId>" for a discovered merchant), never a display name, and it is matched
  // EXACTLY - so a stale form or a mid-edit shop change can never write to another merchant.
  const submittedId = typeof req.body.merchantId === 'string' ? req.body.merchantId.trim() : '';
  const merchant = submittedId ? findMerchantById(merchantConsoleList(), submittedId) : null;
  if (!merchant) {
    // Missing or unknown ID: nothing is written anywhere, and the page says so.
    return res.redirect('/merchant/settings?error=dietary');
  }
  const destination = '/merchant/settings?merchantId=' + encodeURIComponent(merchant.id);
  // An externally discovered merchant is a manageable account in this prototype: its settings
  // record is created on demand, keyed by that same stable ID, so rediscovering it reuses it.
  if (!findCampaign(demo, merchant.id)) registerDemoMerchant(merchant);
  const campaign = findCampaign(demo, merchant.id);
  if (!campaign || campaign.merchantId !== merchant.id) return res.redirect(destination + '&error=dietary');
  // Unchecked boxes are simply absent from the submission, so each flag is read independently.
  // A FRESH object per save, owned by this campaign alone - never a shared or reused reference.
  const submitted = {};
  DIETARY_CAPABILITY_KEYS.forEach(function(key) {
    const value = req.body[key];
    submitted[key] = value === 'on' || value === 'true' || value === true || value === '1';
  });
  campaign.dietaryCapabilities = submitted;
  logDiscovery('Dietary options saved for ' + campaign.merchantId + ': ' +
    DIETARY_CAPABILITY_KEYS.filter(function(k) { return submitted[k]; }).join(', ') || 'none');
  res.redirect(destination + '&saved=dietary');
});
// Clears the demo state of every OTHER stored session, where the configured store can enumerate
// them. MemoryStore implements all(); the Upstash store deliberately implements only get/set/destroy
// because the Upstash REST API has no cheap key scan, so there is nothing to enumerate there.
//
// Enumeration is therefore an optimisation, not the mechanism. What actually makes the reset global
// is the reset generation: initialiseDemoSession runs on every request and replaces the demo state
// of any session whose stored generation is behind the current one. So on either store every other
// session is reset the moment it is next used - including a session whose in-flight save lands
// *after* this reset, because that save carries the superseded generation and is replaced on its
// next read rather than restoring pre-reset state.
//
// Limitation, deliberately not papered over: the generation counter lives in this process. With
// Upstash configured across several server instances, a reset on one instance does not reach
// sessions being served by another. Single instance (including local and a single Vercel lambda)
// resets completely. See handover.md.
// The shared Vouch records one stored session can prove it owns, across all its persona states:
// links it created (and, through their tokens, the pending sender rewards those links produced),
// 30-day records its own payments reserved, and the reward markers it holds (their credit is wiped
// with the session, so they are handed back rather than lost).
function ownedVouchRecords(sessionData) {
  const states = [];
  if (sessionData && sessionData.demo) states.push(sessionData.demo);
  Object.values((sessionData && sessionData.demoUserStates) || {}).forEach(function(state) { if (state) states.push(state); });
  const tokens = new Set();
  const personas = new Set();
  const referrals = [];
  const held = [];
  states.forEach(function(state) {
    if (state.user && state.user.id) personas.add(state.user.id);
    (state.paymentVerifiedVouches || []).forEach(function(vouch) { if (vouch && vouch.shareToken) tokens.add(vouch.shareToken); });
    (state.transactions || []).forEach(function(transaction) {
      const referral = transaction && transaction.referral;
      if (referral && referral.at && referral.senderUserId && referral.recipientUserId && referral.merchantId) {
        referrals.push({ key: referralCooldownKey(referral.senderUserId, referral.recipientUserId, referral.merchantId), at: referral.at });
      }
    });
    if (state.rewardHolderId) {
      Object.keys(state.collectedReferralEvents || {}).forEach(function(id) { held.push({ id: id, holder: state.rewardHolderId }); });
    }
  });
  return { tokens: Array.from(tokens), personas: Array.from(personas), referrals: referrals, held: held };
}

// Removes a reset session's own shared Vouch records. Never throws: a store failure is logged and the
// records then expire with their normal lifetimes.
async function forgetSessionVouchRecords(sessionData) {
  try {
    const owned = ownedVouchRecords(sessionData); // read synchronously, before the caller resets it
    if (!owned.tokens.length && !owned.referrals.length && !owned.held.length) return;
    await sharedVouchStore.forgetOwned(owned);
  } catch (error) {
    logDiscovery('Shared Vouch records of a reset session could not be removed; they expire normally');
  }
}

function resetOtherStoredSessions(currentSessionId, generation, done) {
  if (typeof demoStore.all !== 'function') {
    // Not enumerable: the reset generation covers these sessions lazily on their next request.
    return done(null, { swept: 0, enumerable: false });
  }
  demoStore.all(function(error, sessions) {
    if (error) return done(error);
    const ids = Object.keys(sessions || {}).filter(function(id) { return id !== currentSessionId; });
    if (!ids.length) return done(null, { swept: 0, enumerable: true });
    let remaining = ids.length;
    let failure = null;
    ids.forEach(function(id) {
      const stored = sessions[id];
      if (!stored || typeof stored !== 'object') {
        remaining -= 1;
        if (!remaining) done(failure, { swept: ids.length, enumerable: true });
        return;
      }
      const forgotten = forgetSessionVouchRecords(stored);
      stored.demo = createInitialDemo('jia');
      stored.demoUserStates = {};
      stored.demoResetGeneration = generation;
      forgotten.then(function() {
        demoStore.set(id, stored, function(saveError) {
          if (saveError && !failure) failure = saveError;
          remaining -= 1;
          if (!remaining) done(failure, { swept: ids.length, enumerable: true });
        });
      });
    });
  });
}

app.post('/reset-demo', async function(req, res) {
  // This helper control has always reset shared campaign state, so reset all demo
  // sessions too. The generation also protects against an in-flight stale save.
  // Shared Vouch records follow the sessions actually reset: this one now, enumerable sessions in
  // the sweep below, and any other session on this instance when the generation resets it. Records
  // no reset session owns (another instance's visitors) are left in place.
  demoResetGeneration += 1;
  await forgetSessionVouchRecords(req.session);
  merchantPaymentFeed.splice(0, merchantPaymentFeed.length,
    ...initialMerchantPaymentFeed.map(function(payment) { return { ...payment }; }));
  merchantCampaignStore.forEach(function(campaign) {
    const clean = createDemoCampaign(campaign.merchantId, campaign.participationMode);
    campaign.redemptionsToday = 0;
    campaign.rewardBudgetSpentToday = 0;
    campaign.platformFeeAccrued = 0;
    campaign.day = clean.day;
    campaign.metrics = clean.metrics;
  });
  req.session.demo = createInitialDemo('jia');
  req.session.demoUserStates = {};
  req.session.demoResetGeneration = demoResetGeneration;
  resetOtherStoredSessions(req.sessionID, demoResetGeneration, function(error) {
    // A store failure is reported, never swallowed: the operator must not be told the demo was
    // reset when part of it was not. The requesting session is saved explicitly here rather than
    // left to the session middleware's save at response end, because that save completes after the
    // redirect has been sent - so a failed write would otherwise still show "reset=done".
    if (error) return res.status(500).send('Demo reset could not be completed');
    req.session.save(function(saveError) {
      if (saveError) return res.status(500).send('Demo reset could not be completed');
      res.redirect('/home?reset=done');
    });
  });
});

// Start server. Export the app and demo factory for local automated tests.
// A session store that cannot be read (or any other failure) gets the same recovery page, never a stack trace.
app.use(function(error, req, res, next) {
  if (error.status && error.status < 500) return next(error);
  console.error('request failed:', req.method, req.path, error && error.name, error && error.message,
    String(error && error.stack || '').split('\n').slice(1, 3).join(' | '));
  if (!res.headersSent) sessionRecovery(req, res);
});

if (require.main === module) {
  app.listen(PORT, function() {
    console.log('NETS Vouch AI running on http://localhost:' + PORT);
  });
}
module.exports = { app: app, createInitialDemo: createInitialDemo, demoStore: demoStore,
  oneCalendarMonthAfter: oneCalendarMonthAfter,
  getNearbyMerchants: getNearbyMerchants, getEligibleMerchants: getEligibleMerchants,
  getSmartRecommendation: getSmartRecommendation,
  validateRankingResponseForTest: validateRankingResponse,
  getMoodMatchState: getMoodMatchState, getDietaryMatchState: getDietaryMatchState,
  moodCuisineOptions: moodCuisineOptions, normaliseMoodCuisine: normaliseMoodCuisine,
  buildRankingMessagesForTest: buildRankingMessages,
  merchantMentionsCraving: merchantMentionsCraving,
  MATCH_STATE: MATCH_STATE,
  getMerchantCampaigns: function() { return merchantCampaignStore; },
  resetMerchantCampaigns: function() { merchantCampaignStore = createCampaigns(); },
  // Reward-truthfulness hooks: the shipped reward catalogue, the credit renderer every screen
  // uses, and the server-side label validator.
  getRewardCatalogueForTest: function() {
    const labels = [];
    Object.keys(MERCHANT_REWARD_CONFIGS).forEach(function(id) { labels.push(MERCHANT_REWARD_CONFIGS[id]); });
    CATEGORY_REWARD_MAPS.forEach(function(map) { map.rewards.forEach(function(r) { labels.push(r); }); });
    GENERIC_REWARD_POOL.forEach(function(r) { labels.push(r); });
    return labels;
  },
  getRewardConfigForTest: getRewardConfig,
  rewardCreditText: rewardCreditText,
  validateRewardLabel: validateRewardLabel,
  resetReferralCooldowns: function() { if (sharedVouchStore.clearReferralsSync) sharedVouchStore.clearReferralsSync(); },
  getSharedVouchStore: function() { return sharedVouchStore; },
  setSharedVouchStoreForTest: function(store) { sharedVouchStore = store; },
  collectSenderRewardsForTest: collectSenderRewards,
  confirmSenderRewardsForTest: confirmSenderRewards,
  clearDiscoveryCache: clearDiscoveryCache,
  // Test hook: simulates a server restart (in-memory campaign and discovered-merchant stores are lost).
  simulateServerRestartForTest: function() {
    merchantCampaignStore = createCampaigns(); discoveredMerchants.clear(); discoveredRewardConfigs.clear();
  },
  interpretSearchIntentForTest: interpretSearchIntent, parseGooglePlacesForTest: parseGooglePlaces,
  clearSearchIntentCache: clearSearchIntentCache, classifyMealEligibility: classifyMealEligibility,
  // Dietary hooks: the declaration gate and the customer-facing badges, so both can be tested
  // without any provider at all.
  applyDietaryPolicyForTest: applyDietaryPolicy,
  merchantDietaryCapabilitiesForTest: merchantDietaryCapabilities,
  resultDietaryTagForTest: resultDietaryTag,
  safeAIReason: safeAIReason, getMatchReasons: getMatchReasons, isMealMerchant: isMealMerchant,
  buildMatchExplanation: buildMatchExplanation };
