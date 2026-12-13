// ========== FedWatch — FOMC rate-decision probabilities from 30-Day Fed Funds futures ==========
//
// Same methodology as CME FedWatch, computed from public data the platform already uses:
//   • ZQ futures (CBOT 30-Day Fed Funds, one contract per month) — Yahoo chart API, daily closes
//   • effective rate (DFF) + FOMC target range (DFEDTARL/DFEDTARU) — FRED
//   • FOMC meeting dates — federalreserve.gov calendar (parsed), with a built-in fallback list
// A contract settles on the month's AVERAGE effective rate, so price P ⇒ average rate 100 − P.
// For a meeting month the average splits into the days before and after the decision; solving
// that gives the rate expected after the meeting. Each meeting's expected move is split into whole
// 25bp steps (δ = −10bp ⇒ 40% cut / 60% hold) and the moves are chained into a probability tree.
// "Yesterday" and "last week" are recomputed from the futures' earlier closes — nothing is stored.
'use strict';

const STEP = 0.25;
const MONTH_CODES = 'FGHJKMNQUVXZ';
const UA = { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' };

// Decision days (2nd day of each meeting). Used when the Fed page can't be fetched/parsed.
const FOMC_FALLBACK = [
    '2026-01-28', '2026-03-18', '2026-04-29', '2026-06-17', '2026-07-29', '2026-09-16', '2026-10-28', '2026-12-09',
    '2027-01-27', '2027-03-17', '2027-04-28', '2027-06-09', '2027-07-28', '2027-09-15', '2027-10-27', '2027-11-17',
];
const MONTHS_EN = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
    jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

// ── calendar helpers ──
const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();   // m = 1..12
const monthKey = (iso) => iso.slice(0, 7);
function shiftMonth(key, n) {
    let [y, m] = key.split('-').map(Number);
    m += n; while (m > 12) { m -= 12; y++; } while (m < 1) { m += 12; y--; }
    return `${y}-${String(m).padStart(2, '0')}`;
}
const implied = (price) => (price > 0 && isFinite(price) ? 100 - price : null);

// ── probability tree ──
function binarySplit(deltaPct) {
    const s = deltaPct / STEP;
    const lo = Math.floor(s + 1e-9), frac = s - lo;
    const out = new Map();
    if (frac < 1e-6) out.set(lo, 1);
    else { out.set(lo, 1 - frac); out.set(lo + 1, frac); }
    return out;
}
function convolve(dist, move) {
    const out = new Map();
    for (const [a, pa] of dist) for (const [b, pb] of move) out.set(a + b, (out.get(a + b) || 0) + pa * pb);
    return out;
}

// Pure computation (exported for tests). futures: { 'YYYY-MM': price }.
function computeFedWatch({ asOf, effr, target, meetings, futures }) {
    const upcoming = (meetings || []).filter(d => d > asOf).sort();
    const meetingMonths = new Set(upcoming.map(monthKey));
    const clean = (k) => !meetingMonths.has(k) && implied(futures[k]) != null;
    const out = [], warnings = [];
    let start = effr;
    let dist = new Map([[0, 1]]);
    for (let i = 0; i < upcoming.length; i++) {
        const date = upcoming[i];
        const mk = monthKey(date);
        const [y, m] = mk.split('-').map(Number);
        const N = daysInMonth(y, m), d = Number(date.slice(8, 10));   // new rate effective from day d+1
        const avg = implied(futures[mk]);
        const nk = shiftMonth(mk, 1);
        // Start of the month: re-anchor on a meeting-free previous month when there is one.
        const pk = shiftMonth(mk, -1);
        if (out.length && clean(pk) && pk > monthKey(asOf)) start = implied(futures[pk]);
        let end = null, method = '';
        if (N - d <= 10 && clean(nk)) {
            // Late-month meeting: the few post-meeting days would amplify noise ×N/(N−d), so read the
            // new rate straight off the following meeting-free month (CME's choice).
            end = implied(futures[nk]); method = 'next-month';
        } else if (N - d <= 10 && meetingMonths.has(nk) && clean(shiftMonth(nk, 1)) && implied(futures[nk]) != null) {
            // Late-month meeting followed by another meeting month: solve backwards from the month
            // after that (well-conditioned) instead of dividing by a handful of days.
            const nd = upcoming[i + 1];
            const [ny, nm] = nk.split('-').map(Number);
            const NN = daysInMonth(ny, nm), dd = Number(nd.slice(8, 10));
            const nextEnd = implied(futures[shiftMonth(nk, 1)]);
            end = (NN * implied(futures[nk]) - (NN - dd) * nextEnd) / dd; method = 'backward';
        } else if (avg != null && N - d > 0) {
            end = (N * avg - d * start) / (N - d); method = 'meeting-month';
        } else if (clean(nk)) {
            end = implied(futures[nk]); method = 'next-month';
        }
        if (end == null || !isFinite(end)) { warnings.push(`no futures for ${mk}`); break; }
        const move = binarySplit(end - start);
        dist = convolve(dist, move);
        let cut = 0, hold = 0, hike = 0;
        for (const [k, p] of move) { if (k < 0) cut += p; else if (k > 0) hike += p; else hold += p; }
        out.push({
            date, method,
            impliedRate: +end.toFixed(4),
            expectedChangeBp: +((end - start) * 100).toFixed(1),          // this meeting's own move
            impliedCumulativeBp: +((end - effr) * 100).toFixed(1),       // vs today's effective rate
            pMove: { cut: +cut.toFixed(4), hold: +hold.toFixed(4), hike: +hike.toFixed(4) },
            probs: [...dist.entries()].filter(([, p]) => p >= 0.001).sort((a, b) => a[0] - b[0])
                .map(([steps, p]) => ({ steps, lower: +(target.lower + steps * STEP).toFixed(2), upper: +(target.upper + steps * STEP).toFixed(2), p: +p.toFixed(4) })),
        });
        start = end;
    }
    return { meetings: out, warnings };
}

// ── data fetchers ──
async function fetchJson(url, ms, init) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), ms);
    try {
        const r = await fetch(url, Object.assign({ signal: ac.signal }, init || {}));
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return await r.json();
    } finally { clearTimeout(t); }
}

// Daily closes → [{date, close}] (oldest first).
async function yahooDaily(symbol, range) {
    const j = await fetchJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=1d`, 7000, { headers: UA });
    const res = j && j.chart && j.chart.result && j.chart.result[0];
    if (!res || !res.timestamp) return [];
    const cl = res.indicators.quote[0].close || [];
    const out = [];
    res.timestamp.forEach((ts, i) => { if (cl[i] != null && cl[i] > 0) out.push({ date: new Date(ts * 1000).toISOString().slice(0, 10), close: cl[i] }); });
    return out;
}

async function fredObs(fredKey, id, limit) {
    const j = await fetchJson(`https://api.stlouisfed.org/fred/series/observations?series_id=${id}&api_key=${fredKey}&file_type=json&sort_order=desc&limit=${limit}`, 7000, { headers: { Accept: 'application/json' } });
    return (j.observations || []).filter(o => o.value !== '.' && o.value !== '').map(o => ({ date: o.date, value: parseFloat(o.value) }));
}
const valueOn = (obs, date) => { const o = obs.find(x => x.date <= date); return o ? o.value : (obs[0] ? obs[0].value : null); };   // obs newest first

async function fomcDates() {
    const dates = new Set(FOMC_FALLBACK);
    let source = 'fallback';
    try {
        const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 5000);
        const html = await (await fetch('https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm', { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: ac.signal })).text();
        clearTimeout(t);
        const yearRe = /(\d{4}) FOMC Meetings/g; let ym; const starts = [];
        while ((ym = yearRe.exec(html))) starts.push({ y: +ym[1], i: ym.index });
        for (let k = 0; k < starts.length; k++) {
            const seg = html.slice(starts[k].i, k + 1 < starts.length ? starts[k + 1].i : starts[k].i + 40000);
            const re = /fomc-meeting__month[^>]*>\s*<strong>([^<]+)<\/strong>[\s\S]*?fomc-meeting__date[^>]*>([^<]+)</g; let m;
            while ((m = re.exec(seg))) {
                const monthTxt = m[1].trim().toLowerCase().split('/').pop();      // "Apr/May" → may (2-day span crossing months)
                const days = (m[2].match(/\d+/g) || []).map(Number);
                const mm = MONTHS_EN[monthTxt]; const dd = days[days.length - 1];
                if (mm && dd && !/notation vote|unscheduled/i.test(m[2])) {
                    dates.add(`${starts[k].y}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`);
                    source = 'federalreserve.gov';
                }
            }
        }
    } catch (e) { /* keep the fallback list */ }
    return { dates: [...dates].sort(), source };
}

// Market regime context: VIX term structure + S&P 500 vs its 200-day average.
async function regimeContext() {
    const [v9, v, v3, spy] = await Promise.all(['^VIX9D', '^VIX', '^VIX3M', 'SPY'].map(s => yahooDaily(s, s === 'SPY' ? '1y' : '1mo').catch(() => [])));
    const last = (a) => (a.length ? a[a.length - 1].close : null);
    const vix = last(v), vix9d = last(v9), vix3m = last(v3);
    let spyPx = null, spy200 = null;
    if (spy.length >= 200) { spyPx = last(spy); spy200 = spy.slice(-200).reduce((s, x) => s + x.close, 0) / 200; }
    const vixPrev5 = v.length > 5 ? v[v.length - 6].close : null;
    return {
        vix, vix9d, vix3m, vixChange5d: vix != null && vixPrev5 != null ? +(vix - vixPrev5).toFixed(2) : null,
        termStructure: vix != null && vix3m != null ? (vix3m >= vix ? 'contango' : 'backwardation') : null,
        spy: spyPx, spy200: spy200 != null ? +spy200.toFixed(2) : null,
        spyVs200Pct: spyPx != null && spy200 ? +((spyPx / spy200 - 1) * 100).toFixed(2) : null,
    };
}

async function getFedWatch(fredKey) {
    const now = new Date();
    const thisMonth = now.toISOString().slice(0, 7);
    const months = Array.from({ length: 16 }, (_, i) => shiftMonth(thisMonth, i));
    const symbolOf = (mk) => `ZQ${MONTH_CODES[Number(mk.slice(5, 7)) - 1]}${mk.slice(2, 4)}.CBT`;

    const [fomc, series, dff, lower, upper, regime] = await Promise.all([
        fomcDates(),
        Promise.all(months.map(mk => yahooDaily(symbolOf(mk), '1mo').then(s => [mk, s]).catch(() => [mk, []]))),
        fredObs(fredKey, 'DFF', 25),
        fredObs(fredKey, 'DFEDTARL', 25),
        fredObs(fredKey, 'DFEDTARU', 25),
        regimeContext().catch(() => null),
    ]);
    const byMonth = Object.fromEntries(series);
    // Trading dates seen across the curve; "today" = the latest date most contracts have priced.
    const count = {};
    for (const mk of months) for (const b of byMonth[mk]) count[b.date] = (count[b.date] || 0) + 1;
    const withData = months.filter(mk => byMonth[mk].length).length;
    const dates = Object.keys(count).filter(d => count[d] >= Math.max(3, Math.floor(withData * 0.6))).sort();
    if (!dates.length || !dff.length || !lower.length || !upper.length) throw new Error('fedwatch: missing futures or FRED data');
    const curveOn = (date) => {
        const f = {};
        for (const mk of months) { const s = byMonth[mk]; let px = null; for (const b of s) { if (b.date <= date) px = b.close; else break; } if (px != null) f[mk] = px; }
        return f;
    };
    const snapshot = (date) => {
        const target = { lower: valueOn(lower, date), upper: valueOn(upper, date) };
        const effr = valueOn(dff, date);
        const r = computeFedWatch({ asOf: date, effr, target, meetings: fomc.dates, futures: curveOn(date) });
        return { asOf: date, effr, target, meetings: r.meetings, warnings: r.warnings };
    };
    const d0 = dates[dates.length - 1];
    const today = snapshot(d0);
    const prevDay = dates.length >= 2 ? snapshot(dates[dates.length - 2]) : null;
    const prevWeek = dates.length >= 6 ? snapshot(dates[dates.length - 6]) : null;
    const pick = (snap, date) => { const m = snap && snap.meetings.find(x => x.date === date); return m ? { asOf: snap.asOf, pMove: m.pMove, impliedRate: m.impliedRate, probs: m.probs } : null; };
    for (const m of today.meetings) { m.prevDay = pick(prevDay, m.date); m.prevWeek = pick(prevWeek, m.date); }
    return {
        asOf: d0,
        effr: today.effr, effrDate: (dff.find(x => x.date <= d0) || dff[0]).date,
        target: today.target,
        meetings: today.meetings,
        warnings: today.warnings,
        regime,
        sources: { futures: 'CBOT 30-Day Fed Funds (ZQ) via Yahoo', rates: 'FRED DFF / DFEDTARL / DFEDTARU', fomc: fomc.source },
        updatedAt: now.toISOString(),
    };
}

module.exports = { getFedWatch, computeFedWatch, binarySplit, convolve };
