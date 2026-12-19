// ============================================================================
// Finextium — Reports Agent (24/7 earnings-report puller)
// ----------------------------------------------------------------------------
// Sibling of scanner.js / macro-feed.js. Continuously sweeps EVERY company on the
// platform (US: S&P 500 ∪ Nasdaq-100, IL: TA-125), pulls each one's latest
// normalized financial report (Yahoo-first → no FMP quota burn), computes the same
// score the UI shows (ReportsEngine.buildReport), and upserts it into Supabase
// `company_reports`. The reports page reads that table, so a freshly-released report
// lands on the platform automatically — no one has to open the company first.
//
// New report detection: when a company's `asOf` (latest period end) advances past
// what we last stored, it's a fresh report → logged and counted in the heartbeat.
//
// Run:  node reports-agent.js                  (daemon)
//       node reports-agent.js --once           (single full sweep, then exit)
//   Test / diagnostics flags (combine freely):
//       --dry-run          never writes: no upsert_company_report, no heartbeat (secret optional)
//       --universe-only    load the universe, print the per-market counts, exit
//       --symbols=A,B      sweep only these symbols (dry-run prints the acceptance fields)
//       --limit=N          sweep only the first N companies of the universe
//
// Required env (VPS: /opt/finextium/agent-scanner/.env):
//   SUPABASE_URL, SUPABASE_ANON_KEY, AGENT_WRITE_SECRET
//   SITE_URL=https://www.finextium.com   (universe + reconcile endpoint; NOT the stale vercel.app alias)
//   REPORTS_MARKETS=sp500,ndx,il          (recommended; see loadUniverse)
// ============================================================================

require('dotenv').config();
const path = require('path');
const { createClient } = require('@supabase/supabase-js');
try { if (!globalThis.WebSocket) globalThis.WebSocket = require('ws'); } catch (e) { }

// Reuse the EXACT same report builder + scorer the website uses (no logic drift).
const { fetchReport, fetchYahooStats } = require(path.join(__dirname, '..', 'lib', 'reports-data.js'));
const ReportsEngine = require(path.join(__dirname, '..', 'js', 'reports-engine.js'));

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_KEY;
const AGENT_WRITE_SECRET = process.env.AGENT_WRITE_SECRET;
// NOTE: finextium-dashboard.vercel.app is a STALE alias pinned to an old deployment
// (no r2k branch, pre-Parsoid Wikipedia parsers) — always use the production domain.
const SITE = (process.env.SITE_URL || 'https://www.finextium.com').replace(/\/+$/, '');
// GENTLE defaults — the upserts share Supabase's 60-connection pool with the AUTH service. Too much
// concurrency/frequency here once exhausted the pool and locked everyone out of login. Keep BATCH low.
const BATCH = parseInt(process.env.REPORTS_BATCH || '2', 10);          // concurrent fetches per wave (low → few DB conns)
const GAP_MS = parseInt(process.env.REPORTS_GAP_MS || '2500', 10);     // pause between waves (gentle on Yahoo + DB)
const REST_MIN = parseFloat(process.env.REPORTS_REST_MIN || '30');     // rest between full sweeps
const HEARTBEAT_EVERY = parseInt(process.env.REPORTS_HEARTBEAT_EVERY || '80', 10); // heartbeat every N companies
const ARGV = process.argv.slice(2);
const _flag = (name) => ARGV.includes('--' + name);
const _opt = (name) => { const a = ARGV.find(x => x.startsWith('--' + name + '=')); return a ? a.slice(name.length + 3) : null; };
const DRY_RUN = _flag('dry-run');
const UNIVERSE_ONLY = _flag('universe-only');
const RUN_ONCE = _flag('once') || DRY_RUN || UNIVERSE_ONLY || !!_opt('symbols');
const ONLY_SYMBOLS = String(_opt('symbols') || '').split(',').map(x => x.trim().toUpperCase()).filter(Boolean);
const LIMIT = parseInt(_opt('limit') || '0', 10) || 0;
// Per-market universe fetch deadline. The Vercel function itself now bounds every upstream
// (api.nasdaq.com used to hang it until the platform's 502); this is the agent-side backstop.
const UNIVERSE_TIMEOUT_MS = parseInt(process.env.REPORTS_UNIVERSE_TIMEOUT_MS || '45000', 10);
// A market list shorter than this is a broken parse, not a real index → treated as a failure.
const MIN_UNIVERSE = { ndx: 50, sp500: 100, us: 100, il: 50, r2k: 20 };
// Universe smaller than this fraction of the previous sweep ⇒ loud warning + heartbeat flag.
const SHRINK_ALARM = 0.5;

// ── Freshness reconciliation ──────────────────────────────────────────────────
// Yahoo's fundamentals-timeseries (the free/unlimited source the sweep uses) lags a just-FILED
// quarter by days-to-weeks — e.g. NVDA reported late-Aug but Yahoo still served as_of Apr-30. When
// a name's latest quarter looks stale (a newer one is almost certainly filed) we reconcile it from
// the SITE's own report endpoint (${SITE}/api/technicals?mode=report), which runs on Vercel and
// merges FMP + Yahoo + SEC XBRL (SEC carries a 10-Q the day it is filed) — the VPS itself can't reach FMP directly
// ("fetch failed" from the datacenter IP), and Vercel's response is CDN-cached 6h so this is cheap
// on FMP no matter how often the sweep asks. A name is only ever reconciled UP: once its fresh
// quarter is stored, the lagging Yahoo value can't overwrite it (stored month > fetched ⇒ skip). The daily
// cap is a loose safety net (the CDN cache is the real FMP limiter); it's high enough to never
// starve a stale name in the ~100-name NDX sweep.
const FMP_RECON_CAP = parseInt(process.env.REPORTS_FMP_CAP || '150', 10);        // recon fetches/day (safety net)
// STALENESS: a row is re-fetched through the site (FMP+Yahoo+SEC merge) when its best known quarter
// ended more than STALE_DAYS ago (a newer 10-Q/10-K is almost certainly out), or when its stored
// next-earnings date has already passed (the company reported after that quarter). Both share the
// daily cap above; a symbol that came back no newer is not re-asked for RECON_RETRY_DAYS.
const STALE_DAYS = parseInt(process.env.REPORTS_STALE_DAYS || process.env.REPORTS_FMP_STALE_DAYS || '100', 10);
const RECON_RETRY_DAYS = parseFloat(process.env.REPORTS_RECON_RETRY_DAYS || '3');
let _fmpRecon = { day: '', n: 0 };
function _fmpReconBudget() {
    const d = new Date().toISOString().slice(0, 10);
    if (_fmpRecon.day !== d) _fmpRecon = { day: d, n: 0 };
    if (_fmpRecon.n >= FMP_RECON_CAP) return false;
    _fmpRecon.n++;
    return true;
}
function _fmpReconLeft() {
    const d = new Date().toISOString().slice(0, 10);
    return _fmpRecon.day !== d ? FMP_RECON_CAP : Math.max(0, FMP_RECON_CAP - _fmpRecon.n);
}
const _reconTried = Object.create(null);   // symbol → ms of the last reconcile that brought nothing newer
const _ym = (d) => String(d || '').slice(0, 7);
const _todayStr = () => new Date().toISOString().slice(0, 10);
function isStale(asOf, nextEarnings) {
    if (!asOf) return true;
    const ageDays = (Date.now() - Date.parse(asOf)) / 864e5;
    if (ageDays > STALE_DAYS) return true;
    // reported since: the earnings date we stored for this name is behind us and after the quarter end
    return !!(nextEarnings && nextEarnings < _todayStr() && nextEarnings > asOf);
}
// Pull the FMP-merged report from the site API (Vercel does the FMP fetch the VPS can't). Returns a
// report object shaped exactly like fetchReport's output, or null. No cache-buster on purpose — the
// 6h CDN cache keeps FMP usage tiny; a freshly-filed quarter lands within that window.
async function fetchMergedReportViaSite(symbol) {
    try {
        const mkt = /\.TA$/i.test(symbol) ? 'il' : 'us';
        const r = await fetch(`${SITE}/api/technicals?mode=report&symbol=${encodeURIComponent(symbol)}&market=${mkt}`, { headers: { Accept: 'application/json' } });
        if (!r.ok) return null;
        const j = await r.json();
        return (j && Array.isArray(j.quarters) && j.quarters.length) ? j : null;
    } catch (e) { return null; }
}

function log(...a) { console.log(`[${new Date().toISOString()}]`, ...a); }
function fail(m) { console.error(`[${new Date().toISOString()}] FATAL:`, m); process.exit(1); }
if (!SUPABASE_URL || !SUPABASE_ANON_KEY) fail('Missing SUPABASE_URL / SUPABASE_ANON_KEY');
if (!AGENT_WRITE_SECRET && !DRY_RUN) fail('Missing AGENT_WRITE_SECRET');
if (DRY_RUN) console.log('[dry-run] read-only: no upsert_company_report, no heartbeat.');
const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ── Universe: same source the reports page uses (tickers + GICS sectors) ──────
// r2k (Russell 2000, ~2000 small/mid-caps) is OPT-IN (SWEEP_R2K=1). It quadrupled the
// table to ~2500 JSONB rows, whose autovacuum/checkpoint pegged the free-tier compute
// and starved the AUTH service's DB connection ("dial tcp 5432: i/o timeout" → login
// 504s). Default: sweep us+il only (~700 companies); r2k board scores load on-demand
// client-side, so nothing user-facing is lost.
const SWEEP_R2K = process.env.SWEEP_R2K === '1';
// REPORTS_MARKETS (comma-separated) scopes the sweep to specific index universes, e.g.
//   REPORTS_MARKETS=ndx     → only the ~100 Nasdaq-100 names (far lighter on the disk-I/O budget)
//   REPORTS_MARKETS=us,il   → the historical full sweep (also the default when unset)
// Valid codes map to /api/technicals?market=<code>: ndx, sp500, us, il, r2k.
const REPORTS_MARKETS = String(process.env.REPORTS_MARKETS || '')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
// The DB `market` column groups rows the way the board + trading-agent expect (us / il / r2k).
// ndx and sp500 are US large-cap SUBSETS, so their rows must stay market='us' — otherwise
// anything that filters market='us' (e.g. the AI trading-agent's top-scored-US-stocks context)
// would stop seeing them. Fetch from the ndx/sp500 list, but store under 'us'.
const STORE_MARKET = { ndx: 'us', sp500: 'us', us: 'us', il: 'il', r2k: 'r2k' };

// ── Stored state (seeded from company_reports, kept current after every upsert) ──
// symbol → { market, sector, asOf, nextEarnings, source, sig }
const stored = Object.create(null);

// The rows already in company_reports for one DB market (paged — PostgREST caps a select at 1000).
async function storedSymbolsFor(storeMkt) {
    const out = [];
    for (let from = 0; ; from += 1000) {
        const { data, error } = await supabase.from('company_reports')
            .select('symbol,sector').eq('market', storeMkt).order('symbol').range(from, from + 999);
        if (error) throw new Error(error.message);
        for (const r of (data || [])) out.push({ symbol: r.symbol, sector: r.sector || null });
        if (!data || data.length < 1000) break;
    }
    return out;
}

async function fetchMarketList(market) {
    const url = `${SITE}/api/technicals?mode=tickers&market=${market}&sv=3` + (market === 'il' ? '&stocksOnly=1' : '');
    const t0 = Date.now();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), UNIVERSE_TIMEOUT_MS);
    try {
        const r = await fetch(url, { headers: { Accept: 'application/json' }, signal: ac.signal });
        const ms = Date.now() - t0;
        if (!r.ok) {
            let body = ''; try { body = (await r.text()).slice(0, 160).replace(/\s+/g, ' '); } catch (e) { }
            return { ok: false, status: r.status, ms, error: `HTTP ${r.status}${body ? ' ' + body : ''}` };
        }
        const j = await r.json();
        const tickers = Array.isArray(j.tickers) ? j.tickers : [];
        const min = MIN_UNIVERSE[market] || 1;
        if (tickers.length < min) return { ok: false, status: r.status, ms, error: `only ${tickers.length} tickers (< ${min})` };
        return { ok: true, status: r.status, ms, tickers, sectors: j.sectors || {} };
    } catch (e) {
        const ms = Date.now() - t0;
        return { ok: false, status: null, ms, error: e.name === 'AbortError' ? `timeout after ${UNIVERSE_TIMEOUT_MS}ms` : (e.message || String(e)) };
    } finally { clearTimeout(timer); }
}

// ── Universe loader ───────────────────────────────────────────────────────────
// Every market fetch is logged with its count / HTTP status / error. A failed market falls back
// to the symbols already stored for it, so one flaky upstream (api.nasdaq.com hung the ndx list
// from Oct-2026 on) can never again shrink a sweep to the 3 watched names.
async function loadUniverse() {
    const markets = REPORTS_MARKETS.length
        ? REPORTS_MARKETS
        : (SWEEP_R2K ? ['us', 'il', 'r2k'] : ['us', 'il']);
    const out = [];
    const bySym = new Map();
    const stats = [];
    const add = (symbol, market, sector) => {
        const sym = String(symbol || '').toUpperCase().trim();
        if (!sym) return false;
        const have = bySym.get(sym);
        if (have) { if (!have.sector && sector) have.sector = sector; return false; }
        const it = { symbol: sym, market, sector: sector || null };
        bySym.set(sym, it); out.push(it);
        return true;
    };
    for (const market of markets) {
        const storeMkt = STORE_MARKET[market] || market;
        let res = await fetchMarketList(market);
        if (!res.ok) {
            log(`universe ${market}: attempt 1 failed · ${res.error} · ${res.ms}ms — retrying once`);
            await sleep(5000);
            res = await fetchMarketList(market);
        }
        if (res.ok) {
            let added = 0;
            for (const t of res.tickers) if (add(t, storeMkt, res.sectors[t])) added++;
            log(`universe ${market}: ${res.tickers.length} tickers · HTTP ${res.status} · ${res.ms}ms · +${added} new`);
            stats.push({ market, count: res.tickers.length, added, status: res.status, ms: res.ms, fallback: false });
            continue;
        }
        // FALLBACK — the symbols already in company_reports for this market's DB group.
        // (ndx/sp500 rows are stored as 'us'; the table doesn't record index membership, so their
        // fallback is the whole stored US set — a superset, never a shrink.)
        let fb = [];
        try { fb = await storedSymbolsFor(storeMkt); } catch (e) { log(`universe ${market}: fallback read failed · ${e.message}`); }
        let added = 0;
        for (const r of fb) if (add(r.symbol, storeMkt, r.sector)) added++;
        log(`⚠ universe ${market}: FAILED · status=${res.status != null ? res.status : 'none'} · ${res.error} · ${res.ms}ms → fallback to ${fb.length} stored '${storeMkt}' rows (+${added} new)`);
        stats.push({ market, count: fb.length, added, status: res.status, ms: res.ms, error: res.error, fallback: true });
    }
    // WATCHED symbols (any user's watchlist) always join the sweep — so a starred
    // Russell name gets 24/7 score/next-earnings updates even though the full ~2000-name
    // r2k sweep is opt-in. A handful of extra names can't re-bloat the table.
    if (!SWEEP_R2K && AGENT_WRITE_SECRET) {
        try {
            const { data, error } = await supabase.rpc('get_tracked_symbols', { p_secret: AGENT_WRITE_SECRET });
            if (error) log('tracked-symbols warn:', error.message);
            else if (Array.isArray(data)) {
                let added = 0;
                for (const row of data) if (add(row.symbol, row.market || 'r2k', null)) added++;
                if (added) log(`universe: +${added} watched symbols (outside the base sweep)`);
            }
        } catch (e) { log('tracked-symbols warn:', e.message); }
    }
    const fallbackMarkets = stats.filter(x => x.fallback).map(x => x.market);
    log(`universe total: ${out.length} companies · ` + stats.map(x => `${x.market}=${x.count}${x.fallback ? '(fallback)' : ''}`).join(' · '));
    return { items: out, stats, fallbackMarkets };
}

// Swap in a fresher Yahoo price on a richer stored blob (same quarter, FMP/SEC-merged) without
// throwing away the fields only the merge carries. Market cap follows the price.
function _withFreshPrice(blob, fast) {
    const out = { ...blob };
    if (fast && fast.price > 0) {
        const old = out.price;
        out.price = fast.price;
        out.priceAsOf = fast.priceAsOf || null;
        const sh = out.quarters && out.quarters[0] && out.quarters[0].sharesOut;
        if (sh > 0 && (!out.currency || !fast.currency || out.currency === fast.currency)) out.marketCap = fast.price * sh;
        else if (out.marketCap > 0 && old > 0) out.marketCap = out.marketCap * (fast.price / old);
    }
    if (fast && fast.nextEarningsDate) out.nextEarningsDate = fast.nextEarningsDate;
    return out;
}
async function _storedBlob(symbol) {
    try {
        const { data } = await supabase.from('company_reports').select('report').eq('symbol', symbol).limit(1);
        const rep = data && data[0] && data[0].report;
        return (rep && Array.isArray(rep.quarters) && rep.quarters.length) ? rep : null;
    } catch (e) { return null; }
}
const _richSource = (src) => /fmp|sec/i.test(String(src || ''));

// ── Refresh one company → upsert its latest report + score ────────────────────
async function refreshOne(item, opts) {
    const { symbol, market } = item;
    const prior = stored[symbol] || null;
    const priorAsOf = prior && prior.asOf || null;
    let report = null;
    try {
        // yahooFirst keeps us off the FMP daily quota — Yahoo carries the quarters + price for scoring.
        report = await fetchReport(symbol, market, { yahooFirst: true });
    } catch (e) { report = null; }
    const fastOk = !!(report && Array.isArray(report.quarters) && report.quarters.length);
    let asOf = fastOk ? (report.asOf || report.quarters[0].date || null) : null;
    let via = fastOk ? (report.source || 'yahoo') : null;
    const fastAsOf = asOf;

    // Where the fast (Yahoo) path stands against what we already stored:
    //   fastBehind — we stored a NEWER quarter (Yahoo still lags it) → never downgrade
    //   richSame   — same quarter, but the stored blob is the FMP/SEC merge and this is Yahoo-only
    const fastBehind = !!(priorAsOf && (!asOf || _ym(priorAsOf) > _ym(asOf)));
    const richSame = !!(priorAsOf && asOf && _ym(priorAsOf) === _ym(asOf) && _richSource(prior.source) && !_richSource(report && report.source));
    // Blobs written before price_as_of / financialDebt / cash+STI existed ("legacy") that the fast
    // path can't replace get rebuilt ONCE from the site merge, so their net debt / price time are right.
    const needUpgrade = !!(prior && prior.legacy && (fastBehind || richSame));

    // STALENESS RECONCILE — newest quarter we know of (stored or just fetched) is old, or the company
    // has reported since → ask the site (FMP+Yahoo+SEC merge on Vercel) for the filed quarter.
    const bestAsOf = fastBehind ? priorAsOf : asOf;
    const triedAt = _reconTried[symbol] || 0;
    const mayRetry = (Date.now() - triedAt) > RECON_RETRY_DAYS * 864e5;
    let reconciled = false, upgraded = false;
    if ((isStale(bestAsOf, prior && prior.nextEarnings) || needUpgrade) && mayRetry && _fmpReconBudget()) {
        const merged = await fetchMergedReportViaSite(symbol);   // Vercel FMP+Yahoo+SEC union
        const newer = !!(merged && merged.asOf && (!bestAsOf || _ym(merged.asOf) > _ym(bestAsOf)));
        const sameForUpgrade = !!(needUpgrade && merged && merged.asOf && _ym(merged.asOf) === _ym(bestAsOf));
        if (newer || sameForUpgrade) {
            report = fastOk ? _withFreshPrice(merged, report) : merged;
            asOf = merged.asOf; via = 'site:' + (merged.source || '?');
            reconciled = newer; upgraded = !newer;
            delete _reconTried[symbol];
        } else {
            _reconTried[symbol] = Date.now();
        }
    }
    if (!fastOk && !reconciled && !upgraded) return { ok: false, symbol };

    if (!reconciled && !upgraded && (fastBehind || richSame)) {
        // NEVER DOWNGRADE / keep the richer blob: re-score the STORED report with the fresh price
        // (+ next earnings). Only written below if the score/dates actually moved.
        const blob = await _storedBlob(symbol);
        if (!blob) return { ok: true, skipped: true, symbol, reason: 'newer-stored' };
        report = _withFreshPrice(blob, report);
        asOf = blob.asOf || priorAsOf;
        via = `stored:${blob.source || '?'}+price` + (fastBehind ? ` (fast path lags at ${fastAsOf || '—'})` : '');
    }

    // Next earnings date — the fast (Yahoo-only) report path doesn't carry it for US, so fetch the
    // stat ONCE and reuse the stored future date on later sweeps (no extra Yahoo call until it passes).
    const todayStr = _todayStr();
    let nextEarnings = report.nextEarningsDate || null;
    if (!nextEarnings || nextEarnings < todayStr) {
        const cached = prior && prior.nextEarnings;
        if (cached && cached >= todayStr) nextEarnings = cached;
        else { try { const st = await fetchYahooStats(symbol); if (st && st.nextEarningsDate) nextEarnings = st.nextEarningsDate; } catch (e) { /* skip */ } }
    }

    // Price provenance travels with the blob, so the UI can say "price as of …" (or flag it stale).
    report.price_as_of = report.priceAsOf || new Date().toISOString();

    const model = ReportsEngine.buildReport(report);
    const score = (model.score && model.score.value != null) ? model.score.value : null;
    const improved = !!(model.beat && model.beat.improved);
    if (Array.isArray(model.sanity) && model.sanity.length) {
        log(`sanity ${symbol}: ` + model.sanity.map(c => `${c.field} ${c.reason}${c.raw != null && isFinite(c.raw) ? ` (${(c.raw * 100).toFixed(0)}%)` : ''}`).join(', ') + ' → shown as "לא בר השוואה"');
    }

    if (opts && opts.inspect) printInspect(symbol, report, model, via);

    // CHANGE DETECTION — the board only reads score/improved/as_of/next_earnings, so when none
    // of them moved there is NOTHING to write. Rewriting the full report JSONB for every company
    // every sweep flooded Postgres with WAL/TOAST writes, drained the disk-I/O budget, and made
    // the whole platform (incl. login) hang intermittently. Skip unchanged rows entirely.
    const sig = `${asOf}|${score}|${improved ? 1 : 0}|${nextEarnings || ''}`;
    // A reconciled/upgraded quarter is written regardless; so is a legacy blob (no price_as_of) once
    // nothing better is pending for it — one that still awaits its site rebuild waits for that.
    const stampLegacy = !!(prior && prior.legacy && !needUpgrade);
    if (prior && prior.sig === sig && !reconciled && !upgraded && !stampLegacy) return { ok: true, skipped: true, symbol, reason: 'unchanged' };

    const payload = {
        symbol, market,
        company_name: report.companyName || symbol,
        sector: item.sector || report.sector || null,
        as_of: asOf,
        score, improved,
        next_earnings: nextEarnings || null,
        report,
    };
    if (DRY_RUN) {
        log(`[dry-run] would upsert ${symbol} · as_of=${asOf} · score=${score} · next_earnings=${nextEarnings || '—'} · via=${via}`);
    } else {
        const { error } = await supabase.rpc('upsert_company_report', { p_secret: AGENT_WRITE_SECRET, p_item: payload });
        if (error) { log(`upsert ${symbol} warn:`, error.message); return { ok: false, symbol }; }
    }
    // Fresh report = the stored quarter moved to a NEWER month (not a day-level re-date of the same one).
    const isNew = !!(asOf && priorAsOf && _ym(asOf) > _ym(priorAsOf));
    stored[symbol] = { market, sector: payload.sector, asOf, nextEarnings, source: report.source || null, sig, legacy: needUpgrade && !upgraded };
    if (reconciled) log(`reconciled ${symbol}: ${priorAsOf || '—'} → ${asOf} via ${via}`);
    if (upgraded) log(`upgraded ${symbol}: legacy blob rebuilt from ${via} (${asOf})`);
    return { ok: true, isNew, reconciled, upgraded, symbol, asOf };
}

function printInspect(symbol, report, model, via) {
    const q0 = report.quarters[0] || {};
    const m0 = model.latest || {};
    const B = (v) => v == null ? '—' : (Math.abs(v) >= 1e9 ? (v / 1e9).toFixed(3) + 'B' : Math.abs(v) >= 1e6 ? (v / 1e6).toFixed(1) + 'M' : String(v));
    const pc = (v) => v == null ? '—' : (v * 100).toFixed(1) + '%';
    console.log([
        `── ${symbol} (via ${via}) ──`,
        `  asOf=${report.asOf}  reportedDate=${report.reportedDate || '—'}  source=${report.source || '—'}`,
        `  price=${report.price} @ ${report.priceAsOf || '—'}`,
        `  cash=${B(q0.cash)}  cashAndShortTermInvestments=${B(q0.cashAndShortTermInvestments)}  longTermInvestments=${B(q0.longTermInvestments)}`,
        `  totalDebt=${B(q0.totalDebt)}  financialDebt=${B(q0.financialDebt)}  leases=${B(q0.leaseLiabilities)}  netDebt=${B(m0.netDebt)}${m0.noFinancialDebt ? '  (אין חוב פיננסי)' : ''}`,
        `  revenue=${B(m0.revenue)}  revenueYoY=${m0.yoyRevenue != null ? pc(m0.yoyRevenue) : (m0.yoyRevenueNC ? 'לא בר השוואה (' + m0.yoyRevenueNC + ')' : '—')}  score=${model.score && model.score.value}`,
    ].join('\n'));
}

async function heartbeat(nextRunMs, result) {
    if (DRY_RUN) { log(`[dry-run] heartbeat skipped: ${result}`); return; }
    try {
        const next = new Date(Date.now() + nextRunMs).toISOString();
        await supabase.rpc('upsert_agent_status', { p_secret: AGENT_WRITE_SECRET, p_agent: 'reports', p_next_run: next, p_result: result });
    } catch (e) { log('heartbeat warn:', e.message); }
}

// ── One full sweep over the whole universe ────────────────────────────────────
async function sweep(universe, uniNote, opts) {
    let ok = 0, fresh = 0, done = 0, skipped = 0, recon = 0;
    const freshNames = [];
    // Process in small concurrent waves with a gentle gap so we don't hammer Yahoo.
    for (let i = 0; i < universe.length; i += BATCH) {
        const wave = universe.slice(i, i + BATCH);
        const results = await Promise.all(wave.map(it => refreshOne(it, opts)));
        for (const r of results) {
            done++;
            if (r.ok) ok++;
            if (r.skipped) skipped++;
            if (r.reconciled) recon++;
            if (r.ok && r.isNew) { fresh++; if (freshNames.length < 8) freshNames.push(r.symbol); }
        }
        if (done % HEARTBEAT_EVERY < BATCH) {
            const note = `מעדכן דוחות · ${uniNote} · ${done}/${universe.length} · ${ok - skipped} נכתבו · ${skipped} ללא שינוי${fresh ? ` · ${fresh} דוחות חדשים (${freshNames.join(', ')})` : ''}`;
            await heartbeat(REST_MIN * 60 * 1000, note);
        }
        await sleep(GAP_MS);
    }
    return { ok, fresh, freshNames, skipped, recon, total: universe.length };
}

// Stale rows that are NOT in this sweep's universe (e.g. markets scoped to ndx) still get their
// filed quarter — bounded by whatever is left of today's reconcile budget, oldest first.
async function staleOutsidePass(universe, opts) {
    const inUni = new Set(universe.map(x => x.symbol));
    const now = Date.now();
    const cands = Object.entries(stored)
        .filter(([sym, r]) => !inUni.has(sym) && isStale(r.asOf, r.nextEarnings)
            && (now - (_reconTried[sym] || 0)) > RECON_RETRY_DAYS * 864e5)
        .sort((a, b) => String(a[1].asOf || '').localeCompare(String(b[1].asOf || '')));
    const left = _fmpReconLeft();
    const take = cands.slice(0, left);
    if (!take.length) return { ok: 0, recon: 0, total: 0, candidates: cands.length };
    log(`stale-outside pass: ${cands.length} stale rows outside the universe · reconciling ${take.length} (budget left ${left})`);
    let ok = 0, recon = 0;
    for (const [symbol, r] of take) {
        if (_fmpReconLeft() <= 0) break;
        const res = await refreshOne({ symbol, market: r.market || (/\.TA$/i.test(symbol) ? 'il' : 'us'), sector: r.sector || null }, opts);
        if (res.ok) ok++;
        if (res.reconciled) recon++;
        await sleep(GAP_MS);
    }
    return { ok, recon, total: take.length, candidates: cands.length };
}

async function seedStored() {
    // Page through — PostgREST caps a select at 1000 rows.
    for (let from = 0; ; from += 1000) {
        const { data, error } = await supabase.from('company_reports')
            .select('symbol,market,sector,as_of,next_earnings,score,improved,src:report->>source,pa:report->>price_as_of')
            .order('symbol').range(from, from + 999);
        if (error) throw new Error(error.message);
        for (const r of (data || [])) {
            stored[r.symbol] = {
                market: r.market, sector: r.sector || null, asOf: r.as_of || null, nextEarnings: r.next_earnings || null,
                source: r.src || null,
                legacy: !r.pa,   // written before price_as_of / financialDebt existed
                sig: `${r.as_of}|${r.score != null ? r.score : null}|${r.improved ? 1 : 0}|${r.next_earnings || ''}`,
            };
        }
        if (!data || data.length < 1000) break;
    }
}

// Previous sweep's universe size, from the last heartbeat ("יקום N"; older builds: "x/N עודכנו").
async function previousUniverseSize() {
    try {
        const { data } = await supabase.from('agent_status').select('last_result').eq('agent', 'reports').limit(1);
        const txt = String((data && data[0] && data[0].last_result) || '');
        const m = txt.match(/יקום (\d+)/) || txt.match(/\d+\/(\d+) עודכנו/);
        return m ? parseInt(m[1], 10) : null;
    } catch (e) { return null; }
}

async function runForever() {
    const _mkts = REPORTS_MARKETS.length ? REPORTS_MARKETS.join('+') : (SWEEP_R2K ? 'us+il+r2k' : 'us+il');
    log(`Finextium Reports-Agent online · site=${SITE} · markets=${_mkts} · batch=${BATCH} · gap=${GAP_MS}ms · rest=${REST_MIN}min · stale>${STALE_DAYS}d · recon cap ${FMP_RECON_CAP}/day${DRY_RUN ? ' · DRY-RUN' : ''}`);
    try {
        await seedStored();
        const n = Object.keys(stored).length;
        const earn = Object.values(stored).filter(r => r.nextEarnings).length;
        const stale = Object.values(stored).filter(r => isStale(r.asOf, r.nextEarnings)).length;
        log(`Seeded ${n} stored rows · ${earn} earnings dates · ${stale} stale (>${STALE_DAYS}d or reported since).`);
    } catch (e) { log('seed warn:', e.message); }
    let prevSize = await previousUniverseSize();
    if (prevSize) log(`previous sweep universe: ${prevSize}`);

    let cycle = 0;
    for (;;) {
        cycle++;
        let uni = { items: [], stats: [], fallbackMarkets: [] };
        try { uni = await loadUniverse(); } catch (e) { log('universe load failed:', e.message); }
        if (UNIVERSE_ONLY) {
            console.log('\nUNIVERSE (per market):');
            for (const s of uni.stats) console.log(`  ${s.market.padEnd(6)} ${String(s.count).padStart(5)} ${s.fallback ? 'FALLBACK (' + s.error + ')' : 'HTTP ' + s.status} · +${s.added} new · ${s.ms}ms`);
            console.log(`  total  ${String(uni.items.length).padStart(5)} unique companies`);
            process.exit(0);
        }
        let universe = uni.items;
        if (ONLY_SYMBOLS.length) {
            const known = new Map(universe.map(x => [x.symbol, x]));
            universe = ONLY_SYMBOLS.map(sym => known.get(sym)
                || { symbol: sym, market: (stored[sym] && stored[sym].market) || (/\.TA$/.test(sym) ? 'il' : 'us'), sector: (stored[sym] && stored[sym].sector) || null });
        }
        if (LIMIT > 0) universe = universe.slice(0, LIMIT);
        if (!universe.length) { log('Empty universe — retrying in 60s.'); await sleep(60000); continue; }

        // SHRINK ALARM — a sweep far smaller than the last one means an upstream list broke.
        const size = uni.items.length;
        let alarm = '';
        if (!ONLY_SYMBOLS.length && !LIMIT && prevSize && size < prevSize * SHRINK_ALARM) {
            alarm = ` · ⚠ יקום מצומצם ${size}/${prevSize}`;
            console.error(`[${new Date().toISOString()}] ⚠⚠⚠ UNIVERSE SHRANK: ${size} companies vs ${prevSize} in the previous sweep (< ${SHRINK_ALARM * 100}%). Per market: ${uni.stats.map(s => `${s.market}=${s.count}${s.fallback ? ' FALLBACK ' + s.error : ''}`).join(' · ')}`);
        }
        const fbNote = uni.fallbackMarkets.length ? ` · גיבוי: ${uni.fallbackMarkets.join(',')}` : '';
        const uniNote = `יקום ${size}${fbNote}${alarm}`;

        log(`Sweep #${cycle} starting · ${universe.length} companies (${uniNote}).`);
        const t0 = Date.now();
        const opts = { inspect: DRY_RUN && ONLY_SYMBOLS.length > 0 };
        const res = await sweep(universe, uniNote, opts);
        const out = (ONLY_SYMBOLS.length || LIMIT) ? { ok: 0, recon: 0, total: 0, candidates: 0 } : await staleOutsidePass(universe, opts);
        const mins = ((Date.now() - t0) / 60000).toFixed(1);
        const summary = `סריקת דוחות הושלמה · ${uniNote} · ${res.ok}/${res.total} עודכנו · ${res.skipped} ללא שינוי (לא נכתבו) · ${res.fresh} דוחות חדשים${res.fresh ? ` (${res.freshNames.join(', ')})` : ''} · ${res.recon + out.recon} רועננו מהדיווח${out.total ? ` · ${out.ok}/${out.total} מחוץ ליקום` : ''} · ${mins} דק׳`;
        log(`✓ ${summary}`);
        if (!ONLY_SYMBOLS.length && !LIMIT) prevSize = size;
        await heartbeat(REST_MIN * 60 * 1000, summary);
        if (RUN_ONCE) { log('--once: done.'); process.exit(0); }
        await sleep(Math.max(1, REST_MIN) * 60 * 1000);
    }
}

runForever().catch(e => fail(e && e.message));
process.on('unhandledRejection', (e) => log('unhandledRejection:', e && e.message));
