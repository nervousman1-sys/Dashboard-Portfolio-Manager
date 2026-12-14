// ========== Options data — Yahoo option chains + volatility analytics (Options & Strategies Hub) ==========
//
// Served through api/technicals.js (mode=options / mode=optscan — the project is at the 12-function cap).
// Yahoo's v7 options endpoint requires the same cookie+crumb session the reports use (401 without it),
// so it reuses lib/reports-data.js getYahooSession. The math is the browser's own js/options-math.js
// (UMD), so server analytics and client strategy analytics can never disagree.
//
//   chain(symbol, { date, r })   → one expiration: calls/puts with mid, IV (re-solved from the mid),
//                                  delta, OI, spread; expirations list; quote/valuation; HV20/HV60.
//   scan(symbols, { r })         → per symbol: ATM IV vs realized vol (IV/HV), expected move, skew,
//                                  liquidity, the contracts priced below realized volatility, valuation.
'use strict';

const M = require('../js/options-math.js');
const { getYahooSession, YAHOO_UA } = require('./reports-data.js');

const DAY = 86400000;
const EXPIRY_HOUR_UTC = 21;          // US options settle at the 4pm ET close ≈ 21:00 UTC
const _closesCache = new Map();      // symbol → { ts, closes }  (per warm instance)

async function fetchT(url, init, ms) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), ms);
    try { return await fetch(url, Object.assign({ signal: ac.signal }, init)); } finally { clearTimeout(t); }
}

async function yahooOptions(symbol, date) {
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
        const s = await getYahooSession(true);
        if (!s || !s.crumb) { lastErr = new Error('yahoo session unavailable'); continue; }
        const host = attempt ? 'query1' : 'query2';
        const url = `https://${host}.finance.yahoo.com/v7/finance/options/${encodeURIComponent(symbol)}?crumb=${encodeURIComponent(s.crumb)}${date ? '&date=' + date : ''}`;
        try {
            const r = await fetchT(url, { headers: { ...YAHOO_UA, Cookie: s.cookie } }, 7000);
            if (r.status === 401 || r.status === 403) { s.ts = 0; lastErr = new Error('yahoo auth ' + r.status); continue; }   // expire the session → fresh crumb
            if (!r.ok) { lastErr = new Error('yahoo HTTP ' + r.status); continue; }
            const j = await r.json();
            const res = j && j.optionChain && j.optionChain.result && j.optionChain.result[0];
            if (!res) throw new Error('no option chain');
            return res;
        } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('yahoo options failed');
}

async function dailyCloses(symbol) {
    const c = _closesCache.get(symbol);
    if (c && Date.now() - c.ts < 3600000) return c.closes;
    const r = await fetchT(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=6mo&interval=1d`, { headers: YAHOO_UA }, 7000);
    const j = await r.json();
    const res = j && j.chart && j.chart.result && j.chart.result[0];
    const closes = res ? (res.indicators.quote[0].close || []).filter(x => x > 0) : [];
    _closesCache.set(symbol, { ts: Date.now(), closes });
    return closes;
}

const expiryMs = (epochSec) => epochSec * 1000 + EXPIRY_HOUR_UTC * 3600000;
const isoDay = (epochSec) => new Date(epochSec * 1000).toISOString().slice(0, 10);

// The expiration a strategy desk would use by default: closest to ~35 days, never under a week.
function pickExpiry(expirations, targetDays) {
    const now = Date.now(), target = targetDays || 35;
    const valid = (expirations || []).filter(e => expiryMs(e) - now >= 7 * DAY);
    if (!valid.length) return (expirations || [])[0] || null;
    return valid.reduce((best, e) => Math.abs((expiryMs(e) - now) / DAY - target) < Math.abs((expiryMs(best) - now) / DAY - target) ? e : best, valid[0]);
}

function normContract(c, type, S, T, r) {
    const bid = +c.bid || 0, ask = +c.ask || 0, last = +c.lastPrice || 0;
    const mid = bid > 0 && ask > 0 ? (bid + ask) / 2 : (ask > 0 ? ask : last);
    // Yahoo's impliedVolatility is stale/garbage for many quotes — re-solve it from the tradable mid.
    let iv = (bid > 0 && ask > 0) ? M.impliedVol(type, mid, S, c.strike, T, r, 0) : null;
    if (!(iv > 0)) iv = (+c.impliedVolatility > 0.01 && +c.impliedVolatility < 5) ? +c.impliedVolatility : null;
    const g = iv ? M.bs(type, S, c.strike, T, r, 0, iv) : null;
    return {
        cs: c.contractSymbol, type, k: c.strike,
        bid: +bid.toFixed(2), ask: +ask.toFixed(2), last: +last.toFixed(2), mid: +mid.toFixed(3),
        iv: iv ? +iv.toFixed(4) : null, delta: g ? +g.delta.toFixed(3) : null,
        oi: c.openInterest || 0, vol: c.volume || 0,
        spreadPct: mid > 0 && ask > 0 ? +((ask - bid) / mid).toFixed(3) : null,
    };
}

function valuation(q) {
    const px = q.regularMarketPrice;
    const ets = [q.earningsTimestampStart, q.earningsTimestamp].filter(x => x && x * 1000 > Date.now() - DAY).sort()[0];
    return {
        name: q.shortName || q.longName || q.symbol,
        price: px, changePct: q.regularMarketChangePercent != null ? +q.regularMarketChangePercent.toFixed(2) : null,
        pe: q.trailingPE != null ? +q.trailingPE.toFixed(1) : null,
        fwdPe: q.forwardPE != null ? +q.forwardPE.toFixed(1) : null,
        pb: q.priceToBook != null ? +q.priceToBook.toFixed(2) : null,
        fromHighPct: px && q.fiftyTwoWeekHigh ? +((px / q.fiftyTwoWeekHigh - 1) * 100).toFixed(1) : null,
        vs200Pct: px && q.twoHundredDayAverage ? +((px / q.twoHundredDayAverage - 1) * 100).toFixed(1) : null,
        high52: q.fiftyTwoWeekHigh || null, low52: q.fiftyTwoWeekLow || null,
        earnings: ets ? isoDay(ets) : null,
        analyst: q.averageAnalystRating || null,
        currency: q.currency || 'USD',
        exchange: q.exchange || null,          // Yahoo code (NMS/NYQ/PCX…) → TradingView links
    };
}

async function chain(symbol, opts) {
    const r = Number.isFinite(opts && opts.r) ? opts.r : 0.04;
    const first = await yahooOptions(symbol);
    const exps = first.expirationDates || [];
    if (!exps.length) return { symbol, noOptions: true, val: first.quote ? valuation(first.quote) : null };
    const want = opts && opts.date && exps.includes(+opts.date) ? +opts.date : pickExpiry(exps, opts && opts.days);
    const res = want === exps[0] ? first : await yahooOptions(symbol, want);
    const q = res.quote || first.quote || {};
    const S = q.regularMarketPrice;
    const T = Math.max(1 / 365 / 24, (expiryMs(want) - Date.now()) / (365 * DAY));
    const o = (res.options && res.options[0]) || {};
    // The builder lays out the whole series like a broker's chain, so keep every strike a strategy
    // could reasonably use (deep-ITM LEAPS-style legs included); only absurd far-away strikes are dropped.
    const near = (c) => c.strike >= S * 0.25 && c.strike <= S * 2.5;
    const closes = await dailyCloses(symbol).catch(() => []);
    return {
        symbol, price: S, r,
        expiry: isoDay(want), expiryEpoch: want, dte: Math.round(T * 365), T: +T.toFixed(5),
        expirations: exps.map(e => ({ epoch: e, date: isoDay(e), dte: Math.round((expiryMs(e) - Date.now()) / DAY) })),
        hv20: M.histVol(closes, 20), hv60: M.histVol(closes, 60),
        val: valuation(q),
        calls: (o.calls || []).filter(near).map(c => normContract(c, 'call', S, T, r)),
        puts: (o.puts || []).filter(near).map(c => normContract(c, 'put', S, T, r)),
    };
}

// Volatility snapshot of one underlying — used by the scanner.
function summarize(ch) {
    if (ch.noOptions) return { symbol: ch.symbol, ok: false, reason: 'no-options', val: ch.val };
    const S = ch.price, T = ch.T;
    const atmOf = (arr) => arr.filter(c => c.iv).reduce((b, c) => (!b || Math.abs(c.k - S) < Math.abs(b.k - S) ? c : b), null);
    const ac = atmOf(ch.calls), ap = atmOf(ch.puts);
    const atmIV = ac && ap ? (ac.iv + ap.iv) / 2 : (ac || ap || {}).iv || null;
    const hv = ch.hv20 && ch.hv60 ? (ch.hv20 + ch.hv60) / 2 : (ch.hv20 || ch.hv60);
    const ivhv = atmIV && hv ? atmIV / hv : null;
    const byDelta = (arr, d) => arr.filter(c => c.iv && c.delta != null).reduce((b, c) => (!b || Math.abs(Math.abs(c.delta) - d) < Math.abs(Math.abs(b.delta) - d) ? c : b), null);
    const p25 = byDelta(ch.puts, 0.25), c25 = byDelta(ch.calls, 0.25);
    // "Cheap" contracts: tradable (spread ≤ 15%, real interest), 0.15–0.65 delta, whose implied vol is at
    // least 10% BELOW the stock's realized vol. Conservative on purpose: compared with the LOWER of HV20
    // and HV60 (a crash month makes HV20 explode), ranked by IV/HV — a screen, not a promise.
    const hvLow = ch.hv20 && ch.hv60 ? Math.min(ch.hv20, ch.hv60) : (ch.hv20 || ch.hv60);
    const cheap = hvLow ? [...ch.calls, ...ch.puts].filter(c => c.iv && c.mid >= 0.1 && c.spreadPct != null && c.spreadPct <= 0.15 && (c.oi >= 100 || c.vol >= 50)
        && c.delta != null && Math.abs(c.delta) >= 0.15 && Math.abs(c.delta) <= 0.65 && c.iv <= hvLow * 0.9)
        .map(c => ({ ...c, ivhv: +(c.iv / hvLow).toFixed(3), model: +M.bs(c.type, S, c.k, T, ch.r, 0, hvLow).price.toFixed(3) }))
        .sort((a, b) => a.ivhv - b.ivhv).slice(0, 3) : [];
    return {
        symbol: ch.symbol, ok: true, price: S, expiry: ch.expiry, dte: ch.dte,
        atmIV: atmIV ? +atmIV.toFixed(4) : null, hv20: ch.hv20 ? +ch.hv20.toFixed(4) : null, hv60: ch.hv60 ? +ch.hv60.toFixed(4) : null,
        ivhv: ivhv ? +ivhv.toFixed(3) : null, hvLow: hvLow ? +hvLow.toFixed(4) : null,
        ivRegime: ivhv == null ? null : ivhv < 0.9 ? 'cheap' : ivhv > 1.25 ? 'rich' : 'fair',
        expMove: atmIV ? +(S * atmIV * Math.sqrt(T)).toFixed(2) : null,
        expMovePct: atmIV ? +(atmIV * Math.sqrt(T) * 100).toFixed(1) : null,
        skew: p25 && c25 ? +((p25.iv - c25.iv) * 100).toFixed(1) : null,      // vol points: + = puts richer than calls
        atmOI: (ac ? ac.oi : 0) + (ap ? ap.oi : 0),
        atmSpreadPct: ac && ac.spreadPct != null ? ac.spreadPct : null,
        earningsInWindow: !!(ch.val && ch.val.earnings && ch.val.earnings <= ch.expiry),
        cheap, val: ch.val,
    };
}

async function mapLimit(items, n, fn) {
    const out = new Array(items.length); let i = 0;
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
        while (i < items.length) { const k = i++; try { out[k] = await fn(items[k]); } catch (e) { out[k] = { symbol: items[k], ok: false, reason: 'error', error: String(e.message || e).slice(0, 80) }; } }
    }));
    return out;
}

async function scan(symbols, opts) {
    return mapLimit(symbols, 5, async (s) => summarize(await chain(s, opts)));
}

module.exports = { chain, scan, summarize, pickExpiry };
