// ============================================================================
// Macro-indicator hygiene — shared CommonJS module (no dependencies, no network).
// ----------------------------------------------------------------------------
// The server-side twin of the rules the browser applied in js/macro.js before it saved
// public.macro_data (_indTooStale, _withBaseForecast and the "skip NaN/null" filter).
// agent-scanner/macro-feed.js uses it to build the 'us' / 'il' payloads it writes through
// the upsert_macro_data RPC; tests/test-macro-hygiene.js covers it.
//
// It deliberately carries NO hardcoded baseline: the browser still overlays its own verified
// baseline on read, and keys a run does not send keep their last stored value (the RPC merges).
// ============================================================================
'use strict';

// Same threshold as js/macro.js _indTooStale: an observation whose reference date is more than
// ~a year old comes from a series that stopped updating and must not override anything.
const STALE_DAYS = 370;

function isTooStale(v, now) {
    if (!v || !v.date) return false;
    const t = new Date(v.date).getTime();
    return Number.isFinite(t) && ((now == null ? Date.now() : now) - t) > STALE_DAYS * 86400e3;
}

// A finite number, or a numeric string turned into one; otherwise null (NaN, null, '', objects).
function toNumber(x) {
    if (typeof x === 'number') return Number.isFinite(x) ? x : null;
    if (typeof x === 'string' && x.trim() !== '') { const n = Number(x); return Number.isFinite(n) ? n : null; }
    return null;
}

// Keep the stored forecast when the live entry carries none (same rule as the browser's
// _withBaseForecast). An entry that sets forecast:null on purpose means "my scale differs,
// do not inherit" and keeps its null.
function withBaseForecast(v, base) {
    if (base && base.forecast != null && !('forecast' in v)) return { ...v, forecast: base.forecast };
    return v;
}

// Later layers win, key by key; an entry only counts when it has a usable value
// (the browser's `v && v.value != null && !isNaN(v.value)` overlay test).
function overlay(...layers) {
    const out = {};
    for (const layer of layers) {
        if (!layer || typeof layer !== 'object') continue;
        for (const [k, v] of Object.entries(layer)) {
            if (v && typeof v === 'object' && toNumber(v.value) != null) out[k] = v;
        }
    }
    return out;
}

// Drop entries the browser would have skipped before saving: null / non-object entries,
// a missing or non-numeric value, and too-stale observations. Returns the kept entries
// (value normalised to a number) plus the dropped keys with the reason, for the log line.
function cleanIndicators(obj, opts) {
    const now = opts && opts.now;
    const kept = {}, dropped = [];
    for (const [k, v] of Object.entries(obj || {})) {
        if (!v || typeof v !== 'object' || Array.isArray(v)) { dropped.push({ key: k, reason: 'empty' }); continue; }
        const n = toNumber(v.value);
        if (n == null) { dropped.push({ key: k, reason: 'no value' }); continue; }
        if (isTooStale(v, now)) { dropped.push({ key: k, reason: `stale ${String(v.date).slice(0, 10)}` }); continue; }
        kept[k] = n === v.value ? v : { ...v, value: n };
    }
    return { kept, dropped };
}

// Deterministic JSON (object keys sorted at every level), so two equal payloads always give
// the same fingerprint whatever order the sources produced the keys in.
function stableStringify(x) {
    if (x === undefined) return 'null';
    if (x === null || typeof x !== 'object') return JSON.stringify(x);
    if (Array.isArray(x)) return '[' + x.map(stableStringify).join(',') + ']';
    return '{' + Object.keys(x).filter(k => x[k] !== undefined).sort()
        .map(k => JSON.stringify(k) + ':' + stableStringify(x[k])).join(',') + '}';
}

// True when writing `payload` would change the stored row: some sent key differs from what is
// stored under that key. Keys the payload does not send are irrelevant (the RPC keeps them).
function payloadChanges(payload, stored) {
    const cur = {};
    for (const k of Object.keys(payload || {})) cur[k] = stored && stored[k] !== undefined ? stored[k] : null;
    return stableStringify(payload) !== stableStringify(cur);
}

module.exports = { STALE_DAYS, isTooStale, toNumber, withBaseForecast, overlay, cleanIndicators, stableStringify, payloadChanges };
