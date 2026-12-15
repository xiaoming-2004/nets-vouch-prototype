# NETS Vouch AI

NETS Vouch AI helps Gen Z and Millennial consumers decide where to spend, connects that decision to a verified NETS payment, and turns eligible payments into trusted social discovery.

**AI helps users decide. NETS verifies the payment. Vouch turns the verified transaction into trusted social discovery. Merchants measure campaign-linked outcomes.**

## Current experience

### Jia

1. Smart Match recommends a participating merchant and may suggest an item. The item is not an order; Jia may buy anything at that merchant.
2. Jia selects **Scan when you arrive**, visits the merchant, and scans its simulated QR.
3. Jia enters the actual purchase amount, optionally applies that merchant's Vouch Credit, and pays with simulated NETS.
4. An eligible payment earns merchant-specific Vouch Credit.
5. Jia may create one Payment-Verified Vouch and share the same offer link through WhatsApp, Telegram, or Copy Link.

Scan also works directly for a customer already at a participating merchant. There is no preorder, kitchen, preparation, fulfilment, or collection workflow.

### Shared Vouch

Jia shares a Payment-Verified Vouch → Darren claims the merchant offer → the claim gives no immediate reward → Darren pays with NETS at the same merchant → an eligible conversion releases that merchant's reward. A qualifying sender referral reward may also apply.

### Profile

Profile contains identity, merchant-specific rewards, My Vouches, NETS Activity, preferences, and notifications. Helper controls live separately at `/demo`.

## Vouch Credit

Vouch Credit is merchant-funded and merchant-specific:

- Felicia Vouch Credit is usable only at Felicia.
- Green Bowl Vouch Credit is usable only at Green Bowl.
- Credit is not a universal NETS cashback wallet.
- At least `$1.00` must remain payable through NETS for reward and Vouch eligibility.
- A normal qualifying reward is earned from the payment, not from creating a Vouch.
- Each merchant sets its own reward amount and minimum qualifying spend, so two merchants shown by
  Smart Match may offer different amounts above different minimums.

**A reward is always a cash credit, never an item.** The prototype has no item entitlement and no
in-store item redemption: paying simply adds an amount to that merchant's Vouch Credit balance. A
merchant may choose what the credit is *towards* ("Vouch Credit towards a side dish"), and every
screen renders that wording next to the campaign's live amount, so nothing is ever presented as a
free item the backend could not honour. Custom labels are validated server-side and rejected if they
promise an item or carry their own amount.

## Payment-Verified Vouch

A Payment-Verified Vouch means the user completed an eligible simulated NETS payment at that merchant. It does not guarantee product quality, represent a NETS rating, or publicly reveal the payment amount. Vouch creation is optional and limited to one per eligible transaction.

## Result card: Google map and merchant photo

Both are optional and off unless configured; discovery keeps working either way.

**Map.** With `GOOGLE_MAPS_BROWSER_KEY` set, a real merchant's card shows a Google map (Maps JavaScript API) centred on the place with one marker, using only the destination coordinates Google returned. The visitor's origin is never put in the SDK URL, the map or the page. The SDK loads once and every card, including one swapped in after a rejection, initialises its own map. Google's own logo and attribution stay on the map. If the key is missing, the SDK fails to load, the key is rejected (`gm_authFailure`) or the daily quota is spent, the map is hidden and the card keeps its address and the "View on Google Maps" Place ID link. Advanced markers need a map ID; the documented development ID `DEMO_MAP_ID` is used. Fictional demo merchants keep their separate OpenStreetMap map, labelled as demo merchants.

*Browser key visibility:* this key is sent to every visitor's browser. It is not secret, so it must be its own key (never the server `GOOGLE_PLACES_API_KEY`), and when you can, restrict it to the Maps JavaScript API and your domains.

*Getting a Maps Demo Key (Ming Wei):* sign in with a **personal** Google Account (not Google Workspace), open the Maps Demo Key page in the Google Maps Platform documentation (developers.google.com/maps/documentation/javascript/demo-key), choose "Get a Demo Key" and accept the terms. No billing details are entered. Per Google it allows 100 requests a day to each supported API at no charge, pauses (rather than bills) beyond that, is for testing and prototyping only, and its limits can change. Put the key in `.env` as `GOOGLE_MAPS_BROWSER_KEY` (locally) or in the Vercel project's environment variables, then restart. It is a different key from the server Places key; do not paste one into the other.

**Photo.** `GOOGLE_PLACE_PHOTOS_ENABLED` defaults to `false`: no Place Details photo lookup and no photo-media request is ever made, and the initial-letter placeholder stays. When set to `true`, a card for a real merchant loads its photo after the card is already on screen: one Place Details call (field mask `photos` only) and one Place Photos media request, only for the displayed merchant, accepting only photos whose resource name belongs to that exact Place ID (owner or customer photos), with the author attribution shown. Photo names are never cached (Google: "You cannot cache a photo name"), both photo routes send `Cache-Control: no-store` and the client keeps no photo metadata (Google's caching terms for photo content are unverified), and the server only contacts `places.googleapis.com` and an https `googleusercontent.com` image URL. The server Places key never reaches the browser.

*Cost (official sources):* Place Details with only `photos` is an **Essentials (IDs Only)** SKU with unlimited free usage. The Place Photos (New) media request is billed separately: Google's pricing page lists the Places "Place Details Photos" SKU (Enterprise) at 1,000 free requests a month, then $7.00 per 1,000, and the SKU details map the Place Photos (New) request to it; that mapping was read from a summary rather than verbatim, so confirm it in the Cloud console before enabling. Places API (New) needs billing on the project unless a Maps Demo Key is used, and the Demo Key does not provide user-submitted photos. For a strict S$0 prototype keep the flag `false`.

## Smart Match

Rules determine what is possible: dietary requirements, a confirmed budget, distance and campaign availability. Live discovery uses Google Places API (New) only (`GOOGLE_PLACES_API_KEY`); discovered places receive clearly simulated demo campaigns, which does not indicate real NETS participation. Groq (`GROQ_API_KEY`) is used for one validated interpretation call per search and for ranking the curated demo pool; live Google results are ordered deterministically, with the nearest qualifying results returned by Google shown first. Google returns at most 20 places per request, so this is never a complete list of nearby places.

**Search.** The browser asks for its location when *Find my match* is submitted and holds it in memory only. It is sent in the body of `POST /smart-match/result` and is never stored in the session, a cache, a URL, a Maps link or a log. Discovery expands over 1,000 m, 3,000 m and 10,000 m rungs (capped by an explicit user limit), stops once two places qualify, and makes at most three Google requests per search cycle; *Next closest* uses the pool first and then shares what is left of that budget. Qualifying results are sorted by unrounded straight-line metres, then Place ID, so the nearest qualifying result returned by Google comes first. Coverage is never described as exhaustive. Specific food or venue wording (including "fancy restaurant") uses Text Search; only a genuinely unrestricted "anything nearby" uses Nearby Search; a food chip searches that food.

**Intent.** Explicit requirements (halal, vegetarian, vegan) are detected deterministically, with negations ("not halal") and "no dietary restrictions" understood. Groq may refine the query but cannot add a dietary requirement. If it fails, the raw text is used only when no unresolved negation or unsupported constraint (gluten, allergies, kosher, and so on) would be lost; otherwise the user gets a recoverable clarification. A conflict between free text and the saved Profile diet is also a clarification.

**Eligibility.** Dietary matching stays strict and merchant-declared: a Google place matches only when a merchant declared the option for that same Place ID, and the declaration keeps its merchant-provided wording. Curated demo merchants are never mixed into live results, so they cannot outrank or accompany them. Temporarily or permanently closed places are excluded. Opening hours and price are Enterprise-tier fields and are not requested, so results say "Hours not checked", and an unknown price never satisfies a set budget unless the user opts in, in which case it is labelled "Price unavailable · budget unverified".

**Distance.** *Maximum distance (m)* is 100 to 10,000 m; blank means automatic (up to 10,000 m). Saved limits in minutes are converted at 80 m per minute. A saved distance of exactly 10 minutes was the old default and cannot be told apart from an explicit choice, so it is read as automatic. Every saved budget, including S$10, is preserved.

**Continuation.** *Too far* looks through the places Google has already returned for an eligible one closer than the rejected place. Food, dietary, budget and unknown-price settings are kept, and no learned penalty or inferred radius is applied. If nothing is closer, the screen says "No closer option found in the current results" (it does not say nothing else is nearby) and offers *Show other nearby options* (`POST /recommendation/other-options`) and *Edit distance*. Other options and non-distance rejections consume the remaining eligible places first, then continue the permitted 1,000 / 3,000 / 10,000 m expansion within the same three-request budget. Rejected places are excluded consistently, live and demo pools stay separate, and the explicit unknown-price opt-in persists through rejection. Empty screens show the radius searched and Google requests used so far; Anything-style searches do not mention a craving or mood.

**Dish search and automatic demo fallback.** A typed dish makes one Groq interpretation call and is then searched with Google Text Search only; generic Nearby results are never merged into a dish search, and a business name or type is not required to contain the dish. Results read "Closest matching result found · Found for your “dish” search · menu availability unconfirmed", and nothing about the menu, price or opening status is invented. If the specific search is exhausted, *Search broader nearby food* drops the dish and keeps every other filter. Real Google results always come first. If live discovery fails or has nothing left that qualifies, Vouch shows a fictional demo merchant labelled "Demo merchant — live nearby results are unavailable" with *Retry live search*; the live and fictional pools are never mixed. An unknown-price blocker, a "no closer option" dead end and a dietary gap among real results keep their own screens instead. Pork and beef are treated as dishes unless excluded ("no pork"), which cannot be checked and asks for clarification.

**Live card honesty.** Live Google cards show no Vouch count. A campaign on a live place is labelled "Simulated prototype offer. Merchant participation has not been verified."

**Demo merchants.** When Google is not configured, fails, or finds nothing, Vouch shows a recovery state and nothing is substituted. The fictional curated merchants appear only after an explicit "Use demo merchants (fictional)" choice and are labelled "Demo merchant (fictional)".

**Google display.** Live Google results are shown as attributed text ("Google Maps") with a Place ID link and no map, because the terms on non-Google maps could not be verified. The map remains for curated demo merchants.

One overall deadline covers discovery and ranking for each request, and every
provider call is sized from the time left and cancelled at the deadline. Provider results are cached
briefly per location, search radius and query; distances are always recalculated for the current
visitor, so a cached entry never carries another person's data.

### Dietary matching

With an active dietary restriction (Halal, vegetarian or vegan), a merchant is only offered as
suitable when that merchant has itself listed the option in its own merchant settings. Nothing is
inferred from a place's name, type or search terms, and no web research or third-party verification
is performed. Merchants that have listed nothing are never presented as suitable.

## Merchant dashboard and Business Report

The merchant views separate two kinds of figure and never add them together:

- **Live demo** figures come only from payments this prototype actually recorded since the last
  Reset Demo. With no payments recorded, the live feed and KPIs show an honest empty state.
- **Illustrative baseline** figures are fixed sample data shipped so the charts have shape during a
  demonstration. Every illustrative card is labelled as sample data and is kept out of the live
  feed and the live totals.

The hourly chart, the seven-day series and the busy-period heatmap are all illustrative: the
prototype keeps no per-hour or dated history, so they carry no date-range claim. Nothing in the
report invents a transaction — there is no browser timer adding feed rows — and the observations
section is labelled as rule-based demo heuristics, because it is a set of fixed `if`/`else`
statements reading the figures already on screen. It asserts no sales lift, return-visit or
perceived-value numbers, as the prototype collects no outcome data to support them. Success fees
shown are simulated and are never billed.

## Technology

- Node.js and Express.js
- EJS
- `express-session`
- Vanilla JavaScript and CSS
- CommonJS

Consumer data is held under `req.session.demo`. Shared Vouch links are held in process memory. There is no database or production persistence.

## Run locally

```bash
npm install
npm start
```

Open [http://localhost:3000](http://localhost:3000).

Optional API setup: copy `.env.example` to `.env` and fill in only what you want. Every value is
optional and `.env.example` documents each one. With no `.env` at all the prototype runs on its
curated local merchants, rule-based ranking and in-memory sessions, and the whole Open House journey
works. Keep `.env` private: it is listed in `.gitignore` and must never be committed or included in
a handover archive.

## Tests

```bash
npm test
```

This runs a browser-JavaScript syntax check and the full `node --test` suite: **383 tests, all
passing** as of this revision. The suite uses mocked providers and test-only sessions throughout and
never calls a real external API or reads credentials from `.env`.

## Prototype boundaries

QR detection, NETS payment processing and verification, merchant participation, campaigns, Smart Match fallback ranking, rewards, referral conversion, and platform-fee accounting are simulated for the Open House prototype. Optional Google Places and Groq calls (and Upstash Redis for deployed sessions) are real external services, but are not production NETS integrations. There is no production NETS API, settlement, POS, merchant billing, or production AI integration.

### Known limitations

- **No item redemption.** A reward is a cash Vouch Credit balance only. Nothing in the prototype can
  issue, track or redeem a physical item.
- **Merchant state is in process memory.** Campaigns, shared Vouch links, referral cooldowns and the
  payment feed live in the server process. They are not durable and are not shared across server
  instances; restarting the process returns them to their starting values.
- **Reset Demo is coordinated in-process.** On a single instance it resets every session. With
  Upstash configured across several instances, a reset does not reach sessions being served by
  another instance, because the reset generation is held in the resetting process.
- **Illustrative report data is not a measurement.** The hourly, weekly and heatmap charts and the
  baseline totals are fixed sample data, labelled as such.
- **No browser-automation verification.** The suite drives the app over HTTP and asserts on rendered
  markup; layout at a narrow viewport has not been confirmed in a real browser in this revision.
