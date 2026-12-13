// ========== RISK MODELS — CML / SML / Correlation / Auto-Risk Engine ==========
//
// This module is the analytical core of the platform. Everything the app
// classifies, charts, and recommends flows from the Modern Portfolio Theory /
// CAPM math implemented here.
//
// ── WHAT IT COMPUTES ──
//
//  Per asset (from ~1Y of daily closes):
//    • Expected return  E(R)   = mean(daily returns) × 252            (annualized)
//    • Volatility       σ       = std(daily returns) × √252           (annualized)
//    • Beta             β       = cov(asset, market) / var(market)    (systematic risk)
//    • Correlation      ρ       = cov(a,b) / (σa·σb)                   (vs market & pairwise)
//    • Required return  (SML)   = Rf + β·(Rm − Rf)                     (CAPM)
//    • Jensen's alpha   α       = E(R) − requiredReturn               (mis-pricing signal)
//    • Recommendation           = α above/below thresholds → buy / avoid / neutral
//
//  Per portfolio:
//    • Portfolio beta   βp      = Σ wᵢ·βᵢ
//    • Expected return  E(Rp)   = Σ wᵢ·E(Rᵢ)
//    • Volatility       σp      = √(wᵀ Σ w)   (full covariance matrix of risky holdings)
//    • Sharpe ratio             = (E(Rp) − Rf) / σp
//    • Position vs CML          = E(Rp) vs [Rf + Sharpe_market·σp]
//    • Auto risk level          = low / medium / high   (from βp and σp vs the market)
//
// ── REFERENCE ANCHORS (per product decision) ──
//    Market proxy        : S&P 500   (SPY)
//    Risk-free rate (Rf) : US 3-Month T-Bill (FRED DGS3MO), via /api/fred proxy,
//                          with a sane fallback if the proxy is unavailable.
//
// The module is intentionally dependency-light: it reuses the existing
// `_fetchTickerTimeSeries(ticker, currency, outputSize)` from synthetic-history.js
// for all price history (shared cache + provider waterfall + rate-limit guards).

// ========== CONFIG ==========

const RISK_MODEL = {
    MARKET_SYMBOL: 'SPY',          // S&P 500 ETF — broad, liquid, FMP/TwelveData friendly
    MARKET_CURRENCY: 'USD',
    MARKET_LABEL: 'S&P 500',
    LOOKBACK_DAYS: 1300,          // ~5.2 trading years. The expected return is the AVERAGE of the
                                  // last 4 CALENDAR-YEAR returns — a 1040-day window truncated the
                                  // 4th year back (e.g. 2022) into a <200-day partial that the
                                  // full-year filter then DROPPED, silently turning the basis into
                                  // a 3-year average that skipped the down year and inflated E(R).
                                  // 1300 days keeps 4 complete calendar years inside the window.
    TRADING_DAYS: 252,            // annualization factor
    RF_FALLBACK: 0.038,           // ~3.8% — used only if DGS3MO proxy + CORS are unreachable
    RF_SERIES: 'DGS3MO',          // FRED series: 3-Month Treasury (secondary market rate)
    // Shrinkage of the 4-year average-annual return toward CAPM (0=full CAPM, 1=raw history).
    // 0.7 keeps the SML/CML position mostly faithful to the stock's actual yearly performance
    // (the spec), with a light pull to CAPM so the frontier stays sane.
    RETURN_SHRINK: 0.7,
    // Jensen alpha thresholds (annualized) for the recommendation engine. Lower than
    // before because the shrunk alpha is ~half the raw alpha.
    ALPHA_BUY: 0.012,            // α ≥ +1.2% → undervalued (above SML) → recommend
    ALPHA_AVOID: -0.012,          // α ≤ −1.2% → overvalued  (below SML) → not recommended
    MIN_POINTS: 30,               // minimum aligned observations to trust a statistic
    CACHE_TTL: 30 * 60 * 1000,    // 30 min model cache
    // Liquid, diversified names always analyzed so the "add to portfolio" picker
    // has real, ranked candidates to choose from (across sectors).
    // ~10-12 liquid names PER SECTOR so the same-sector "בדוק אופציה חלופית" swap always
    // has 5-10 real alternatives. EVERY ticker here has a SECTOR_MAP entry (no "Other"
    // bucket). ETFs are split into their own "תעודות סל" group by the scorer.
    CANDIDATE_UNIVERSE: [
        // Technology / Semis
        'AAPL', 'MSFT', 'NVDA', 'AVGO', 'AMD', 'ORCL', 'CRM', 'ADBE', 'QCOM', 'TXN',
        'MU', 'LRCX', 'AMAT', 'KLAC', 'ARM', 'PLTR', 'NOW', 'ANET', 'SNPS', 'TSM', 'ASML',
        'ADI', 'MRVL', 'NXPI', 'CDNS', 'INTU', 'PANW', 'CRWD', 'IBM', 'APP', 'APH',
        // Communication
        'GOOGL', 'META', 'NFLX', 'DIS', 'T', 'VZ', 'TMUS', 'CMCSA', 'CHTR', 'EA', 'TTWO', 'WBD', 'OMC',
        // Consumer discretionary
        'AMZN', 'TSLA', 'HD', 'LOW', 'MCD', 'NKE', 'SBUX', 'BKNG', 'TJX', 'ORLY', 'CMG', 'MAR', 'GM', 'F', 'ABNB', 'ROST',
        // Consumer staples
        'PG', 'KO', 'PEP', 'COST', 'WMT', 'MDLZ', 'MO', 'PM', 'CL', 'KMB', 'MNST', 'KHC', 'TGT', 'KDP', 'STZ',
        // Healthcare
        'UNH', 'JNJ', 'LLY', 'ABBV', 'MRK', 'PFE', 'TMO', 'ABT', 'DHR', 'AMGN', 'BMY', 'GILD', 'ISRG', 'VRTX', 'MDT', 'CVS', 'ELV', 'SYK', 'REGN',
        // Financials
        'JPM', 'V', 'MA', 'BAC', 'WFC', 'GS', 'MS', 'AXP', 'SCHW', 'BLK', 'C', 'SPGI', 'CB', 'PGR', 'USB', 'PNC', 'TFC', 'ICE', 'CME', 'MMC', 'PYPL',
        // Energy
        'XOM', 'CVX', 'COP', 'SLB', 'EOG', 'CEG', 'PSX', 'MPC', 'VLO', 'OXY', 'WMB', 'KMI', 'OKE', 'HES', 'DVN',
        // Industrials
        'CAT', 'BA', 'HON', 'GE', 'UPS', 'RTX', 'UNP', 'DE', 'LMT', 'GD', 'MMM', 'EMR', 'ETN', 'FDX', 'NOC', 'CSX', 'NSC', 'ITW',
        // Materials
        'LIN', 'SHW', 'FCX', 'ECL', 'NEM', 'APD', 'DOW', 'NUE', 'CTVA', 'DD', 'VMC', 'MLM',
        // Utilities
        'NEE', 'SO', 'DUK', 'AEP', 'D', 'EXC', 'SRE', 'XEL', 'PEG', 'ED', 'WEC',
        // Real estate
        'PLD', 'AMT', 'EQIX', 'WELL', 'SPG', 'O', 'PSA', 'CCI', 'DLR', 'VICI', 'AVB',
        // Crypto-exposed
        'COIN', 'MARA', 'RIOT', 'MSTR', 'CLSK', 'HOOD', 'HUT', 'BITF', 'CIFR', 'WULF',
        // Broad / sector ETFs (their own "תעודות סל" group)
        'QQQ', 'SPY', 'GLD', 'TLT', 'XLF', 'XLV', 'XLE', 'XLK', 'XLI', 'XLP',
        'XLY', 'XLC', 'XLB', 'XLU', 'XLRE', 'SOXX', 'SMH',
    ],
};

// In-memory cache of the last computed model (keyed by a holdings signature)
let _riskModelCache = { sig: null, ts: 0, model: null };
let _riskModelInflight = null; // de-dupes concurrent builds
let _riskModelInflightSig = null; // signature of the in-flight build (set BEFORE it resolves)

// Cached risk-free rate (resolved once per session unless forced)
let _cachedRf = null;
let _cachedRfTs = 0;

// ========== STATISTICS PRIMITIVES ==========

function _rmMean(arr) {
    if (!arr || arr.length === 0) return 0;
    let s = 0;
    for (let i = 0; i < arr.length; i++) s += arr[i];
    return s / arr.length;
}

// Sample variance (n−1) — unbiased estimator for a return series
function _rmVariance(arr) {
    const n = arr.length;
    if (n < 2) return 0;
    const m = _rmMean(arr);
    let s = 0;
    for (let i = 0; i < n; i++) { const d = arr[i] - m; s += d * d; }
    return s / (n - 1);
}

function _rmStd(arr) {
    return Math.sqrt(_rmVariance(arr));
}

// Sample covariance of two equal-length, date-aligned arrays
function _rmCovariance(a, b) {
    const n = Math.min(a.length, b.length);
    if (n < 2) return 0;
    const ma = _rmMean(a), mb = _rmMean(b);
    let s = 0;
    for (let i = 0; i < n; i++) s += (a[i] - ma) * (b[i] - mb);
    return s / (n - 1);
}

function _rmCorrelation(a, b) {
    const sa = _rmStd(a), sb = _rmStd(b);
    if (sa === 0 || sb === 0) return 0;
    return _rmCovariance(a, b) / (sa * sb);
}

// Convert a chronological close vector → simple daily returns.
// Daily returns are WINSORIZED to ±25%: a single-day move larger than that is
// almost always a stock split, an agurot/redenomination jump, or a data glitch —
// not a real return. Left unclipped, one such point makes the annualized mean and
// beta explode (e.g. 600% returns, squished axes). Clipping keeps the statistics
// — and therefore the CML/SML charts — sane and textbook-clean.
const _RM_RET_CLIP = 0.25;
function _rmClosesToReturns(closes) {
    const out = [];
    for (let i = 1; i < closes.length; i++) {
        const p0 = closes[i - 1], p1 = closes[i];
        if (p0 > 0 && p1 > 0) {
            let r = p1 / p0 - 1;
            if (r > _RM_RET_CLIP) r = _RM_RET_CLIP;
            else if (r < -_RM_RET_CLIP) r = -_RM_RET_CLIP;
            out.push(r);
        }
    }
    return out;
}

// ========== DATE ALIGNMENT ==========
// Two assets rarely share identical trading calendars (TASE vs NYSE, holidays,
// IPO dates). For any pairwise statistic (β, ρ, covariance) we must compare
// returns on the SAME days. We intersect dates, then compute returns over the
// common ordered date axis.

function _rmSeriesToMap(series) {
    const m = new Map();
    if (series) for (const p of series) {
        if (p && p.date && isFinite(p.close) && p.close > 0) m.set(p.date, p.close);
    }
    return m;
}

// Returns { ra, rb } — date-aligned return vectors for two close-maps.
function _rmAlignedReturns(mapA, mapB) {
    const common = [];
    for (const d of mapA.keys()) if (mapB.has(d)) common.push(d);
    common.sort(); // ISO dates sort chronologically as strings
    if (common.length < 2) return { ra: [], rb: [] };
    const ca = new Array(common.length), cb = new Array(common.length);
    for (let i = 0; i < common.length; i++) { ca[i] = mapA.get(common[i]); cb[i] = mapB.get(common[i]); }
    return { ra: _rmClosesToReturns(ca), rb: _rmClosesToReturns(cb) };
}

// ========== RISK-FREE RATE (Rf) ==========
// Source of truth: FRED DGS3MO (3-Month Treasury) via the /api/fred serverless
// proxy. FRED blocks browser CORS, so a same-origin proxy is required. If the
// proxy is unreachable (e.g. running the static site without the Vercel
// functions), we fall back to a recent realistic value so the model still runs.

async function getRiskFreeRate(forceRefresh = false) {
    // Manual override (settings / power users) takes precedence
    try {
        const override = parseFloat(localStorage.getItem('rf_override'));
        if (isFinite(override) && override > 0) return override / 100;
    } catch { /* ignore */ }

    if (!forceRefresh && _cachedRf !== null && (Date.now() - _cachedRfTs) < 6 * 60 * 60 * 1000) {
        return _cachedRf;
    }

    const accept = (pct) => {
        if (pct !== null && isFinite(pct) && pct >= 0 && pct < 25) {
            _cachedRf = pct / 100;
            _cachedRfTs = Date.now();
            console.log(`[RiskModel] Risk-free rate (DGS3MO) = ${pct}%`);
            return true;
        }
        return false;
    };

    // Path 1: same-origin serverless proxy (Vercel) — with a hard timeout so a hung Rf
    // request can't stall the whole model build (it falls through to the fallback instead).
    try {
        const _ac = new AbortController();
        const _t = setTimeout(() => _ac.abort(), 5000);
        const res = await fetch(`/api/fred?series_id=${RISK_MODEL.RF_SERIES}&latest=1`, {
            headers: { 'Accept': 'application/json' }, signal: _ac.signal
        }).finally(() => clearTimeout(_t));
        if (res.ok) {
            const json = await res.json();
            let pct = null;
            if (json && isFinite(json.value)) pct = parseFloat(json.value);
            else if (json && Array.isArray(json.observations)) {
                const valid = json.observations.filter(o => o.value !== '.' && o.value !== '');
                if (valid.length) pct = parseFloat(valid[valid.length - 1].value);
            }
            if (accept(pct)) return _cachedRf;
        }
    } catch { /* try CORS fallback */ }

    // Path 2: direct FRED via public CORS proxy (works locally / pre-deploy)
    const key = (typeof FRED_API_KEY !== 'undefined') ? FRED_API_KEY : '';
    if (key) {
        const fredUrl = `https://api.stlouisfed.org/fred/series/observations` +
            `?series_id=${RISK_MODEL.RF_SERIES}&api_key=${key}&file_type=json&sort_order=desc&limit=1`;
        const wrappers = [
            (u) => `https://corsproxy.io/?url=${encodeURIComponent(u)}`,
            (u) => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}`,
        ];
        for (const wrap of wrappers) {
            try {
                const res = await fetch(wrap(fredUrl));
                if (!res.ok) continue;
                const json = await res.json();
                const obs = (json?.observations || []).filter(o => o.value !== '.' && o.value !== '');
                if (obs.length && accept(parseFloat(obs[0].value))) return _cachedRf;
            } catch { /* try next */ }
        }
    }

    console.warn('[RiskModel] Rf unreachable (proxy + CORS) — using fallback');
    _cachedRf = RISK_MODEL.RF_FALLBACK;
    _cachedRfTs = Date.now();
    return _cachedRf;
}

// ========== HOLDINGS COLLECTION ==========
// Eligible "risky" holdings are those with a ticker and price history: stocks,
// funds/ETFs, index positions AND tradeable bond ETFs. Cash and non-tradeable
// bonds (numeric TASE id / ISIN — no fetchable series) are treated as ~risk-free
// (β ≈ 0, return ≈ Rf, σ ≈ 0) when aggregating a portfolio.

function _rmIsRiskyHolding(h) {
    if (!h || !h.ticker) return false;
    if (h.type === 'stock' || h.type === 'fund' || h.type === 'index') return (h.shares || 0) > 0 || (h.value || 0) > 0;
    // A bond ETF (TLT, IEF, LQD…) is NOT risk-free — TLT swings ±15%/yr with strong
    // duration/rate beta. A bond with a Latin ETF-style ticker gets its REAL σ/β from
    // history like any asset; if its series can't be fetched it falls back to the
    // risk-free leg in _rmComputePortfolio (never to the β=1 market proxy).
    if (h.type === 'bond' && /^[A-Z][A-Z.\-]{0,9}$/.test(String(h.ticker).trim().toUpperCase())) {
        return (h.shares || 0) > 0 || (h.value || 0) > 0;
    }
    return false;
}

// Signature is based on portfolio STRUCTURE (tickers + share counts), not live
// value — so routine price ticks don't force an expensive model rebuild. The
// underlying price history is cached anyway; only buys/sells change the model.
function _rmHoldingsSignature(clientsList) {
    const parts = [];
    for (const c of clientsList) {
        const tk = (c.holdings || []).filter(_rmIsRiskyHolding).map(h => `${h.ticker}:${h.shares || 0}`);
        parts.push(`${c.id}=${tk.sort().join(',')}`);
    }
    return parts.sort().join('|');
}

// ========== CORE: BUILD THE FULL RISK MODEL ==========
//
// Fetches ~1Y of daily closes for every unique risky ticker across all
// portfolios plus the market proxy, then derives all per-asset and
// per-portfolio statistics in a single coherent pass.
//
// Returns a rich model object (see header) or a structured "empty" result.

// Average of the last `years` CALENDAR-YEAR returns. Each year's return = lastClose/firstClose−1
// for that calendar year; we average the most recent FULL years. This is the SML/CML expected-
// return basis (per spec: "the average of each year's return over the last 4 years").
// Per-year returns are winsorized to ±90% so one extreme year can't distort the average.
//
// IMPORTANT — partial years don't get counted as full years: a calendar year with <~200 trading
// days (the current in-progress year, or a recent-IPO's first stub year) would otherwise inject a
// 5-month move as if it were a 12-month return, biasing the basis. We prefer COMPLETE years and
// only fall back to partial ones when there aren't at least 2 complete years (e.g. a new listing).
const _RM_FULL_YEAR_DAYS = 200;
function _rmAvgAnnualReturn(cm, years) {
    if (!cm || cm.size < 40) return null;
    const dates = [...cm.keys()].sort();
    const byYear = {};
    for (const d of dates) { const y = String(d).slice(0, 4); (byYear[y] = byYear[y] || []).push(cm.get(d)); }
    const full = [], partial = [];
    for (const y of Object.keys(byYear).sort()) {
        const arr = byYear[y];
        if (arr.length < 20) continue;                 // skip stub years (too few trading days)
        const first = arr[0], last = arr[arr.length - 1];
        if (!(first > 0)) continue;
        const r = Math.max(-0.9, Math.min(0.9, last / first - 1));
        (arr.length >= _RM_FULL_YEAR_DAYS ? full : partial).push(r);
    }
    // Use complete years when we have at least two; otherwise fall back to whatever exists
    // (new ticker) so a recent listing still gets a (best-effort) return estimate.
    const pool = full.length >= 2 ? full : (full.length ? full : partial);
    const lastN = pool.slice(-(years || 4));
    return lastN.length ? lastN.reduce((s, x) => s + x, 0) / lastN.length : null;
}

async function buildRiskModel(clientsList, opts = {}) {
    const clients_ = clientsList || (typeof clients !== 'undefined' ? clients : []);
    const force = !!opts.force;

    const sig = _rmHoldingsSignature(clients_);
    if (!force && _riskModelCache.model && _riskModelCache.sig === sig
        && (Date.now() - _riskModelCache.ts) < RISK_MODEL.CACHE_TTL) {
        return _riskModelCache.model;
    }
    // PERSISTED model (survives reload): if a stored model matches the exact same
    // holdings signature and is fresh, return it instantly — the CML/SML page then
    // renders with zero network work. Any buy/sell changes the signature → rebuild.
    if (!force && (!_riskModelCache.model || _riskModelCache.sig !== sig)) {
        const persisted = _rmLoadPersistedModel(sig);
        if (persisted) {
            _riskModelCache = { sig, ts: Date.now(), model: persisted };
            return persisted;
        }
    }
    // De-dupe concurrent callers (Phase-0 warm + CML/SML open + score badges all trigger a
    // build at once). Match on the IN-FLIGHT signature — which is set before the build
    // resolves — not the cache sig (only set after), so concurrent builds actually collapse
    // into one instead of each launching a full ~150-ticker fetch.
    if (_riskModelInflight && _riskModelInflightSig === sig) return _riskModelInflight;

    const build = (async () => {
        const rf = await getRiskFreeRate(force);

        // ── 1. Collect unique risky tickers across all portfolios ──
        const tickerMeta = {}; // ticker -> { currency, name, sector }
        for (const c of clients_) {
            for (const h of (c.holdings || [])) {
                if (!_rmIsRiskyHolding(h)) continue;
                if (!tickerMeta[h.ticker]) {
                    tickerMeta[h.ticker] = {
                        currency: h.currency || 'USD',
                        name: h.name || h.ticker,
                        sector: h.sector || (typeof SECTOR_MAP !== 'undefined' ? SECTOR_MAP[h.ticker] : null) || 'Other',
                    };
                }
            }
        }
        // Always analyze a curated universe of liquid, diversified names so the
        // "suitable assets to add" picker is never empty — even for a single
        // portfolio. These are fetched + scored just like holdings; the advisory
        // surfaces the ones NOT already held with positive alpha.
        const _sectorOf = (t) => (typeof SECTOR_MAP !== 'undefined' && SECTOR_MAP[t]) ? SECTOR_MAP[t] : 'Other';
        // PERF: the cold history fetch (one /api/history call per ~40 tickers → that many server-side
        // Yahoo fetches) is the main load-time cost, and too many at once get rate-limited. The
        // CANDIDATE_UNIVERSE is sector-ordered, so a STRIDED sample (keep 3 of every 5) trims it
        // ~40% while preserving the sector spread the SML percentile + "add assets" picker need;
        // sector/index ETFs (proxies) are always kept. Held tickers are added above, never dropped.
        const _isKeyEtf = (t) => /^(QQQ|SPY|GLD|TLT|SOXX|SMH|XL[A-Z]{1,3})$/.test(t);
        const _univSel = RISK_MODEL.CANDIDATE_UNIVERSE.filter((t, i) => _isKeyEtf(t) || (i % 5 < 3));
        for (const t of _univSel) {
            if (!tickerMeta[t]) tickerMeta[t] = { currency: 'USD', name: t, sector: _sectorOf(t) };
        }
        const tickers = Object.keys(tickerMeta);

        // ── 2. Fetch daily history for market + every ticker (batched, cached) ──
        const out = RISK_MODEL.LOOKBACK_DAYS;
        const marketSeries = await _fetchTickerTimeSeries(RISK_MODEL.MARKET_SYMBOL, RISK_MODEL.MARKET_CURRENCY, out);
        const marketMap = _rmSeriesToMap(marketSeries);
        const marketReturns = _rmClosesToReturns(
            [...marketMap.keys()].sort().map(d => marketMap.get(d))
        );
        const marketVar = _rmVariance(marketReturns);
        // Market expected return = AVERAGE of the last 4 calendar-year returns (spec). Falls back
        // to the annualized daily mean only if year-grouping isn't possible.
        const rm = _rmAvgAnnualReturn(marketMap, 4) ?? (_rmMean(marketReturns) * RISK_MODEL.TRADING_DAYS);
        const marketVol = _rmStd(marketReturns) * Math.sqrt(RISK_MODEL.TRADING_DAYS);

        const seriesMap = {};      // ticker -> [{date,close}]
        const closeMaps = {};      // ticker -> Map(date->close)
        // FAST PATH: batch-prefetch every uncached ticker in ~2 same-origin requests
        // (instead of ~70 individual ones). The per-ticker loop below then resolves
        // almost entirely from the session cache.
        if (typeof prefetchTickerHistories === 'function') {
            try {
                await prefetchTickerHistories(tickers.map(t => ({ ticker: t, currency: tickerMeta[t].currency })), out);
            } catch (e) { /* per-ticker path covers it */ }
        }
        // Larger batches + a shorter gap: after prefetchTickerHistories warms the cache
        // these mostly resolve instantly, so we can push harder and cut the wait.
        const BATCH = 24;
        for (let i = 0; i < tickers.length; i += BATCH) {
            const batch = tickers.slice(i, i + BATCH);
            const results = await Promise.allSettled(
                batch.map(t => _fetchTickerTimeSeries(t, tickerMeta[t].currency, out))
            );
            for (let j = 0; j < results.length; j++) {
                if (results[j].status === 'fulfilled' && results[j].value && results[j].value.length > RISK_MODEL.MIN_POINTS) {
                    seriesMap[batch[j]] = results[j].value;
                    closeMaps[batch[j]] = _rmSeriesToMap(results[j].value);
                }
            }
            if (i + BATCH < tickers.length) await new Promise(r => setTimeout(r, 25));
        }

        const marketOk = marketReturns.length > RISK_MODEL.MIN_POINTS && marketVar > 0;

        // ── 3. Per-asset statistics ──
        const assets = {};
        for (const t of tickers) {
            const cm = closeMaps[t];
            if (!cm) { assets[t] = _rmEmptyAsset(t, tickerMeta[t]); continue; }

            const _sortedDates = [...cm.keys()].sort();
            const ownReturns = _rmClosesToReturns(_sortedDates.map(d => cm.get(d)));
            const lastClose = _sortedDates.length ? cm.get(_sortedDates[_sortedDates.length - 1]) : null;
            // Expected return = AVERAGE of the stock's last 4 calendar-year returns (spec) — this
            // is what positions it vs the SML/CML. Falls back to the annualized daily mean.
            const rawExpReturn = _rmAvgAnnualReturn(cm, 4) ?? (_rmMean(ownReturns) * RISK_MODEL.TRADING_DAYS);
            const vol = _rmStd(ownReturns) * Math.sqrt(RISK_MODEL.TRADING_DAYS);

            let beta = 1, corrToMarket = 0;
            if (marketOk) {
                const { ra, rb } = _rmAlignedReturns(cm, marketMap); // ra=asset, rb=market
                if (ra.length > RISK_MODEL.MIN_POINTS) {
                    const cov = _rmCovariance(ra, rb);
                    const mv = _rmVariance(rb);
                    beta = mv > 0 ? cov / mv : 1;
                    corrToMarket = _rmCorrelation(ra, rb);
                }
            }

            const requiredReturn = rf + beta * (rm - rf);       // SML / CAPM
            // Shrink the noisy 1-year mean halfway toward its CAPM-required return.
            // Raw historical means overfit (a winner looks like it returns 200%/yr),
            // which produces an unrealistically good frontier and pushes every real
            // portfolio far off the curve. Shrinking toward CAPM keeps the analysis
            // realistic and consistent (the market, β=1, is unchanged: CAPM = Rm).
            const expReturn = RISK_MODEL.RETURN_SHRINK * rawExpReturn + (1 - RISK_MODEL.RETURN_SHRINK) * requiredReturn;
            const alpha = expReturn - requiredReturn;            // Jensen's alpha (on the shrunk return)
            const sharpe = vol > 0 ? (expReturn - rf) / vol : 0;

            let recommendation = 'neutral';
            if (alpha >= RISK_MODEL.ALPHA_BUY) recommendation = 'buy';
            else if (alpha <= RISK_MODEL.ALPHA_AVOID) recommendation = 'avoid';

            assets[t] = {
                ticker: t,
                name: tickerMeta[t].name,
                sector: tickerMeta[t].sector,
                currency: tickerMeta[t].currency,   // so candidates can flag Israeli (ILS) names
                hasData: true,
                expReturn, rawExpReturn, vol, beta, corrToMarket, lastClose,
                requiredReturn, alpha, sharpe, recommendation,
                points: ownReturns.length,
            };
        }

        // ── 4. Pairwise correlation matrix (assets with data only) ──
        // PERF: precompute each ticker's date→return map ONCE (the old loop recomputed BOTH
        // tickers' returns from closes on every one of the ~n²/2 pairs). Correlation is then a
        // single pass over the smaller map. For a ~190-name universe this is the bulk of the
        // cold-build CPU, and this cuts it by ~an order of magnitude.
        // PERF: the correlation matrix is O(n²) and the frontier inverts it O(n³). Over the full
        // ~209-name universe that inversion is the single biggest CPU cost (seconds), and it reran
        // on every model build (every trade / portfolio open). Bound it: ALWAYS include every held
        // ticker (so the portfolio + chart are exact) + a sample of the universe up to a cap. The
        // per-asset stats (β/α/expReturn, used by the "add assets" picker) are still computed for
        // ALL tickers above — only the heavy matrix/frontier is capped.
        const _MAX_CORR = 64;
        const _heldSet = new Set();
        for (const c of clients_) for (const h of (c.holdings || [])) {
            if (_rmIsRiskyHolding(h) && closeMaps[h.ticker]) _heldSet.add(h.ticker);
        }
        const _held = [..._heldSet];
        const _rest = tickers.filter(t => closeMaps[t] && !_heldSet.has(t));
        const corrTickers = _held.concat(_rest).slice(0, Math.max(_MAX_CORR, _held.length));
        const _retMaps = {};
        for (const t of corrTickers) {
            const cm = closeMaps[t];
            const ds = [...cm.keys()].sort();
            const rmap = new Map();
            for (let k = 1; k < ds.length; k++) {
                const p0 = cm.get(ds[k - 1]), p1 = cm.get(ds[k]);
                if (p0 > 0 && p1 > 0) {
                    let r = p1 / p0 - 1;
                    if (r > _RM_RET_CLIP) r = _RM_RET_CLIP; else if (r < -_RM_RET_CLIP) r = -_RM_RET_CLIP;
                    rmap.set(ds[k], r);
                }
            }
            _retMaps[t] = rmap;
        }
        const _corrFromMaps = (a, b) => {
            const [s, l] = a.size <= b.size ? [a, b] : [b, a];
            const ra = [], rb = [];
            for (const [d, v] of s) { const w = l.get(d); if (w !== undefined) { ra.push(v); rb.push(w); } }
            return ra.length > RISK_MODEL.MIN_POINTS ? _rmCorrelation(ra, rb) : 0;
        };
        const matrix = corrTickers.map(() => new Array(corrTickers.length).fill(0));
        for (let i = 0; i < corrTickers.length; i++) {
            matrix[i][i] = 1;
            for (let j = i + 1; j < corrTickers.length; j++) {
                const rho = _corrFromMaps(_retMaps[corrTickers[i]], _retMaps[corrTickers[j]]);
                matrix[i][j] = rho;
                matrix[j][i] = rho;
            }
        }

        // ── 5. Per-portfolio aggregation ──
        const portfolios = clients_.map(c => _rmComputePortfolio(c, assets, closeMaps, { rf, rm, marketVol }));

        // ── 6. Efficient frontier + tangency (the curve for the CML chart) ──
        let frontier = null;
        try { frontier = _rmBuildFrontier(assets, corrTickers, matrix, rf, rm); }
        catch (e) { console.warn('[RiskModel] frontier build failed:', e.message); }

        const model = {
            rf, rm, marketVol,
            marketSymbol: RISK_MODEL.MARKET_SYMBOL,
            marketLabel: RISK_MODEL.MARKET_LABEL,
            marketSharpe: marketVol > 0 ? (rm - rf) / marketVol : 0,
            asOf: new Date().toISOString(),
            assets,
            correlation: { tickers: corrTickers, matrix },
            frontier,
            portfolios,
            coverage: { requested: tickers.length, resolved: corrTickers.length },
            marketOk,
        };

        // Composite MODEL SCORE per portfolio: value-weighted Final Score of the HELD companies
        // (40% fundamental / 40% SML-CML / 20% technical) — the same engine used for the
        // recommendations, applied to what the portfolio actually holds.
        try { _rmComputeModelScores(model, clients_); } catch (e) { /* non-fatal */ }

        // Cache the FULL model normally. Previously a "partial" model (some holding's
        // history not loaded) was cached with a near-expired timestamp → it rebuilt every
        // ~20s, and because each rebuild re-fetched data that drifts slightly (or a ticker
        // flipped loaded/not-loaded), the SCORE kept changing with no real portfolio change.
        // That churn is the "different score without any change" bug. Cache + persist
        // identically whether partial or not, so the verdict is STABLE and DETERMINISTIC for
        // a session; truly-missing data (e.g. an illiquid ticker) re-attempts only on a real
        // refresh or a holdings change — it never silently flip-flops.
        model.partial = portfolios.some(p => p && p.partial);
        _riskModelCache = { sig, ts: Date.now(), model };
        _rmPersistModel(sig, model);
        return model;
    })();

    _riskModelInflight = build;
    _riskModelInflightSig = sig;
    try { return await build; }
    finally { if (_riskModelInflight === build) { _riskModelInflight = null; _riskModelInflightSig = null; } }
}

function _rmEmptyAsset(ticker, meta) {
    return {
        ticker, name: meta.name, sector: meta.sector, hasData: false,
        expReturn: null, vol: null, beta: null, corrToMarket: null,
        requiredReturn: null, alpha: null, sharpe: null, recommendation: 'unknown', points: 0,
    };
}

// ========== PORTFOLIO AGGREGATION ==========
// Weights are over the FULL portfolio value (risky holdings + bonds + cash).
// Bonds & cash are modeled as the risk-free leg (β=0, return=Rf, σ=0), which is
// the standard CML treatment of a risk-free asset blended with the risky book.

function _rmComputePortfolio(client, assets, closeMaps, ctx) {
    const { rf, rm, marketVol } = ctx;
    const holdings = client.holdings || [];

    // Total value (display currency) — reuse FX-converted value if present
    let totalValue = 0;
    const riskyPositions = []; // { ticker, weight, beta, expReturn }
    let riskFreeWeightValue = 0; // value of bonds + cash treated as risk-free

    let riskyMissingValue = 0; // value of STOCKS whose price history hasn't loaded yet
    for (const h of holdings) {
        const v = h._valueInDisplayCurrency != null ? h._valueInDisplayCurrency : (h.value || 0);
        totalValue += v;
        if (_rmIsRiskyHolding(h)) {
            if (assets[h.ticker] && assets[h.ticker].hasData) {
                riskyPositions.push({ ticker: h.ticker, value: v, a: assets[h.ticker] });
            } else if (h.type === 'bond') {
                // A bond ETF whose series couldn't be fetched: the honest fallback is the
                // risk-free leg (its old treatment) — NOT the β=1 equity-market proxy,
                // which would overstate a bond book's risk wildly.
                riskFreeWeightValue += v;
            } else {
                // A stock whose history failed/not-yet-loaded is NOT risk-free. Model it as
                // a neutral, fairly-priced market proxy (β=1, E[r]=Rm, α=0). This keeps the
                // verdict STABLE — a holding no longer flips between risk-free and risky
                // depending on whether a network fetch happened to succeed this run.
                riskyMissingValue += v;
                riskyPositions.push({ ticker: h.ticker, value: v, _proxy: true, a: { beta: 1, expReturn: rm, vol: marketVol, alpha: 0, requiredReturn: rm, hasData: false } });
            }
        } else {
            riskFreeWeightValue += v; // non-tradeable bond / cash → true risk-free leg
        }
    }
    // Client-level cash buckets (stored outside holdings)
    const cashUsd = client.cash?.usd || (client.cashBalance && !client.cash?.ils ? client.cashBalance : 0) || 0;
    const cashIls = client.cash?.ils || 0;
    const ilsRate = (typeof USD_ILS_RATE !== 'undefined' && USD_ILS_RATE > 0) ? USD_ILS_RATE : 3.7;
    const cashUsdEq = cashUsd + cashIls / ilsRate;
    totalValue += cashUsdEq;
    riskFreeWeightValue += cashUsdEq;

    const base = { id: client.id, name: client.name, totalValue };

    if (totalValue <= 0 || riskyPositions.length === 0) {
        // No risky exposure → effectively a cash/bond book: low risk, returns ≈ Rf
        return {
            ...base, hasData: riskyPositions.length > 0,
            beta: 0, expReturn: rf, vol: 0, sharpe: 0, alpha: 0,
            riskyPct: 0, aboveCML: false, riskScore: 0, risk: 'low', riskLabel: 'נמוך',
        };
    }

    // Weights over the full book
    let beta = 0, expReturn = 0;
    for (const p of riskyPositions) {
        const w = p.value / totalValue;
        beta += w * (p.a.beta != null ? p.a.beta : 1);
        expReturn += w * (p.a.expReturn != null ? p.a.expReturn : rf);
    }
    // Risk-free leg contributes weight×Rf to expected return, 0 to beta
    const rfWeight = riskFreeWeightValue / totalValue;
    expReturn += rfWeight * rf;

    // Portfolio variance via covariance matrix of the RISKY positions.
    // σ_ij = ρ_ij · σ_i · σ_j ; weights are the risky positions' share of total book.
    let variance = 0, corrSum = 0, corrCount = 0;
    for (let i = 0; i < riskyPositions.length; i++) {
        const pi = riskyPositions[i];
        const wi = pi.value / totalValue;
        const si = pi.a.vol != null ? pi.a.vol : 0;
        for (let j = 0; j < riskyPositions.length; j++) {
            const pj = riskyPositions[j];
            const wj = pj.value / totalValue;
            const sj = pj.a.vol != null ? pj.a.vol : 0;
            let rho;
            if (i === j) rho = 1;
            else if (!closeMaps[pi.ticker] || !closeMaps[pj.ticker]) {
                rho = 0; // a proxy (data-less) position — assume uncorrelated for now
            } else {
                const { ra, rb } = _rmAlignedReturns(closeMaps[pi.ticker], closeMaps[pj.ticker]);
                rho = ra.length > RISK_MODEL.MIN_POINTS ? _rmCorrelation(ra, rb) : 0;
                if (i < j) { corrSum += rho; corrCount++; }
            }
            variance += wi * wj * si * sj * rho;
        }
    }
    const vol = Math.sqrt(Math.max(0, variance));
    const sharpe = vol > 0 ? (expReturn - rf) / vol : 0;
    const cmlReturn = rf + (marketVol > 0 ? (rm - rf) / marketVol : 0) * vol; // CML at σp
    const alpha = expReturn - cmlReturn; // distance above/below the CML
    const riskyPct = (1 - rfWeight) * 100;
    const avgCorr = corrCount > 0 ? corrSum / corrCount : null;

    const { risk, riskLabel, riskScore } = classifyRisk(beta, vol, marketVol);

    // ── MODEL COMPLIANCE SCORE (0–100): how well the portfolio conforms to CML/SML ──
    const clamp = (x) => Math.max(0, Math.min(100, Math.round(x)));
    const riskyWeightTotal = riskyPositions.reduce((s, p) => s + p.value, 0) / totalValue;

    // CML sub-score: portfolio Sharpe relative to the market Sharpe (the CML slope)
    const mSharpe = marketVol > 0 ? (rm - rf) / marketVol : 0;
    let cmlScore;
    if (mSharpe > 0) cmlScore = clamp((sharpe / mSharpe) * 100);
    else cmlScore = sharpe > 0 ? 100 : 0;

    // SML sub-score: value-weighted "fairness" of holdings (α≥0 good, far below = bad)
    let qSum = 0, wSum = 0;
    for (const p of riskyPositions) {
        const w = p.value / totalValue;
        const a = p.a.alpha != null ? p.a.alpha : 0;
        const q = Math.max(0, Math.min(1, 0.5 + a / 0.20)); // α=+10% → 1.0, α=−10% → 0
        qSum += w * q; wSum += w;
    }
    const smlScore = wSum > 0 ? clamp(100 * qSum / wSum) : 50;

    // Diversification sub-score: penalize concentration + high average correlation
    let hhi = 0;
    for (const p of riskyPositions) { const w = riskyWeightTotal > 0 ? (p.value / totalValue) / riskyWeightTotal : 0; hhi += w * w; }
    const topWeight = riskyPositions.length ? Math.max(...riskyPositions.map(p => p.value / totalValue)) : 0;
    const concScore = clamp(100 - Math.max(0, topWeight - 0.25) / 0.75 * 100);      // top holding >25% penalized
    const corrScore = avgCorr == null ? 70 : clamp(100 - Math.max(0, avgCorr - 0.3) / 0.7 * 100);
    const divScore = clamp(0.6 * concScore + 0.4 * corrScore);

    const complianceScore = clamp(0.40 * cmlScore + 0.40 * smlScore + 0.20 * divScore);
    const complianceLabel = complianceScore >= 75 ? 'עומד היטב' : complianceScore >= 50 ? 'עמידה חלקית' : 'לא עומד';

    // Data coverage of the risky book. When too much of it is still market-proxy
    // (history not loaded), the verdict isn't final — flag it so the UI shows
    // "מחשב…" instead of a value that would later change with no portfolio change.
    const riskyTotalVal = riskyPositions.reduce((s, p) => s + p.value, 0);
    const coverage = riskyTotalVal > 0 ? (riskyTotalVal - riskyMissingValue) / riskyTotalVal : 1;
    const partial = coverage < 0.85;

    return {
        ...base, hasData: true, partial, coverage,
        beta, expReturn, vol, sharpe, alpha,
        riskyPct, aboveCML: expReturn >= cmlReturn,
        riskScore, risk, riskLabel,
        avgCorr, topWeight, hhi,
        complianceScore, complianceLabel, cmlScore, smlScore, divScore,
    };
}

// ========== EFFICIENT FRONTIER (Markowitz) ==========
// Builds the risky-asset efficient frontier (the curved "Markowitz bullet"), the
// global-minimum-variance point, and the tangency portfolio (where the CML touches
// the frontier — the optimal risky portfolio). Uses the closed-form solution with
// light covariance shrinkage for numerical stability.

function _matInverse(M) {
    const n = M.length;
    const A = M.map((row, i) => row.concat(Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))));
    for (let col = 0; col < n; col++) {
        let piv = col;
        for (let r = col + 1; r < n; r++) if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
        if (Math.abs(A[piv][col]) < 1e-12) return null;
        const tmp = A[col]; A[col] = A[piv]; A[piv] = tmp;
        const d = A[col][col];
        for (let j = 0; j < 2 * n; j++) A[col][j] /= d;
        for (let r = 0; r < n; r++) {
            if (r === col) continue;
            const f = A[r][col];
            for (let j = 0; j < 2 * n; j++) A[r][j] -= f * A[col][j];
        }
    }
    return A.map(row => row.slice(n));
}
function _matVec(M, v) { return M.map(row => row.reduce((s, x, j) => s + x * v[j], 0)); }
function _vecDot(a, b) { return a.reduce((s, x, i) => s + x * b[i], 0); }

function _rmBuildFrontier(assets, tickers, matrix, rf, rm) {
    const usable = tickers.filter(t => assets[t] && assets[t].hasData && isFinite(assets[t].vol) && assets[t].vol > 0);
    if (usable.length < 2) return null;
    const idx = {}; tickers.forEach((t, i) => { idx[t] = i; });
    const n = usable.length;
    const E = usable.map(t => assets[t].expReturn);
    const sig = usable.map(t => assets[t].vol);

    // Covariance with shrinkage toward the diagonal (δ) → stable, invertible Σ
    const delta = 0.30;
    const S = [];
    for (let i = 0; i < n; i++) {
        S[i] = [];
        for (let j = 0; j < n; j++) {
            const rho = i === j ? 1 : (matrix[idx[usable[i]]][idx[usable[j]]] || 0) * (1 - delta);
            S[i][j] = rho * sig[i] * sig[j];
        }
    }
    const inv = _matInverse(S);
    if (!inv) return null;
    const ones = Array(n).fill(1);
    const Zi = _matVec(inv, ones);
    const Ze = _matVec(inv, E);
    const A = _vecDot(ones, Zi);
    const B = _vecDot(ones, Ze);
    const C = _vecDot(E, Ze);
    const D = A * C - B * B;
    if (!(A > 0) || !(D > 0)) return null;

    const muGmv = B / A, varGmv = 1 / A;

    // Tangency portfolio: w ∝ Σ⁻¹ (E − Rf·1)
    let tangency = null;
    const excess = E.map(e => e - rf);
    const Zt = _matVec(inv, excess);
    const denom = _vecDot(ones, Zt);
    if (Math.abs(denom) > 1e-9) {
        const w = Zt.map(x => x / denom);
        const muT = _vecDot(w, E);
        const varT = _vecDot(w, _matVec(S, w));
        if (varT > 0 && isFinite(muT)) tangency = { x: Math.sqrt(varT), y: muT };
    }

    // Sweep μ across BOTH branches around the GMV vertex → the textbook "bullet"
    // (a sideways parabola opening right). Span is bounded by the asset return
    // range and capped so noisy estimates can't produce an absurd curve.
    const minE = Math.min(...E), maxE = Math.max(...E, rm);
    const spanUp = Math.max(maxE - muGmv, 0.05);
    const spanDn = Math.max(muGmv - Math.min(minE, rf), 0.05);
    const span = Math.min(Math.max(spanUp, spanDn), 0.55); // cap at ±55%
    const lo = muGmv - span, hi = muGmv + span;
    const pts = [];
    const N = 60;
    for (let k = 0; k <= N; k++) {
        const mu = lo + (hi - lo) * (k / N);
        const v = (A * mu * mu - 2 * B * mu + C) / D;
        if (v > 0) {
            const s = Math.sqrt(v);
            if (s < 1.5) pts.push({ x: s, y: mu }); // ordered by μ → traces the bullet
        }
    }
    if (pts.length < 6) return null;

    // Keep tangency only if it sits in a sane region (else the optimizer chased noise)
    if (tangency && (tangency.x > 1.2 || tangency.y > hi * 1.2 || tangency.y < rf)) tangency = null;

    // Axis bounds derived from the FRONTIER itself (not the single most-volatile
    // asset) so the curve fills the chart width instead of being squished left.
    const maxPtX = Math.max(...pts.map(p => p.x));
    const bounds = {
        sigMax: Math.min(Math.max(maxPtX * 1.12, 0.15), 0.6),
        retMax: Math.min(Math.max(maxE * 1.12, hi * 1.04, 0.1), 1.2),
        retMin: Math.max(-0.55, Math.min(0, rf - 0.01, lo)),
    };

    return { points: pts, gmv: { x: Math.sqrt(varGmv), y: muGmv }, tangency, bounds };
}

// ========== AUTO RISK CLASSIFICATION ==========
// Blends systematic risk (β vs the market) with total risk (σp vs market σ) into
// a 0–100 score, then buckets into low / medium / high. This REPLACES the old
// naive "% in stocks" heuristic with a model-grounded measure.
//
//   betaRatio = βp                (1.0 == market systematic risk)
//   volRatio  = σp / σ_market     (1.0 == market total risk)
//   score     = 50 · (0.55·betaRatio + 0.45·volRatio)   → ~50 means "market-like"
//
//   score < 38  → low      (clearly defensive vs the market)
//   score < 70  → medium
//   else        → high

function classifyRisk(beta, vol, marketVol) {
    const b = isFinite(beta) ? Math.max(0, beta) : 1;
    const vr = (marketVol > 0 && isFinite(vol)) ? vol / marketVol : 1;
    const raw = 50 * (0.55 * b + 0.45 * vr);
    const riskScore = Math.max(0, Math.min(100, Math.round(raw)));

    let risk, riskLabel;
    if (riskScore < 38) { risk = 'low'; riskLabel = 'נמוך'; }
    else if (riskScore < 70) { risk = 'medium'; riskLabel = 'בינוני'; }
    else { risk = 'high'; riskLabel = 'גבוה'; }
    return { risk, riskLabel, riskScore };
}

// ========== APPLY MODEL RISK TO CLIENTS (progressive enhancement) ==========
// Runs the async model in the background and upgrades each client's risk fields
// from the naive heuristic to the model-based classification, then re-renders.
// Safe to call repeatedly; cached + de-duped.

// ── Persisted model (localStorage) — instant CML/SML after a page reload ──
const _RM_PERSIST_KEY = 'risk_model_persist_v15'; // v15: total-return closes + real bond-ETF stats + true 4-full-year E(R) window
const _RM_SCORE_KEY = 'rm_scores_v7'; // v7: recompute scores on the total-return, 4-full-year basis
// Version stamped INSIDE each persisted entry. The cloud mirror (user_cache) has no
// versioned key, so without this a model computed by OLD code on another device/session
// re-hydrates into the new key and silently defeats a methodology bump.
const _RM_MODEL_VER = 15;
const _RM_PERSIST_TTL = 18 * 60 * 60 * 1000; // 18h — keep the SAME score for a whole working day; stats are 1Y dailies so a daily rebuild is plenty. Score only changes on a holdings change (signature) or once per day.

function _rmPersistModel(sig, model) {
    const entry = { sig, ts: Date.now(), v: _RM_MODEL_VER, model };
    try {
        localStorage.setItem(_RM_PERSIST_KEY, JSON.stringify(entry));
    } catch (e) { /* localStorage full — skip persistence */ }
    // Cross-device: mirror to Supabase so a NEW computer gets the model instantly
    // instead of refetching ~70 ticker-years and recomputing (fire-and-forget).
    // Only when the holdings changed or the cloud copy is older than _RM_CLOUD_EVERY: this used to
    // upload the whole model (a large JSON row) every ~5 minutes per open tab, each time preceded by an
    // auth.getUser() round-trip to the Auth server — steady load on the same backend login depends on.
    // The user id comes from the LOCAL session (no network).
    try {
        if (typeof supabaseClient !== 'undefined' && typeof supabaseConnected !== 'undefined' && supabaseConnected) {
            let last = null;
            try { last = JSON.parse(localStorage.getItem(_RM_CLOUD_SYNC_KEY) || 'null'); } catch (e) { /* none */ }
            if (last && last.sig === sig && Date.now() - last.ts < _RM_CLOUD_EVERY) return;
            supabaseClient.auth.getSession().then(({ data }) => {
                const uid = data && data.session && data.session.user && data.session.user.id;
                if (!uid) return null;
                return supabaseClient.from('user_cache').upsert(
                    { user_id: uid, key: 'risk_model', value: entry, updated_at: new Date().toISOString() },
                    { onConflict: 'user_id,key' });
            }).then(r => {
                if (!r) return;
                if (r.error) console.warn('[RiskModel] cloud persist:', r.error.message);
                else try { localStorage.setItem(_RM_CLOUD_SYNC_KEY, JSON.stringify({ sig, ts: Date.now() })); } catch (e) { /* full */ }
            }).catch(() => { /* table missing / offline — local cache still works */ });
        }
    } catch (e) { /* non-fatal */ }
}
const _RM_CLOUD_SYNC_KEY = 'risk_model_cloud_sync_v1';
const _RM_CLOUD_EVERY = 6 * 60 * 60 * 1000;

// Boot-time hydration: if this browser has no fresh local model, pull the one the
// user's other device computed today and seed localStorage BEFORE the first build.
async function rmHydrateModelFromCloud() {
    try {
        if (typeof supabaseClient === 'undefined') return;
        const raw = localStorage.getItem(_RM_PERSIST_KEY);
        if (raw) {
            const e = JSON.parse(raw);
            if (e && Date.now() - e.ts < _RM_PERSIST_TTL) return; // local is fresh
        }
        const { data: { user } } = await supabaseClient.auth.getUser();
        if (!user) return;
        const { data, error } = await supabaseClient
            .from('user_cache').select('value').eq('user_id', user.id).eq('key', 'risk_model').maybeSingle();
        if (error || !data || !data.value) return;
        const entry = data.value;
        if (!entry.sig || !entry.model || Date.now() - entry.ts > _RM_PERSIST_TTL) return;
        if (entry.v !== _RM_MODEL_VER) return; // other device ran older code — don't hydrate its model
        localStorage.setItem(_RM_PERSIST_KEY, JSON.stringify(entry));
        console.log('[RiskModel] Hydrated model from cloud cache (cross-device)');
    } catch (e) { /* silent — model will just build normally */ }
}
if (typeof window !== 'undefined') window.rmHydrateModelFromCloud = rmHydrateModelFromCloud;

function _rmLoadPersistedModel(sig) {
    try {
        const raw = localStorage.getItem(_RM_PERSIST_KEY);
        if (!raw) return null;
        const entry = JSON.parse(raw);
        if (!entry || entry.sig !== sig || !entry.model) return null;
        if (entry.v !== _RM_MODEL_VER) return null; // built by older methodology → rebuild
        // Reuse for the full TTL whether partial or not. (Previously partial models expired
        // after 1h, which made the score visibly change ~hourly with no portfolio change —
        // exactly the "73 then 77 later" the user reported.) The score now stays CONSTANT
        // until the holdings actually change (signature) or the TTL rolls over a full day.
        if (Date.now() - entry.ts > _RM_PERSIST_TTL) return null;
        console.log(`[RiskModel] Instant model from persisted cache${entry.model.partial ? ' (partial)' : ''}`);
        return entry.model;
    } catch (e) { return null; }
}

// Drop the cached model so the next build is fresh. MUST be called after any change
// to holdings or cash (buy/sell/deposit/withdraw) — otherwise the CML/SML dot keeps
// showing the OLD portfolio because buildRiskModel returns the cached result.
function invalidateRiskModel() {
    _riskModelCache = { sig: null, ts: 0, model: null };
    _riskModelInflight = null;
    _riskModelInflightSig = null;
    try { localStorage.removeItem(_RM_PERSIST_KEY); } catch (e) { /* ignore */ }
    try { localStorage.removeItem(_RM_SCORE_KEY); } catch (e) { /* ignore */ } // unfreeze scores — holdings changed
    if (typeof window !== 'undefined') window._lastRiskModel = null;
    // Drop the cloud mirror too — holdings changed, other devices must not rehydrate it
    try {
        if (typeof supabaseClient !== 'undefined' && typeof supabaseConnected !== 'undefined' && supabaseConnected) {
            supabaseClient.auth.getUser().then(({ data: { user } }) => {
                if (user) return supabaseClient.from('user_cache').delete().eq('user_id', user.id).eq('key', 'risk_model');
            }).catch(() => { });
        }
    } catch (e) { /* non-fatal */ }
}

// Synchronously stamp the frozen (cached) per-portfolio scores onto the clients — no model
// build, no network. Lets the dashboard show the model score badges INSTANTLY on load, and
// guarantees they're identical to last time (until holdings change). The full build still
// runs in the background to refine/confirm. Returns true if any score was applied.
function rmApplyFrozenScores(clientsList) {
    const cl = clientsList || (typeof clients !== 'undefined' ? clients : null);
    if (!cl || !cl.length) return false;
    let frozen = {};
    try { const sc = JSON.parse(localStorage.getItem(_RM_SCORE_KEY) || '{}'); if (sc.sig === _rmHoldingsSignature(cl)) frozen = sc.byClient || {}; } catch (e) { return false; }
    let any = false;
    for (const c of cl) { const fr = frozen[c.id]; if (fr && fr.vals) { Object.assign(c, fr.vals); any = true; } }
    return any;
}
if (typeof window !== 'undefined') window.rmApplyFrozenScores = rmApplyFrozenScores;

// The composite model score for a client — read from the LIVE model (single source of truth),
// so the list view, the modal and the card all show the SAME number. Falls back to c.modelScore.
function rmModelScoreOf(clientOrId) {
    const id = (clientOrId && typeof clientOrId === 'object') ? clientOrId.id : clientOrId;
    const m = (typeof window !== 'undefined') ? window._lastRiskModel : null;
    if (m && Array.isArray(m.portfolios)) {
        const p = m.portfolios.find(x => x.id === id);
        if (p && p.modelScore != null) return p.modelScore;
    }
    if (clientOrId && typeof clientOrId === 'object' && clientOrId.modelScore != null) return clientOrId.modelScore;
    return null;
}
if (typeof window !== 'undefined') window.rmModelScoreOf = rmModelScoreOf;

let _modelRiskApplying = false;
async function applyModelRiskToClients(opts = {}) {
    if (_modelRiskApplying && !opts.force) return;
    if (typeof clients === 'undefined' || !clients || clients.length === 0) return;
    _modelRiskApplying = true;
    try {
        const model = await buildRiskModel(clients, opts);
        if (!model || !model.portfolios) return;
        // Always (re)compute the composite modelScore against the CURRENT clients — the model
        // may have come from a persisted/cached copy that predates modelScore or was built on
        // stale values, which is why the dashboard kept showing the old heuristic.
        try { _rmComputeModelScores(model, clients); } catch (e) { /* non-fatal */ }
        const byId = {};
        for (const p of model.portfolios) byId[p.id] = p;

        // SCORE FREEZE per holdings-signature: the per-portfolio score must change ONLY when
        // the holdings change — never because a data fetch (e.g. an index-tracker proxy) loaded
        // this run but timed out the next, which otherwise swings the score (73→58). We lock in
        // the FIRST COMPLETE (non-partial) score for a given signature and reuse it thereafter.
        const sig = _rmHoldingsSignature(clients_);
        let frozen = {};
        try { const sc = JSON.parse(localStorage.getItem(_RM_SCORE_KEY) || '{}'); if (sc.sig === sig) frozen = sc.byClient || {}; } catch (e) { }
        let frozenChanged = false;

        for (const c of clients) {
            const p = byId[c.id];
            if (!p || !p.hasData) continue;
            const fr = frozen[c.id];
            // Reuse the locked-in score only if it's complete AND already carries a modelScore
            // (older frozen entries lack it — don't reuse those, or the badge stays stale).
            if (fr && fr._complete && fr.vals && fr.vals.modelScore != null) {
                Object.assign(c, fr.vals);
                continue;
            }
            const vals = {
                risk: p.risk, riskLabel: p.riskLabel, riskScore: p.riskScore,
                modelBeta: p.beta, modelExpReturn: p.expReturn, modelVol: p.vol,
                modelSharpe: p.sharpe, modelAlpha: p.alpha, aboveCML: p.aboveCML,
                complianceScore: p.complianceScore, complianceLabel: p.complianceLabel,
                compliancePartial: p.partial, modelScore: p.modelScore,
            };
            Object.assign(c, vals);
            // Freeze it once the portfolio's data is COMPLETE (not waiting on any history).
            frozen[c.id] = { _complete: !p.partial, vals };
            frozenChanged = true;
        }
        // Persist only the CURRENT signature's scores (tiny — survives the big-model cache miss).
        if (frozenChanged) { try { localStorage.setItem(_RM_SCORE_KEY, JSON.stringify({ sig, byClient: frozen })); } catch (e) { } }
        window._lastRiskModel = model;
        if (typeof refreshDashboard === 'function') refreshDashboard();
        else {
            if (typeof renderSummaryBar === 'function') renderSummaryBar();
            if (typeof renderClientCards === 'function') renderClientCards();
        }
        return model;
    } catch (e) {
        console.warn('[RiskModel] applyModelRiskToClients failed:', e.message);
    } finally {
        _modelRiskApplying = false;
    }
}

// ========== FORMAT HELPERS (shared by the analysis view) ==========

function rmFmtPct(v, digits = 1) {
    if (v == null || !isFinite(v)) return '—';
    const sign = v > 0 ? '+' : '';
    return `${sign}${(v * 100).toFixed(digits)}%`;
}
function rmFmtNum(v, digits = 2) {
    if (v == null || !isFinite(v)) return '—';
    return v.toFixed(digits);
}
// Google Finance deep-link for a ticker (so a manager can read up on a stock they
// don't know). The exchange map covers the ENTIRE recommendation universe with the
// correct listing venue (a wrong venue shows Google's "no results" page). Anything
// NOT in the map falls back to the Google Finance SEARCH url (?q=) — Google then
// resolves the right quote page itself, so the link never dead-ends.
function googleFinanceUrl(ticker) {
    const t = String(ticker || '').toUpperCase().trim();
    if (!t) return 'https://www.google.com/finance';
    // Server-side smart redirect: Google Finance's beta UI no longer matches a static
    // exchange map (its own resolver maps e.g. WMT→WMT:NASDAQ), so /api/gf resolves
    // the working page via Google's resolver (map + search as fallbacks) and 302s.
    return `/api/gf?t=${encodeURIComponent(t)}`;
}

function rmRecLabel(rec) {
    switch (rec) {
        case 'buy': return 'מומלץ';
        case 'avoid': return 'לא מומלץ';
        case 'neutral': return 'ניטרלי';
        default: return 'אין נתונים';
    }
}
function rmRecColor(rec) {
    switch (rec) {
        case 'buy': return '#22c55e';
        case 'avoid': return '#ef4444';
        case 'neutral': return '#eab308';
        default: return '#64748b';
    }
}

// ========== PER-PORTFOLIO ADVISORY (CML/SML review + actions) ==========
// Produces a structured, human-readable verdict for ONE portfolio:
//   • Does it sit on / above / below the CML (return per unit of total risk)?
//   • Which holdings fit the SML (fairly/under-priced) and which don't (over-priced)?
//   • What to REDUCE/SELL and what to BUY/ADD so the portfolio conforms to the models.

// Efficient-frontier σ (decimal) at a target return — the MINIMUM risk needed for
// that return. Interpolated along the efficient (upper) branch. Used to measure how
// far the portfolio is from the efficient region.
function _rmEfficientSigmaAt(fr, ret) {
    if (!fr || !fr.points || fr.points.length < 3) return null;
    const gmvY = fr.gmv ? fr.gmv.y : -Infinity;
    const eff = fr.points.filter(p => p.y >= gmvY - 1e-9).slice().sort((a, b) => a.y - b.y);
    if (eff.length < 2) return null;
    const r = Math.max(eff[0].y, Math.min(eff[eff.length - 1].y, ret));
    for (let i = 1; i < eff.length; i++) {
        if (eff[i].y >= r) {
            const a = eff[i - 1], b = eff[i];
            const t = (b.y - a.y) ? (r - a.y) / (b.y - a.y) : 0;
            return a.x + t * (b.x - a.x);
        }
    }
    return eff[eff.length - 1].x;
}

function _rmAvgPairwiseCorr(tickers, model) {
    const idx = {};
    (model.correlation?.tickers || []).forEach((t, i) => { idx[t] = i; });
    let sum = 0, n = 0;
    for (let i = 0; i < tickers.length; i++) {
        for (let j = i + 1; j < tickers.length; j++) {
            const a = idx[tickers[i]], b = idx[tickers[j]];
            if (a != null && b != null) { sum += model.correlation.matrix[a][b]; n++; }
        }
    }
    return n ? sum / n : null;
}

// ETFs / index funds — recommended in their OWN "תעודות סל" category, not among stocks.
const _RM_ETF_SET = new Set([
    'QQQ', 'QQQM', 'ONEQ', 'SPY', 'VOO', 'IVV', 'GLD', 'IAU', 'SGOL', 'GLDM', 'TLT', 'IEF', 'VGLT', 'GOVT', 'VGIT',
    'SHV', 'BIL', 'SGOV', 'IBIT', 'FBTC', 'GBTC', 'ARKB', 'SOXX', 'SMH', 'XSD', 'FTXL', 'AIQ', 'BOTZ', 'IRBO', 'ROBT',
    'VGT', 'IYW', 'FTEC', 'VFH', 'IYF', 'VHT', 'IYH', 'VDE', 'IYE', 'VCR', 'IYC', 'VDC', 'KXI', 'VIS', 'IYJ', 'VOX',
    'IYZ', 'VAW', 'IYM', 'VPU', 'IDU', 'VNQ', 'IYR',
]);

// Technical sub-score by COUNTING active indicators from the technical-analysis table:
// 50 for the first active indicator, +15 for each additional, capped at 100. Indicators =
// near a major MA (200/300 day & week, ±3%), inside a monthly/quarterly FVG, or oversold RSI
// (daily<40 / weekly<30). Overbought weekly RSI (>70) is stretched → pulls the score down.
// 0 active → 40; no scan data yet → neutral 50.
const _RM_TECH_NEAR = 3;
function _rmTechIndicatorScore(t) {
    if (!t) return 50;
    const ma = t.ma || {};
    const near = (d) => d != null && Math.abs(d) <= _RM_TECH_NEAR;
    let count = 0;
    if (near(ma.d200dist)) count++;
    if (near(ma.d300dist)) count++;
    if (near(ma.w200dist)) count++;
    if (near(ma.w300dist)) count++;
    if (t.fvgM && t.fvgM.inside) count++;
    if (t.fvgQ && t.fvgQ.inside) count++;
    if (t.rsiD != null && t.rsiD < 40) count++;
    if (t.rsiW != null && t.rsiW < 30) count++;
    let score = count >= 1 ? Math.min(100, 50 + (count - 1) * 15) : 40;
    if (t.rsiW != null && t.rsiW > 70) score = Math.max(20, score - 20); // overbought = poor entry
    return score;
}

// Merge every technical-page scan cache (one per index tab since the split; the legacy
// combined-US key kept last for any stale browser that still holds it).
function _rmReadTechCaches() {
    const tech = {};
    for (const k of ['tech_scan_sp500_v1', 'tech_scan_ndx_v1', 'tech_scan_r2k_v1', 'tech_scan_il_v2', 'tech_scan_v3']) {
        try { const c = JSON.parse(localStorage.getItem(k) || '{}'); if (c && c.data) Object.assign(tech, c.data); } catch (e) { }
    }
    return tech;
}

// Factory: returns finalScoreOf(ticker, alpha) → { final, fund, sml, tech } using the same
// 40/40/20 composite (report score + cross-sectional α percentile + count-based technical).
// Reads the caches + builds the universe α percentile ONCE. Shared by the portfolio score and
// the action plan so they agree.
function _rmFinalScoreFn(model) {
    const clamp01 = (x) => Math.max(0, Math.min(1, x));
    let fund = {};
    try { fund = JSON.parse(localStorage.getItem('rep_scores_v1') || '{}'); } catch (e) { }
    const tech = _rmReadTechCaches();
    const sorted = Object.values(model.assets)
        .filter(a => a && a.hasData && a.alpha != null && isFinite(a.alpha)).map(a => a.alpha).sort((a, b) => a - b);
    const n = sorted.length;
    const pctOf = (v) => { let lo = 0, hi = n; while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m] <= v) lo = m + 1; else hi = m; } return n > 1 ? (lo - 1) / (n - 1) : 0.5; };
    return (ticker, alpha) => {
        const f = fund[ticker];
        const fundScore = (f && f.score != null && isFinite(f.score)) ? f.score : 50;
        const smlScore = 100 * clamp01(pctOf(alpha != null ? alpha : 0));
        const techScore = _rmTechIndicatorScore(tech[ticker]);
        return { final: Math.round(0.40 * fundScore + 0.40 * smlScore + 0.20 * techScore), fund: Math.round(fundScore), sml: Math.round(smlScore), tech: Math.round(techScore) };
    };
}

// Per-portfolio COMPOSITE MODEL SCORE (0–100): the value-weighted Final Score of the HELD
// companies — 40% fundamental (report score) + 40% SML/CML (cross-sectional α percentile) +
// 20% technical (200-week MA / weekly RSI / FVG). Same engine as the recommendations, so the
// dashboard "RISK SCORE" reflects the real quality of what's actually held. Sets p.modelScore.
function _rmComputeModelScores(model, clients_) {
    if (!model || !model.assets || !model.portfolios) return;
    const clamp01 = (x) => Math.max(0, Math.min(1, x));
    let fund = {};
    try { fund = JSON.parse(localStorage.getItem('rep_scores_v1') || '{}'); } catch (e) { }
    const tech = _rmReadTechCaches();
    // Universe α percentile (cross-sectional) — the SML/CML sub-score, bounded relative to all.
    const sorted = Object.values(model.assets)
        .filter(a => a && a.hasData && a.alpha != null && isFinite(a.alpha)).map(a => a.alpha).sort((a, b) => a - b);
    const n = sorted.length;
    const pctOf = (v) => { let lo = 0, hi = n; while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m] <= v) lo = m + 1; else hi = m; } return n > 1 ? (lo - 1) / (n - 1) : 0.5; };
    const finalOf = (ticker, alpha) => {
        const f = fund[ticker];
        const fundScore = (f && f.score != null && isFinite(f.score)) ? f.score : 50;
        const smlScore = 100 * clamp01(pctOf(alpha != null ? alpha : 0));
        const techScore = _rmTechIndicatorScore(tech[ticker]);
        return 0.40 * fundScore + 0.40 * smlScore + 0.20 * techScore;
    };
    for (const p of model.portfolios) {
        const client = (clients_ || []).find(c => c.id === p.id);
        if (!client) { p.modelScore = null; continue; }
        let sum = 0, w = 0;
        for (const h of (client.holdings || [])) {
            if (!_rmIsRiskyHolding(h)) continue;
            const a = model.assets[h.ticker];
            if (!a || !a.hasData || a.alpha == null) continue;
            const val = h._valueInDisplayCurrency != null ? h._valueInDisplayCurrency : (h.value || 0);
            if (!(val > 0)) continue;
            sum += val * finalOf(h.ticker, a.alpha); w += val;
        }
        p.modelScore = w > 0 ? Math.round(sum / w) : null;
    }
}

// Attach Fund/SML-CML/Technical sub-scores + the weighted Final Score (0–100) to each
// candidate, in place. Reads the platform's existing client-side caches:
//   • rep_scores_v1     → the financial-report score (0–100)  → Fundamental (40%)
//   • tech_scan_* caches → MA200/WMA200 distance + weekly RSI → Technical entry timing (20%)
//   • cross-sectional percentile of the de-biased α            → SML/CML (40%)
function _rmApplyFinalScore(cands, techOverride) {
    if (!cands || !cands.length) return cands;
    const clamp01 = (x) => Math.max(0, Math.min(1, x));
    let fund = {};
    try { fund = JSON.parse(localStorage.getItem('rep_scores_v1') || '{}'); } catch (e) { }
    const tech = _rmReadTechCaches();
    // Freshly-fetched technicals (passed straight in) take priority over the cache —
    // avoids relying on a localStorage write that can silently fail when storage is full.
    // (Merge IN PLACE — reassigning the const here threw a TypeError that silently killed
    // the "המלצות לאיזון התיק" button, since onclick errors don't surface to the user.)
    if (techOverride) Object.assign(tech, techOverride);

    // Cross-sectional percentile of α across the candidate pool (bounds any peak's
    // inflated reading and judges it RELATIVE to the rest of the universe).
    const sorted = cands.map(c => (c.alpha != null && isFinite(c.alpha)) ? c.alpha : 0).sort((a, b) => a - b);
    const n = sorted.length;
    const pctOf = (v) => {
        let lo = 0, hi = n; while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m] <= v) lo = m + 1; else hi = m; }
        return n > 1 ? (lo - 1) / (n - 1) : 0.5;
    };

    for (const c of cands) {
        // SML/CML (40%) — de-biased α, ranked cross-sectionally
        const smlScore = 100 * clamp01(pctOf(c.alpha != null ? c.alpha : 0));
        // Fundamental (40%) — platform report score, neutral 50 if not yet cached
        const f = fund[c.ticker];
        const fundScore = (f && f.score != null && isFinite(f.score)) ? f.score : 50;
        // Technical (20%) — COUNT of active indicators from the technical table (50 + 15 each,
        // cap 100). More indicators active (near a major MA, inside an FVG, oversold RSI) = a
        // better entry. Neutral 50 if no scan data.
        const t = tech[c.ticker];
        let techScore = 50, hasTech = false;
        if (t) {
            hasTech = true;
            const ma = t.ma || {};
            const dD = ma.d200dist != null ? ma.d200dist : null;
            const dW = ma.w200dist != null ? ma.w200dist : null;
            const rsiW = t.rsiW != null ? t.rsiW : null;
            const inFvg = !!((t.fvgM && t.fvgM.inside) || (t.fvgQ && t.fvgQ.inside));
            techScore = _rmTechIndicatorScore(t);
            c.techRsiW = rsiW; c.techDistD = dD; c.techDistW = dW; c.techFvg = inFvg;
            // Near-ATH = stretched far above the long-term base AND/OR hot weekly RSI.
            c.nearATH = (dW != null && dW >= 40) || (rsiW != null && rsiW >= 75);
        }
        c.hasTech = hasTech;
        // ETFs go in their OWN category, never mixed among the stocks.
        if (_RM_ETF_SET.has(c.ticker) || /^XL[A-Z]{1,3}$/.test(c.ticker)) { c.isETF = true; c.sector = 'תעודות סל'; }
        else {
            // Israeli stocks → their own group "מניות מהשוק הישראלי", with the REAL sector shown
            // inside each card (e.g. LUMI = bank → פיננסים).
            const tkU = String(c.ticker || '').replace(/\.TA$/i, '').toUpperCase();
            const ilSec = (typeof IL_STOCK_SECTORS !== 'undefined' && IL_STOCK_SECTORS[tkU]) || null;
            const isIsraeli = c.currency === 'ILS' || /\.TA$/i.test(c.ticker) || !!ilSec;
            if (isIsraeli) {
                const eng = ilSec || (typeof resolveSectorFor === 'function' ? resolveSectorFor(c.ticker) : 'Other');
                c.subSector = (typeof SECTOR_HE !== 'undefined' && SECTOR_HE[eng]) || eng;
                c.sector = 'מניות מהשוק הישראלי';
            }
            // AUTOMATIC sector classification: anything still uncategorised ('Other'/missing) is
            // resolved from the dashboard map → US-ETF → the reports page's sector data.
            else if ((!c.sector || c.sector === 'Other') && typeof resolveSectorFor === 'function') {
                const r = resolveSectorFor(c.ticker);
                if (r && r !== 'Other') c.sector = r;
            }
        }
        c.fundScore = Math.round(fundScore);
        c.smlScore = Math.round(smlScore);
        c.techScore = Math.round(techScore);
        let finalScore = 0.40 * fundScore + 0.40 * smlScore + 0.20 * techScore;
        // Hard ATH guard: actively push peak / near-peak names DOWN the list (not just a
        // soft 20% nudge) so they don't sit at the top even with a strong α.
        if (c.nearATH) finalScore -= 12;
        if (techScore <= 25) finalScore -= 8;
        c.finalScore = Math.round(Math.max(0, finalScore));
    }
    return cands;
}

function buildPortfolioAdvisory(client, model) {
    if (!model || !model.portfolios) return null;
    const p = model.portfolios.find(x => x.id === client.id);
    if (!p) return null;

    const total = p.totalValue || 0;
    const _fs = _rmFinalScoreFn(model);   // composite scorer: reports + SML/CML + technical
    const positions = (client.holdings || [])
        .filter(h => _rmIsRiskyHolding(h) && model.assets[h.ticker] && model.assets[h.ticker].hasData)
        .map(h => {
            const a = model.assets[h.ticker];
            const v = h._valueInDisplayCurrency != null ? h._valueInDisplayCurrency : (h.value || 0);
            const sc = _fs(h.ticker, a.alpha);
            return {
                ticker: h.ticker, name: a.name, sector: a.sector,
                weight: total > 0 ? v / total : 0, value: v,
                beta: a.beta, expReturn: a.expReturn, alpha: a.alpha,
                recommendation: a.recommendation, corrToMarket: a.corrToMarket,
                modelScore: sc.final, fundScore: sc.fund, smlScore: sc.sml, techScore: sc.tech,
            };
        })
        .sort((x, y) => y.weight - x.weight);

    if (positions.length === 0) {
        return { hasRisky: false, p };
    }

    const cmlStatus = p.aboveCML ? (p.alpha >= 0.01 ? 'above' : 'on') : 'below';
    const fit = positions.filter(x => x.recommendation === 'buy');
    const notFit = positions.filter(x => x.recommendation === 'avoid');
    const neutral = positions.filter(x => x.recommendation === 'neutral');

    const topWeight = p.topWeight != null ? p.topWeight : positions[0].weight;
    const avgCorr = p.avgCorr != null ? p.avgCorr : _rmAvgPairwiseCorr(positions.map(x => x.ticker), model);
    const concentrated = topWeight > 0.30 || positions.length < 4;
    const highCorr = avgCorr != null && avgCorr > 0.55;

    // What to REDUCE — driven by the FULL model, not SML alone: a holding is a sell candidate
    // when its COMPOSITE score (reports + SML/CML + technical) is weak (<50). A name below the
    // SML but with strong fundamentals/technical is NOT flagged; a name weak across the board is.
    // Weakest composite first, weighted by size.
    const reduce = positions
        .filter(x => x.modelScore != null && x.modelScore < 50)
        .sort((a, b) => (a.modelScore - b.modelScore) || (b.weight - a.weight))
        .map(x => ({ ticker: x.ticker, name: x.name, weight: x.weight, alpha: x.alpha, beta: x.beta, modelScore: x.modelScore, fundScore: x.fundScore, smlScore: x.smlScore, techScore: x.techScore }));

    // What to ADD — suitable assets not already held, ranked by a FIT score that
    // rewards positive alpha (above SML) AND low correlation to the current book
    // (genuine diversification). Returns a selectable shortlist, not just 2 names.
    const held = new Set(positions.map(x => x.ticker));
    const corrIdx = {}; (model.correlation?.tickers || []).forEach((t, i) => { corrIdx[t] = i; });
    const heldTickers = positions.map(p => p.ticker);
    const _avgCorrTo = (ticker) => {
        const ti = corrIdx[ticker]; if (ti == null) return null;
        let s = 0, k = 0;
        for (const h of heldTickers) {
            const hi = corrIdx[h];
            if (hi != null && hi !== ti) { s += model.correlation.matrix[ti][hi]; k++; }
        }
        return k ? s / k : null;
    };
    const TARGET_ADD = 0.10; // size each suggested addition to ~10% of the portfolio

    // ── PORTFOLIO-SPECIFIC FIT ──
    // The recommendations must differ per portfolio — not just "any name above the SML".
    // We score each candidate against THIS book: its sector gaps, its correlation to the
    // current holdings, and the beta move that brings IT toward the CML.
    const sectorWeights = {};
    for (const pos of positions) { const s = pos.sector || 'Other'; sectorWeights[s] = (sectorWeights[s] || 0) + pos.weight; }
    // Beta to ADD so the portfolio drifts toward the market/CML (β≈1): an aggressive
    // high-β book is balanced by lower-β names; an under-invested low-β book by names
    // with more market exposure. Direction is specific to each portfolio's own beta.
    const portBeta = (p.beta != null && isFinite(p.beta)) ? p.beta : 1;
    const desiredAddBeta = Math.max(0.5, Math.min(1.35, 2 - portBeta));

    const candidatesRanked = Object.values(model.assets)
        // Include every non-held name that isn't clearly over-priced (recommendation
        // !== 'avoid' already excludes α ≤ −1.2%). This gives a DEEP bench of options
        // per sector for the "בדוק אופציה חלופית" cycler; the fit-ranking still surfaces
        // the best first.
        // Deep bench so "בדוק אופציה חלופית" can cycle ~10 per sector: include every non-held
        // name with data (even mildly over-priced ones — the Final Score still ranks the best
        // first; the user just gets more to explore). Exclude only numeric-id Israeli funds
        // (someone else's specific KTF) which would show as a bare number.
        .filter(a => a.hasData && !held.has(a.ticker) && a.alpha != null && !/^\d{4,9}$/.test(a.ticker))
        .map(a => {
            const c = _avgCorrTo(a.ticker);
            const corr = (c == null) ? 0.35 : c;     // unknown correlation → assume mildly positive
            const price = (a.lastClose != null && a.lastClose > 0) ? a.lastClose : null;
            const shares = (price && total > 0) ? Math.max(1, Math.round((TARGET_ADD * total) / price)) : null;
            const pct = (shares && price && total > 0) ? (shares * price / total) * 100 : null;
            const secW = sectorWeights[a.sector] || 0;
            const sectorGap = Math.max(0, 0.18 - secW);   // reward sectors THIS book lacks
            const sectorOver = Math.max(0, secW - 0.22);  // penalty once a sector exceeds ~22%
            const betaMismatch = Math.abs((a.beta != null ? a.beta : 1) - desiredAddBeta);
            // Saturate alpha: past ~15% the marginal quality flattens. Without this, ONE
            // freak-alpha name (INTC showed +79.7%) dominates the linear score and wins
            // EVERY portfolio's list. Capped, the portfolio's own gaps decide instead.
            const alphaSat = Math.max(-0.02, Math.min(0.15, a.alpha));
            const fit =
                  0.60 * alphaSat                // SML quality — above the line (bounded)
                + 0.90 * sectorGap               // PRIMARY driver: fills a gap in THIS book
                - 0.70 * Math.max(0, corr)       // genuine diversification (low correlation)
                - 0.80 * sectorOver              // never pile into an already-heavy sector
                - 0.10 * betaMismatch;           // nudge the portfolio toward the CML (β≈1)
            return {
                ticker: a.ticker, name: a.name, sector: a.sector, currency: a.currency,
                alpha: a.alpha, beta: a.beta, vol: a.vol, corrToPort: c,
                price, shares, pct, sectorGap, betaMismatch, fit,
            };
        });
    // ── FINAL SCORE (40% fundamentals · 40% SML/CML · 20% technical) ──
    // Blends the de-biased SML α (cross-sectional) with the platform's fundamental
    // report score and a technical entry-timing score, so a name at its ATH (stretched
    // above MA200/WMA200 or hot weekly RSI, or richly valued) is pushed DOWN the list.
    _rmApplyFinalScore(candidatesRanked);
    candidatesRanked.sort((x, y) => (y.finalScore - x.finalScore) || (y.fit - x.fit));

    // Spread the shortlist across sectors (cap per sector) so every portfolio gets names
    // matched to ITS gaps, rather than 10 clones from the single highest-alpha sector.
    const _PER_SECTOR_CAP = 22;   // deep bench per sector → the swap button cycles ~10+ names
    const _secCount = {};
    const candidates = [];
    for (const c of candidatesRanked) {
        const s = c.sector || 'Other';
        if ((_secCount[s] || 0) >= _PER_SECTOR_CAP) continue;
        _secCount[s] = (_secCount[s] || 0) + 1;
        candidates.push(c);
        if (candidates.length >= 150) break;
    }
    if (candidates.length < 6) { candidates.length = 0; candidates.push(...candidatesRanked.slice(0, 150)); }

    // ── PRIORITIZED, QUANTIFIED ACTION PLAN (specific to THIS portfolio) ──
    const actions = [];
    const pct = (w) => Math.round(w * 100);

    // 1. Sell/trim each WEAK holding (low composite model score) — highest priority. The reason
    //    cites the full model (reports + SML/CML + technical) and the weakest pillar.
    reduce.forEach((x) => {
        const target = x.weight > 0.08 ? '≤5%' : 'מכירה מלאה';
        const weak = [['דוחות', x.fundScore], ['SML/CML', x.smlScore], ['טכני', x.techScore]]
            .filter(p => p[1] != null).sort((a, b) => a[1] - b[1])[0];
        const weakTxt = weak ? `, החולשה העיקרית: ${weak[0]}` : '';
        actions.push({
            priority: 1, kind: 'sell',
            text: `מכור/צמצם <b>${x.ticker}</b> — ציון מודל נמוך <b>${x.modelScore}</b> (דוחות ${x.fundScore ?? '—'} · SML ${x.smlScore ?? '—'} · טכני ${x.techScore ?? '—'}${weakTxt}). הקטן מ-${pct(x.weight)}% ל-${target}.`
        });
    });

    // 2. CML efficiency gap — add the market index building block
    if (p.cmlScore != null && p.cmlScore < 70) {
        const addW = p.cmlScore < 40 ? '25–30%' : '15–20%';
        actions.push({
            priority: 2, kind: 'buy',
            text: `הוסף <b>${model.marketLabel} (${model.marketSymbol})</b> כ-${addW} מהתיק — מקרב את התיק לקו ה-CML (Sharpe ${rmFmtNum(p.sharpe, 2)} מול ${rmFmtNum(model.marketSharpe, 2)} של השוק) ומפזר סיכון ספציפי.`
        });
    }

    // 3. Diversification — concentration / correlation
    if (concentrated) {
        actions.push({
            priority: 3, kind: 'diversify',
            text: `פזר ריכוזיות: האחזקה הגדולה (<b>${positions[0].ticker}</b>, ${pct(topWeight)}%) חורגת — הקטן ל-≤25% והוסף 2–3 נכסים נוספים.`
        });
    }
    if (highCorr) {
        actions.push({
            priority: 3, kind: 'diversify',
            text: `הקורלציה הממוצעת בין האחזקות גבוהה (ρ̄=${rmFmtNum(avgCorr, 2)}) — הוסף נכסים בקורלציה נמוכה/שלילית להקטנת σ ללא פגיעה בתשואה.`
        });
    }

    // 4. Quality upgrades — top best-fit names from DISTINCT sectors, with the reason
    //    THEY fit THIS book. Distinct sectors so the two picks aren't near-duplicates.
    const _planSectors = new Set();
    const planPicks = [];
    for (const c of candidates) {
        const s = c.sector || 'Other';
        if (_planSectors.has(s)) continue;
        _planSectors.add(s);
        planPicks.push(c);
        if (planPicks.length >= 2) break;
    }
    planPicks.forEach((c) => {
        const reasons = [];
        if (c.sectorGap > 0.05) reasons.push(`משלים חשיפה לסקטור <b>${c.sector || 'חדש'}</b> שחסר בתיק`);
        if (c.corrToPort != null && c.corrToPort < 0.4) reasons.push(`קורלציה נמוכה לאחזקות (ρ=${rmFmtNum(c.corrToPort, 2)}) — פיזור אמיתי`);
        if (c.betaMismatch < 0.25) reasons.push(`β=${rmFmtNum(c.beta, 2)} מקרב את התיק לקו ה-CML`);
        const why = reasons.length ? ` — ${reasons.join(', ')}` : '';
        actions.push({
            priority: 4, kind: 'buy',
            text: `שקול הוספת <b>${c.ticker}</b> (מעל ה-SML, α=${rmFmtPct(c.alpha, 1)})${why}.`
        });
    });

    // 0. EFFICIENCY — measured against the CML (the efficient set). A portfolio is
    //    efficient iff it sits ON or ABOVE the CML, i.e. its return ≥ the CML return
    //    at its own σ. This is ONE coherent criterion that matches the chart (the
    //    dot is plotted at its true σ/return, so above-the-blue-line = efficient).
    let efficiency = null;
    if (p.vol != null && isFinite(p.vol)) {
        const mSharpe = model.marketSharpe || 0;
        const cmlReturn = model.rf + mSharpe * p.vol;          // CML return at σ_p
        const returnGap = cmlReturn - p.expReturn;             // >0 ⇒ below CML (inefficient)
        const isEfficient = returnGap <= 0.005;
        const wM = (model.rm - model.rf) !== 0 ? (p.expReturn - model.rf) / (model.rm - model.rf) : null;
        const wMarket = (wM != null) ? Math.max(0, Math.min(1.3, wM)) : null;
        efficiency = { isEfficient, portfolioSigma: p.vol, portfolioReturn: p.expReturn, cmlReturn, returnGap, sharpe: p.sharpe, marketSharpe: mSharpe, wMarket };
        if (!isEfficient) {
            actions.push({
                priority: 0, kind: 'efficient',
                text: `התיק <b>מתחת לקו ה-CML</b> (לא יעיל) — בסיכון σ=${rmFmtPct(p.vol, 1)} מקבל תשואה ${rmFmtPct(p.expReturn, 1)}, בעוד שעל הקו ניתן ${rmFmtPct(cmlReturn, 1)} באותו סיכון (פער ${rmFmtPct(returnGap, 1)}). יש להזיזו לאיזור היעיל.`
            });
            if (wMarket != null && wMarket > 0.02) {
                actions.push({
                    priority: 0, kind: 'efficient',
                    text: `איזון יעיל (CML) לאותה תשואה: כ-<b>${Math.round(wMarket * 100)}%</b> מדד שוק (${model.marketSymbol}) + <b>${Math.round(Math.max(0, 1 - wMarket) * 100)}%</b> אג"ח קצר/מזומן — אותה תשואה בסיכון נמוך יותר.`
                });
            }
        }
    }

    // 5. If already compliant — maintenance note
    if (actions.length === 0) {
        actions.push({
            priority: 5, kind: 'hold',
            text: `התיק עומד היטב במודל ונמצא באיזור היעיל — שמור על ההרכב, אזן תקופתית כדי לשמר את ה-β והפיזור.`
        });
    }
    actions.sort((a, b) => a.priority - b.priority);

    return {
        hasRisky: true, p, cmlStatus, efficiency,
        fit, notFit, neutral, reduce, candidates, actions,
        topWeight, avgCorr, concentrated, highCorr,
        complianceScore: p.complianceScore, complianceLabel: p.complianceLabel,
        cmlScore: p.cmlScore, smlScore: p.smlScore, divScore: p.divScore,
        rf: model.rf, rm: model.rm, marketSharpe: model.marketSharpe,
        marketSymbol: model.marketSymbol, marketLabel: model.marketLabel,
    };
}

// Renders the advisory object to HTML. `compact` trims it for the portfolio modal.
function renderAdvisoryHTML(adv, opts = {}) {
    if (!adv) return '<div class="adv-empty">אין מספיק נתונים לניתוח CML/SML עבור תיק זה.</div>';
    const compact = !!opts.compact; // modal view — trims to fit one screen (no candidate grid)
    const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    if (!adv.hasRisky) {
        return `<div class="adv-block"><div class="adv-verdict adv-low">
            <span class="adv-verdict-dot"></span>תיק מזומן/אג"ח — סיכון נמוך (β≈0), אין חשיפה מנייתית לניתוח SML.</div>
            <p class="adv-note">כדי שהתיק יעמוד על קו ה-CML עם תשואה גבוהה יותר, יש לשלב חשיפה למדד השוק (${esc(adv.marketLabel || 'S&P 500')}) בהתאם לרמת הסיכון הרצויה.</p></div>`;
    }

    const p = adv.p;
    const score = adv.complianceScore != null ? adv.complianceScore : 0;
    const scoreColor = score >= 75 ? 'var(--risk-low)' : score >= 50 ? 'var(--accent-yellow)' : 'var(--risk-high)';
    const list = (arr) => arr.length
        ? arr.map(x => `<span class="adv-chip" title="β=${rmFmtNum(x.beta,2)} · α=${rmFmtPct(x.alpha,1)}">${esc(x.ticker)}</span>`).join(' ')
        : '<span class="adv-dim">—</span>';

    const subBar = (label, val) => {
        const c = val >= 75 ? 'var(--risk-low)' : val >= 50 ? 'var(--accent-yellow)' : 'var(--risk-high)';
        return `<div class="adv-sub"><span class="adv-sub-label">${label}</span>
            <div class="adv-sub-track"><div class="adv-sub-fill" style="width:${val}%;background:${c}"></div></div>
            <span class="adv-sub-val">${val}</span></div>`;
    };

    const kindIcon = (k) => k === 'sell' ? '🔻' : k === 'buy' ? '🟢' : k === 'diversify' ? '🧩' : k === 'efficient' ? '◎' : k === 'hold' ? '✓' : '•';
    const actionsHTML = (adv.actions || []).map(a =>
        `<li class="adv-act adv-act-${a.kind}"><span class="adv-act-ic">${kindIcon(a.kind)}</span><span>${a.text}</span></li>`
    ).join('');

    // Efficiency verdict — ONE coherent message (CML-based), consistent with the
    // chart (the dot is at its true σ/return → above the CML line = efficient).
    const eff = adv.efficiency;
    const effBlock = eff ? `
        <div class="adv-eff ${eff.isEfficient ? 'eff-ok' : 'eff-bad'}">
            <span class="adv-eff-dot"></span>
            <div class="adv-eff-txt">
                <div class="adv-eff-title">${eff.isEfficient ? 'התיק על/מעל קו ה-CML — באיזור היעיל ✓' : 'התיק מתחת לקו ה-CML — לא יעיל ✗'}</div>
                <div class="adv-eff-sub">${eff.isEfficient
                    ? `יחס תשואה/סיכון עדיף או שווה לשוק: Sharpe ${rmFmtNum(eff.sharpe, 2)} מול ${rmFmtNum(eff.marketSharpe, 2)}. זהו האיזור האופטימלי — תשואה מרבית לרמת הסיכון.`
                    : `בסיכון σ=${rmFmtPct(eff.portfolioSigma, 1)} מתקבלת תשואה ${rmFmtPct(eff.portfolioReturn, 1)}, בעוד שעל קו ה-CML ניתן ${rmFmtPct(eff.cmlReturn, 1)} (פער ${rmFmtPct(eff.returnGap, 1)}). Sharpe ${rmFmtNum(eff.sharpe, 2)} מול ${rmFmtNum(eff.marketSharpe, 2)} של השוק — ראה תוכנית האיזון למטה.`}</div>
            </div>
        </div>` : '';

    return `
    <div class="adv-block">
        <div class="adv-scorebar">
            <div class="adv-score-ring" style="--c:${scoreColor};--c-pct:${score}">
                <div class="adv-score-inner">
                    <span class="adv-score-num">${score}</span>
                    <span class="adv-score-den">מתוך 100</span>
                </div>
            </div>
            <div class="adv-score-meta">
                <div class="adv-score-title" style="color:${scoreColor}">עמידה במודל: ${esc(adv.complianceLabel || '')}</div>
                ${subBar('CML (יעילות)', adv.cmlScore != null ? adv.cmlScore : 0)}
                ${subBar('SML (איכות נכסים)', adv.smlScore != null ? adv.smlScore : 0)}
                ${subBar('פיזור', adv.divScore != null ? adv.divScore : 0)}
            </div>
        </div>

        ${effBlock}

        <div class="adv-metaline">
            <span>β=<b>${rmFmtNum(p.beta,2)}</b></span>
            <span>תשואה צפויה=<b>${rmFmtPct(p.expReturn,1)}</b></span>
            <span>σ=<b>${rmFmtPct(p.vol,1)}</b></span>
            <span>Sharpe=<b>${rmFmtNum(p.sharpe,2)}</b></span>
            <span>רמת סיכון=<b>${p.riskLabel}</b></span>
        </div>
        <div class="adv-fitrow">
            <div class="adv-fit"><span class="adv-fit-h adv-fit-good">מתאימים (מעל/על SML)</span>${list(adv.fit.concat(adv.neutral))}</div>
            <div class="adv-fit"><span class="adv-fit-h adv-fit-bad">לא מתאימים (מתחת ל-SML)</span>${list(adv.notFit)}</div>
        </div>
        <div class="adv-plan mcoll">
            <button class="mcoll-head" onclick="_mCollToggle(this)"><span>תוכנית פעולה — מה לשנות כדי לעמוד במודל</span><span class="mcoll-chev">›</span></button>
            <div class="mcoll-body">
                <div class="adv-action-h">תוכנית פעולה — מה לשנות כדי לעמוד במודל</div>
                <ol class="adv-act-list">${actionsHTML}</ol>
            </div>
        </div>
        ${(adv.candidates && adv.candidates.length && !opts.noCandidates)
            ? (compact
                ? `<details class="adv-cands-details"><summary>מניות מומלצות להוספה לתיק האופטימלי (${adv.candidates.length})</summary>${_rmRenderCandidates(adv, opts.clientId)}</details>`
                : _rmRenderCandidates(adv, opts.clientId))
            : ''}
    </div>`;
}

// Selectable shortlist of suitable assets to ADD to the portfolio (ranked by fit:
// positive alpha + low correlation to current holdings). Lets the user choose.
function _rmRenderCandidates(adv, clientId) {
    const list = (adv.candidates || []).slice(0, 6); // inline preview; the popup uses the full bench
    if (!list.length) return '';
    const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, '&#39;');
    const clickable = clientId != null;
    const rows = list.map(c => {
        const onclick = clickable
            ? `onclick="addCandidateToPortfolio(${clientId}, '${esc(c.ticker)}')" role="button" tabindex="0"`
            : '';
        const buyLine = (c.shares != null)
            ? `<div class="adv-cand-buy">קנה ≈ <b>${c.shares.toLocaleString('en-US')}</b> מניות (~${c.pct.toFixed(0)}%)</div>`
            : '';
        return `
        <div class="adv-cand${clickable ? ' adv-cand-click' : ''}" ${onclick}>
            <div class="adv-cand-top">
                <span class="adv-cand-tk">${esc(c.ticker)}</span>
                <a class="adv-cand-gf" href="${googleFinanceUrl(c.ticker)}" target="_blank" rel="noopener" onclick="event.stopPropagation()" title="מידע על המנייה בגוגל פיננס">Google Finance ↗</a>
            </div>
            <div class="adv-cand-sector">${esc(c.sector || '')}</div>
            ${buyLine}
            <div class="adv-cand-stats">
                <span title="אלפא">α <b class="pos">${rmFmtPct(c.alpha, 1)}</b></span>
                <span title="ביטא">β <b>${rmFmtNum(c.beta, 2)}</b></span>
                <span title="סטיית תקן">σ <b>${rmFmtPct(c.vol, 0)}</b></span>
                <span title="קורלציה לתיק">ρ <b>${c.corrToPort == null ? '—' : rmFmtNum(c.corrToPort, 2)}</b></span>
            </div>
            ${clickable ? '<div class="adv-cand-add">+ הוסף לתיק</div>' : ''}
        </div>`;
    }).join('');
    return `
        <div class="adv-plan adv-cands">
            <div class="adv-action-h">נכסים מתאימים להוספה — בחר להוספה לתיק</div>
            <p class="adv-cands-hint">מדורג לפי אלפא (מעל ה-SML) + קורלציה נמוכה לתיק (פיזור) — מקרב את התיק לחלק האופטימלי בעקומה. ρ נמוך = מגוון יותר.</p>
            <div class="adv-cand-grid">${rows}</div>
        </div>`;
}

// Expose for non-module consumers / debugging
if (typeof window !== 'undefined') {
    window.buildRiskModel = buildRiskModel;
    window.applyModelRiskToClients = applyModelRiskToClients;
    window.invalidateRiskModel = invalidateRiskModel;
    window.getRiskFreeRate = getRiskFreeRate;
    window.classifyRisk = classifyRisk;
    window.buildPortfolioAdvisory = buildPortfolioAdvisory;
    window._rmApplyFinalScore = _rmApplyFinalScore;
    window.renderAdvisoryHTML = renderAdvisoryHTML;
    window.googleFinanceUrl = googleFinanceUrl;
    window.RISK_MODEL = RISK_MODEL;
}
