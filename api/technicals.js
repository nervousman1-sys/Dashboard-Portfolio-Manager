// ========== Vercel Serverless Function — Technical Scanner (SPY + QQQ) ==========
//
//   /api/technicals?mode=tickers
//       → { tickers: ['AAPL', ...], asOf }            (S&P 500 ∪ Nasdaq-100, cached 7d)
//   /api/technicals?mode=scan&symbols=A,B,C           (≤60 per call — client batches)
//       → { results: { AAPL: {price, rsiD, rsiW, ma:{d200,d300,w200,w300}, atr,
//                              atrPct, vol, volAvg, fvgM, fvgQ, ...flags}, ... } }
//
// Indicators (server-side, from Yahoo daily-2y + weekly-10y bars):
//   • RSI(14) Wilder — daily + weekly
//   • SMA 200/300 days and 200/300 weeks + % distance from price
//   • ATR(14) daily + as % of price
//   • Volume (last day) + 20-day average
//   • FVG (3-candle fair-value gaps) on MONTHLY and QUARTERLY bars (derived from
//     weekly), unfilled gaps only — flags whether the price is INSIDE one now.

function setCors(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
}

const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', Accept: 'application/json' };

// ── Constituents from Wikipedia (stable tables, server-side fetch) ──
// Maps ticker → GICS sector (English), filled by fetchSP500 from the Wikipedia table.
const _SP_SECTORS = {};

// Curated GICS sectors for Nasdaq-100 (and similar) names NOT in the S&P 500 table,
// so they don't fall into "Other". Keys use Yahoo-style tickers.
// Crypto-exposed names — classified "Crypto" to MATCH THE DASHBOARD taxonomy (GICS puts
// them under IT/Financials, which made e.g. MSTR show as "Information Technology" on the
// reports board while the dashboard shows "Crypto"). This override wins over GICS.
const _CRYPTO_OVERRIDE = new Set(['MSTR', 'COIN', 'MARA', 'RIOT', 'CLSK', 'HUT', 'BITF', 'CIFR', 'WULF', 'IBIT', 'GBTC', 'BITO', 'HOOD']);

const _EXTRA_SECTORS = {
    // Information Technology
    ASML: 'Information Technology', ARM: 'Information Technology', MRVL: 'Information Technology',
    SHOP: 'Information Technology', ZS: 'Information Technology',
    CRWD: 'Information Technology', PANW: 'Information Technology', DDOG: 'Information Technology',
    SNPS: 'Information Technology', CDNS: 'Information Technology', NXPI: 'Information Technology',
    // Communication Services
    GOOG: 'Communication Services', NTES: 'Communication Services', WBD: 'Communication Services',
    // Consumer Discretionary
    MELI: 'Consumer Discretionary', PDD: 'Consumer Discretionary', JD: 'Consumer Discretionary',
    LULU: 'Consumer Discretionary', ATAT: 'Consumer Discretionary',
    // Consumer Staples
    CCEP: 'Consumer Staples', PEP: 'Consumer Staples',
    // Health Care
    INSM: 'Health Care', ALNY: 'Health Care', AZN: 'Health Care', BIIB: 'Health Care',
    // Industrials
    FER: 'Industrials', TRI: 'Industrials', HON: 'Industrials',
};
// Guaranteed core of major S&P 500 / Nasdaq-100 names with GICS sectors — ALWAYS merged into
// the universe so a flaky Wikipedia parse can never drop a household name (e.g. NFLX) from the
// reports + technical pages.
const _CORE_US = {
    // Information Technology
    AAPL: 'Information Technology', MSFT: 'Information Technology', NVDA: 'Information Technology', AVGO: 'Information Technology', AMD: 'Information Technology', ORCL: 'Information Technology', CRM: 'Information Technology', ADBE: 'Information Technology', CSCO: 'Information Technology', ACN: 'Information Technology', QCOM: 'Information Technology', TXN: 'Information Technology', AMAT: 'Information Technology', MU: 'Information Technology', INTC: 'Information Technology', IBM: 'Information Technology', NOW: 'Information Technology', INTU: 'Information Technology', ADI: 'Information Technology', LRCX: 'Information Technology', KLAC: 'Information Technology', PLTR: 'Information Technology', ANET: 'Information Technology', PANW: 'Information Technology', CRWD: 'Information Technology', SNPS: 'Information Technology', CDNS: 'Information Technology', APH: 'Information Technology',
    // Communication Services
    GOOGL: 'Communication Services', GOOG: 'Communication Services', META: 'Communication Services', NFLX: 'Communication Services', DIS: 'Communication Services', CMCSA: 'Communication Services', T: 'Communication Services', VZ: 'Communication Services', TMUS: 'Communication Services', CHTR: 'Communication Services', EA: 'Communication Services', TTWO: 'Communication Services', WBD: 'Communication Services', OMC: 'Communication Services',
    // Consumer Discretionary
    AMZN: 'Consumer Discretionary', TSLA: 'Consumer Discretionary', HD: 'Consumer Discretionary', MCD: 'Consumer Discretionary', NKE: 'Consumer Discretionary', LOW: 'Consumer Discretionary', SBUX: 'Consumer Discretionary', BKNG: 'Consumer Discretionary', TJX: 'Consumer Discretionary', ORLY: 'Consumer Discretionary', CMG: 'Consumer Discretionary', MAR: 'Consumer Discretionary', ABNB: 'Consumer Discretionary', GM: 'Consumer Discretionary', F: 'Consumer Discretionary', ROST: 'Consumer Discretionary',
    // Consumer Staples
    PG: 'Consumer Staples', KO: 'Consumer Staples', PEP: 'Consumer Staples', COST: 'Consumer Staples', WMT: 'Consumer Staples', MDLZ: 'Consumer Staples', PM: 'Consumer Staples', MO: 'Consumer Staples', CL: 'Consumer Staples', KMB: 'Consumer Staples', MNST: 'Consumer Staples', KHC: 'Consumer Staples', KDP: 'Consumer Staples', STZ: 'Consumer Staples', TGT: 'Consumer Staples',
    // Health Care
    UNH: 'Health Care', JNJ: 'Health Care', LLY: 'Health Care', ABBV: 'Health Care', MRK: 'Health Care', PFE: 'Health Care', TMO: 'Health Care', ABT: 'Health Care', DHR: 'Health Care', AMGN: 'Health Care', BMY: 'Health Care', GILD: 'Health Care', ISRG: 'Health Care', VRTX: 'Health Care', MDT: 'Health Care', CVS: 'Health Care', ELV: 'Health Care', SYK: 'Health Care', REGN: 'Health Care', CI: 'Health Care', ZTS: 'Health Care',
    // Financials
    JPM: 'Financials', V: 'Financials', MA: 'Financials', BAC: 'Financials', WFC: 'Financials', GS: 'Financials', MS: 'Financials', AXP: 'Financials', SCHW: 'Financials', BLK: 'Financials', C: 'Financials', SPGI: 'Financials', CB: 'Financials', PGR: 'Financials', USB: 'Financials', PNC: 'Financials', TFC: 'Financials', ICE: 'Financials', CME: 'Financials', MMC: 'Financials', PYPL: 'Financials', COF: 'Financials', AON: 'Financials',
    // Energy
    XOM: 'Energy', CVX: 'Energy', COP: 'Energy', SLB: 'Energy', EOG: 'Energy', PSX: 'Energy', MPC: 'Energy', VLO: 'Energy', OXY: 'Energy', WMB: 'Energy', KMI: 'Energy', OKE: 'Energy', HES: 'Energy', DVN: 'Energy',
    // Industrials
    CAT: 'Industrials', BA: 'Industrials', HON: 'Industrials', GE: 'Industrials', UPS: 'Industrials', RTX: 'Industrials', UNP: 'Industrials', DE: 'Industrials', LMT: 'Industrials', GD: 'Industrials', MMM: 'Industrials', EMR: 'Industrials', ETN: 'Industrials', FDX: 'Industrials', NOC: 'Industrials', CSX: 'Industrials', NSC: 'Industrials', ITW: 'Industrials',
    // Materials
    LIN: 'Materials', SHW: 'Materials', FCX: 'Materials', ECL: 'Materials', NEM: 'Materials', APD: 'Materials', DOW: 'Materials', NUE: 'Materials', CTVA: 'Materials', DD: 'Materials', VMC: 'Materials', MLM: 'Materials',
    // Utilities
    NEE: 'Utilities', SO: 'Utilities', DUK: 'Utilities', AEP: 'Utilities', D: 'Utilities', EXC: 'Utilities', SRE: 'Utilities', XEL: 'Utilities', PEG: 'Utilities', ED: 'Utilities', WEC: 'Utilities',
    // Real Estate
    PLD: 'Real Estate', AMT: 'Real Estate', EQIX: 'Real Estate', WELL: 'Real Estate', SPG: 'Real Estate', O: 'Real Estate', PSA: 'Real Estate', CCI: 'Real Estate', DLR: 'Real Estate', VICI: 'Real Estate', AVB: 'Real Estate',
};

async function fetchSP500() {
    const r = await fetchWithTimeout('https://en.wikipedia.org/wiki/List_of_S%26P_500_companies', { headers: { ...UA, Accept: 'text/html' } }, 12000);
    const html = await r.text();
    const sect = html.split('id="constituents"')[1] || html;
    const out = new Set();
    // Capture symbol (1st cell) + GICS Sector (3rd cell). The 2nd cell (security name) is skipped.
    // <tr[^>]*> — Wikipedia's Parsoid render puts id attributes on every row (<tr id="mwX">),
    // and a bare <tr> match silently returns 0 constituents.
    const rowRe = /<tr[^>]*>\s*<td[^>]*>\s*(?:<a [^>]*>)?([A-Z][A-Z0-9.\-]{0,6})(?:<\/a>)?\s*<\/td>\s*<td[^>]*>[\s\S]*?<\/td>\s*<td[^>]*>\s*(?:<a[^>]*>)?([^<]+?)(?:<\/a>)?\s*<\/td>/g;
    let m;
    while ((m = rowRe.exec(sect)) !== null) {
        const tk = m[1].replace('.', '-'); // BRK.B → BRK-B (Yahoo)
        out.add(tk);
        const sector = (m[2] || '').trim();
        if (sector) _SP_SECTORS[tk] = sector;
    }
    return [...out];
}

// fetch() with a hard deadline. api.nasdaq.com intermittently accepts the connection and
// never answers (seen from Vercel and from the VPS since 2026-10-26); without a deadline the
// whole tickers call hung until the platform killed it → 502 → the reports agent swept only
// its handful of watched symbols.
async function fetchWithTimeout(url, opts, ms) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ms || 6000);
    try { return await fetch(url, { ...(opts || {}), signal: ctl.signal }); }
    finally { clearTimeout(t); }
}

function _ndxClean(list) {
    return [...new Set(list
        .map(x => String(x || '').toUpperCase().trim().replace('.', '-'))
        .filter(t => /^[A-Z][A-Z0-9\-]{0,6}$/.test(t)))];
}

// Last-resort Nasdaq-100 list: Nasdaq's official components as of 2026-12-18 (api.nasdaq.com,
// 101 rows). api.nasdaq.com and Slickcharts both refuse Vercel's datacenter IPs (verified
// 2026-12-19: hang / blocked from production, instant from a home connection) and Wikipedia
// dropped its constituents table — so without this the ndx board tab and the agent's ndx
// universe came back empty. Used ONLY when every live source fails; that response is cached for
// one day (not seven) so the live sources are retried daily. Refresh after the annual December
// reconstitution (effective the Monday after the third Friday) or a mid-year replacement.
const NDX_SNAPSHOT_DATE = '2026-12-18';
const NDX_SNAPSHOT = ('AAPL ABNB ADBE ADI ADP ADSK AEP ALAB ALNY AMAT AMD AMGN AMZN APP ARM ASML AVGO AXON BKNG BKR '
    + 'CCEP CDNS CEG CMCSA COST CPRT CRWD CRWV CSCO CSX CTAS DASH DDOG DXCM EXC FANG FAST FER FTNT GEHC GILD GOOG GOOGL '
    + 'HON HONA IDXX INTC INTU ISRG KDP KLAC LIN LITE LRCX MAR MCHP MDLZ MELI META MNST MPWR MRNA MRVL MSFT MSTR MU NBIS '
    + 'NFLX NVDA NXPI ODFL ORLY PANW PAYX PCAR PDD PEP PLTR PYPL QCOM REGN RKLB ROP ROST SBUX SHOP SNDK SNPS SPCX STX TER '
    + 'TMUS TRI TSLA TTWO TXN VRTX WDAY WDC WMT XEL').split(' ');
const _BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function fetchNasdaq100() {
    // 1) Nasdaq's OWN index-components API (authoritative, ~101 rows incl. dual classes).
    try {
        const r = await fetchWithTimeout('https://api.nasdaq.com/api/quote/list-type/nasdaq100', {
            headers: { 'User-Agent': _BROWSER_UA, 'Accept': 'application/json, text/plain, */*', 'Accept-Language': 'en-US,en;q=0.9', 'Origin': 'https://www.nasdaq.com', 'Referer': 'https://www.nasdaq.com/' },
        }, 4000);
        if (r.ok) {
            const j = await r.json();
            const rows = (j && j.data && j.data.data && j.data.data.rows) || [];
            const out = _ndxClean(rows.map(x => x.symbol));
            if (out.length >= 80) return out;   // sanity: a real NDX list is ~100 names
        }
    } catch (e) { /* timeout / network → next source */ }
    // 2) Slickcharts constituents page (server-rendered table: <a href="/symbol/AAPL">AAPL</a>).
    try {
        const r = await fetchWithTimeout('https://www.slickcharts.com/nasdaq100', {
            headers: { 'User-Agent': _BROWSER_UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' },
        }, 4000);
        if (r.ok) {
            const html = await r.text();
            const re = /<a href="\/symbol\/([A-Z][A-Z0-9.\-]{0,6})">\1<\/a>/g;
            const found = []; let m;
            while ((m = re.exec(html)) !== null) found.push(m[1]);
            const out = _ndxClean(found);
            if (out.length >= 80) return out;
        }
    } catch (e) { /* next source */ }
    // 3) The Wikipedia constituents table (only useful if the article restores it).
    try {
        const r = await fetchWithTimeout('https://en.wikipedia.org/wiki/Nasdaq-100', { headers: { ...UA, Accept: 'text/html' } }, 4000);
        const html = await r.text();
        const sect = html.split('id="constituents"')[1] || '';
        const found = [];
        // <tr[^>]*> — tolerate Parsoid row attributes (see fetchSP500).
        const rowRe = /<tr[^>]*>\s*<td[^>]*>\s*(?:<a [^>]*>)?([A-Z][A-Z0-9.\-]{0,6})(?:<\/a>)?\s*<\/td>/g;
        let m;
        while ((m = rowRe.exec(sect)) !== null) found.push(m[1]);
        const out = _ndxClean(found);
        if (out.length >= 80) return out;
    } catch (e) { /* → snapshot */ }
    // 4) Dated snapshot (see NDX_SNAPSHOT). `source` lets the endpoint shorten its cache.
    const snap = NDX_SNAPSHOT.slice();
    snap.source = 'snapshot-' + NDX_SNAPSHOT_DATE;
    return snap;
}

// ── Russell 2000 (small/mid-cap US) — Nasdaq's public screener → tickers + sectors + market cap. ──
const _NASDAQ_TO_GICS = {
    'Technology': 'Information Technology', 'Finance': 'Financials', 'Health Care': 'Health Care',
    'Consumer Discretionary': 'Consumer Discretionary', 'Consumer Staples': 'Consumer Staples',
    'Energy': 'Energy', 'Industrials': 'Industrials', 'Basic Materials': 'Materials',
    'Real Estate': 'Real Estate', 'Telecommunications': 'Communication Services', 'Utilities': 'Utilities',
    'Miscellaneous': 'Industrials', 'Consumer Services': 'Consumer Discretionary',
};
// Guaranteed core of "interesting" Russell-2000 names (used if the Nasdaq screener is unreachable).
const _R2K_CORE = {
    SOFI: 'Financials', MARA: 'Crypto', BTDR: 'Crypto', RIOT: 'Crypto', CLSK: 'Crypto', HUT: 'Crypto',
    BITF: 'Crypto', CIFR: 'Crypto', WULF: 'Crypto', IREN: 'Crypto', CORZ: 'Information Technology',
    IONQ: 'Information Technology', RGTI: 'Information Technology', QBTS: 'Information Technology',
    LUNR: 'Industrials', RKLB: 'Industrials', ACHR: 'Industrials', JOBY: 'Industrials',
    OKLO: 'Utilities', SMR: 'Utilities', PLUG: 'Industrials', FCEL: 'Industrials',
    UPST: 'Financials', AFRM: 'Financials', OPEN: 'Real Estate', LMND: 'Financials', HIMS: 'Health Care',
    CVNA: 'Consumer Discretionary', DKNG: 'Consumer Discretionary', RUM: 'Communication Services',
};

async function fetchRussell2000() {
    let rows = [];
    try {
        const r = await fetchWithTimeout('https://api.nasdaq.com/api/screener/stocks?download=true', {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Accept': 'application/json', 'Accept-Language': 'en-US' },
        }, 15000);
        if (r.ok) { const j = await r.json(); rows = (j && j.data && (j.data.rows || (j.data.table && j.data.table.rows))) || []; }
    } catch (e) { /* fall back to the curated core below */ }

    if (rows.length >= 500) {
        // Exclude the large-cap universe (already the 'us' market) so r2k is a DISTINCT small/mid-cap set.
        const [sp, ndx] = await Promise.all([fetchSP500().catch(() => []), fetchNasdaq100().catch(() => [])]);
        const big = new Set([...sp, ...ndx]);
        const parsed = [];
        for (const row of rows) {
            const t = String(row.symbol || '').toUpperCase().trim();
            if (!/^[A-Z][A-Z0-9\-]{0,6}$/.test(t)) continue;
            if (big.has(t) || big.has(t.replace('-', '.'))) continue;
            const mc = parseFloat(String(row.marketCap || '').replace(/[$,]/g, ''));
            if (!isFinite(mc) || mc < 150e6 || mc > 30e9) continue;   // Russell-2000-ish small/mid cap
            parsed.push({ t, mc, gics: _NASDAQ_TO_GICS[String(row.sector || '').trim()] || null });
        }
        parsed.sort((a, b) => b.mc - a.mc);
        const top = parsed.slice(0, 2000);
        const sectors = {};
        top.forEach(x => { const s = _CRYPTO_OVERRIDE.has(x.t) ? 'Crypto' : x.gics; if (s) sectors[x.t] = s; });
        // Always fold in the curated core (so key names never drop out).
        for (const [t, sec] of Object.entries(_R2K_CORE)) if (!sectors[t]) sectors[t] = sec;
        const tickers = [...new Set([...top.map(x => x.t), ...Object.keys(_R2K_CORE)])].sort();
        return { tickers, sectors };
    }
    // Fallback: the curated core only.
    return { tickers: Object.keys(_R2K_CORE).sort(), sectors: { ..._R2K_CORE } };
}

// ── Israeli market: TA-125 constituents (Wikipedia) + index-tracking ETFs (Yahoo search) ──
// Yahoo symbol form is SYMBOL.TA; delisted/stale rows simply fail the chart fetch and drop.
// ticker(.TA) → sector (English, from the Wikipedia TA-125 "Sector" column).
const _IL_SECTORS = {};
async function fetchTA125() {
    const r = await fetch('https://en.wikipedia.org/wiki/TA-125_Index', { headers: { ...UA, Accept: 'text/html' } });
    const html = await r.text();
    const sect = (html.split(/id="Constituents"/)[1] || '').split('</table>')[0];
    const out = new Set();
    // Columns: Name | Symbol | Market Cap | Weight | Sector | Comments. Strip tags per
    // cell and read symbol (cell 1) + sector (cell 4) — robust to nested <a>/<span>.
    const rows = sect.match(/<tr[^>]*>[\s\S]*?<\/tr>/g) || []; // tolerate Parsoid row attributes
    for (const row of rows) {
        const cells = (row.match(/<td[^>]*>[\s\S]*?<\/td>/g) || []).map(c => c.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').trim());
        if (cells.length < 2) continue;
        const sym = /^[A-Z][A-Z0-9.]{1,9}$/.test(cells[1] || '') ? cells[1] : null;
        if (!sym) continue;
        const t = sym + '.TA';
        out.add(t);
        if (cells[4]) _IL_SECTORS[t] = cells[4];
    }
    return [...out];
}

async function fetchILETFs() {
    const queries = ['TA-125', 'TA-35', 'TA-90', 'TA-Banks'];
    const out = new Set();
    for (const q of queries) {
        try {
            const r = await fetch(`https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=8`, { headers: UA });
            const j = await r.json();
            (j.quotes || [])
                .filter(x => x.exchange === 'TLV' && x.quoteType === 'ETF' && x.symbol)
                .slice(0, 4)
                .forEach(x => out.add(x.symbol));
        } catch (e) { /* skip query */ }
    }
    return [...out];
}

// ── Yahoo bars ──
async function yahooBars(symbol, range, interval) {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}`;
    const r = await fetch(url, { headers: UA });
    if (!r.ok) return null;
    const j = await r.json();
    const res = j?.chart?.result?.[0];
    const ts = res?.timestamp, q = res?.indicators?.quote?.[0];
    if (!ts || !q) return null;
    // TASE quotes arrive in agorot (ILA) — scale to shekels so prices read naturally
    const k = res?.meta?.currency === 'ILA' ? 0.01 : 1;
    const bars = [];
    for (let i = 0; i < ts.length; i++) {
        const c = q.close[i], h = q.high[i], l = q.low[i], o = q.open[i], v = q.volume[i];
        if (c != null && h != null && l != null && isFinite(c)) {
            bars.push({ t: ts[i] * 1000, o: (o ?? c) * k, h: h * k, l: l * k, c: c * k, v: v || 0 });
        }
    }
    return bars.length ? bars : null;
}

// ── Indicator math ──
function sma(closes, n) {
    if (closes.length < n) return null;
    let s = 0;
    for (let i = closes.length - n; i < closes.length; i++) s += closes[i];
    return s / n;
}

function rsi14(closes) {
    const n = 14;
    if (closes.length < n + 1) return null;
    let gain = 0, loss = 0;
    for (let i = 1; i <= n; i++) {
        const d = closes[i] - closes[i - 1];
        if (d >= 0) gain += d; else loss -= d;
    }
    let avgG = gain / n, avgL = loss / n;
    for (let i = n + 1; i < closes.length; i++) {
        const d = closes[i] - closes[i - 1];
        avgG = (avgG * (n - 1) + Math.max(d, 0)) / n;
        avgL = (avgL * (n - 1) + Math.max(-d, 0)) / n;
    }
    if (avgL === 0) return 100;
    return 100 - 100 / (1 + avgG / avgL);
}

function atr14(bars) {
    const n = 14;
    if (bars.length < n + 1) return null;
    const trs = [];
    for (let i = 1; i < bars.length; i++) {
        const b = bars[i], pc = bars[i - 1].c;
        trs.push(Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc)));
    }
    let atr = trs.slice(0, n).reduce((s, x) => s + x, 0) / n;
    for (let i = n; i < trs.length; i++) atr = (atr * (n - 1) + trs[i]) / n;
    return atr;
}

// Aggregate weekly bars into calendar-month / quarter bars
function aggregate(bars, keyFn) {
    const map = new Map();
    for (const b of bars) {
        const k = keyFn(new Date(b.t));
        if (!map.has(k)) map.set(k, { t: b.t, o: b.o, h: b.h, l: b.l, c: b.c });
        else {
            const a = map.get(k);
            a.h = Math.max(a.h, b.h); a.l = Math.min(a.l, b.l); a.c = b.c;
        }
    }
    return [...map.values()];
}

// FVG: 3-candle gaps. Bullish gap = low[i] > high[i-2] → zone [high[i-2], low[i]];
// bearish = high[i] < low[i-2] → zone [high[i], low[i-2]].
// Fill rule (matches TradingView FVG indicators): a bullish gap is filled once a
// later candle trades DOWN through the whole zone (low ≤ zone bottom); a bearish
// gap once a later candle trades UP through it (high ≥ zone top). The previous
// rule demanded one candle covering the entire zone in both directions, which
// kept long-dead gaps "open" and flagged stocks that had no live FVG.
function fvgInside(bars, price) {
    const zones = [];
    for (let i = 2; i < bars.length; i++) {
        if (bars[i].l > bars[i - 2].h) zones.push({ lo: bars[i - 2].h, hi: bars[i].l, i, dir: 'bull' });
        else if (bars[i].h < bars[i - 2].l) zones.push({ lo: bars[i].h, hi: bars[i - 2].l, i, dir: 'bear' });
    }
    for (let z = zones.length - 1; z >= 0; z--) {
        const g = zones[z];
        let filled = false;
        for (let j = g.i + 1; j < bars.length; j++) {
            if (g.dir === 'bull' ? bars[j].l <= g.lo : bars[j].h >= g.hi) { filled = true; break; }
        }
        if (!filled && price >= g.lo && price <= g.hi) {
            return { inside: true, lo: +g.lo.toFixed(2), hi: +g.hi.toFixed(2), dir: g.dir };
        }
    }
    return { inside: false };
}

async function scanOne(sym) {
    const [daily, weekly, monthlyBars] = await Promise.all([
        yahooBars(sym, '2y', '1d'),
        yahooBars(sym, '10y', '1wk'),
        yahooBars(sym, '10y', '1mo'),
    ]);
    if (!daily || daily.length < 30) return null;
    const dCloses = daily.map(b => b.c);
    const price = dCloses[dCloses.length - 1];
    const wCloses = weekly ? weekly.map(b => b.c) : [];

    const d200 = sma(dCloses, 200), d300 = sma(dCloses, 300);
    const w200 = wCloses.length ? sma(wCloses, 200) : null;
    const w300 = wCloses.length ? sma(wCloses, 300) : null;
    const dist = (ma) => ma ? +(((price - ma) / ma) * 100).toFixed(2) : null;

    // TRUE monthly candles from Yahoo (exact OHLC, like TradingView); quarters are
    // exact 3-month aggregates of those. Weekly-derived bars distorted boundary
    // weeks' highs/lows → phantom FVG zones.
    const monthly = monthlyBars && monthlyBars.length
        ? monthlyBars
        : (weekly ? aggregate(weekly, d => `${d.getUTCFullYear()}-${d.getUTCMonth()}`) : []);
    const quarterly = monthly.length ? aggregate(monthly, d => `${d.getUTCFullYear()}-q${Math.floor(d.getUTCMonth() / 3)}`) : [];

    const atr = atr14(daily.slice(-120));
    const vols = daily.map(b => b.v).filter(v => v > 0);
    const volAvg = vols.length >= 20 ? vols.slice(-20).reduce((s, x) => s + x, 0) / 20 : null;

    return {
        price: +price.toFixed(2),
        rsiD: rsi14(dCloses.slice(-200)) != null ? +rsi14(dCloses.slice(-200)).toFixed(1) : null,
        rsiW: wCloses.length ? +(rsi14(wCloses.slice(-200)) ?? 0).toFixed(1) : null,
        ma: {
            d200: d200 ? +d200.toFixed(2) : null, d200dist: dist(d200),
            d300: d300 ? +d300.toFixed(2) : null, d300dist: dist(d300),
            w200: w200 ? +w200.toFixed(2) : null, w200dist: dist(w200),
            w300: w300 ? +w300.toFixed(2) : null, w300dist: dist(w300),
        },
        atr: atr ? +atr.toFixed(2) : null,
        atrPct: atr && price ? +((atr / price) * 100).toFixed(2) : null,
        vol: vols.length ? vols[vols.length - 1] : null,
        volAvg: volAvg ? Math.round(volAvg) : null,
        fvgM: fvgInside(monthly, price),
        fvgQ: fvgInside(quarterly, price),
    };
}

module.exports = async (req, res) => {
    setCors(res);
    if (req.method === 'OPTIONS') { res.status(204).end(); return; }
    try {
        const mode = req.query.mode || 'tickers';

        // mode=options / mode=optscan — Options & Strategies Hub (lib/options-data.js).
        //   options&symbol=AAPL[&date=<expiry epoch>][&r=0.041] → one expiration's chain + vol + valuation
        //   optscan&symbols=A,B,C (≤12)[&r=]                       → per-underlying IV vs realized vol scan
        if (mode === 'options' || mode === 'optscan') {
            const od = require('../lib/options-data.js');
            const r = Math.min(0.2, Math.max(0, parseFloat(req.query.r) || 0.04));
            const okSym = (s) => /^[A-Z0-9.^=-]{1,12}$/.test(s);
            if (mode === 'options') {
                const sym = String(req.query.symbol || '').toUpperCase().trim();
                if (!okSym(sym)) { res.status(400).json({ error: 'bad symbol' }); return; }
                const out = await od.chain(sym, { r, date: parseInt(req.query.date, 10) || null, days: parseInt(req.query.days, 10) || null });
                res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=900');
                res.status(200).json(out);
                return;
            }
            const syms = [...new Set(String(req.query.symbols || '').split(',').map(s => s.trim().toUpperCase()).filter(okSym))].slice(0, 12);
            if (!syms.length) { res.status(400).json({ error: 'no symbols' }); return; }
            const results = await od.scan(syms, { r });
            res.setHeader('Cache-Control', 's-maxage=600, stale-while-revalidate=1800');
            res.status(200).json({ results, r });
            return;
        }

        // mode=report — financial-statement report (delegated to shared lib so it
        // doesn't need its own serverless function; the project is at the 12-fn cap).
        if (mode === 'report') {
            const { fetchReport } = require('../lib/reports-data.js');
            const symbol = String(req.query.symbol || '').trim().toUpperCase();
            let market = (req.query.market || (symbol.endsWith('.TA') ? 'il' : 'us')).toLowerCase();
            if (market !== 'il') market = 'us'; // sp500/ndx/r2k tabs are all US-style symbols
            if (!symbol) { res.status(400).json({ error: 'symbol required' }); return; }
            const yahooFirst = req.query.fast === '1' || req.query.src === 'yahoo';
            try {
                const data = await fetchReport(symbol, market, { yahooFirst });
                if (!data.quarters || !data.quarters.length) { res.status(404).json({ error: 'no data', symbol }); return; }
                res.setHeader('Cache-Control', 's-maxage=21600, stale-while-revalidate=86400');
                res.status(200).json(data);
            } catch (e) {
                const kind = e.kind || 'error';
                const status = kind === 'limit' ? 429 : kind === 'nodata' ? 404 : 502;
                res.setHeader('Cache-Control', 's-maxage=60');
                res.status(status).json({ error: kind, message: String(e.message || e), symbol, market });
            }
            return;
        }

        // mode=segments — business-segment revenue (FMP product + geographic, Supabase-cached).
        // Delegated to the shared lib to stay under the 12-serverless-function cap.
        if (mode === 'segments') {
            const { fetchSegments } = require('../lib/reports-data.js');
            const symbol = String(req.query.symbol || '').trim().toUpperCase();
            if (!symbol) { res.status(400).json({ error: 'symbol required' }); return; }
            const out = await fetchSegments(symbol);
            res.setHeader('Cache-Control', out && (out.product.length || out.geographic.length) ? 's-maxage=86400, stale-while-revalidate=604800' : 's-maxage=600');
            res.status(200).json(out || { symbol, product: [], geographic: [] });
            return;
        }

        // mode=earnings — LIVE earnings status (batch): latest reported quarter actual-vs-estimate
        // (beat/miss) + upcoming consensus. Real-time "התקבל הדוח" + earnings alerts, independent of
        // the 24/7 reports agent. Delegated to the shared lib to stay under the 12-serverless-fn cap.
        if (mode === 'earnings') {
            const { fetchYahooEarnings } = require('../lib/reports-data.js');
            const syms = String(req.query.symbols || req.query.symbol || '')
                .split(',').map(s => s.trim().toUpperCase()).filter(Boolean).slice(0, 24);
            if (!syms.length) { res.status(400).json({ error: 'symbols required' }); return; }
            const settled = await Promise.allSettled(syms.map(s => fetchYahooEarnings(s)));
            const results = {};
            settled.forEach((s, i) => { if (s.status === 'fulfilled' && s.value) results[syms[i]] = s.value; });
            res.setHeader('Cache-Control', 's-maxage=120, stale-while-revalidate=600');
            res.status(200).json({ results });
            return;
        }

        // mode=peers — sector peer-multiples comparison (Yahoo quoteSummary per symbol).
        // The client passes same-sector tickers via &peers=A,B,C; we fetch the base + peers in
        // parallel, keep those with usable multiples, and return the largest by market cap.
        if (mode === 'peers') {
            const { fetchYahooStats } = require('../lib/reports-data.js');
            const symbol = String(req.query.symbol || '').trim().toUpperCase();
            if (!symbol) { res.status(400).json({ error: 'symbol required' }); return; }
            const peerList = String(req.query.peers || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
            const targets = [symbol, ...peerList.filter(p => p !== symbol)].slice(0, 16);
            const settled = await Promise.allSettled(targets.map(t => fetchYahooStats(t)));
            const stats = settled.map(s => (s.status === 'fulfilled' ? s.value : null)).filter(Boolean);
            const base = stats.find(s => s.symbol === symbol) || null;
            let peers = stats.filter(s => s.symbol !== symbol && (s.pe != null || s.pb != null || s.ps != null || s.evToEbitda != null));
            peers.sort((a, b) => (b.marketCap || 0) - (a.marketCap || 0));
            peers = peers.slice(0, 8);
            res.setHeader('Cache-Control', 's-maxage=21600, stale-while-revalidate=86400');
            res.status(200).json({ base, peers, asOf: new Date().toISOString().slice(0, 10) });
            return;
        }

        if (mode === 'tickers') {
            const market = (req.query.market || 'us').toLowerCase();
            if (market === 'il') {
                // stocksOnly=1 → TA-125 real companies only (no index-tracking ETFs/funds),
                // used by the reports page which needs fundamentals + sectors.
                const stocksOnly = req.query.stocksOnly === '1';
                const [stocks, etfs] = await Promise.all([fetchTA125(), stocksOnly ? Promise.resolve([]) : fetchILETFs()]);
                const all = [...new Set([...stocks, ...etfs])].filter(t => /^[A-Z][A-Z0-9.\-]{2,14}$/.test(t)).sort();
                if (all.length < 50) throw new Error(`IL constituent parse too small: ${all.length}`);
                const sectors = {};
                all.forEach(t => { if (_IL_SECTORS[t]) sectors[t] = _IL_SECTORS[t]; });
                res.setHeader('Cache-Control', 's-maxage=604800, stale-while-revalidate=2592000');
                res.status(200).json({ tickers: all, sectors, ta125: stocks.length, etfs: etfs.length, asOf: new Date().toISOString().slice(0, 10) });
                return;
            }
            if (market === 'r2k') {
                // Russell 2000 — small/mid-cap US stocks (SOFI, MARA, BTDR…), grouped by sector.
                const { tickers, sectors } = await fetchRussell2000();
                if (tickers.length < 20) throw new Error(`r2k universe too small: ${tickers.length}`);
                res.setHeader('Cache-Control', 's-maxage=86400, stale-while-revalidate=604800');
                res.status(200).json({ tickers, sectors, count: tickers.length, asOf: new Date().toISOString().slice(0, 10) });
                return;
            }
            if (market === 'sp500' || market === 'ndx') {
                // Single-index views (the reports board shows each index as its own tab).
                // S&P sectors are always fetched — they're also the GICS source for NDX names.
                const [sp, ndx] = await Promise.all([fetchSP500(), market === 'ndx' ? fetchNasdaq100() : Promise.resolve([])]);
                let all = (market === 'sp500' ? sp : ndx).filter(t => /^[A-Z][A-Z0-9\-]{0,6}$/.test(t));
                if (all.length < (market === 'sp500' ? 100 : 50)) throw new Error(`${market} constituent parse too small: ${all.length}`);
                if (market === 'sp500') {
                    // Merge the guaranteed core so a flaky Wikipedia parse never drops a major.
                    const s = new Set(all);
                    for (const [t, sec] of Object.entries(_CORE_US)) {
                        s.add(t);
                        if (!_SP_SECTORS[t] && !_EXTRA_SECTORS[t]) _EXTRA_SECTORS[t] = sec;
                    }
                    all = [...s];
                }
                all = [...new Set(all)].sort();
                const sectors = {};
                all.forEach(t => {
                    const s = _CRYPTO_OVERRIDE.has(t) ? 'Crypto' : (_SP_SECTORS[t] || _EXTRA_SECTORS[t] || _CORE_US[t]);
                    if (s) sectors[t] = s;
                });
                // NDX served from the dated snapshot → cache 1 day so the live sources get retried.
                const snapshot = market === 'ndx' && ndx.source ? ndx.source : null;
                res.setHeader('Cache-Control', snapshot ? 's-maxage=86400, stale-while-revalidate=604800' : 's-maxage=604800, stale-while-revalidate=2592000');
                res.status(200).json({ tickers: all, sectors, count: all.length, source: snapshot || 'live', asOf: new Date().toISOString().slice(0, 10) });
                return;
            }
            const [sp, ndx] = await Promise.all([fetchSP500(), fetchNasdaq100()]);
            let all = [...new Set([...sp, ...ndx])].filter(t => /^[A-Z][A-Z0-9\-]{0,6}$/.test(t));
            if (all.length < 100) throw new Error(`constituent parse too small: ${all.length}`);
            // ALWAYS include the guaranteed core (NFLX etc.) — a flaky parse can never drop a major.
            const _allSet = new Set(all);
            for (const [t, sec] of Object.entries(_CORE_US)) {
                _allSet.add(t);
                if (!_SP_SECTORS[t] && !_EXTRA_SECTORS[t]) _EXTRA_SECTORS[t] = sec;
            }
            all = [..._allSet].sort();
            const sectors = {};
            all.forEach(t => { const s = _CRYPTO_OVERRIDE.has(t) ? 'Crypto' : (_SP_SECTORS[t] || _EXTRA_SECTORS[t]); if (s) sectors[t] = s; });
            res.setHeader('Cache-Control', 's-maxage=604800, stale-while-revalidate=2592000');
            res.status(200).json({ tickers: all, sectors, sp500: sp.length, ndx100: ndx.length, asOf: new Date().toISOString().slice(0, 10) });
            return;
        }

        // mode=scan
        const syms = String(req.query.symbols || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean).slice(0, 60);
        if (!syms.length) { res.status(400).json({ error: 'missing symbols' }); return; }
        const results = {};
        const CONC = 12;
        for (let i = 0; i < syms.length; i += CONC) {
            const chunk = syms.slice(i, i + CONC);
            const vals = await Promise.all(chunk.map(s => scanOne(s).catch(() => null)));
            chunk.forEach((s, j) => { if (vals[j]) results[s] = vals[j]; });
        }
        // Technicals move on daily bars — cache each batch for 6h
        res.setHeader('Cache-Control', 's-maxage=21600, stale-while-revalidate=86400');
        res.status(200).json({ results, asOf: new Date().toISOString() });
    } catch (e) {
        res.setHeader('Cache-Control', 's-maxage=60');
        res.status(502).json({ error: 'technicals_failed', message: e.message });
    }
};
