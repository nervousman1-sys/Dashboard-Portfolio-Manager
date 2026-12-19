// ========== Shared lib — Financial report normalization (US FMP + IL Yahoo) ==========
//
// Lives OUTSIDE api/ so it does NOT count as a Vercel serverless function (the project
// is at the Hobby-plan 12-function cap). Imported by api/technicals.js (?mode=report).
//
// fetchReport(symbol, market) → normalized 8-quarter financials + profile:
//   { symbol, market, source, companyName, sector, currency, price, priceAsOf, marketCap, beta,
//     asOf, reportedDate, quarters: [ { date, filingDate, period, fiscalYear, revenue, grossProfit,
//     operatingIncome, netIncome, eps, totalEquity, totalLiabilities, currentAssets,
//     currentLiabilities, totalDebt (incl. leases), financialDebt (excl. leases), leaseLiabilities,
//     cash (cash & equivalents), shortTermInvestments, cashAndShortTermInvestments,
//     longTermInvestments, operatingCashFlow, capex, sharesOut } ] }
//
// US  → FMP /stable + Yahoo fundamentals-timeseries + SEC XBRL companyfacts, merged (detail);
//       Yahoo only on the fast/bulk path.
// IL (.TA) → Yahoo fundamentals-timeseries (FMP blocks IL fundamentals on free tier).

// Some env vars were saved with the var name accidentally prefixed into the value
// (e.g. "FMP_API_KEY=abc123"). build.js cleans this for the client bundle, but this
// server-side lib reads process.env directly — so strip the prefix here too, else
// the provider rejects the key as invalid.
function cleanKey(name, v) {
    if (!v) return '';
    let s = String(v).trim();
    if (s.startsWith(name + '=')) s = s.slice(name.length + 1).trim();
    return s;
}
const FMP_KEY = cleanKey('FMP_API_KEY', process.env.FMP_API_KEY) || 'PNbEHsY2AO0v9ZkYh69P7nTvyUUckcpp';
const FINNHUB_KEY = cleanKey('FINNHUB_API_KEY', process.env.FINNHUB_API_KEY);

// Beta isn't on the Yahoo fundamentals path; pull it from Finnhub (free) so reports
// show it even when FMP (which carries beta in its profile) is unavailable.
async function fetchFinnhubBeta(symbol) {
    if (!FINNHUB_KEY) return null;
    try {
        const r = await fetch(`https://finnhub.io/api/v1/stock/metric?symbol=${encodeURIComponent(symbol)}&metric=all&token=${FINNHUB_KEY}`, { headers: UA });
        if (!r.ok) return null;
        const j = await r.json();
        const b = j && j.metric && j.metric.beta;
        return (typeof b === 'number' && isFinite(b)) ? b : null;
    } catch (e) { return null; }
}
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', Accept: 'application/json' };
const Sanity = require('./report-sanity.js');

// Financial debt vs. lease liabilities. Providers' "total debt" often INCLUDES lease
// obligations (Yahoo's TotalDebt does; TER's whole "debt" was its office leases), which
// overstated leverage and net debt for debt-free companies. Rules, in order:
//   1. bank/bond debt lines reported (long-term + current, excl. leases) → their sum
//   2. only a total + the lease portion → total − leases
//   3. only a total (cannot split) → the total
//   4. a full balance sheet with NO debt line at all → 0 (debt-free, e.g. ANET)
//   5. otherwise unknown → null
function splitDebt(d) {
    const has = (v) => typeof v === 'number' && isFinite(v);
    if (has(d.longTermDebt) || has(d.currentDebt)) return (has(d.longTermDebt) ? d.longTermDebt : 0) + (has(d.currentDebt) ? d.currentDebt : 0);
    if (has(d.totalDebt) && has(d.leases)) return Math.max(0, d.totalDebt - d.leases);
    if (has(d.totalDebt)) return d.totalDebt;
    if (d.hasBalanceSheet) return 0;
    return null;
}

function pick(obj, ...keys) {
    for (const k of keys) {
        const v = obj && obj[k];
        if (v !== undefined && v !== null && !(typeof v === 'number' && Number.isNaN(v))) return v;
    }
    return null;
}
const num = (v) => (v === null || v === undefined || v === '' || Number.isNaN(Number(v))) ? null : Number(v);

// ────────────────────────── US (FMP) ──────────────────────────
async function fetchFmpReport(symbol) {
    const base = 'https://financialmodelingprep.com/stable';
    // limit MUST be ≤5: the free/fallback FMP key rejects limit>5 outright ("Premium Query
    // Parameter … must be between 0 and 5"), which silently killed the whole FMP path → every
    // report fell back to Yahoo's fundamentals-timeseries, which LAGS a just-filed quarter by
    // days/weeks (e.g. NVDA's late-Aug report still showed as_of Apr-30). Yahoo supplies the
    // deeper history in the merge, so 5 fresh FMP quarters + Yahoo union = full depth + freshness.
    const q = `symbol=${encodeURIComponent(symbol)}&period=quarter&limit=5&apikey=${FMP_KEY}`;
    const [incR, balR, cfR, profR] = await Promise.all([
        fetch(`${base}/income-statement?${q}`, { headers: UA }),
        fetch(`${base}/balance-sheet-statement?${q}`, { headers: UA }),
        fetch(`${base}/cash-flow-statement?${q}`, { headers: UA }),
        fetch(`${base}/profile?symbol=${encodeURIComponent(symbol)}&apikey=${FMP_KEY}`, { headers: UA }),
    ]);
    const [inc, bal, cf, prof] = await Promise.all([incR.json(), balR.json(), cfR.json(), profR.json()]);

    if (!Array.isArray(inc)) {
        const msg = (inc && (inc['Error Message'] || inc['Premium Query Parameter'])) || 'no data';
        const e = new Error(msg);
        e.kind = /limit/i.test(String(msg)) ? 'limit' : 'nodata';
        throw e;
    }
    const balArr = Array.isArray(bal) ? bal : [], cfArr = Array.isArray(cf) ? cf : [];
    const profile = (Array.isArray(prof) && prof[0]) ? prof[0] : {};
    const balByDate = {}; balArr.forEach(b => { balByDate[b.date] = b; });
    const cfByDate = {}; cfArr.forEach(c => { cfByDate[c.date] = c; });

    const quarters = inc.slice(0, REPORT_MAX_QUARTERS).map(i => {
        const b = balByDate[i.date] || {};
        const c = cfByDate[i.date] || {};
        const totalDebt = num(pick(b, 'totalDebt'));
        const leases = num(pick(b, 'capitalLeaseObligations'));
        const stDebt = num(pick(b, 'shortTermDebt')), ltDebt = num(pick(b, 'longTermDebt'));
        // FMP's totalDebt = short + long-term debt + lease obligations; its long/short lines can
        // carry the lease portion too, so prefer total − leases when both are present.
        const financialDebt = (totalDebt != null && leases != null) ? Math.max(0, totalDebt - leases)
            : splitDebt({ longTermDebt: ltDebt, currentDebt: stDebt, totalDebt, leases, hasBalanceSheet: b.totalLiabilities != null });
        return {
            date: i.date,
            filingDate: i.filingDate || i.acceptedDate || null,   // when the quarter was actually FILED/released (≠ period end)
            period: i.period || null,
            fiscalYear: i.fiscalYear || null,
            revenue: num(pick(i, 'revenue')),
            grossProfit: num(pick(i, 'grossProfit')),
            costOfRevenue: num(pick(i, 'costOfRevenue')),
            operatingIncome: num(pick(i, 'operatingIncome', 'operatingProfit')),
            pretaxIncome: num(pick(i, 'incomeBeforeTax', 'pretaxIncome')),
            netIncome: num(pick(i, 'netIncome', 'bottomLineNetIncome')),
            eps: num(pick(i, 'epsDiluted', 'eps')),
            totalEquity: num(pick(b, 'totalStockholdersEquity', 'totalEquity')),
            totalLiabilities: num(pick(b, 'totalLiabilities')),
            currentAssets: num(pick(b, 'totalCurrentAssets')),
            currentLiabilities: num(pick(b, 'totalCurrentLiabilities')),
            totalDebt,
            financialDebt,
            leaseLiabilities: leases,
            // cash = cash & equivalents ONLY; marketable securities are reported separately so
            // net debt can count them (ANET holds ~$12B of them next to ~$2.3B cash).
            cash: num(pick(b, 'cashAndCashEquivalents')),
            shortTermInvestments: num(pick(b, 'shortTermInvestments')),
            cashAndShortTermInvestments: num(pick(b, 'cashAndShortTermInvestments')),
            longTermInvestments: num(pick(b, 'longTermInvestments')),
            operatingCashFlow: num(pick(c, 'operatingCashFlow', 'netCashProvidedByOperatingActivities')),
            capex: num(pick(c, 'capitalExpenditure')),
            sharesOut: num(pick(i, 'weightedAverageShsOutDil', 'weightedAverageShsOut')),
            dna: num(pick(c, 'depreciationAndAmortization', 'depreciationAndAmortizationCashFlow')),
            ebitda: num(pick(i, 'ebitda')),
            rd: num(pick(i, 'researchAndDevelopmentExpenses', 'researchAndDevelopmentExpense')),
        };
    });

    return {
        source: 'fmp',
        companyName: profile.companyName || symbol,
        sector: profile.sector || null,
        industry: profile.industry || null,
        currency: profile.currency || inc[0]?.reportedCurrency || 'USD',
        price: num(profile.price),
        priceAsOf: null,               // FMP's profile carries no quote timestamp (see mergeReports)
        marketCap: num(profile.marketCap),
        beta: num(profile.beta),
        asOf: inc[0]?.date || null,                                  // latest PERIOD END (fiscal quarter close)
        reportedDate: inc[0]?.filingDate || inc[0]?.acceptedDate || null, // when that quarter was FILED/released
        quarters: _tagSource(quarters, 'fmp'),
    };
}

// ────────────────────────── IL (Yahoo) ──────────────────────────
// Each metric maps to an ORDERED list of Yahoo timeseries types; the first that
// has a value for a quarter wins. Multiple candidates close gaps where a company
// reports under an alternate line item (e.g. BasicEPS instead of DilutedEPS).
const YH_TYPES = {
    revenue: ['TotalRevenue', 'OperatingRevenue'],
    grossProfit: ['GrossProfit'],
    operatingIncome: ['OperatingIncome', 'TotalOperatingIncomeAsReported', 'EBIT'],
    pretaxIncome: ['PretaxIncome'],
    netIncome: ['NetIncome', 'NetIncomeCommonStockholders', 'NetIncomeContinuousOperations'],
    totalEquity: ['StockholdersEquity', 'TotalEquityGrossMinorityInterest'],
    totalLiabilities: ['TotalLiabilitiesNetMinorityInterest'],
    currentAssets: ['CurrentAssets'],
    currentLiabilities: ['CurrentLiabilities'],
    // TotalDebt only — 'NetDebt' (debt − cash) is NOT total debt and must never stand in for it.
    // Yahoo's TotalDebt includes lease obligations; the split lines below separate them.
    totalDebt: ['TotalDebt'],
    longTermDebt: ['LongTermDebt'],                 // excl. capital/finance leases
    currentDebt: ['CurrentDebt'],                   // excl. the current lease portion
    leases: ['CapitalLeaseObligations'],
    leasesLT: ['LongTermCapitalLeaseObligation'],
    leasesCur: ['CurrentCapitalLeaseObligation'],
    // cash = cash & equivalents only. The combined line (cash + short-term marketable
    // securities) is kept as its own field so net debt can use it.
    cash: ['CashAndCashEquivalents'],
    cashAndShortTermInvestments: ['CashCashEquivalentsAndShortTermInvestments'],
    shortTermInvestments: ['OtherShortTermInvestments'],
    longTermInvestments: ['InvestmentsAndAdvances'],
    operatingCashFlow: ['OperatingCashFlow', 'CashFlowFromContinuingOperatingActivities'],
    capex: ['CapitalExpenditure'],
    eps: ['DilutedEPS', 'BasicEPS'],
    sharesOut: ['DilutedAverageShares', 'BasicAverageShares', 'ShareIssued', 'OrdinarySharesNumber'],
    ebitda: ['EBITDA', 'NormalizedEBITDA'],
    dna: ['ReconciledDepreciation', 'DepreciationAmortizationDepletion', 'DepreciationAndAmortizationInIncomeStatement'],
    costOfRevenue: ['CostOfRevenue', 'ReconciledCostOfRevenue'],
    rd: ['ResearchAndDevelopment'],
};
const YH_ALL_TYPES = [...new Set(Object.values(YH_TYPES).flat())];

function yhSeriesUrl(symbol, prefix, typeList) {
    const types = (typeList || YH_ALL_TYPES).map(t => prefix + t).join(',');
    const p1 = Math.floor(Date.now() / 1000) - 3 * 365 * 24 * 3600 - 200 * 24 * 3600;
    const p2 = Math.floor(Date.now() / 1000) + 7 * 24 * 3600;
    return `https://query2.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries/${encodeURIComponent(symbol)}` +
        `?symbol=${encodeURIComponent(symbol)}&type=${types}&period1=${p1}&period2=${p2}&merge=false`;
}

// Yahoo blocks fundamentals-timeseries from datacenter IPs (Vercel) UNLESS the request carries a
// valid session cookie + crumb — the same handshake a browser performs. Acquire it once (consent
// cookie from fc.yahoo.com → crumb from /v1/test/getcrumb) and cache for 30 min. Without this the
// endpoint returns empty from the server even though it works from a residential IP.
let _yhSession = null; // { cookie, crumb, ts }
// needCrumb=true (quoteSummary path) forces a re-acquire when the cached session has no crumb —
// timeseries works without a crumb so the cache may hold crumb:null, which would silently break
// quoteSummary (it REQUIRES a valid crumb). A null-crumb session is cached only briefly so it self-heals.
async function _getYhSession(needCrumb) {
    if (_yhSession && Date.now() - _yhSession.ts < 30 * 60 * 1000 && !(needCrumb && !_yhSession.crumb)) return _yhSession;
    try {
        // Use a PLAIN browser UA (no Accept: application/json) for the consent + crumb handshake —
        // Yahoo's fc.yahoo.com / getcrumb endpoints return an invalid crumb when Accept is JSON.
        const HS = { 'User-Agent': UA['User-Agent'] };
        const r1 = await fetch('https://fc.yahoo.com', { headers: HS });
        const sc = r1.headers.get('set-cookie');
        const cookie = sc ? sc.split(';')[0] : '';
        if (!cookie) return null;
        // The crumb endpoint is occasionally flaky — retry once before giving up.
        let crumb = '';
        for (let i = 0; i < 2 && !(crumb && crumb.length <= 40 && !/[<{]/.test(crumb)); i++) {
            const r2 = await fetch('https://query2.finance.yahoo.com/v1/test/getcrumb', { headers: { ...HS, Cookie: cookie } });
            crumb = (await r2.text()).trim();
        }
        if (!crumb || crumb.length > 40 || /[<{]/.test(crumb)) {
            // No usable crumb → cache briefly (1 min TTL) so the next call retries instead of being
            // stuck for 30 min; timeseries can still proceed cookie-only.
            _yhSession = { cookie, crumb: null, ts: Date.now() - 29 * 60 * 1000 };
            return _yhSession;
        }
        _yhSession = { cookie, crumb, ts: Date.now() };
        return _yhSession;
    } catch (e) { return null; }
}

// One request with ALL types (verified: Yahoo handles the full ~36-type list fine — a single call
// is also the GENTLEST on rate limits). Authenticated with the session cookie+crumb; retries once
// with a short backoff and rotates the host (query1 ↔ query2), which throttle independently.
async function _fetchYhTimeseries(symbol, prefix) {
    const session = await _getYhSession();
    const headers = (session && session.cookie) ? { ...UA, Cookie: session.cookie } : UA;
    const hosts = ['query2', 'query1'];
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            let url = yhSeriesUrl(symbol, prefix).replace('query2', hosts[attempt % hosts.length]);
            if (session && session.crumb) url += '&crumb=' + encodeURIComponent(session.crumb);
            const r = await fetch(url, { headers });
            const j = await r.json();
            const res = j?.timeseries?.result || [];
            if (res.length) return res;
        } catch (e) { /* fall through to retry */ }
        if (attempt === 0) await new Promise(rs => setTimeout(rs, 450));
    }
    return [];
}

function indexYhResults(result, prefix) {
    const byType = {};
    (result || []).forEach(block => {
        const t = block?.meta?.type?.[0];
        if (!t) return;
        const key = t.replace(prefix, '');
        const rows = block[t];
        if (!Array.isArray(rows)) return;
        byType[key] = byType[key] || {};
        rows.forEach(r => {
            if (r && r.asOfDate && r.reportedValue && r.reportedValue.raw !== undefined) byType[key][r.asOfDate] = Number(r.reportedValue.raw);
        });
    });
    return byType;
}

async function fetchYahooReport(symbol) {
    let prefix = 'quarterly';
    let byType = indexYhResults(await _fetchYhTimeseries(symbol, prefix), prefix);
    let dates = new Set();
    Object.values(byType).forEach(m => Object.keys(m).forEach(d => dates.add(d)));
    if (dates.size === 0) {
        prefix = 'annual';
        byType = indexYhResults(await _fetchYhTimeseries(symbol, prefix), prefix);
        dates = new Set();
        Object.values(byType).forEach(m => Object.keys(m).forEach(d => dates.add(d)));
    }
    if (dates.size === 0) { const e = new Error('no yahoo fundamentals'); e.kind = 'nodata'; throw e; }

    const sortedDates = [...dates].sort((a, b) => b.localeCompare(a)).slice(0, REPORT_MAX_QUARTERS);
    const at = (field, date) => {
        for (const type of YH_TYPES[field]) {
            const m = byType[type];
            if (m && m[date] !== undefined && m[date] !== null) return m[date];
        }
        return null;
    };
    let quarters = sortedDates.map(date => {
        const totalDebt = at('totalDebt', date);
        const leasesSplit = (at('leasesLT', date) != null || at('leasesCur', date) != null) ? (at('leasesLT', date) || 0) + (at('leasesCur', date) || 0) : null;
        const leases = at('leases', date) != null ? at('leases', date) : leasesSplit;
        const totalLiabilities = at('totalLiabilities', date);
        const cash = at('cash', date), sti = at('shortTermInvestments', date);
        let cashSti = at('cashAndShortTermInvestments', date);
        if (cashSti == null && cash != null && sti != null) cashSti = cash + sti;
        return {
            // Yahoo's timeseries carries no fiscal calendar: fiscalYear stays null for quarters (the
            // calendar year of the end date would mislabel off-calendar filers like NVDA).
            date, period: prefix === 'annual' ? 'FY' : null, fiscalYear: prefix === 'annual' ? date.slice(0, 4) : null,
            revenue: at('revenue', date), grossProfit: at('grossProfit', date),
            operatingIncome: at('operatingIncome', date), pretaxIncome: at('pretaxIncome', date), netIncome: at('netIncome', date),
            eps: at('eps', date), totalEquity: at('totalEquity', date),
            totalLiabilities, currentAssets: at('currentAssets', date),
            currentLiabilities: at('currentLiabilities', date),
            totalDebt,
            financialDebt: splitDebt({ longTermDebt: at('longTermDebt', date), currentDebt: at('currentDebt', date), totalDebt, leases, hasBalanceSheet: totalLiabilities != null }),
            leaseLiabilities: leases,
            cash, shortTermInvestments: sti, cashAndShortTermInvestments: cashSti,
            longTermInvestments: at('longTermInvestments', date),
            operatingCashFlow: at('operatingCashFlow', date),
            capex: at('capex', date), sharesOut: at('sharesOut', date),
            ebitda: at('ebitda', date), dna: at('dna', date), costOfRevenue: at('costOfRevenue', date),
            rd: at('rd', date),
        };
    });
    // Drop phantom quarters that carry only a stray balance-sheet date with no P&L /
    // cash-flow data — they'd otherwise show as empty columns and empty chart bars.
    quarters = _tagSource(quarters.filter(q => q.revenue != null || q.netIncome != null || q.operatingCashFlow != null), 'yahoo');

    let price = null, priceAsOf = null, currency = 'ILS', companyName = symbol.replace(/\.TA$/, '');
    try {
        const cr = await fetch(`https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=5d&interval=1d`, { headers: UA });
        const cj = await cr.json();
        const meta = cj?.chart?.result?.[0]?.meta;
        if (meta) {
            price = num(meta.regularMarketPrice);
            // regularMarketTime = epoch seconds of the last trade → the "as of" of this price.
            if (price != null) priceAsOf = num(meta.regularMarketTime) ? new Date(meta.regularMarketTime * 1000).toISOString() : new Date().toISOString();
            currency = meta.currency || currency;
            // TASE/.TA quotes come from Yahoo in AGOROT (1/100 ₪) with currency code 'ILA',
            // while the fundamentals (revenue, equity, net income, EPS) are in full SHEKELS.
            // Left unconverted, marketCap = agorot_price × shares is 100× too big → P/E, P/B and
            // EV/EBITDA all come out 100× inflated for every Israeli stock. Normalize to shekels.
            if (currency === 'ILA' && price != null) { price = price / 100; currency = 'ILS'; }
            if (meta.shortName || meta.longName) companyName = meta.longName || meta.shortName;
        }
    } catch (e) { /* price optional */ }
    const latestShares = quarters.find(q => q.sharesOut)?.sharesOut || null;
    const marketCap = (price != null && latestShares) ? price * latestShares : null;

    return {
        source: 'yahoo', companyName, sector: null, industry: null, currency,
        price, priceAsOf, marketCap, beta: null, asOf: (quarters[0] && quarters[0].date) || sortedDates[0] || null, quarters,
    };
}

// Yahoo quoteSummary → snapshot valuation multiples + the NEXT earnings (report) date for one
// symbol, in a SINGLE authenticated call (same cookie+crumb session as the timeseries). Used both
// to stamp a report with its next-earnings date and to build the sector peer-multiples comparison.
// Returns null on failure (best-effort everywhere it's called).
async function fetchYahooStats(symbol) {
    const sym = String(symbol || '').trim().toUpperCase();
    if (!sym) return null;
    try {
        const session = await _getYhSession(true); // quoteSummary requires a valid crumb
        if (!session || !session.crumb) return null;
        const headers = { ...UA, Cookie: session.cookie };
        const mods = 'summaryDetail,defaultKeyStatistics,financialData,price,calendarEvents,assetProfile';
        let url = `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(sym)}?modules=${mods}`;
        if (session && session.crumb) url += '&crumb=' + encodeURIComponent(session.crumb);
        const r = await fetch(url, { headers });
        if (!r.ok) return null;
        const j = await r.json();
        const res = (((j.quoteSummary || {}).result || [])[0]) || {};
        const sd = res.summaryDetail || {}, ks = res.defaultKeyStatistics || {}, fd = res.financialData || {}, pr = res.price || {}, ce = res.calendarEvents || {}, ap = res.assetProfile || {};
        const raw = (o) => (o && typeof o.raw === 'number' && isFinite(o.raw)) ? o.raw : null;
        const earn = ce.earnings || {};
        // Yahoo keeps the LAST report date in earningsDate when the next one isn't
        // scheduled yet (common for small caps) — a past date must never surface as
        // "מועד הדוח הבא", so keep only future dates.
        const todayStr = new Date().toISOString().slice(0, 10);
        const ed = (earn.earningsDate || []).map(d => d && d.fmt).filter(d => d && d >= todayStr).sort();
        let mcap = raw(pr.marketCap) != null ? raw(pr.marketCap) : raw(sd.marketCap);
        return {
            symbol: sym,
            name: pr.shortName || pr.longName || sym.replace(/\.TA$/, ''),
            pe: raw(sd.trailingPE),
            pb: raw(ks.priceToBook),
            ps: raw(sd.priceToSalesTrailing12Months),
            evToEbitda: raw(ks.enterpriseToEbitda),
            roe: raw(fd.returnOnEquity),
            marketCap: mcap,
            nextEarningsDate: ed[0] || null,
            earningsIsEstimate: !!earn.isEarningsDateEstimate,
            website: (typeof ap.website === 'string' && ap.website) ? ap.website : null,
        };
    } catch (e) { return null; }
}

// Yahoo quoteSummary → LIVE earnings status for one symbol: the most-recently REPORTED quarter
// (actual vs consensus EPS → beat/miss) plus the upcoming report's consensus estimate. This is the
// real-time signal that lets the platform mark "התקבל הדוח" the moment a company reports (Yahoo
// posts the actual within minutes of the release) and fire earnings alerts — independent of the
// slower 24/7 reports agent. The `reportedDate` of the newest earningsChart.quarterly entry is the
// key: when it reaches (or passes) a scheduled report date, that report is out. Best-effort → null.
async function fetchYahooEarnings(symbol) {
    const sym = String(symbol || '').trim().toUpperCase();
    if (!sym) return null;
    try {
        const session = await _getYhSession(true); // quoteSummary requires a valid crumb
        if (!session || !session.crumb) return null;
        const headers = { ...UA, Cookie: session.cookie };
        const mods = 'earnings,calendarEvents';
        const url = `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(sym)}?modules=${mods}&crumb=${encodeURIComponent(session.crumb)}`;
        const r = await fetch(url, { headers });
        if (!r.ok) return null;
        const j = await r.json();
        const res = (((j.quoteSummary || {}).result || [])[0]) || {};
        const ce = (res.calendarEvents || {}).earnings || {};
        const ec = (res.earnings || {}).earningsChart || {};
        const raw = (o) => (o && typeof o.raw === 'number' && isFinite(o.raw)) ? o.raw : null;
        const q = ec.quarterly || [];
        const last = q.length ? q[q.length - 1] : null;
        const reportedDate = last && last.reportedDate ? last.reportedDate.fmt : null;
        const epsActual = last ? raw(last.actual) : null;
        const epsEstimate = last ? raw(last.estimate) : null;
        let surprisePct = (last && last.surprisePct != null && last.surprisePct !== '') ? parseFloat(last.surprisePct) : null;
        if ((surprisePct == null || !isFinite(surprisePct)) && epsActual != null && epsEstimate) surprisePct = (epsActual - epsEstimate) / Math.abs(epsEstimate) * 100;
        const edAll = (ce.earningsDate || []).map(d => d && d.fmt).filter(Boolean).sort();
        return {
            symbol: sym,
            reportedDate,                       // fmt date of the latest REPORTED quarter
            epsActual, epsEstimate,
            surprisePct: (surprisePct != null && isFinite(surprisePct)) ? +surprisePct.toFixed(2) : null,
            scheduled: edAll.length ? edAll[edAll.length - 1] : null, // Yahoo's nearest known report date
            isEstimate: !!ce.isEarningsDateEstimate,
            nextEstimate: raw(ce.earningsAverage), // consensus EPS for the upcoming report
            fiscalQuarter: last ? (last.fiscalQuarter || null) : null,
        };
    } catch (e) { return null; }
}

// market: 'il' → Yahoo. US → FMP first (richer profile: sector/beta/P-E), then fall
// back to Yahoo (free + unlimited) on quota/invalid-key/no-data, so US reports keep
// working even when the FMP free-tier daily cap (~250 calls) is exhausted.
// Throws Error with .kind ('limit'|'nodata') only if BOTH sources fail.
// Best-effort recent insider transactions (US/FMP only). Returns a compact, recent
// list focused on what matters for the report summary — mainly BUYS (P) by officers
// and directors. Never throws; the report renders fine without it.
async function fetchFmpInsiders(symbol) {
    try {
        const url = `https://financialmodelingprep.com/stable/insider-trading/search?symbol=${encodeURIComponent(symbol)}&page=0&limit=60&apikey=${FMP_KEY}`;
        const r = await fetch(url, { headers: UA });
        const arr = await r.json();
        if (!Array.isArray(arr) || !arr.length) return null;
        const rows = arr.map(t => {
            const isBuy = /P-Purchase|^P$|Purchase/i.test(t.transactionType || t.acquisitionOrDisposition || '');
            const shares = num(t.securitiesTransacted);
            const price = num(t.price);
            return {
                date: t.transactionDate || t.filingDate || null,
                name: t.reportingName || t.insiderName || null,
                role: t.typeOfOwner || null,
                type: isBuy ? 'buy' : 'sell',
                shares,
                value: (shares != null && price != null) ? Math.round(shares * price) : null,
            };
        }).filter(x => x.date && x.shares);
        if (!rows.length) return null;
        rows.sort((a, b) => String(b.date).localeCompare(String(a.date)));
        // Prioritise recent BUYS, then keep the most recent few overall.
        const buys = rows.filter(x => x.type === 'buy').slice(0, 6);
        const recent = rows.slice(0, 8);
        const seen = new Set();
        const merged = [...buys, ...recent].filter(x => { const k = x.date + x.name + x.shares; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 8);
        return merged;
    } catch (e) { return null; }
}

// Fill the gaps in `primary` from `secondary` so a single source's missing line items
// don't leave blank cells/charts. Profile fields prefer FMP (richer); per-quarter numeric
// fields are filled by matching report date. Never throws.
const _REPORT_NUM_FIELDS = ['revenue', 'grossProfit', 'costOfRevenue', 'operatingIncome', 'pretaxIncome', 'netIncome', 'eps', 'totalEquity', 'totalLiabilities', 'currentAssets', 'currentLiabilities', 'totalDebt', 'financialDebt', 'leaseLiabilities', 'cash', 'shortTermInvestments', 'cashAndShortTermInvestments', 'longTermInvestments', 'operatingCashFlow', 'capex', 'sharesOut', 'dna', 'ebitda', 'rd'];
// Per-quarter provenance: every non-null numeric field of a single-source quarter → that source.
function _tagSource(quarters, src) {
    for (const q of quarters || []) {
        q._src = {};
        for (const f of _REPORT_NUM_FIELDS) if (q[f] != null) q._src[f] = src;
    }
    return quarters;
}
// Flow fields the year-over-year view compares. A disagreement on these between two sources means
// different definitions; balance-sheet lines are left out (their variants — e.g. cash with or
// without restricted cash — have always been merged, and they aren't growth-compared in %).
const _FLOW_FIELDS = ['revenue', 'grossProfit', 'costOfRevenue', 'operatingIncome', 'pretaxIncome', 'netIncome', 'eps', 'operatingCashFlow', 'capex', 'rd'];
const _MERGE_ABS_TOL = { eps: 0.011 };   // per-share values are rounded to the cent
function _inconsistentFlowFields(aQs, bQs) {
    const bad = new Set();
    for (const a of aQs || []) {
        const b = (bQs || []).find(x => Sanity.sameQuarter(a, x));
        if (!b) continue;
        for (const f of _FLOW_FIELDS) {
            const x = a[f], y = b[f];
            if (typeof x !== 'number' || typeof y !== 'number' || !isFinite(x) || !isFinite(y)) continue;
            const tol = Math.max(0.03 * Math.max(Math.abs(x), Math.abs(y)), _MERGE_ABS_TOL[f] || 0);
            if (Math.abs(x - y) > tol) bad.add(f);
        }
    }
    return bad;
}
function mergeReports(primary, secondary) {
    if (!secondary || !Array.isArray(secondary.quarters) || !secondary.quarters.length) return primary;
    if (!primary || !Array.isArray(primary.quarters) || !primary.quarters.length) return secondary;
    const out = { ...primary };
    for (const k of ['sector', 'industry', 'beta', 'marketCap', 'companyName', 'currency']) {
        if (out[k] == null || out[k] === '') out[k] = secondary[k] != null ? secondary[k] : out[k];
    }
    // price + its timestamp travel together (never pair one source's price with another's time).
    // A price that carries a market timestamp (Yahoo's last trade) beats one that doesn't (FMP's
    // profile), so "price as of" can always be shown truthfully.
    if (secondary.price != null && (out.price == null || (!out.priceAsOf && secondary.priceAsOf))) {
        out.price = secondary.price; out.priceAsOf = secondary.priceAsOf || null;
    }
    // UNION the quarters, joined by period end within ±20 days (lib/report-sanity.js mergeQuarters —
    // 52/53-week filers end a quarter on different days at different sources, sometimes in a
    // different month). Primary values always win; secondary fills null fields and contributes the
    // quarters primary doesn't carry (Yahoo's/SEC's deeper history, or a quarter only it has filed yet).
    // A flow field whose values DISAGREE between the two sources on quarters both carry (> 3%) means
    // different definitions (e.g. a bank's "total revenue"): it is not filled from the secondary, so
    // a year-over-year comparison never pits one definition against another.
    const skip = _inconsistentFlowFields(primary.quarters, secondary.quarters);
    const quarters = Sanity.mergeQuarters(primary.quarters, secondary.quarters, { fields: _REPORT_NUM_FIELDS, max: REPORT_MAX_QUARTERS, skip });
    out.quarters = quarters;
    if (skip.size) out.mergeSkipped = [...new Set([...(primary.mergeSkipped || []), ...[...skip].map(f => `${secondary.source}:${f}`)])];
    if (secondary.secConcepts && !out.secConcepts) out.secConcepts = secondary.secConcepts;
    // asOf = the newest period end across BOTH sources (the freshly-filed quarter, wherever it is).
    out.asOf = (quarters[0] && quarters[0].date) || primary.asOf || secondary.asOf || null;
    // reportedDate must describe the asOf quarter. It used to stay primary's (FMP's) date even when
    // the newest quarter came from the other source — a release date for one quarter shown next to
    // another quarter's numbers. Take the newest quarter's own filing date, else a source whose
    // asOf is that same quarter.
    out.reportedDate = (quarters[0] && quarters[0].filingDate)
        || (primary.asOf && Sanity.sameQuarter(primary.asOf, out.asOf) ? primary.reportedDate : null)
        || (secondary.asOf && Sanity.sameQuarter(secondary.asOf, out.asOf) ? secondary.reportedDate : null)
        || null;
    out.source = primary.source + '+' + secondary.source;
    return out;
}

// ────────────────────────── US (SEC XBRL) ──────────────────────────
// The filings themselves, from SEC's free companyfacts API. Used on the DETAIL path as a third
// source next to FMP + Yahoo because both can trail a filed quarter for a long time: the free
// FMP key is "Premium"-locked for many symbols (ANET, TER, …) and Yahoo's timeseries can lag a
// 10-Q by months (TER's Q3-2026 10-Q was filed 2026-10-30; Yahoo still served Q2 in December).
// SEC carries every quarter the day it is filed. Lowest merge priority: FMP/Yahoo values win
// where they exist; SEC fills fields and contributes quarters the others don't have yet.
const SEC_CONCEPTS = {
    // duration (flow) concepts — quarterly values derived below
    // RevenuesNetOfInterestExpense = a bank's "total net revenue" (JPM files no `Revenues`).
    revenue: ['Revenues', 'RevenueFromContractWithCustomerExcludingAssessedTax', 'RevenueFromContractWithCustomerIncludingAssessedTax', 'SalesRevenueNet', 'RevenuesNetOfInterestExpense'],
    costOfRevenue: ['CostOfRevenue', 'CostOfGoodsAndServicesSold', 'CostOfGoodsSold'],
    grossProfit: ['GrossProfit'],
    operatingIncome: ['OperatingIncomeLoss'],
    pretaxIncome: ['IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest', 'IncomeLossFromContinuingOperationsBeforeIncomeTaxesMinorityInterestAndIncomeLossFromEquityMethodInvestments'],
    netIncome: ['NetIncomeLoss', 'ProfitLoss'],
    rd: ['ResearchAndDevelopmentExpense', 'ResearchAndDevelopmentExpenseExcludingAcquiredInProcessCost'],
    dna: ['DepreciationDepletionAndAmortization', 'DepreciationAmortizationAndAccretionNet', 'DepreciationAndAmortization'],
    operatingCashFlow: ['NetCashProvidedByUsedInOperatingActivities', 'NetCashProvidedByUsedInOperatingActivitiesContinuingOperations'],
    capex: ['PaymentsToAcquirePropertyPlantAndEquipment', 'PaymentsToAcquireProductiveAssets'],
    // per-share / share-count: only true 3-month facts (not additive, so never derived from YTD)
    eps: ['EarningsPerShareDiluted', 'EarningsPerShareBasic'],
    sharesOut: ['WeightedAverageNumberOfDilutedSharesOutstanding', 'WeightedAverageNumberOfSharesOutstandingBasic'],
};
const SEC_FLOW_ADDITIVE = new Set(['revenue', 'costOfRevenue', 'grossProfit', 'operatingIncome', 'pretaxIncome', 'netIncome', 'rd', 'dna', 'operatingCashFlow', 'capex']);
const SEC_INSTANT = {
    totalEquity: ['StockholdersEquity', 'StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest'],
    totalLiabilities: ['Liabilities'],
    liabAndEquity: ['LiabilitiesAndStockholdersEquity'],
    currentAssets: ['AssetsCurrent'],
    currentLiabilities: ['LiabilitiesCurrent'],
    cash: ['CashAndCashEquivalentsAtCarryingValue', 'CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents', 'Cash'],
    cashAndShortTermInvestments: ['CashCashEquivalentsAndShortTermInvestments'],
    shortTermInvestments: ['ShortTermInvestments', 'MarketableSecuritiesCurrent', 'AvailableForSaleSecuritiesDebtSecuritiesCurrent', 'HeldToMaturitySecuritiesCurrent', 'OtherShortTermInvestments', 'AvailableForSaleSecuritiesDebtMaturitiesWithinOneYearFairValue'],
    longTermInvestments: ['LongTermInvestments', 'MarketableSecuritiesNoncurrent', 'AvailableForSaleSecuritiesDebtSecuritiesNoncurrent'],
    // financial debt (bank loans, notes, commercial paper) — leases deliberately excluded
    debtCurrent: ['DebtCurrent'],
    ltDebtCurrent: ['LongTermDebtCurrent'],
    shortTermBorrowings: ['ShortTermBorrowings'],
    commercialPaper: ['CommercialPaper'],
    ltDebtNoncurrent: ['LongTermDebtNoncurrent'],
    ltDebt: ['LongTermDebt'],
    // leases
    opLease: ['OperatingLeaseLiability'],
    opLeaseCur: ['OperatingLeaseLiabilityCurrent'],
    opLeaseNon: ['OperatingLeaseLiabilityNoncurrent'],
    finLease: ['FinanceLeaseLiability'],
    finLeaseCur: ['FinanceLeaseLiabilityCurrent'],
    finLeaseNon: ['FinanceLeaseLiabilityNoncurrent'],
};
const SEC_DEBT_KEYS = ['debtCurrent', 'ltDebtCurrent', 'shortTermBorrowings', 'commercialPaper', 'ltDebtNoncurrent', 'ltDebt'];

// Facts of one concept from 10-Q/10-K filings, deduped per (start,end): the value of the LATEST
// filing (restatements win), plus the fiscal year/period of the FIRST filing that carried it —
// the filing for that period itself (later filings repeat it as a comparative under their own
// fy/fp, so only the first one names the fact's fiscal quarter).
function _secFacts(gaap, concept, unit) {
    const c = gaap && gaap[concept];
    const arr = c && c.units && c.units[unit];
    if (!Array.isArray(arr)) return [];
    const by = {};
    for (const o of arr) {
        if (o == null || o.val == null || !o.end || !/^10-[KQ]/.test(o.form || '')) continue;
        const k = (o.start || '') + '|' + o.end;
        const cur = by[k];
        if (!cur) { by[k] = { start: o.start, end: o.end, val: o.val, filed: o.filed, form: o.form, accn: o.accn, firstFiled: o.filed, firstFy: o.fy, firstFp: o.fp }; continue; }
        if (String(o.filed) > String(cur.filed)) { cur.val = o.val; cur.filed = o.filed; cur.form = o.form; cur.accn = o.accn; }
        if (String(o.filed) < String(cur.firstFiled)) { cur.firstFiled = o.filed; cur.firstFy = o.fy; cur.firstFp = o.fp; }
    }
    return Object.values(by);
}
// Quarter length in days for a direct 3-month fact (13-week = 91, 14-week = 98).
const SEC_Q_MIN = 80, SEC_Q_MAX = 100;
// Fiscal year/period of a fact, trusted only when its first filing came within 120 days of the
// period end (i.e. it was that period's own 10-Q/10-K, not a comparative in a first-time filer's report).
function _secFiscal(o) {
    return (o && o.firstFiled && Sanity.daysBetween(o.end, o.firstFiled) <= 120 && o.firstFy) ? { fy: String(o.firstFy), fp: o.firstFp || null } : {};
}
// Quarterly values (end → { val, filed, src, fy, fp }) for one flow concept:
//   1. direct ~3-month facts (80–100 days)                                   src 'sec'
//   2. additive concepts: year-to-date minus the previous YTD with the same start — cash-flow
//      statements are filed YTD only (Q2 = 6M − Q1, Q3 = 9M − 6M)           src 'sec:ytd'
//   3. Q4, which is almost never filed as a quarter: FY − (Q1 + Q2 + Q3) of the same fiscal
//      year                                                                  src 'sec:fy-q123'
//      (fallback FY − 9-month YTD when one of Q1–Q3 is missing)             src 'sec:fy-ytd')
//      EPS isn't strictly additive (share counts move), but FY − Q1..Q3 is the standard Q4
//      approximation and is marked derived the same way; share counts are never derived.
function _secQuarterly(facts, additive, deriveQ4) {
    const out = {};
    const dur = (o) => Sanity.daysBetween(o.start, o.end);
    for (const o of facts) {
        if (!o.start) continue;
        const d = dur(o);
        if (d >= SEC_Q_MIN && d <= SEC_Q_MAX && !out[o.end]) out[o.end] = { val: o.val, filed: o.filed, src: 'sec', ..._secFiscal(o) };
    }
    const gapOk = (a, b) => { const g = Sanity.daysBetween(a, b); return g >= SEC_Q_MIN && g <= SEC_Q_MAX; };
    if (additive) {
        const ytd = facts.filter(f => f.start && dur(f) > SEC_Q_MAX && dur(f) < 300).sort((a, b) => dur(a) - dur(b));
        for (const f of ytd) {
            if (out[f.end]) continue;
            const g = facts.find(x => x.start === f.start && x.end !== f.end && gapOk(x.end, f.end));
            if (g) out[f.end] = { val: f.val - g.val, filed: f.filed, src: 'sec:ytd', ..._secFiscal(f) };
        }
    }
    if (deriveQ4) {
        for (const fy of facts.filter(f => f.start && dur(f) >= 350 && dur(f) <= 380)) {
            if (out[fy.end]) continue;
            // Q1, Q2, Q3 of this fiscal year end ~91 / ~182 / ~273 days after it starts (±20).
            const qs = [1, 2, 3].map(k => {
                let best = null, bestErr = 21;
                for (const [end, v] of Object.entries(out)) {
                    const err = Math.abs(Sanity.daysBetween(fy.start, end) - 91 * k);
                    if (err < bestErr) { best = v; bestErr = err; }
                }
                return best;
            });
            const fis = _secFiscal(fy);
            const q4Fiscal = fis.fy ? { fy: fis.fy, fp: fis.fp === 'FY' ? 'Q4' : null } : {};
            if (qs.every(Boolean)) {
                out[fy.end] = { val: fy.val - qs.reduce((s, v) => s + v.val, 0), filed: fy.filed, src: 'sec:fy-q123', parts: { fy: fy.val, q123: qs.map(v => v.val) }, ...q4Fiscal };
            } else if (additive) {
                const nine = facts.find(x => x.start === fy.start && x.end !== fy.end && gapOk(x.end, fy.end));
                if (nine) out[fy.end] = { val: fy.val - nine.val, filed: fy.filed, src: 'sec:fy-ytd', ...q4Fiscal };
            }
        }
    }
    return out;
}

// A derived Q4 EPS (FY − Q1..Q3) is kept only when it agrees (±10%, min 2¢) with Q4 net income over
// the share count implied by the quarter before it (its net income / EPS). A stock split between the
// 10-K and the 10-Qs leaves annual and quarterly EPS on different share bases — ANET's Q4-2023 came
// out at −3.00 and NVDA's Q4 FY24 at −0.25 before this check. Kept values are rounded to the cent.
// Mutates flow.eps (drops the entry when it fails). → true when a derived value was kept.
function _secCheckQ4Eps(flow, end) {
    const epsF = flow.eps && flow.eps[end];
    if (!epsF || !/^sec:fy-/.test(epsF.src)) return false;
    const niF = flow.netIncome && flow.netIncome[end];
    const prevEnd = Object.keys(flow.eps).find(e => { const d = Sanity.daysBetween(e, end); return d >= 71 && d <= 111 && !/^sec:fy-/.test(flow.eps[e].src); });
    const pe = prevEnd ? flow.eps[prevEnd] : null, pn = prevEnd && flow.netIncome ? flow.netIncome[prevEnd] : null;
    const shares = (pe && pn && pe.val) ? pn.val / pe.val : null;
    const implied = (shares > 0 && niF && niF.val != null) ? niF.val / shares : null;
    if (implied == null || Math.abs(epsF.val - implied) > Math.max(0.1 * Math.abs(implied), 0.02)) { delete flow.eps[end]; return false; }
    epsF.val = Math.round(epsF.val * 100) / 100;
    return true;
}

// SEC asks automated clients to stay under 10 requests/second and to declare who they are. Every
// SEC request from this process goes through one queue spaced ≥ 125 ms apart (≤ 8/s) with SEC_UA.
let _secLastAt = 0, _secQueue = Promise.resolve();
function _secFetch(url, opts) {
    const slot = _secQueue.then(async () => {
        const wait = _secLastAt + 125 - Date.now();
        if (wait > 0) await new Promise(r => setTimeout(r, wait));
        _secLastAt = Date.now();
    });
    _secQueue = slot.catch(() => { });
    const o = opts || {};
    return slot.then(() => fetch(url, { ...o, headers: { 'User-Agent': SEC_UA, Accept: 'application/json', ...(o.headers || {}) } }));
}
// Instant values (end → {val, filed}) for the first concept in `list` that has one at that end.
function _secInstants(gaap, list) {
    const out = {};
    for (const concept of list) {
        for (const o of _secFacts(gaap, concept, 'USD')) {
            if (o.start) continue;
            if (!out[o.end]) out[o.end] = { val: o.val, filed: o.filed, concept };
        }
    }
    return out;
}
// How many quarters a report keeps: 4 shown quarters each need their year-ago quarter (8), and the
// year-over-year charts show up to 8 quarters against theirs (12).
const REPORT_MAX_QUARTERS = 12;

async function fetchSecReport(symbol) {
    const sym = String(symbol || '').trim().toUpperCase();
    if (!sym || /\.TA$/.test(sym)) return null;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 9000);
    try {
        const cik = await _secCik(sym);
        if (!cik) return null;
        const r = await _secFetch(`https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`, { signal: ac.signal });
        if (!r.ok) return null;
        const j = await r.json();
        const gaap = (j.facts && j.facts['us-gaap']) || {};
        // ~3.5 years back → up to 14 quarter ends, of which the newest 12 are kept.
        const cutoff = new Date(Date.now() - 3.5 * 365 * 864e5).toISOString().slice(0, 10);
        // Flow concepts → per-field quarterly maps. The concept covering the most recent quarters
        // leads (a company can tag both `Revenues` and `RevenueFromContract…` with different scopes;
        // picking per quarter would mix definitions inside one series); the list order breaks ties
        // and the other concepts only fill quarters the leader lacks.
        const flow = {};
        for (const [field, concepts] of Object.entries(SEC_CONCEPTS)) {
            const unit = field === 'eps' ? 'USD/shares' : (field === 'sharesOut' ? 'shares' : 'USD');
            const maps = concepts.map((concept, rank) => {
                const q = _secQuarterly(_secFacts(gaap, concept, unit), SEC_FLOW_ADDITIVE.has(field), field !== 'sharesOut');
                return { concept, rank, q, recent: Object.keys(q).filter(e => e >= cutoff).length };
            }).sort((a, b) => (b.recent - a.recent) || (a.rank - b.rank));
            flow[field] = {};
            for (const m of maps) for (const [end, v] of Object.entries(m.q)) if (!flow[field][end]) flow[field][end] = { ...v, concept: m.concept };
        }
        const inst = {};
        for (const [field, concepts] of Object.entries(SEC_INSTANT)) inst[field] = _secInstants(gaap, concepts);

        // Quarter ends = periods with revenue or net income, newest 12.
        const ends = [...new Set([...Object.keys(flow.revenue), ...Object.keys(flow.netIncome)])]
            .filter(e => e >= cutoff).sort((a, b) => b.localeCompare(a)).slice(0, REPORT_MAX_QUARTERS);
        if (!ends.length) return null;

        const V = (map, end) => (map && map[end]) ? map[end].val : null;
        const sumIf = (...vals) => vals.some(v => v != null) ? vals.reduce((s, v) => s + (v || 0), 0) : null;
        // Any financial-debt concept reported in the 2 years before `end` (to tell "debt-free"
        // from "not tagged this quarter").
        const debtTaggedRecently = (end) => SEC_DEBT_KEYS.some(k => Object.keys(inst[k]).some(e => e <= end && Sanity.daysBetween(e, end) <= 730));
        const quarters = ends.map(end => {
            const g = (f) => V(inst[f], end);
            let totalLiabilities = g('totalLiabilities');
            if (totalLiabilities == null && g('liabAndEquity') != null && g('totalEquity') != null) totalLiabilities = g('liabAndEquity') - g('totalEquity');
            const current = g('debtCurrent') != null ? g('debtCurrent') : sumIf(g('ltDebtCurrent'), g('shortTermBorrowings'), g('commercialPaper'));
            const noncurrent = g('ltDebtNoncurrent') != null ? g('ltDebtNoncurrent') : (g('ltDebt') != null ? g('ltDebt') - (g('ltDebtCurrent') || 0) : null);
            let financialDebt = sumIf(current, noncurrent);
            if (financialDebt == null && totalLiabilities != null && !debtTaggedRecently(end)) financialDebt = 0;  // debt-free filer
            const opLease = g('opLease') != null ? g('opLease') : sumIf(g('opLeaseCur'), g('opLeaseNon'));
            const finLease = g('finLease') != null ? g('finLease') : sumIf(g('finLeaseCur'), g('finLeaseNon'));
            const leaseLiabilities = sumIf(opLease, finLease);
            const cash = g('cash'), sti = g('shortTermInvestments');
            const cashSti = g('cashAndShortTermInvestments') != null ? g('cashAndShortTermInvestments') : (cash != null ? cash + (sti || 0) : null);
            const capex = V(flow.capex, end);
            const filed = [flow.revenue[end], flow.netIncome[end]].filter(Boolean).map(x => x.filed).sort()[0] || null;
            // Fiscal label from the filing that first reported this quarter (NVDA's 2026-10-25 = Q3 FY2027).
            const fis = [flow.revenue[end], flow.netIncome[end]].find(x => x && x.fy && /^Q[1-4]$/.test(x.fp || '')) || {};
            // A derived Q4 EPS (FY − Q1..Q3) is kept only when it agrees with Q4 net income over the
            // share count implied by the quarter before it (net income / EPS): a stock split between
            // the 10-K and the 10-Qs leaves annual and quarterly EPS on different share bases
            // (ANET's Q4-2023 came out at −3.00, NVDA's Q4 FY24 at −0.25).
            _secCheckQ4Eps(flow, end);
            const q = {
                date: end, filingDate: filed, period: fis.fp || null, fiscalYear: fis.fy || null,
                revenue: V(flow.revenue, end), costOfRevenue: V(flow.costOfRevenue, end), grossProfit: V(flow.grossProfit, end),
                operatingIncome: V(flow.operatingIncome, end), pretaxIncome: V(flow.pretaxIncome, end), netIncome: V(flow.netIncome, end),
                eps: V(flow.eps, end), sharesOut: V(flow.sharesOut, end), rd: V(flow.rd, end), dna: V(flow.dna, end),
                operatingCashFlow: V(flow.operatingCashFlow, end),
                capex: capex != null ? -Math.abs(capex) : null,       // outflow convention (as FMP/Yahoo)
                totalEquity: g('totalEquity'), totalLiabilities,
                currentAssets: g('currentAssets'), currentLiabilities: g('currentLiabilities'),
                financialDebt, leaseLiabilities,
                totalDebt: financialDebt != null ? financialDebt + (leaseLiabilities || 0) : null,
                cash, shortTermInvestments: sti, cashAndShortTermInvestments: cashSti, longTermInvestments: g('longTermInvestments'),
            };
            // Provenance per field: 'sec' (filed as a quarter / balance at quarter end), 'sec:ytd'
            // (YTD difference), 'sec:fy-q123' / 'sec:fy-ytd' (Q4 derived from the annual figure).
            q._src = {};
            for (const f of _REPORT_NUM_FIELDS) {
                if (q[f] == null) continue;
                q._src[f] = (flow[f] && flow[f][end] && flow[f][end].src) || 'sec';
            }
            const q4 = Object.keys(q._src).filter(f => /^sec:fy-/.test(q._src[f]));
            if (q4.length) {
                q.q4Derived = true;
                // The annual figure and the three quarters it was reduced by, for audit.
                const rev = flow.revenue[end];
                if (rev && rev.parts) q.q4Parts = { revenue: rev.parts };
                const ni = flow.netIncome[end];
                if (ni && ni.parts) q.q4Parts = { ...(q.q4Parts || {}), netIncome: ni.parts };
            }
            return q;
        });
        // Which concept each flow field was read from (newest quarter), for the acceptance report.
        const concepts = {};
        for (const f of Object.keys(SEC_CONCEPTS)) { const v = flow[f] && flow[f][ends[0]]; if (v) concepts[f] = v.concept; }
        return {
            source: 'sec', companyName: j.entityName || sym, sector: null, industry: null, currency: 'USD',
            price: null, priceAsOf: null, marketCap: null, beta: null,
            asOf: quarters[0].date, reportedDate: quarters[0].filingDate || null, quarters, secConcepts: concepts,
        };
    } catch (e) { return null; }
    finally { clearTimeout(timer); }
}

async function fetchReport(symbol, market, opts) {
    const sym = String(symbol || '').trim().toUpperCase();
    const mkt = market || (sym.endsWith('.TA') ? 'il' : 'us');
    if (mkt === 'il') {
        const [data, stats] = await Promise.all([fetchYahooReport(sym), fetchYahooStats(sym).catch(() => null)]);
        const out = { symbol: sym, market: mkt, ...data };
        if (stats) { out.nextEarningsDate = stats.nextEarningsDate || null; out.earningsIsEstimate = stats.earningsIsEstimate || false; }
        return out;
    }
    const fast = !!(opts && opts.yahooFirst);
    let result = null, fmpErr = null;
    // Fast path (bulk board scoring): Yahoo only (free, no FMP quota).
    if (fast) {
        try { const d = await fetchYahooReport(sym); if (d.quarters && d.quarters.length) result = { symbol: sym, market: mkt, ...d }; } catch (e) { /* fall through */ }
    }
    // DETAIL view: fetch BOTH sources in parallel and merge, so a gap in one source
    // (a missing quarter field, R&D, sector…) is filled from the other — no blank cells.
    if (!result && !fast) {
        const [fmpR, yhR, secR] = await Promise.allSettled([fetchFmpReport(sym), fetchYahooReport(sym), fetchSecReport(sym)]);
        const ok = (s) => (s.status === 'fulfilled' && s.value && s.value.quarters && s.value.quarters.length) ? s.value : null;
        const fmp = ok(fmpR), yh = ok(yhR), sec = ok(secR);
        if (fmpR.status === 'rejected') fmpErr = fmpR.reason;
        let merged = fmp && yh ? mergeReports(fmp, yh) : (fmp || yh);
        // SEC last: fills gaps + adds a quarter FMP/Yahoo haven't picked up yet. It has no price,
        // so on its own (both others down) it can't value the company — still better than nothing.
        if (sec) merged = merged ? mergeReports(merged, sec) : sec;
        if (merged) result = { symbol: sym, market: mkt, ...merged };
    }
    if (!result) {
        try {
            const d = await fetchFmpReport(sym);
            if (d.quarters && d.quarters.length) result = { symbol: sym, market: mkt, ...d };
            else fmpErr = Object.assign(new Error('no fmp quarters'), { kind: 'nodata' });
        } catch (e) { fmpErr = e; }
    }
    if (!result) {
        // FMP unavailable → Yahoo fallback (works for US tickers too).
        try { const d = await fetchYahooReport(sym); if (d.quarters && d.quarters.length) result = { symbol: sym, market: mkt, ...d }; } catch (e2) { /* surface FMP error */ }
    }
    if (!result) throw fmpErr || Object.assign(new Error('no data'), { kind: 'nodata' });

    // Enrich beta (Finnhub) + recent insider trades (FMP) + RPO (SEC XBRL) IN PARALLEL on the
    // detail view — they're independent, so don't await them one after another.
    if (!fast) {
        const needBeta = result.beta == null || (typeof result.beta === 'number' && isNaN(result.beta));
        const [betaR, insR, statsR, rpoR] = await Promise.allSettled([
            needBeta ? fetchFinnhubBeta(sym) : Promise.resolve(null),
            (mkt === 'us' && FMP_KEY) ? fetchFmpInsiders(sym) : Promise.resolve(null),
            fetchYahooStats(sym),   // next earnings (report) date + multiples fallback
            (mkt === 'us') ? fetchSecRpo(sym) : Promise.resolve(null),
        ]);
        if (betaR.status === 'fulfilled' && betaR.value != null) result.beta = betaR.value;
        if (insR.status === 'fulfilled' && insR.value) result.insiders = insR.value;
        if (statsR.status === 'fulfilled' && statsR.value) {
            result.nextEarningsDate = statsR.value.nextEarningsDate || null;
            result.earningsIsEstimate = statsR.value.earningsIsEstimate || false;
        }
        // An RPO figure far older than the report's own quarter is not "the current backlog" —
        // ANET stopped tagging RPO after 2022, which surfaced a 2022 number on a 2026 report.
        const rpoFresh = rpoR.status === 'fulfilled' && rpoR.value
            && !(Sanity.daysBetween(rpoR.value.date, result.asOf) > 200);
        if (rpoFresh) {
            result.rpo = rpoR.value;
            // Attach per-quarter RPO onto the quarters so it renders as a TABLE ROW too.
            // Fiscal period-ends from FMP/Yahoo and SEC can differ by a few days (e.g. Apple's
            // 52/53-week calendar) — match to the nearest RPO end within 20 days.
            if (Array.isArray(result.quarters) && Array.isArray(result.rpo.history)) {
                const hist = result.rpo.history;
                for (const q of result.quarters) {
                    if (!q.date) continue;
                    const qt = new Date(q.date).getTime();
                    let best = null, bestGap = 21 * 864e5;
                    for (const h of hist) {
                        const gap = Math.abs(new Date(h.date).getTime() - qt);
                        if (gap < bestGap) { bestGap = gap; best = h; }
                    }
                    if (best) { q.rpo = best.val; if (best.suspect) q.rpoSuspect = true; }
                }
            }
        }
    }
    return result;
}

// ── RPO — Remaining Performance Obligation (ASC 606) from SEC XBRL ──────────────
// The dollar value of SIGNED contracts NOT YET recognized as revenue (backlog of
// committed future revenue). A leading indicator for subscription/contract firms
// (CRM, MSFT, ORCL, SNOW, PLTR…). Tagged in 10-K/10-Q filings as the us-gaap
// concept `RevenueRemainingPerformanceObligation`. US only (SEC filers).
let _secTickerMap = null, _secTickerTs = 0;
async function _secCik(symbol) {
    const sym = String(symbol || '').toUpperCase().replace(/\.[A-Z]+$/, '');
    if (!_secTickerMap || Date.now() - _secTickerTs > 24 * 3600 * 1000) {
        try {
            const r = await _secFetch('https://www.sec.gov/files/company_tickers.json');
            if (!r.ok) return null;
            const j = await r.json();
            const map = {};
            for (const k of Object.keys(j)) { const e = j[k]; if (e && e.ticker) map[e.ticker.toUpperCase()] = String(e.cik_str).padStart(10, '0'); }
            _secTickerMap = map; _secTickerTs = Date.now();
        } catch (e) { return _secTickerMap ? (_secTickerMap[sym] || null) : null; }
    }
    return _secTickerMap[sym] || null;
}
const SEC_UA = 'Finextium Research (finextium.com; contact@finextium.com)';
async function fetchSecRpo(symbol) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 6000);
    try {
        const cik = await _secCik(symbol);
        if (!cik) return null;
        const r = await _secFetch(`https://data.sec.gov/api/xbrl/companyconcept/CIK${cik}/us-gaap/RevenueRemainingPerformanceObligation.json`, { signal: ac.signal });
        if (!r.ok) return null;                       // 404 = company doesn't report RPO → skip
        const j = await r.json();
        const usd = (j.units && j.units.USD) || [];
        if (!usd.length) return null;
        // RPO is a point-in-time balance → INSTANT facts only (no `start`), from 10-Q/10-K. One value
        // per period end; a period may appear in a 10-Q and again in a later 10-K — keep the
        // latest-filed (also remembering its accession number for the scope check below).
        const byEnd = {};
        for (const o of usd) {
            if (o.val == null || !o.end || o.start || !/^10-[KQ]/.test(o.form || '')) continue;
            const prev = byEnd[o.end];
            if (!prev || String(o.filed) > String(prev.filed)) byEnd[o.end] = o;
        }
        const facts = Object.values(byEnd).sort((a, b) => a.end.localeCompare(b.end));
        if (!facts.length) return null;
        // Outliers + date-matched QoQ/YoY (365 ± 20 days, not "4 rows back"). A value > 3× or < ⅓
        // of its neighbours' median (TER's $1.74B at 2025-09-28 among ~$0.1–1.0B values) is
        // flagged and never used as a % base.
        const a = Sanity.analyzeSeries(facts.map(o => ({ date: o.end, val: o.val })));
        if (!a) return null;
        const scope = await _secRpoScope(cik, facts[facts.length - 1].accn).catch(() => null);
        const ch = (c) => c ? { value: c.value, comparable: c.comparable, reason: c.reason } : null;
        return {
            total: a.latest.val, date: a.latest.date, latestSuspect: !!a.latest.suspect,
            prev: a.prev ? a.prev.val : null, prevDate: a.prev ? a.prev.date : null, prevSuspect: !!(a.prev && a.prev.suspect),
            yoy: a.yoy ? a.yoy.val : null, yoyDate: a.yoy ? a.yoy.date : null, yoySuspect: !!(a.yoy && a.yoy.suspect),
            qoqChange: ch(a.qoq), yoyChange: ch(a.yoyChange),
            history: a.history.slice(-8).map(p => ({ date: p.date, val: p.val, suspect: !!p.suspect })),
            // scope: 'total' (all unsatisfied obligations) | 'long_contracts_only' (the filing excludes
            // contracts with an original duration of one year or less) | null (not determinable)
            scope: scope ? scope.scope : null,
            within12mPct: scope ? scope.within12mPct : null,   // share expected to be recognized in 12 months
            currency: 'USD',
        };
    } catch (e) { return null; }
    finally { clearTimeout(timer); }
}

// What the latest RPO figure covers, read from the filing itself (inline XBRL + the disclosure
// sentence around the tagged fact). companyfacts only carries the undimensioned total, so the
// filing is the only place that says e.g. TER's "$131.1 million of unsatisfied performance
// obligations with an original duration of greater than one year, of which 57% is expected to be
// recognized … within the next 12 months". Best-effort: null on any failure.
const _RPO_LONG_ONLY_RE = /original(?:\s+expected)?\s+(?:duration|term|length|contract\s+term)s?\s+(?:of\s+)?(?:(?:greater|more|longer)\s+than|in\s+excess\s+of|exceeding)\s+(?:one|1|twelve|12)\s+(?:year|months?)|(?:one|1)\s+year\s+or\s+less|(?:twelve|12)\s+months\s+or\s+less/i;
async function _secRpoScope(cik, accn) {
    if (!cik || !accn) return null;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 5000);
    try {
        const cikNum = String(parseInt(cik, 10));
        const base = `https://www.sec.gov/Archives/edgar/data/${cikNum}/${String(accn).replace(/-/g, '')}`;
        const idx = await (await _secFetch(`${base}/index.json`, { signal: ac.signal })).json();
        const items = (idx && idx.directory && idx.directory.item) || [];
        // The primary 10-Q/10-K document = the largest .htm that isn't an R-page, exhibit or index.
        const main = items.filter(i => /\.htm$/i.test(i.name) && !/^R\d+\.htm$|index|ex-?\d|exhibit/i.test(i.name))
            .sort((x, y) => (Number(y.size) || 0) - (Number(x.size) || 0))[0];
        if (!main) return null;
        const html = await (await _secFetch(`${base}/${main.name}`, { headers: { Accept: 'text/html,*/*' }, signal: ac.signal })).text();
        const factRe = /<ix:nonFraction[^>]*name="us-gaap:RevenueRemainingPerformanceObligation"[^>]*>/i;
        const fm = factRe.exec(html);
        if (!fm) return null;
        const around = html.slice(Math.max(0, fm.index - 1500), fm.index + 1500)
            .replace(/<[^>]+>/g, ' ').replace(/&#160;|&nbsp;/g, ' ').replace(/&#8217;|&rsquo;/g, "'").replace(/\s+/g, ' ');
        const scope = _RPO_LONG_ONLY_RE.test(around) ? 'long_contracts_only' : 'total';
        let within12mPct = null;
        const pm = /<ix:nonFraction([^>]*name="us-gaap:RevenueRemainingPerformanceObligationPercentage"[^>]*)>([^<]*)</i.exec(html);
        if (pm) {
            const sc = (pm[1].match(/scale="(-?\d+)"/) || [])[1];
            let v = parseFloat(String(pm[2]).replace(/,/g, ''));
            if (isFinite(v)) {
                if (sc != null) v = v * Math.pow(10, parseInt(sc, 10));
                if (v > 1) v = v / 100;           // written as "57" with no scale attribute
                if (v > 0 && v <= 1) within12mPct = +v.toFixed(4);
            }
        }
        return { scope, within12mPct };
    } catch (e) { return null; }
    finally { clearTimeout(timer); }
}

// ── Business segments — revenue by division/product/geography (FMP), Supabase-cached ──
// The FMP free-tier daily cap is shared with the report fallback, so a company is fetched
// from FMP at most ~once a month and served from Supabase `segment_cache` in between.
const _SB_URL = process.env.SUPABASE_URL;
const _SB_ANON = process.env.SUPABASE_ANON_KEY;
const _WRITE_SECRET = process.env.AGENT_WRITE_SECRET;
function _segShape(rows) {
    if (!Array.isArray(rows) || !rows.length) return [];
    const recent = rows.slice(0, 5).reverse(); // oldest→newest
    const bySeg = {};
    for (const r of recent) {
        const date = r.date || (r.fiscalYear && r.period ? `${r.fiscalYear} ${r.period}` : null);
        const data = r.data && typeof r.data === 'object' ? r.data : r;
        for (const [name, val] of Object.entries(data)) {
            const v = typeof val === 'number' ? val : parseFloat(val);
            if (!name || name === 'symbol' || name === 'date' || name === 'period' || name === 'fiscalYear' || name === 'reportedCurrency' || !isFinite(v)) continue;
            (bySeg[name] = bySeg[name] || []).push({ date, value: v });
        }
    }
    return Object.entries(bySeg)
        .map(([name, points]) => ({ name, points, latest: points.length ? points[points.length - 1].value : 0 }))
        .sort((a, b) => b.latest - a.latest).slice(0, 8)
        .map(({ name, points }) => ({ name, points }));
}
async function _fmpSeg(kind, symbol) {
    const url = `https://financialmodelingprep.com/stable/revenue-${kind}-segmentation?symbol=${encodeURIComponent(symbol)}&period=quarter&structure=flat&apikey=${FMP_KEY}`;
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 7000);
    try {
        const r = await fetch(url, { headers: UA, signal: ac.signal });
        const j = await r.json();
        return Array.isArray(j) ? _segShape(j) : null;   // error object ("Limit Reach") → unavailable
    } catch (e) { return null; } finally { clearTimeout(t); }
}
async function _segCacheRead(symbol) {
    if (!_SB_URL || !_SB_ANON) return null;
    try {
        const r = await fetch(`${_SB_URL}/rest/v1/segment_cache?symbol=eq.${encodeURIComponent(symbol)}&select=data,updated_at`,
            { headers: { apikey: _SB_ANON, Authorization: `Bearer ${_SB_ANON}`, Accept: 'application/json' } });
        if (!r.ok) return null;
        const rows = await r.json();
        return (rows && rows[0]) || null;
    } catch (e) { return null; }
}
async function _segCacheWrite(symbol, data) {
    if (!_SB_URL || !_SB_ANON || !_WRITE_SECRET) return;
    try {
        await fetch(`${_SB_URL}/rest/v1/rpc/upsert_segment_cache`, {
            method: 'POST', headers: { apikey: _SB_ANON, Authorization: `Bearer ${_SB_ANON}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ p_secret: _WRITE_SECRET, p_symbol: symbol, p_data: data }),
        });
    } catch (e) { /* non-fatal */ }
}
async function fetchSegments(symbol) {
    const sym = String(symbol || '').trim().toUpperCase();
    if (!sym) return { symbol: sym, product: [], geographic: [] };
    const cached = await _segCacheRead(sym);
    const fresh = cached && (Date.now() - new Date(cached.updated_at).getTime() < 30 * 864e5);
    if (fresh && cached.data && ((cached.data.product || []).length || (cached.data.geographic || []).length)) {
        return { ...cached.data, cached: true };
    }
    const [product, geographic] = await Promise.all([_fmpSeg('product', sym), _fmpSeg('geographic', sym)]);
    const payload = { symbol: sym, product: product || [], geographic: geographic || [], asOf: new Date().toISOString().slice(0, 10) };
    if (payload.product.length || payload.geographic.length) { await _segCacheWrite(sym, payload); return { ...payload, cached: false }; }
    if (cached && cached.data) return { ...cached.data, cached: true, stale: true }; // FMP capped → serve stale
    return payload;
}

module.exports = { fetchReport, fetchYahooStats, fetchYahooEarnings, fetchSegments, fetchSecReport, fetchSecRpo, fetchFmpReport, fetchYahooReport, mergeReports, splitDebt, REPORT_MAX_QUARTERS, FMP_KEY, getYahooSession: _getYhSession, YAHOO_UA: UA, _secQuarterly, _secFacts, _secCheckQ4Eps, _inconsistentFlowFields };
