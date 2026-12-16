// Per-request time budget for Smart Match matching (discovery + ranking).
//
// One explicit overall deadline is created per /smart-match/result request and carried through all
// async work with AsyncLocalStorage, so provider calls deep in the call chain can size their own
// timeout from the time actually left and are cancelled (AbortSignal) when the deadline passes.
// Outside a budget (unit tests calling helpers directly) every helper keeps its standalone default.
// The trace collects SAFE diagnostics only: counts, timings and reasons - never keys or user data.

const { AsyncLocalStorage } = require('node:async_hooks');

const storage = new AsyncLocalStorage();

function createBudget(totalMs, label) {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(function() { controller.abort(); }, Math.max(0, totalMs));
  if (typeof timer.unref === 'function') timer.unref();
  return {
    label: label || 'smart-match',
    totalMs: totalMs,
    startedAt: startedAt,
    deadline: startedAt + totalMs,
    signal: controller.signal,
    trace: { providers: {}, deadlineHit: false, notes: [], timings: [] },
    cancelled: false,
    remaining: function() { return this.cancelled ? 0 : Math.max(0, this.deadline - Date.now()); },
    elapsed: function() { return Date.now() - this.startedAt; },
    // The client went away (a newer search replaced this one): outstanding provider calls are aborted
    // and no new call starts. Work already paid for is still recorded by the caller.
    cancel: function() { if (this.cancelled) return; this.cancelled = true; clearTimeout(timer); controller.abort(); },
    finish: function() { clearTimeout(timer); }
  };
}

function runWithBudget(budget, fn) {
  return storage.run(budget, fn);
}

function currentBudget() {
  return storage.getStore() || null;
}

// Timeout for ONE provider call: its own cap, limited by the request's remaining time minus a
// reserve kept for later stages. Returns 0 when there is no longer enough time to start the call.
function callTimeout(capMs, reserveMs) {
  const budget = currentBudget();
  if (!budget) return capMs;
  const available = budget.remaining() - (reserveMs || 0);
  return available <= 0 ? 0 : Math.min(capMs, available);
}

// A call's own AbortSignal combined with the request deadline, so outstanding work is cancelled.
function withBudgetSignal(signal) {
  const budget = currentBudget();
  return budget ? AbortSignal.any([signal, budget.signal]) : signal;
}

function recordProviderCall(name, startedAt, ok) {
  const budget = currentBudget();
  if (!budget) return;
  const entry = budget.trace.providers[name] || (budget.trace.providers[name] = { calls: 0, failed: 0, ms: 0 });
  entry.calls += 1;
  if (!ok) entry.failed += 1;
  entry.ms += Date.now() - startedAt;
}

function traceNote(text) {
  const budget = currentBudget();
  if (budget && budget.trace.notes.length < 40) budget.trace.notes.push(text);
}

// A named stage duration (milliseconds only) for the development timing line.
function recordTiming(name, ms) {
  const budget = currentBudget();
  if (budget && budget.trace.timings.length < 40) budget.trace.timings.push({ name: name, ms: Math.max(0, Math.round(ms)) });
}

async function timed(name, fn) {
  const startedAt = Date.now();
  try { return await fn(); } finally { recordTiming(name, Date.now() - startedAt); }
}

function markDeadlineHit(where) {
  const budget = currentBudget();
  if (!budget) return;
  budget.trace.deadlineHit = true;
  traceNote('deadline reached: ' + where);
}

module.exports = { createBudget: createBudget, runWithBudget: runWithBudget, currentBudget: currentBudget,
  callTimeout: callTimeout, withBudgetSignal: withBudgetSignal, recordProviderCall: recordProviderCall,
  traceNote: traceNote, markDeadlineHit: markDeadlineHit, recordTiming: recordTiming, timed: timed };
