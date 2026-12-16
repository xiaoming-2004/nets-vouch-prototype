// Shared Vouch store: the cross-session state behind a shared Vouch link.
//
// It holds four kinds of record, each with its own lifetime:
//   - the shared link itself (what the friend sees when they open it): LINK_TTL_MS (7 days);
//   - sender reward events, one per qualifying friend payment, keyed by that payment's ID (a durable
//     identity: a retry can never add it twice), grouped by the sender's demo persona and tagged with
//     the link token that produced it: REWARD_EVENT_TTL_MS (7 days). An event older than that is
//     ignored even if its group is still stored, and an event nobody collected within 7 days is not
//     delivered;
//   - "taken" markers: which session state (its holder ID) collected a reward event. A marker is set
//     once, atomically, and is NEVER handed to another holder because time passed: it is either
//     pending (the holder applied the credit but has not confirmed its session was saved) or done.
//     Only its own holder can re-apply a pending event (after a lost save) or confirm it. If that
//     holder never returns, the event stays pending for reconciliation rather than being issued
//     twice. Markers live as long as the event can;
//   - the 30-day sender/friend/merchant referral record: REFERRAL_RECORD_TTL_MS (never shorter than
//     the 30-day rule it enforces). Its value is the reserving payment's timestamp, which the payer's
//     session also holds, so only that session can prove it created the record.
//
// With Upstash configured (Vercel), every instance reads and writes the same records. Without it
// (local development) the records live in this process and are lost when it restarts: a link opened
// after a restart shows as unavailable.
//
// A saved offer (valid one calendar month) is NOT stored here: it lives on the friend's own session claim,
// so it is unaffected when the share link expires.
// Reset Demo removes only records a reset session can prove it owns (forgetOwned), never the whole
// namespace.

const DAY_MS = 24 * 60 * 60 * 1000;
const LINK_TTL_MS = 7 * DAY_MS;
const REWARD_EVENT_TTL_MS = 7 * DAY_MS;
const REFERRAL_RECORD_TTL_MS = 30 * DAY_MS;
const PREFIX = 'vouch:';
const DONE = 'done:';

function currentEvents(events, now) {
  return events.filter(function(event) {
    return event && !(Number(event.at) > 0 && now - Number(event.at) >= REWARD_EVENT_TTL_MS);
  });
}

function parse(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch (error) { return null; }
}
function seconds(ms) { return Math.ceil(ms / 1000); }
function asText(value) { return value === null || value === undefined ? null : String(value); }

// Upstash-backed store. Writes that must not race use single atomic commands:
// HSETNX records a reward event only if that payment's event is not already there; SET NX gives a
// reward event to exactly one holder and reserves the 30-day record for exactly one payment.
function upstashStore(redis) {
  const store = {
    kind: 'upstash',
    async saveOffer(offer) {
      await redis.set(PREFIX + 'link:' + offer.token, JSON.stringify(offer), { ex: seconds(LINK_TTL_MS) });
    },
    async getOffer(token) {
      return parse(await redis.get(PREFIX + 'link:' + token));
    },
    async recordSenderReward(senderKey, event) {
      const key = PREFIX + 'rewards:' + senderKey;
      const added = await redis.hsetnx(key, event.id, JSON.stringify(event));
      await redis.expire(key, seconds(REWARD_EVENT_TTL_MS));
      return added === 1 || added === true;
    },
    async listSenderRewards(senderKey) {
      const all = await redis.hgetall(PREFIX + 'rewards:' + senderKey);
      if (!all) return [];
      return currentEvents(Object.keys(all).map(function(id) { return parse(all[id]); }), Date.now());
    },
    // true: this holder has the event (newly, or already pending/done for it). false: another holder.
    async takeSenderReward(eventId, holder) {
      const key = PREFIX + 'taken:' + eventId;
      const result = await redis.set(key, holder, { nx: true, ex: seconds(REWARD_EVENT_TTL_MS) });
      if (result === 'OK' || result === true) return true;
      const value = asText(await redis.get(key));
      return value === holder || value === DONE + holder;
    },
    // Called only after the session holding the credit has been saved. Never takes over another
    // holder's marker; a missing marker (expired with its event) is left alone.
    async confirmSenderReward(eventId, holder) {
      const key = PREFIX + 'taken:' + eventId;
      const value = asText(await redis.get(key));
      if (value === DONE + holder) return true;
      if (value !== holder) return false;
      await redis.set(key, DONE + holder, { xx: true, ex: seconds(REWARD_EVENT_TTL_MS) });
      return true;
    },
    // Atomic: only one payment can hold the 30-day record for this sender/friend/merchant.
    async reserveReferral(referralKey, at) {
      const result = await redis.set(PREFIX + 'referral:' + referralKey, String(at),
        { nx: true, ex: seconds(REFERRAL_RECORD_TTL_MS) });
      return result === 'OK' || result === true;
    },
    // Undo a reservation only if it is still the one this payment made (same timestamp).
    async releaseReferral(referralKey, at) {
      const key = PREFIX + 'referral:' + referralKey;
      if (asText(await redis.get(key)) === String(at)) await redis.del(key);
    },
    async referralAt(referralKey) {
      const value = await redis.get(PREFIX + 'referral:' + referralKey);
      const at = Number(value);
      return Number.isFinite(at) && at > 0 ? at : null;
    },
    // Releases a marker this holder set (pending or done) once a reset has wiped the session that
    // held its credit, so the reward is not lost with it and can be collected once more.
    async releaseHeldTake(eventId, holder) {
      const key = PREFIX + 'taken:' + eventId;
      const value = asText(await redis.get(key));
      if (value === holder || value === DONE + holder) await redis.del(key);
    },
    async deleteSenderRewards(senderKey, eventIds) {
      if (!eventIds.length) return;
      await redis.hdel(PREFIX + 'rewards:' + senderKey, ...eventIds);
      await redis.del(...eventIds.map(function(id) { return PREFIX + 'taken:' + id; }));
    },
    async deleteOffer(token) { await redis.del(PREFIX + 'link:' + token); }
  };
  store.forgetOwned = function(owned) { return forgetOwned(store, owned); };
  return store;
}

// In-process store with the same behaviour and lifetimes. JavaScript runs one request step at a
// time, so each check-and-set below cannot interleave within this process.
function memoryStore(now) {
  const clock = now || Date.now;
  const links = new Map();
  const rewards = new Map();
  const referrals = new Map();
  const taken = new Map();
  function live(map, key) {
    const entry = map.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= clock()) { map.delete(key); return null; }
    return entry;
  }
  const store = {
    kind: 'memory',
    async saveOffer(offer) {
      links.set(offer.token, { value: JSON.stringify(offer), expiresAt: clock() + LINK_TTL_MS });
    },
    async getOffer(token) {
      const entry = live(links, token);
      return entry ? parse(entry.value) : null;
    },
    async recordSenderReward(senderKey, event) {
      let entry = live(rewards, senderKey);
      if (!entry) { entry = { value: new Map(), expiresAt: 0 }; rewards.set(senderKey, entry); }
      entry.expiresAt = clock() + REWARD_EVENT_TTL_MS;
      if (entry.value.has(event.id)) return false;
      entry.value.set(event.id, JSON.stringify(event));
      return true;
    },
    async listSenderRewards(senderKey) {
      const entry = live(rewards, senderKey);
      return entry ? currentEvents(Array.from(entry.value.values()).map(parse), clock()) : [];
    },
    async takeSenderReward(eventId, holder) {
      const entry = live(taken, eventId);
      if (!entry) { taken.set(eventId, { value: holder, expiresAt: clock() + REWARD_EVENT_TTL_MS }); return true; }
      return entry.value === holder || entry.value === DONE + holder;
    },
    async confirmSenderReward(eventId, holder) {
      const entry = live(taken, eventId);
      if (entry && entry.value === DONE + holder) return true;
      if (!entry || entry.value !== holder) return false;
      entry.value = DONE + holder;
      entry.expiresAt = clock() + REWARD_EVENT_TTL_MS;
      return true;
    },
    async reserveReferral(referralKey, at) {
      if (live(referrals, referralKey)) return false;
      referrals.set(referralKey, { value: at, expiresAt: clock() + REFERRAL_RECORD_TTL_MS });
      return true;
    },
    async releaseReferral(referralKey, at) {
      const entry = live(referrals, referralKey);
      if (entry && String(entry.value) === String(at)) referrals.delete(referralKey);
    },
    async referralAt(referralKey) {
      const entry = live(referrals, referralKey);
      return entry ? entry.value : null;
    },
    async releaseHeldTake(eventId, holder) {
      const entry = live(taken, eventId);
      if (entry && (entry.value === holder || entry.value === DONE + holder)) taken.delete(eventId);
    },
    async deleteSenderRewards(senderKey, eventIds) {
      const entry = live(rewards, senderKey);
      eventIds.forEach(function(id) { if (entry) entry.value.delete(id); taken.delete(id); });
    },
    async deleteOffer(token) { links.delete(token); },
    // Test helpers only.
    clearSync() { links.clear(); rewards.clear(); referrals.clear(); taken.clear(); },
    clearReferralsSync() { referrals.clear(); }
  };
  store.forgetOwned = function(owned) { return forgetOwned(store, owned); };
  return store;
}

// Removes exactly the records one reset session can prove it owns:
//   tokens     - links it created; plus the sender reward events those links produced (pending
//                rewards of this sender) and their markers, found under its own personas;
//   referrals  - 30-day records its own payments reserved ({ key, at }: removed only if unchanged);
//   held       - reward markers it holds ({ id, holder }), pending or done: released, because the
//                credit they stood for is wiped with the session; the reward can be collected once
//                more by a live session instead of being lost.
// Everything else - other visitors' links, the rewards their links produced, the 30-day records
// their payments made - is left in place.
async function forgetOwned(store, owned) {
  const tokens = new Set(owned.tokens || []);
  for (const token of tokens) await store.deleteOffer(token);
  for (const persona of owned.personas || []) {
    const events = await store.listSenderRewards(persona);
    const mine = events.filter(function(event) { return event.token && tokens.has(event.token); })
      .map(function(event) { return event.id; });
    await store.deleteSenderRewards(persona, mine);
  }
  for (const record of owned.referrals || []) await store.releaseReferral(record.key, record.at);
  for (const take of owned.held || []) await store.releaseHeldTake(take.id, take.holder);
}

function createSharedVouchStore(redis) {
  return redis ? upstashStore(redis) : memoryStore();
}

module.exports = {
  createSharedVouchStore, upstashStore, memoryStore,
  LINK_TTL_MS, REWARD_EVENT_TTL_MS, REFERRAL_RECORD_TTL_MS
};
