// ========== Options & Strategies Hub (routed page `options`, #optionsPage) ==========
//
// Tabs: scanner (options cheap vs realized volatility) · recommended strategies (matched to the asset
// and the market regime, priced on the live chain) · builder (any strategy, any strikes) · paper book.
// Data: /api/technicals?mode=optscan|options (lib/options-data.js, Yahoo chains), /api/fred?fedwatch=1
// (rates + regime), Supabase company_reports (fundamental scores) and options_positions (paper book,
// RLS per user). Math: js/options-math.js (FinxOptMath) — the same module the server uses.
// SAFETY: execution is PAPER only, or an order ticket for the user's own broker. No real money moves.

const OH_ETFS = ['SPY', 'QQQ', 'IWM', 'DIA', 'GLD', 'TLT', 'XLF', 'XLE', 'XLK', 'SMH', 'XLV', 'ARKK'];
const OH_STRATS = {
    long_call:        { he: 'קניית Call', en: 'Long Call', dir: 'bull' },
    bull_call_spread: { he: 'מרווח שורי ב-Call', en: 'Bull Call Spread', dir: 'bull' },
    bull_put_spread:  { he: 'מרווח שורי ב-Put (קרדיט)', en: 'Bull Put Spread', dir: 'bull' },
    cash_secured_put: { he: 'מכירת Put מגובה מזומן', en: 'Cash-Secured Put', dir: 'bull' },
    covered_call:     { he: 'Call מכוסה', en: 'Covered Call', dir: 'neutral' },
    protective_put:   { he: 'Put מגן על מניה', en: 'Protective Put', dir: 'hedge' },
    long_put:         { he: 'קניית Put', en: 'Long Put', dir: 'bear' },
    bear_put_spread:  { he: 'מרווח דובי ב-Put', en: 'Bear Put Spread', dir: 'bear' },
    bear_call_spread: { he: 'מרווח דובי ב-Call (קרדיט)', en: 'Bear Call Spread', dir: 'bear' },
    iron_condor:      { he: 'קונדור ברזל', en: 'Iron Condor', dir: 'neutral' },
    long_straddle:    { he: 'סטראדל קנוי', en: 'Long Straddle', dir: 'vol' },
};
const OH_DIR_HE = { bull: 'שורי', bear: 'דובי', neutral: 'ניטרלי', vol: 'תנודתיות', hedge: 'גידור' };
const OH_IV_HE = { cheap: 'זולות', fair: 'מתומחרות הוגן', rich: 'יקרות' };

// TradingView. Verified formats: a contract page is /symbols/OPRA-<root><yymmdd><C|P><strike>/ with the
// strike as written ("340.0", "292.5", "2.67" — "340" alone is a 404); the chain is /options/chain/?symbol=
// (plain /options/?symbol= drops the symbol and lands on ES futures).
// Exchange prefixes only for the Yahoo codes verified to map; any other listing resolves by symbol alone.
const OH_TV_EXCH = { NMS: 'NASDAQ', NGM: 'NASDAQ', NCM: 'NASDAQ', NAS: 'NASDAQ', NYQ: 'NYSE', PCX: 'AMEX', ASE: 'AMEX' };
function _ohTvChain(symbol, exch) {
    const ex = OH_TV_EXCH[exch];
    return `https://www.tradingview.com/options/chain/?symbol=${encodeURIComponent(ex ? ex + ':' + symbol : symbol)}`;
}
// TradingView's strategy builder opened with the SAME strategy already built: template + option series
// (EXCH:SYM;ROOT;YYYYMMDD) + base strike + strike-INDEX offsets (width / center) + size. TradingView places
// each template's legs at fixed offsets in the series' strike list (verified against its builder):
//   long/short call|put, straddle: base · bull call / bear call: base, base+width · bear put / bull put: base, base−width
//   covered call / protective put: base + 100 shares per contract · short iron condor: base∓center, base∓(center+width)
// Returns null when the legs aren't one of these shapes exactly (custom mixes, unequal sizes, missing strikes) —
// callers then link the chain instead, so a link never shows a different strategy than ours.
function _ohStrikeList(ch) {
    return [...new Set([...(ch.calls || []), ...(ch.puts || [])].map(c => c.k))].sort((a, b) => a - b);
}
function _ohTvStrategy(symbol, exch, legs, strikes, sizeMul) {
    const ex = OH_TV_EXCH[exch];
    if (!ex || !Array.isArray(strikes) || !strikes.length) return null;
    const opt = (legs || []).filter(l => l.kind !== 'stock'), stock = (legs || []).filter(l => l.kind === 'stock');
    if (!opt.length || opt.length > 4 || stock.length > 1) return null;
    const occ = opt.map(l => /^([A-Z0-9]+?)(\d{6})([CP])(\d{8})$/.exec(String(l.cs || '')));
    if (occ.some(m => !m) || occ.some(m => m[1] !== occ[0][1] || m[2] !== occ[0][2])) return null;   // one series
    const q = opt[0].qty;
    if (opt.some(l => l.qty !== q)) return null;
    const ix = opt.map(l => strikes.indexOf(l.strike));
    if (ix.some(i => i < 0)) return null;
    const C = (l) => l.kind === 'call', P = (l) => l.kind === 'put', B = (l) => l.side > 0, S = (l) => l.side < 0;
    let tpl = null, base = null, p = {};
    if (stock.length) {   // stock + one option: 100 shares per contract, long stock
        const st = stock[0], o = opt[0];
        if (opt.length !== 1 || st.side <= 0 || st.qty !== 100 * q) return null;
        if (C(o) && S(o)) tpl = 'covered-call'; else if (P(o) && B(o)) tpl = 'protective-put'; else return null;
        base = ix[0];
    } else if (opt.length === 1) {
        const o = opt[0];
        tpl = (B(o) ? 'long-' : 'short-') + (C(o) ? 'call' : 'put'); base = ix[0];
    } else if (opt.length === 2) {
        const [a, b] = opt, [ia, ib] = ix;
        if (a.kind === b.kind && a.side !== b.side) {
            const buy = B(a) ? 0 : 1, sell = 1 - buy, iB = ix[buy], iS = ix[sell];
            if (C(a) && iS > iB) { tpl = 'bull-call-spread'; base = iB; p.width = iS - iB; }
            else if (C(a) && iB > iS) { tpl = 'bear-call-spread'; base = iS; p.width = iB - iS; }
            else if (P(a) && iB > iS) { tpl = 'bear-put-spread'; base = iB; p.width = iB - iS; }
            else if (P(a) && iS > iB) { tpl = 'bull-put-spread'; base = iS; p.width = iS - iB; }
            else return null;
        } else if (a.kind !== b.kind && B(a) && B(b) && ia === ib) { tpl = 'long-straddle'; base = ia; }
        else return null;
    } else if (opt.length === 4) {   // short iron condor, symmetric in strike-index space
        const o = opt.map((l, i) => ({ l, i: ix[i] })).sort((x, y) => x.i - y.i);
        const [lp, sp, sc, lc] = o;
        if (!(P(lp.l) && B(lp.l) && P(sp.l) && S(sp.l) && C(sc.l) && S(sc.l) && C(lc.l) && B(lc.l))) return null;
        const w = sp.i - lp.i, c2 = sc.i - sp.i;
        if (w < 1 || lc.i - sc.i !== w || c2 < 2 || c2 % 2) return null;
        tpl = 'short-iron-condor'; base = sp.i + c2 / 2; p.center = c2 / 2; p.width = w;
    } else return null;
    if (p.width != null && p.width < 1) return null;
    const m = occ[0], series = `${ex}:${symbol};${m[1]};20${m[2]}`;
    const qs = new URLSearchParams({ symbol: `${ex}:${symbol}`, template: tpl, series, strike: String(strikes[base]), size: String(Math.max(1, q * (sizeMul || 1))) });
    if (p.width != null) qs.set('width', String(p.width));
    if (p.center != null) qs.set('center', String(p.center));
    return `https://www.tradingview.com/options/strategies/handbook/?${qs.toString()}`;
}
// Card action: open THIS strategy, already built, in TradingView. A custom mix TradingView has no template for
// opens the chain instead (and says so) — never a different strategy than the card shows.
function _ohTvStratBtn(s) {
    const url = _ohTvStrategy(s.symbol, s.exch, s.legs, s.strikes, 1);
    if (url) return `<a class="oh-tv-btn oh-tv-strat" href="${_ohEsc(url)}" target="_blank" rel="noopener noreferrer" title="נפתח בבונה האסטרטגיות של TradingView עם אותה פקיעה, אותם מחירי מימוש ואותה כמות">פתח את האסטרטגיה ב-TradingView ↗</a>`;
    return `<a class="oh-tv-btn" href="${_ohEsc(_ohTvChain(s.symbol, s.exch))}" target="_blank" rel="noopener noreferrer" title="לשילוב רגליים מותאם אין תבנית מוכנה ב-TradingView — נפתחת שרשרת האופציות">שרשרת האופציות ב-TradingView ↗</a>`;
}
function _ohTvContract(cs) {   // OCC "AAPL270115C00340000" → TradingView "OPRA-AAPL270115C340.0"
    const m = /^([A-Z0-9]+?)(\d{6})([CP])(\d{8})$/.exec(String(cs || ''));
    if (!m) return null;
    const k = parseInt(m[4], 10) / 1000;
    return `https://www.tradingview.com/symbols/OPRA-${m[1]}${m[2]}${m[3]}${Number.isInteger(k) ? k.toFixed(1) : String(+k.toFixed(3))}/`;
}
const _ohTvLink = (url, label, cls) => url ? `<a class="oh-tv ${cls || ''}" href="${_ohEsc(url)}" target="_blank" rel="noopener noreferrer" title="פתיחה ב-TradingView">${label || 'TradingView'}</a>` : '';

// Greeks — every sensitivity FinxOptMath.greeksFull computes, with the unit the number is in.
// Position values = per-contract greek × 100 × quantity × side (stock legs carry delta only).
const OH_GREEKS = [
    { k: 'delta', sym: 'Δ', he: 'דלתא', unit: 'שינוי בשווי לכל $1 במניה (שווה ערך למספר מניות)', order: 1 },
    { k: 'gamma', sym: 'Γ', he: 'גמא', unit: 'שינוי בדלתא לכל $1 במניה', order: 2 },
    { k: 'theta', sym: 'Θ', he: 'תטא', unit: 'שחיקת ערך הזמן — $ ליום קלנדרי', order: 1 },
    { k: 'vega', sym: 'ν', he: 'וגה', unit: '$ לכל נקודת תנודתיות (1%)', order: 1 },
    { k: 'rho', sym: 'ρ', he: 'רו', unit: '$ לכל 1% בריבית', order: 1 },
    { k: 'lambda', sym: 'λ', he: 'למבדה (מינוף)', unit: '% שינוי בחוזה לכל 1% במניה — לחוזה בודד', order: 1, legOnly: true },
    { k: 'vanna', sym: 'Vanna', he: 'ואנה', unit: 'שינוי בדלתא לכל נקודת תנודתיות', order: 2 },
    { k: 'charm', sym: 'Charm', he: 'צ׳ארם', unit: 'שינוי בדלתא ליום', order: 2 },
    { k: 'vomma', sym: 'Vomma', he: 'וומה', unit: 'שינוי בוגה לכל נקודת תנודתיות', order: 2 },
    { k: 'veta', sym: 'Veta', he: 'וטה', unit: 'שינוי בוגה ליום', order: 2 },
    { k: 'speed', sym: 'Speed', he: 'ספיד', unit: 'שינוי בגמא לכל $1 במניה', order: 3 },
    { k: 'zomma', sym: 'Zomma', he: 'זומה', unit: 'שינוי בגמא לכל נקודת תנודתיות', order: 3 },
    { k: 'color', sym: 'Color', he: 'קולור', unit: 'שינוי בגמא ליום', order: 3 },
    { k: 'ultima', sym: 'Ultima', he: 'אולטימה', unit: 'שינוי בוומה לכל נקודת תנודתיות', order: 3 },
];
const OH_ORDER_HE = { 1: 'סדר ראשון', 2: 'סדר שני', 3: 'סדר שלישי' };
function _ohGreekFmt(k, v) {
    if (v == null || !isFinite(v)) return '—';
    if (k === 'theta' || k === 'vega' || k === 'rho') return _ohMoney(v, 2);
    if (k === 'lambda') return _OH_LRM + v.toFixed(2) + '×' + _OH_LRM;
    const a = Math.abs(v);
    const s = a === 0 ? '0' : k === 'delta' ? a.toFixed(1) : a >= 100 ? a.toFixed(0) : a >= 1 ? a.toFixed(2) : a.toPrecision(3);
    return _OH_LRM + (v < 0 ? '−' : v > 0 && k === 'delta' ? '+' : '') + s + _OH_LRM;
}
// Per-leg greeks for a priced strategy (position-scaled), plus the per-contract lambda.
function _ohLegGreeks(s) {
    const M = window.FinxOptMath;
    return s.legs.map(l => {
        const out = {};
        if (l.kind === 'stock') { OH_GREEKS.forEach(g => { out[g.k] = 0; }); out.delta = l.qty * l.side; out.lambda = 1; return out; }
        const f = M.greeksFull(l.kind, s.spot, l.strike, s.T, s.r, 0, l.iv || s.sigma);
        const m = 100 * l.qty * l.side;
        OH_GREEKS.forEach(g => { out[g.k] = g.k === 'lambda' ? f.lambda : (f[g.k] || 0) * m; });
        return out;
    });
}
function _ohGreeksHtml(s) {
    const main = ['delta', 'gamma', 'theta', 'vega', 'rho'].map(k => OH_GREEKS.find(g => g.k === k));
    const strip = `<div class="oh-greeks">${main.map(g => `<div class="oh-greek" title="${_ohEsc(g.he + ' — ' + g.unit)}"><span class="oh-greek-sym">${g.sym}</span><span class="oh-greek-name">${g.he}</span><b>${_ohGreekFmt(g.k, s.g[g.k])}</b></div>`).join('')}</div>`;
    const legs = _ohLegGreeks(s);
    const legHead = s.legs.map(l => `<th><bdi dir="ltr">${l.kind === 'stock' ? (l.side > 0 ? '+' : '−') + l.qty + ' sh' : (l.side > 0 ? '+' : '−') + l.qty + ' ' + (l.kind === 'call' ? 'C' : 'P') + l.strike}</bdi></th>`).join('');
    let lastOrder = 0;
    // Grouped by order (Γ is second-order even though the strip shows it next to Δ); sort is stable.
    const rows = OH_GREEKS.slice().sort((a, b) => a.order - b.order).map(g => {
        const head = g.order !== lastOrder ? `<tr class="oh-gorder"><td colspan="${3 + s.legs.length}">${OH_ORDER_HE[g.order]}</td></tr>` : '';
        lastOrder = g.order;
        return `${head}<tr><th><span class="oh-greek-sym">${g.sym}</span> ${g.he}</th><td class="oh-gtot">${g.legOnly ? '—' : _ohGreekFmt(g.k, s.g[g.k])}</td>${legs.map(lg => `<td>${_ohGreekFmt(g.k, lg[g.k])}</td>`).join('')}<td class="oh-gunit">${g.unit}</td></tr>`;
    }).join('');
    return `${strip}
        <details class="oh-greeks-all"><summary>כל מדדי הרגישות (Greeks) — לפוזיציה ולכל רגל</summary>
            <div class="oh-gtable-wrap"><table class="oh-gtable"><thead><tr><th>מדד</th><th>פוזיציה</th>${legHead}<th>יחידה</th></tr></thead><tbody>${rows}</tbody></table></div>
            <div class="oh-muted">מחושב במודל Black-Scholes לפי התנודתיות המשתמעת של כל חוזה, הריבית חסרת הסיכון ו-${s.dte} ימים לפקיעה.</div>
        </details>`;
}

let _ohTab = 'scan', _ohUniverse = 'value';
const _ohScanCache = {};                 // universe → { ts, rows }
let _ohScanRows = [], _ohScanBusy = false, _ohExtra = [];
let _ohRegime = null, _ohReports = null, _ohBook = null, _ohBookMarks = {};
let _ohIdeas = null, _ohIdeasKey = '';
let _ohBuilder = { symbol: '', chain: null, template: 'bull_call_spread', legs: [] };
const _ohCharts = {};
const _ohChains = {};                    // `${sym}|${epoch||''}` → { ts, d }
let _ohStratSeq = 0; const _ohStrats = {};   // id → priced strategy (for actions)

const _ohEsc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const _OH_LRM = '‎';
const _ohMoney = (v, dec = 0) => v == null || !isFinite(v) ? (v === Infinity ? 'ללא הגבלה' : v === -Infinity ? 'ללא הגבלה' : '—') : _OH_LRM + (v < 0 ? '−' : '') + '$' + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec }) + _OH_LRM;
const _ohPct = (v, dec = 1) => v == null || !isFinite(v) ? '—' : _OH_LRM + (v * 100).toFixed(dec) + '%' + _OH_LRM;
const _ohMove = (pct) => pct == null || !isFinite(pct) ? '—' : _OH_LRM + '±' + pct.toFixed(1) + '%' + _OH_LRM;
const _ohSigned = (v, dec = 1) => v == null || !isFinite(v) ? '—' : _OH_LRM + (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(dec) + '%' + _OH_LRM;
function _ohDate(iso) { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || '')); return m ? `${+m[3]}.${+m[2]}.${m[1].slice(2)}` : ''; }
const _ohR = () => (_ohRegime && _ohRegime.effr ? Math.round(_ohRegime.effr * 10) / 1000 : 0.04);

// ── page open / close (mirrors the other routed pages) ──
function openOptionsPage() {
    const page = document.getElementById('optionsPage');
    if (!page) return;
    const header = document.querySelector('.header'); if (header) header.style.display = 'none';
    const heroFold = document.querySelector('.hero-above-fold');
    if (heroFold) Array.from(heroFold.children).forEach(el => { if (el.id !== 'optionsPage') el.style.display = 'none'; });
    const grid = document.getElementById('clientsGrid'); if (grid) grid.style.display = 'none';
    const psh = document.querySelector('.portfolio-section-header'); if (psh) psh.style.display = 'none';
    page.classList.add('active');
    if (typeof _setActiveNav === 'function') _setActiveNav('options');
    // Opened from a URL (refresh, Back/Forward, deep link) → land on the tab + symbol it names.
    const q = new URLSearchParams(location.search);
    if (q.get('view') === 'options') {
        const tab = q.get('tab'), sym = _ohCleanSym(q.get('sym'));
        _ohTab = ['scan', 'ideas', 'builder', 'book'].includes(tab) ? tab : 'scan';
        if (_ohTab === 'builder' && sym && sym !== _ohBuilder.symbol) { _ohBuilder.symbol = sym; _ohBuilder.chain = null; _ohBuilder.legs = []; }
        if (_ohTab === 'ideas') _ohIdeasFocus = sym;
    }
    if (typeof updateURLState === 'function') updateURLState(_ohUrlParams());
    _ohRenderShell();
    _ohLoadRegime();
    _ohRenderTab();
    window.scrollTo(0, 0);
}
function closeOptionsPage() {
    const page = document.getElementById('optionsPage');
    if (!page) return;
    Object.keys(_ohCharts).forEach(_ohDestroyChart);
    page.classList.remove('active');
    page.innerHTML = '';
    const header = document.querySelector('.header'); if (header) header.style.display = '';
    const heroFold = document.querySelector('.hero-above-fold'); if (heroFold) Array.from(heroFold.children).forEach(el => { el.style.display = ''; });
    const grid = document.getElementById('clientsGrid'); if (grid) grid.style.display = '';
    const psh = document.querySelector('.portfolio-section-header'); if (psh) psh.style.display = '';
    if (typeof clearURLState === 'function') clearURLState();
    if (typeof _setActiveNav === 'function') _setActiveNav('dashboard');
}

function _ohRenderShell() {
    const page = document.getElementById('optionsPage');
    const tab = (t, label) => `<button class="tech-mkt-btn ${_ohTab === t ? 'active' : ''}" onclick="ohSetTab('${t}')">${label}</button>`;
    page.innerHTML = `
    <div dir="rtl" class="oh-page">
        <div class="macro-page-header"><h1 class="macro-main-title">אופציות ואסטרטגיות</h1></div>
        <div class="macro-content">
            <p class="oh-lead">סריקת אופציות שמתומחרות בזול ביחס לתנודתיות שהמניה באמת מראה, אסטרטגיות שמתאימות לנכס ולמצב השוק — ובנייה, ביצוע בתיק נייר או הפקת פקודה לברוקר.</p>
            <div class="oh-regime" id="ohRegime"><span class="oh-muted">טוען את מצב השוק…</span></div>
            <div class="tech-mkt oh-tabs">
                ${tab('scan', 'סורק אופציות')}${tab('ideas', 'אסטרטגיות מומלצות')}${tab('builder', 'בונה אסטרטגיה')}${tab('book', 'התיק שלי')}
            </div>
            <div id="ohBody"></div>
            <p class="oh-safety">ביצוע בתיק נייר בלבד — אין כאן העברת כסף אמיתי. "פקודה לברוקר" מפיקה פקודה מוכנה להעתקה לפלטפורמת המסחר שלך. הנתונים לתמיכה בהחלטות, לא ייעוץ השקעות.</p>
        </div>
    </div>`;
}
function ohSetTab(t) {
    _ohTab = t;
    document.querySelectorAll('#optionsPage .oh-tabs .tech-mkt-btn').forEach(b => b.classList.toggle('active', (b.getAttribute('onclick') || '').includes(`'${t}'`)));
    // One history entry per tab (with the builder's / focused symbol) so the browser's Back steps
    // through the tabs you visited and a refresh lands on the same tab. No-op while the router restores.
    if (typeof updateURLState === 'function') updateURLState(_ohUrlParams());
    _ohRenderTab();
}
// A ticker from the URL — anything that isn't a plain symbol is ignored.
function _ohCleanSym(v) { const x = String(v || '').trim().toUpperCase(); return /^[A-Z][A-Z0-9.\-]{0,11}$/.test(x) ? x : null; }
function _ohUrlParams() {
    const t = _ohTab;
    const sym = t === 'builder' ? (_ohBuilder.symbol || null) : t === 'ideas' ? (_ohIdeasFocus || null) : null;
    return { view: 'options', tab: t === 'scan' ? null : t, sym };
}
// Router hook (init.js syncViewToURL): the page is already open and Back/Forward changed tab/sym.
function _ohSyncToURL() {
    const q = new URLSearchParams(location.search);
    const tab = ['scan', 'ideas', 'builder', 'book'].includes(q.get('tab')) ? q.get('tab') : 'scan';
    const sym = _ohCleanSym(q.get('sym'));
    let changed = tab !== _ohTab;
    if (tab === 'builder' && sym && sym !== _ohBuilder.symbol) { _ohBuilder.symbol = sym; _ohBuilder.chain = null; _ohBuilder.legs = []; changed = true; }
    if (tab === 'ideas' && sym !== _ohIdeasFocus) { _ohIdeasFocus = sym; changed = true; }
    if (changed) ohSetTab(tab);
}
function _ohRenderTab() {
    Object.keys(_ohCharts).forEach(_ohDestroyChart);
    if (!_ohBody()) return;   // page was closed
    if (_ohTab === 'scan') _ohRenderScan();
    else if (_ohTab === 'ideas') _ohRenderIdeas();
    else if (_ohTab === 'builder') _ohRenderBuilder();
    else _ohRenderBook();
}
const _ohBody = () => document.getElementById('ohBody');

// ── market regime (FedWatch endpoint: rates + VIX + trend) ──
async function _ohLoadRegime() {
    const el = document.getElementById('ohRegime');
    try {
        if (!_ohRegime) { const r = await fetch('/api/fred?fedwatch=1'); if (r.ok) _ohRegime = await r.json(); }
    } catch (e) { /* the page works without it */ }
    if (!el) return;
    const g = (_ohRegime && _ohRegime.regime) || {};
    if (!_ohRegime) { el.innerHTML = '<span class="oh-muted">מצב השוק אינו זמין כרגע — הסריקה עובדת גם בלעדיו.</span>'; return; }
    const trend = _ohTrend();
    const vol = _ohMarketVol();
    const next = (_ohRegime.meetings || [])[0];
    const hike = next ? next.pMove.hike : 0, cut = next ? next.pMove.cut : 0;
    const fed = next ? (hike > cut ? `${_ohPct(hike, 0)} להעלאה ב-${_ohDate(next.date)}` : cut > 0.005 ? `${_ohPct(cut, 0)} להורדה ב-${_ohDate(next.date)}` : `ללא שינוי ב-${_ohDate(next.date)}`) : '—';
    el.innerHTML = `
        <span class="oh-rg-main"><bdi dir="ltr">${{ bull: 'Bullish', bear: 'Bearish', neutral: 'Neutral' }[trend]} · ${{ low: 'Low-IV', normal: 'Normal-IV', high: 'High-IV' }[vol]}</bdi></span>
        <span class="oh-rg"><b>S&amp;P 500</b> ${g.spyVs200Pct != null ? _ohSigned(g.spyVs200Pct) + ' מול ממוצע 200' : '—'}</span>
        <span class="oh-rg"><b>VIX</b> ${g.vix != null ? _OH_LRM + g.vix.toFixed(1) + _OH_LRM : '—'}${g.termStructure === 'backwardation' ? ' · מבנה הפוך' : ''}</span>
        <span class="oh-rg"><b>הפד</b> ${fed}</span>
        <span class="oh-rg"><b>ריבית חסרת סיכון</b> ${_OH_LRM}${(_ohRegime.effr || 0).toFixed(2)}%${_OH_LRM}</span>
        <button class="oh-link" onclick="navigateTo('macro')">פירוט ב-FedWatch</button>`;
}
function _ohTrend() { const p = _ohRegime && _ohRegime.regime && _ohRegime.regime.spyVs200Pct; return p == null ? 'neutral' : p >= 2 ? 'bull' : p <= -2 ? 'bear' : 'neutral'; }
function _ohMarketVol() { const v = _ohRegime && _ohRegime.regime && _ohRegime.regime.vix; return v == null ? 'normal' : v < 15 ? 'low' : v < 20 ? 'normal' : 'high'; }

// ── data helpers ──
// supabase-js has no request timeout — when the database stalls, an await would hang the page forever.
const _ohWithTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
// Used when the reports scores can't be read at all (database down, nothing cached on this device).
const OH_VALUE_FALLBACK = ['AAPL', 'MSFT', 'NVDA', 'AMZN', 'GOOGL', 'META', 'AVGO', 'TSLA', 'COST', 'NFLX', 'AMD', 'ADBE', 'QCOM', 'TXN', 'AMAT', 'MU', 'LRCX', 'CSCO', 'JPM', 'V', 'MA', 'UNH', 'LLY', 'XOM'];
let _ohReportsFallback = false;
async function _ohLoadReports() {
    if (_ohReports && Object.keys(_ohReports).length) return _ohReports;
    _ohReports = {}; _ohReportsFallback = false;
    try {
        if (typeof supabaseClient !== 'undefined' && supabaseClient) {
            const { data, error } = await _ohWithTimeout(supabaseClient.from('company_reports').select('symbol,company_name,sector,score,next_earnings').eq('market', 'us').not('score', 'is', null).order('score', { ascending: false }).limit(300), 6000);
            if (error) throw error;
            for (const r of data || []) _ohReports[r.symbol] = r;
            if (data && data.length) { try { localStorage.setItem('oh_reports_v1', JSON.stringify({ ts: Date.now(), rows: data })); } catch (e) { } }
        }
    } catch (e) {
        // Database slow/unreachable → last scores seen on this device (≤3 days), so the scan still works.
        try { const c = JSON.parse(localStorage.getItem('oh_reports_v1') || 'null'); if (c && Date.now() - c.ts < 3 * 86400000) for (const r of c.rows || []) _ohReports[r.symbol] = r; } catch (e2) { }
        console.warn('[Options] report scores unavailable:', e && e.message, '— cached rows:', Object.keys(_ohReports).length);
    }
    if (!Object.keys(_ohReports).length) _ohReportsFallback = true;
    return _ohReports;
}
function _ohHeldShares() {
    const out = {};
    for (const c of (typeof clients !== 'undefined' && clients) || []) for (const h of c.holdings || []) {
        const t = String(h.ticker || '').toUpperCase();
        if (!t || /\.TA$|^\d+$/.test(t) || h.currency === 'ILS' || !(h.shares > 0)) continue;
        out[t] = (out[t] || 0) + h.shares;
    }
    return out;
}
async function _ohUniverseSymbols(u) {
    if (u === 'etf') return OH_ETFS.slice();
    if (u === 'holdings') return Object.keys(_ohHeldShares()).slice(0, 24);
    const rep = await _ohLoadReports();
    const strong = Object.values(rep).filter(r => r.score >= 65).slice(0, 36).map(r => r.symbol);
    return strong.length ? strong : OH_VALUE_FALLBACK.slice();
}
async function _ohFetchScan(symbols) {
    const chunks = [];
    for (let i = 0; i < symbols.length; i += 12) chunks.push(symbols.slice(i, i + 12));
    const parts = await Promise.all(chunks.map(c => fetch(`/api/technicals?mode=optscan&symbols=${encodeURIComponent(c.join(','))}&r=${_ohR()}`)
        .then(r => r.ok ? r.json() : { results: c.map(s => ({ symbol: s, ok: false, reason: 'error' })) })
        .catch(() => ({ results: c.map(s => ({ symbol: s, ok: false, reason: 'error' })) }))));
    return parts.flatMap(p => p.results || []);
}
async function _ohChain(symbol, epoch) {
    const key = `${symbol}|${epoch || ''}`;
    const c = _ohChains[key];
    if (c && Date.now() - c.ts < 5 * 60 * 1000) return c.d;
    const r = await fetch(`/api/technicals?mode=options&symbol=${encodeURIComponent(symbol)}&r=${_ohR()}${epoch ? '&date=' + epoch : ''}`);
    const d = await r.json();
    if (!r.ok || d.error) throw new Error(d.error || 'chain failed');
    _ohChains[key] = { ts: Date.now(), d };
    return d;
}

// Direction the fundamentals + price action point to — the input the strategy matcher starts from.
function _ohAssetBias(row) {
    const rep = (_ohReports || {})[row.symbol];
    const score = rep ? rep.score : null, v = row.val || {};
    if (score != null && score >= 70 && ((v.fromHighPct != null && v.fromHighPct <= -10) || (v.vs200Pct != null && v.vs200Pct <= 0))) return { bias: 'bull', why: `חברה חזקה (ציון ${score}) במחיר מוזל — ${_ohSigned(v.fromHighPct)} מהשיא` };
    if (v.vs200Pct != null && v.vs200Pct > 3 && (score == null || score >= 55)) return { bias: 'bull', why: `מגמה עולה — ${_ohSigned(v.vs200Pct)} מעל ממוצע 200 יום` };
    if (v.vs200Pct != null && v.vs200Pct < -3 && score != null && score < 45) return { bias: 'bear', why: `מגמה יורדת וציון דוחות חלש (${score})` };
    return { bias: 'neutral', why: 'אין כיוון מובהק במחיר או בדוחות' };
}

// ═════ SCANNER ═════
function _ohRenderScan() {
    const seg = (u, label) => `<button class="tech-mkt-btn ${_ohUniverse === u ? 'active' : ''}" onclick="ohSetUniverse('${u}')">${label}</button>`;
    _ohBody().innerHTML = `
        <div class="oh-card">
            <div class="oh-toolbar">
                <div class="tech-mkt oh-uni">${seg('value', 'חברות חזקות במחיר מוזל')}${seg('holdings', 'האחזקות שלי')}${seg('etf', 'מדדים ו-ETF')}</div>
                <div class="oh-search"><input id="ohScanAdd" type="search" autocomplete="off" placeholder="הוסף נכס לסריקה — סימול או שם חברה" oninput="_ohSuggest(this.value,'scan')" onkeydown="if(event.key==='Enter')ohAddToScan(this.value)"><div class="oh-sugg" id="ohSugg-scan" hidden></div></div>
            </div>
            <div class="oh-legend">IV = התנודתיות שמגולמת במחיר האופציה. HV = התנודתיות שהמניה הראתה בפועל. אופציה "זולה" = IV נמוך מ-HV — השוק מתמחר פחות תזוזה ממה שהמניה עושה בפועל.</div>
            <div id="ohScanOut"></div>
        </div>`;
    _ohRunScan(false);
}
function ohSetUniverse(u) { _ohUniverse = u; _ohRenderScan(); }
async function _ohRunScan(force) {
    const out = document.getElementById('ohScanOut');
    if (!out) return;
    const cached = _ohScanCache[_ohUniverse];
    if (cached && !force && Date.now() - cached.ts < 10 * 60 * 1000) { _ohScanRows = cached.rows; _ohPaintScan(); return; }
    if (_ohScanBusy) return;
    _ohScanBusy = true;
    out.innerHTML = '<div class="oh-loading"><div class="rep-spinner"></div>סורק שרשראות אופציות… (עד כחצי דקה ל-36 נכסים)</div>';
    try {
        await _ohLoadReports();
        const syms = [...new Set([...(await _ohUniverseSymbols(_ohUniverse)), ..._ohExtra])];
        if (!syms.length) { out.innerHTML = `<div class="oh-empty">${_ohUniverse === 'holdings' ? 'אין בתיקים שלך מניות או קרנות אמריקאיות שנסחרות עליהן אופציות.' : 'אין נכסים לסריקה.'}</div>`; return; }
        const rows = await _ohFetchScan(syms);
        _ohScanRows = rows;
        _ohScanCache[_ohUniverse] = { ts: Date.now(), rows };
        _ohPaintScan();
    } catch (e) {
        out.innerHTML = '<div class="oh-empty">הסריקה נכשלה כרגע — נסה שוב בעוד רגע.</div>';
    } finally { _ohScanBusy = false; }
}
function _ohRankRows(rows) {
    const rep = _ohReports || {};
    return rows.filter(r => r.ok).map(r => {
        const s = rep[r.symbol] ? rep[r.symbol].score : null, v = r.val || {};
        const discount = v.fromHighPct != null ? Math.min(40, Math.max(0, -v.fromHighPct)) / 40 : 0;
        const cheapIv = r.ivhv != null ? Math.max(0, Math.min(1, (1.3 - r.ivhv) / 0.7)) : 0;
        return { ...r, _score: s, _rank: (s != null ? s / 100 : 0.5) * 0.45 + discount * 0.3 + cheapIv * 0.25 };
    }).sort((a, b) => b._rank - a._rank);
}
function _ohPaintScan() {
    const out = document.getElementById('ohScanOut');
    if (!out) return;
    const ok = _ohRankRows(_ohScanRows);
    const bad = _ohScanRows.filter(r => !r.ok);
    if (!ok.length) { out.innerHTML = '<div class="oh-empty">לא נמצאו שרשראות אופציות לנכסים האלה.</div>'; return; }
    const ivChip = (r) => r.ivRegime ? `<span class="oh-iv oh-iv-${r.ivRegime}">${OH_IV_HE[r.ivRegime]} <b>${_OH_LRM}${r.ivhv.toFixed(2)}${_OH_LRM}</b></span>` : '—';
    const cheapTxt = (r) => r.cheap && r.cheap.length ? r.cheap.slice(0, 2).map(c => { const u = _ohTvContract(c.cs); const lbl = `<bdi dir="ltr">${c.type === 'call' ? 'Call' : 'Put'} ${c.k}</bdi>`; return `<span class="oh-cheap">${u ? `<a class="oh-tv-inline" href="${_ohEsc(u)}" target="_blank" rel="noopener noreferrer" title="החוזה ב-TradingView">${lbl}</a>` : lbl} · IV ${_ohPct(c.iv, 0)} · Δ${_OH_LRM}${c.delta != null ? c.delta.toFixed(2) : '—'}${_OH_LRM}</span>`; }).join('') : '<span class="oh-muted">—</span>';
    const earn = (r) => r.val && r.val.earnings ? `<span class="${r.earningsInWindow ? 'oh-earn-in' : 'oh-muted'}">${_ohDate(r.val.earnings)}${r.earningsInWindow ? ' · בתוך תקופת האופציה' : ''}</span>` : '—';
    const rowsHtml = ok.map(r => {
        const v = r.val || {};
        return `<tr>
            <td class="oh-sym"><b>${_ohEsc(r.symbol)}</b><small><bdi>${_ohEsc(v.name || '')}</bdi></small></td>
            <td>${_ohMoney(r.price, 2)}<small class="${v.changePct >= 0 ? 'oh-up' : 'oh-down'}">${_ohSigned(v.changePct, 2)}</small></td>
            <td>${r._score != null ? r._score : '—'}</td>
            <td>${_ohSigned(v.fromHighPct)}<small>${v.fwdPe != null ? 'מכפיל עתידי ' + v.fwdPe : ''}</small></td>
            <td>${_ohPct(r.atmIV)}<small>HV ${_ohPct(r.hvLow)}</small></td>
            <td>${ivChip(r)}</td>
            <td>${_ohMove(r.expMovePct)}<small>עד ${_ohDate(r.expiry)}</small></td>
            <td>${earn(r)}</td>
            <td>${cheapTxt(r)}</td>
            <td class="oh-act"><button class="oh-btn" onclick="ohIdeasFor('${_ohEsc(r.symbol)}')">אסטרטגיות</button><button class="oh-btn oh-btn-ghost" onclick="ohOpenBuilder('${_ohEsc(r.symbol)}')">בונה</button>${_ohTvLink(_ohTvChain(r.symbol, v.exchange), 'TradingView', 'oh-tv-btn')}</td>
        </tr>`;
    }).join('');
    const cards = ok.map(r => {
        const v = r.val || {};
        return `<div class="oh-scard">
            <div class="oh-scard-top"><b>${_ohEsc(r.symbol)}</b><span class="oh-scard-name"><bdi>${_ohEsc(v.name || '')}</bdi></span><span class="oh-scard-px">${_ohMoney(r.price, 2)}</span></div>
            <div class="oh-scard-mid">${ivChip(r)}<span>IV ${_ohPct(r.atmIV)} · HV ${_ohPct(r.hvLow)}</span></div>
            <div class="oh-scard-meta"><span>ציון ${r._score != null ? r._score : '—'}</span><span>מהשיא ${_ohSigned(v.fromHighPct)}</span><span>תנועה צפויה ${_ohMove(r.expMovePct)}</span></div>
            ${r.earningsInWindow ? `<div class="oh-earn-in">דוחות ב-${_ohDate(v.earnings)} — בתוך תקופת האופציה</div>` : ''}
            ${r.cheap && r.cheap.length ? `<div class="oh-scard-cheap">אופציות זולות: ${cheapTxt(r)}</div>` : ''}
            <div class="oh-scard-act"><button class="oh-btn" onclick="ohIdeasFor('${_ohEsc(r.symbol)}')">אסטרטגיות</button><button class="oh-btn oh-btn-ghost" onclick="ohOpenBuilder('${_ohEsc(r.symbol)}')">בונה</button>${_ohTvLink(_ohTvChain(r.symbol, v.exchange), 'TradingView', 'oh-tv-btn')}</div>
        </div>`;
    }).join('');
    out.innerHTML = `
        <div class="oh-scan-head"><span>${ok.length} נכסים · ממוינים לפי חוזק הדוחות, ההנחה מהשיא וזול האופציות${_ohReportsFallback && _ohUniverse === 'value' ? ' · <span class="oh-earn-in">ציוני הדוחות אינם זמינים כרגע — מוצגת רשימת מניות גדולות</span>' : ''}</span><button class="gm-refresh" title="סרוק מחדש" onclick="_ohRunScan(true)">⟳</button></div>
        <div class="oh-table-wrap"><table class="oh-table">
            <thead><tr><th>נכס</th><th>מחיר</th><th>ציון דוחות</th><th>מהשיא (52ש׳)</th><th>IV / HV</th><th>אופציות</th><th>תנועה צפויה</th><th>דוחות</th><th>אופציות זולות</th><th></th></tr></thead>
            <tbody>${rowsHtml}</tbody></table></div>
        <div class="oh-scards">${cards}</div>
        ${bad.length ? `<div class="oh-muted oh-skipped">ללא שרשרת אופציות: ${bad.map(r => _ohEsc(r.symbol)).join(', ')}</div>` : ''}`;
}
async function ohAddToScan(raw) {
    const sym = String(raw || '').trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9.-]{0,9}$/.test(sym)) return;
    if (!_ohExtra.includes(sym)) _ohExtra.push(sym);
    const inp = document.getElementById('ohScanAdd'); if (inp) inp.value = '';
    _ohHideSugg('scan');
    _ohRunScan(true);
}

// Symbol suggestions (US listings via the app's search) for the scanner + builder inputs.
let _ohSuggT = null;
function _ohSuggest(q, where) {
    clearTimeout(_ohSuggT);
    const box = document.getElementById('ohSugg-' + where);
    if (!box) return;
    if (!q || q.trim().length < 1) { box.hidden = true; return; }
    _ohSuggT = setTimeout(async () => {
        const res = (typeof _searchUsSymbols === 'function') ? await _searchUsSymbols(q) : [];
        const pick = where === 'scan' ? 'ohAddToScan' : 'ohOpenBuilder';
        box.innerHTML = res.slice(0, 7).map(r => `<button type="button" onclick="${pick}('${_ohEsc(r.symbol)}')"><b>${_ohEsc(r.symbol)}</b> <span>${_ohEsc(r.name)}</span></button>`).join('') || '<div class="oh-muted">לא נמצא</div>';
        box.hidden = false;
    }, 250);
}
function _ohHideSugg(where) { const b = document.getElementById('ohSugg-' + where); if (b) b.hidden = true; }

// ═════ STRATEGY CONSTRUCTION ═════
function _ohPick(chain, type, targetDelta, opts) {
    const list = (type === 'call' ? chain.calls : chain.puts).filter(c => c.mid > 0 && c.delta != null && c.iv && (c.spreadPct == null || c.spreadPct <= 0.35)
        && (!opts || ((opts.above == null || c.k > opts.above) && (opts.below == null || c.k < opts.below))));
    if (!list.length) return null;
    return list.reduce((b, c) => Math.abs(Math.abs(c.delta) - targetDelta) < Math.abs(Math.abs(b.delta) - targetDelta) ? c : b, list[0]);
}
function _ohLeg(c, side, qty) { return { kind: c.type, side, qty: qty || 1, strike: c.k, premium: c.mid, iv: c.iv, cs: c.cs, bid: c.bid, ask: c.ask }; }
function _ohBuildLegs(tpl, ch) {
    const S = ch.price, L = [];
    const atm = (type) => (type === 'call' ? ch.calls : ch.puts).filter(c => c.mid > 0 && c.iv).reduce((b, c) => (!b || Math.abs(c.k - S) < Math.abs(b.k - S) ? c : b), null);
    switch (tpl) {
        case 'long_call': { const c = _ohPick(ch, 'call', 0.55); if (c) L.push(_ohLeg(c, 1)); break; }
        case 'long_put': { const c = _ohPick(ch, 'put', 0.5); if (c) L.push(_ohLeg(c, 1)); break; }
        case 'bull_call_spread': { const a = _ohPick(ch, 'call', 0.5); const b = a && _ohPick(ch, 'call', 0.25, { above: a.k }); if (a && b) L.push(_ohLeg(a, 1), _ohLeg(b, -1)); break; }
        case 'bear_put_spread': { const a = _ohPick(ch, 'put', 0.5); const b = a && _ohPick(ch, 'put', 0.25, { below: a.k }); if (a && b) L.push(_ohLeg(a, 1), _ohLeg(b, -1)); break; }
        case 'bull_put_spread': { const s = _ohPick(ch, 'put', 0.3); const b = s && _ohPick(ch, 'put', 0.15, { below: s.k }); if (s && b) L.push(_ohLeg(s, -1), _ohLeg(b, 1)); break; }
        case 'bear_call_spread': { const s = _ohPick(ch, 'call', 0.3); const b = s && _ohPick(ch, 'call', 0.15, { above: s.k }); if (s && b) L.push(_ohLeg(s, -1), _ohLeg(b, 1)); break; }
        case 'cash_secured_put': { const s = _ohPick(ch, 'put', 0.3); if (s) L.push(_ohLeg(s, -1)); break; }
        case 'covered_call': { const s = _ohPick(ch, 'call', 0.3); if (s) L.push({ kind: 'stock', side: 1, qty: 100, premium: S }, _ohLeg(s, -1)); break; }
        case 'protective_put': { const p = _ohPick(ch, 'put', 0.3); if (p) L.push({ kind: 'stock', side: 1, qty: 100, premium: S }, _ohLeg(p, 1)); break; }
        case 'iron_condor': {
            const sp = _ohPick(ch, 'put', 0.2), sc = _ohPick(ch, 'call', 0.2);
            const lp = sp && _ohPick(ch, 'put', 0.1, { below: sp.k }), lc = sc && _ohPick(ch, 'call', 0.1, { above: sc.k });
            if (!(sp && sc && lp && lc && sp.k < sc.k)) break;
            // Same distances, made symmetric in strike-index space around the at-the-money strike — the shape
            // TradingView's iron-condor template builds, so "open in TradingView" shows these exact four
            // contracts. If a symmetric contract is missing/illiquid, keep the delta picks as they are.
            const K = _ohStrikeList(ch);
            const ok = (c) => c && c.mid > 0 && c.iv && (c.spreadPct == null || c.spreadPct <= 0.35);
            const at = (arr, k) => arr.find(c => c.k === k && ok(c));
            const a = K.reduce((bi, k, i) => (Math.abs(k - S) < Math.abs(K[bi] - S) ? i : bi), 0);
            const ip = K.indexOf(sp.k), ic = K.indexOf(sc.k);
            const cen = Math.max(1, Math.round((ic - ip) / 2));
            const wid = Math.max(1, Math.round(((ip - K.indexOf(lp.k)) + (K.indexOf(lc.k) - ic)) / 2));
            const q = [a - cen - wid, a - cen, a + cen, a + cen + wid];
            const sym = q.every(i => i >= 0 && i < K.length) ? [at(ch.puts, K[q[0]]), at(ch.puts, K[q[1]]), at(ch.calls, K[q[2]]), at(ch.calls, K[q[3]])] : [];
            if (sym.length === 4 && sym.every(Boolean) && K[q[1]] < S && K[q[2]] > S) L.push(_ohLeg(sym[0], 1), _ohLeg(sym[1], -1), _ohLeg(sym[2], -1), _ohLeg(sym[3], 1));
            else L.push(_ohLeg(lp, 1), _ohLeg(sp, -1), _ohLeg(sc, -1), _ohLeg(lc, 1));
            break;
        }
        case 'long_straddle': { const c = atm('call'); const p = c && (ch.puts.find(x => x.k === c.k && x.mid > 0 && x.iv)); if (c && p) L.push(_ohLeg(c, 1), _ohLeg(p, 1)); break; }
    }
    return L;
}
// Price + analyze a set of legs on a chain → the object every card/action works from.
function _ohPrice(symbol, tpl, legs, ch, extra) {
    const M = window.FinxOptMath;
    const optLegs = legs.filter(l => l.kind !== 'stock');
    const sigma = optLegs.length ? optLegs.reduce((s, l) => s + (l.iv || 0), 0) / optLegs.length : 0.3;
    const a = M.analyze(legs, { spot: ch.price, sigma, T: ch.T, r: ch.r || _ohR() });
    const g = M.strategyGreeks(legs, ch.price, ch.T, ch.r || _ohR(), 0);
    const collateral = tpl === 'cash_secured_put' ? legs[0].strike * 100 : null;
    const id = 'ohs' + (++_ohStratSeq);
    _ohStrats[id] = Object.assign({ id, symbol, tpl, legs, expiry: ch.expiry, expiryEpoch: ch.expiryEpoch, dte: ch.dte, T: ch.T, spot: ch.price, r: ch.r || _ohR(), sigma, a, g, collateral, exch: (ch.val || {}).exchange, strikes: _ohStrikeList(ch) }, extra || {});
    return _ohStrats[id];
}

// Which templates fit an asset + the market (ordered best → fallback).
function _ohTemplatesFor(row, held) {
    const { bias } = _ohAssetBias(row);
    const iv = row.ivRegime || 'fair';
    const marketBear = _ohTrend() === 'bear';
    let t;
    if (bias === 'bull') t = iv === 'cheap' ? ['long_call', 'bull_call_spread'] : iv === 'fair' ? ['bull_call_spread', 'cash_secured_put'] : ['cash_secured_put', 'bull_put_spread'];
    else if (bias === 'bear') t = iv === 'cheap' ? ['long_put', 'bear_put_spread'] : iv === 'fair' ? ['bear_put_spread', 'bear_call_spread'] : ['bear_call_spread', 'bear_put_spread'];
    else t = iv === 'rich' ? (held >= 100 ? ['covered_call', 'iron_condor'] : ['iron_condor', 'bull_put_spread']) : iv === 'cheap' ? (row.earningsInWindow ? ['long_straddle', 'bull_call_spread'] : ['bull_call_spread', 'long_straddle']) : ['iron_condor', 'bull_call_spread'];
    if (held >= 100 && (bias === 'bear' || marketBear)) t.unshift('protective_put');
    return t;
}
function _ohWhy(row, tpl, held) {
    const parts = [_ohAssetBias(row).why];
    if (row.ivhv != null) parts.push(`האופציות ${OH_IV_HE[row.ivRegime]} (IV/HV ${_OH_LRM}${row.ivhv.toFixed(2)}${_OH_LRM})`);
    if (row.earningsInWindow) parts.push(`דוחות ב-${_ohDate(row.val.earnings)} בתוך התקופה`);
    if (held >= 100 && (tpl === 'covered_call' || tpl === 'protective_put')) parts.push(`מוחזקות ${held} מניות בתיקים שלך`);
    const sellsPremium = ['bull_put_spread', 'bear_call_spread', 'cash_secured_put', 'iron_condor', 'covered_call'].includes(tpl);
    if (_ohMarketVol() === 'high' && sellsPremium) parts.push('תנודתיות שוק גבוהה — מכירת פרמיה עם סיכון מוגדר');
    return parts.join(' · ');
}

// ═════ RECOMMENDED STRATEGIES ═════
let _ohIdeasFocus = null;
function ohIdeasFor(symbol) { _ohIdeasFocus = symbol; ohSetTab('ideas'); }
async function _ohRenderIdeas() {
    const body = _ohBody();
    body.innerHTML = `<div class="oh-card"><div class="oh-loading"><div class="rep-spinner"></div>בונה אסטרטגיות על שרשראות האופציות החיות…</div></div>`;
    try {
        if (!_ohScanRows.length) {   // ideas need a scan — run the active universe first
            await _ohLoadReports();
            const rows = await _ohFetchScan(await _ohUniverseSymbols(_ohUniverse));
            _ohScanRows = rows; _ohScanCache[_ohUniverse] = { ts: Date.now(), rows };
        }
        let ranked = _ohRankRows(_ohScanRows);
        if (_ohIdeasFocus) {
            let f = ranked.find(r => r.symbol === _ohIdeasFocus);
            if (!f) { const one = (await _ohFetchScan([_ohIdeasFocus]))[0]; if (one && one.ok) { f = _ohRankRows([one])[0]; } }
            ranked = f ? [f, ...ranked.filter(r => r.symbol !== f.symbol)] : ranked;
        }
        const top = ranked.slice(0, _ohIdeasFocus ? 4 : 6);
        const held = _ohHeldShares();
        const cards = await Promise.all(top.map(async (row) => {
            try {
                const ch = await _ohChain(row.symbol);
                const h = held[row.symbol] || 0;
                const tpls = _ohTemplatesFor(row, h);
                const built = [];
                for (const tpl of tpls) { const legs = _ohBuildLegs(tpl, ch); if (legs.length) built.push(_ohPrice(row.symbol, tpl, legs, ch, { why: _ohWhy(row, tpl, h), name: (row.val || {}).name })); if (built.length >= (row.symbol === _ohIdeasFocus ? 2 : 1)) break; }
                return built;
            } catch (e) { return []; }
        }));
        const flat = cards.flat();
        const focusNote = _ohIdeasFocus ? `<div class="oh-focus">אסטרטגיות ל-<b>${_ohEsc(_ohIdeasFocus)}</b> ראשונות <button class="oh-link" onclick="ohIdeasFor(null)">הצג את כל ההמלצות</button></div>` : '';
        body.innerHTML = `<div class="oh-ideas-head">${focusNote}<span class="oh-muted">כל אסטרטגיה בנויה מחוזים אמיתיים בשרשרת (מחיר אמצע), בפקיעה הקרובה ל-35 יום. מצב השוק: ${OH_DIR_HE[_ohTrend() === 'bull' ? 'bull' : _ohTrend() === 'bear' ? 'bear' : 'neutral']}, תנודתיות ${{ low: 'נמוכה', normal: 'רגילה', high: 'גבוהה' }[_ohMarketVol()]}.</span></div>
            <div class="oh-ideas">${flat.length ? flat.map(s => _ohStratCard(s, true)).join('') : '<div class="oh-empty">לא ניתן היה לבנות אסטרטגיות מהשרשראות כרגע.</div>'}</div>`;
        flat.forEach(s => _ohDrawPayoff(s, 'ohc-' + s.id, false));
    } catch (e) {
        body.innerHTML = '<div class="oh-card"><div class="oh-empty">טעינת האסטרטגיות נכשלה — נסה שוב בעוד רגע.</div></div>';
    }
}

function _ohLegText(l, s) {
    if (l.kind === 'stock') return `${l.side > 0 ? 'קנייה' : 'מכירה'} ${l.qty} מניות ${_ohEsc(s.symbol)} · ${_ohMoney(l.premium, 2)}`;
    return `${l.side > 0 ? 'קנייה' : 'מכירה'} ${l.qty} × <bdi dir="ltr">${_ohEsc(s.symbol)} ${l.kind === 'call' ? 'Call' : 'Put'} ${l.strike}</bdi> · ${_ohMoney(l.premium, 2)} ${_ohTvLink(_ohTvContract(l.cs), 'TradingView', 'oh-tv-sm')}`;
}
function _ohStratCard(s, withBuilderBtn) {
    const meta = OH_STRATS[s.tpl] || { he: 'אסטרטגיה מותאמת', en: 'Custom', dir: 'neutral' };
    const a = s.a, net = a.netPremium;
    const be = a.breakevens.length ? a.breakevens.map(b => _ohMoney(b, 2)).join(' / ') : '—';
    return `<div class="oh-strat" id="${s.id}">
        <div class="oh-strat-head">
            <div><b class="oh-strat-name">${meta.he}</b> <bdi dir="ltr" class="oh-strat-en">${meta.en}</bdi></div>
            <div class="oh-strat-sub"><b>${_ohEsc(s.symbol)}</b>${s.name ? ' · <bdi>' + _ohEsc(s.name) + '</bdi>' : ''} · פקיעה ${_ohDate(s.expiry)} (${s.dte} ימים) · <span class="oh-dir oh-dir-${meta.dir}">${OH_DIR_HE[meta.dir]}</span> · ${_ohTvLink(_ohTvChain(s.symbol, s.exch), 'שרשרת האופציות ב-TradingView')}</div>
        </div>
        ${s.why ? `<div class="oh-why">${s.why}</div>` : ''}
        <ul class="oh-legs">${s.legs.map(l => `<li>${_ohLegText(l, s)}</li>`).join('')}</ul>
        <div class="oh-metrics">
            <div><span>${net >= 0 ? 'עלות (Debit)' : 'זיכוי (Credit)'}</span><b>${_ohMoney(Math.abs(net))}</b></div>
            <div><span>רווח מקסימלי</span><b class="oh-up">${_ohMoney(a.maxProfit)}</b></div>
            <div><span>הפסד מקסימלי</span><b class="oh-down">${a.maxLoss === -Infinity ? 'ללא הגבלה' : _ohMoney(a.maxLoss)}</b></div>
            <div><span>נקודת איזון</span><b>${be}</b></div>
            <div><span>סיכוי לרווח</span><b>${a.pop != null ? _ohPct(a.pop, 0) : '—'}</b></div>
            ${s.collateral ? `<div><span>בטחונות נדרשים</span><b>${_ohMoney(s.collateral)}</b></div>` : ''}
        </div>
        ${_ohGreeksHtml(s)}
        <div class="oh-chart"><canvas id="ohc-${s.id}"></canvas></div>
        <div class="oh-actions">
            <button class="oh-btn" onclick="ohPaperOpen('${s.id}')">ביצוע בתיק נייר</button>
            <button class="oh-btn oh-btn-ghost" onclick="ohTicket('${s.id}')">פקודה לברוקר</button>
            ${withBuilderBtn ? `<button class="oh-btn oh-btn-ghost" onclick="ohOpenBuilder('${_ohEsc(s.symbol)}','${s.tpl}')">התאמה בבונה</button>` : ''}
            ${_ohTvStratBtn(s)}
        </div>
        <div class="oh-panel" id="ohp-${s.id}" hidden></div>
    </div>`;
}

function _ohDestroyChart(id) { try { _ohCharts[id] && _ohCharts[id].destroy(); } catch (e) { } delete _ohCharts[id]; }
function _ohDrawPayoff(s, canvasId, withToday) {
    const cv = document.getElementById(canvasId);
    if (!cv || typeof Chart === 'undefined') return;
    _ohDestroyChart(canvasId);
    const M = window.FinxOptMath;
    const lo = s.spot * 0.7, hi = s.spot * 1.3, N = 80;
    const xs = Array.from({ length: N + 1 }, (_, i) => lo + (hi - lo) * i / N);
    const exp = xs.map(x => ({ x, y: M.payoffAtExpiry(s.legs, x) }));
    const ds = [{ label: 'בפקיעה', data: exp, borderColor: '#e4e4ee', borderWidth: 2, pointRadius: 0, tension: 0,
        fill: { target: 'origin', above: 'rgba(16,185,129,0.18)', below: 'rgba(239,68,68,0.16)' } }];
    if (withToday) {
        const tNow = s.T, val0 = M.netPremium(s.legs);
        const today = xs.map(x => ({ x, y: s.legs.reduce((acc, l) => { const m = (l.kind === 'stock' ? 1 : 100) * l.qty * l.side; return acc + m * (l.kind === 'stock' ? x : M.bs(l.kind, x, l.strike, tNow, s.r, 0, l.iv || s.sigma).price); }, 0) - val0 }));
        ds.push({ label: 'היום', data: today, borderColor: '#00e5ff', borderWidth: 1.6, borderDash: [5, 4], pointRadius: 0, fill: false });
    }
    ds.push({ label: 'מחיר נוכחי', data: [{ x: s.spot, y: 0 }], type: 'scatter', pointRadius: 5, pointBackgroundColor: '#facc15', borderColor: '#facc15' });
    _ohCharts[canvasId] = new Chart(cv, {
        type: 'line', data: { datasets: ds },
        options: {
            responsive: true, maintainAspectRatio: false, animation: false, parsing: false,
            interaction: { mode: 'nearest', intersect: false, axis: 'x' },
            plugins: { legend: { display: withToday, labels: { color: '#cfd8e3', boxWidth: 14 } },
                tooltip: { rtl: true, callbacks: { title: (it) => 'מחיר ' + _ohMoney(it[0].parsed.x, 2), label: (c) => `${c.dataset.label}: ${_ohMoney(c.parsed.y)}` } } },
            scales: {
                // The canvas is RTL — LRM-isolated labels keep "−$500" from rendering as "$500−".
                x: { type: 'linear', min: lo, max: hi, ticks: { color: '#9fb0c0', maxTicksLimit: 6, callback: (v) => _ohMoney(v) }, grid: { color: 'rgba(255,255,255,0.05)' } },
                y: { ticks: { color: '#9fb0c0', maxTicksLimit: 5, callback: (v) => _ohMoney(v) }, grid: { color: (c) => c.tick.value === 0 ? 'rgba(255,255,255,0.35)' : 'rgba(255,255,255,0.05)' } },
            },
        },
    });
}

// ═════ BUILDER ═════
function ohOpenBuilder(symbol, tpl) {
    _ohHideSugg('builder'); _ohHideSugg('scan');
    _ohBuilder.symbol = String(symbol || '').toUpperCase();
    if (tpl) _ohBuilder.template = tpl;
    _ohBuilder.chain = null; _ohBuilder.legs = [];
    ohSetTab('builder');
}
async function _ohRenderBuilder() {
    const b = _ohBuilder;
    if (!_ohBody()) return;   // left the page while the chain was loading
    const opts = Object.entries(OH_STRATS).map(([k, v]) => `<option value="${k}" ${b.template === k ? 'selected' : ''}>${v.he} — ${v.en}</option>`).join('') + `<option value="custom" ${b.template === 'custom' ? 'selected' : ''}>מותאמת אישית</option>`;
    _ohBody().innerHTML = `
        <div class="oh-card">
            <div class="oh-bld-row">
                <div class="oh-search"><label>נכס</label><input id="ohBldSym" type="search" autocomplete="off" value="${_ohEsc(b.symbol)}" placeholder="סימול או שם חברה, לדוגמה AAPL" oninput="_ohSuggest(this.value,'builder')" onkeydown="if(event.key==='Enter')ohOpenBuilder(this.value)"><div class="oh-sugg" id="ohSugg-builder" hidden></div></div>
                <div><label>פקיעה</label><select id="ohBldExp" onchange="ohBuilderExpiry(this.value)" ${b.chain ? '' : 'disabled'}>${b.chain ? b.chain.expirations.filter(e => e.dte >= 1).map(e => `<option value="${e.epoch}" ${e.epoch === b.chain.expiryEpoch ? 'selected' : ''}>${_ohDate(e.date)} · ${e.dte} ימים</option>`).join('') : '<option>—</option>'}</select></div>
                <div><label>אסטרטגיה</label><select id="ohBldTpl" onchange="ohBuilderTemplate(this.value)">${opts}</select></div>
            </div>
            <div id="ohBldOut">${b.symbol ? '<div class="oh-loading"><div class="rep-spinner"></div>טוען שרשרת אופציות…</div>' : '<div class="oh-empty">בחר נכס כדי לבנות אסטרטגיה — אפשר גם מכפתור "בונה" בסורק.</div>'}</div>
        </div>`;
    if (!b.symbol) return;
    try {
        if (!b.chain || b.chain.symbol !== b.symbol) {
            b.chain = await _ohChain(b.symbol);
            if (b.chain.noOptions) { const o = document.getElementById('ohBldOut'); if (o) o.innerHTML = `<div class="oh-empty">ל-${_ohEsc(b.symbol)} אין אופציות נסחרות (למשל מניות בת״א).</div>`; return; }
            b.legs = [];
            _ohRenderBuilder();
            return;
        }
        if (!b.legs.length) b.legs = b.template === 'custom' ? _ohBuildLegs('long_call', b.chain) : _ohBuildLegs(b.template, b.chain);
        _ohPaintBuilder();
    } catch (e) {
        const out = document.getElementById('ohBldOut');
        if (out) out.innerHTML = `<div class="oh-empty">לא ניתן לטעון שרשרת אופציות ל-${_ohEsc(b.symbol)} — בדוק את הסימול או נסה שוב.</div>`;
    }
}
async function ohBuilderExpiry(epoch) {
    const b = _ohBuilder;
    try { b.chain = await _ohChain(b.symbol, +epoch); b.legs = []; _ohRenderBuilder(); } catch (e) { }
}
function ohBuilderTemplate(t) { _ohBuilder.template = t; if (t !== 'custom') { _ohBuilder.legs = []; } _ohRenderBuilder(); }
function _ohPaintBuilder() {
    const b = _ohBuilder, ch = b.chain, out = document.getElementById('ohBldOut');
    if (!out) return;
    const strikes = (type) => (type === 'call' ? ch.calls : ch.puts).filter(c => c.mid > 0).map(c => c.k);
    const legRows = b.legs.map((l, i) => l.kind === 'stock'
        ? `<div class="oh-leg-ed"><select onchange="ohLegEdit(${i},'side',this.value)"><option value="1" ${l.side > 0 ? 'selected' : ''}>קנייה</option><option value="-1" ${l.side < 0 ? 'selected' : ''}>מכירה</option></select><span class="oh-leg-kind">מניות</span><span></span><input type="number" min="1" max="10000" value="${l.qty}" onchange="ohLegEdit(${i},'qty',this.value)"><span class="oh-muted">@ ${_ohMoney(l.premium, 2)}</span><button class="oh-x" title="הסר" onclick="ohLegRemove(${i})">✕</button></div>`
        : `<div class="oh-leg-ed"><select onchange="ohLegEdit(${i},'side',this.value)"><option value="1" ${l.side > 0 ? 'selected' : ''}>קנייה</option><option value="-1" ${l.side < 0 ? 'selected' : ''}>מכירה</option></select>
            <select onchange="ohLegEdit(${i},'kind',this.value)"><option value="call" ${l.kind === 'call' ? 'selected' : ''}>Call</option><option value="put" ${l.kind === 'put' ? 'selected' : ''}>Put</option></select>
            <select onchange="ohLegEdit(${i},'strike',this.value)">${strikes(l.kind).map(k => `<option value="${k}" ${k === l.strike ? 'selected' : ''}>${k}</option>`).join('')}</select>
            <input type="number" min="1" max="100" value="${l.qty}" onchange="ohLegEdit(${i},'qty',this.value)" title="חוזים">
            <span class="oh-muted">${_ohMoney(l.premium, 2)} · IV ${_ohPct(l.iv, 0)} ${_ohTvLink(_ohTvContract(l.cs), 'TradingView', 'oh-tv-sm')}</span><button class="oh-x" title="הסר" onclick="ohLegRemove(${i})">✕</button></div>`).join('');
    const s = b.legs.length ? _ohPrice(b.symbol, b.template === 'custom' ? 'custom' : b.template, b.legs.map(l => ({ ...l })), ch, { name: (ch.val || {}).name }) : null;
    out.innerHTML = `
        <div class="oh-bld-quote"><b>${_ohEsc(b.symbol)}</b> <bdi>${_ohEsc((ch.val || {}).name || '')}</bdi> · ${_ohMoney(ch.price, 2)} · HV20 ${_ohPct(ch.hv20)} · פקיעה ${_ohDate(ch.expiry)} · ${_ohTvLink(_ohTvChain(b.symbol, (ch.val || {}).exchange), 'שרשרת האופציות ב-TradingView')}</div>
        <div class="oh-legs-ed">${legRows || '<div class="oh-muted">אין רגליים</div>'}</div>
        <div class="oh-leg-add"><button class="oh-btn oh-btn-ghost" onclick="ohLegAdd('call')">+ Call</button><button class="oh-btn oh-btn-ghost" onclick="ohLegAdd('put')">+ Put</button><button class="oh-btn oh-btn-ghost" onclick="ohLegAdd('stock')">+ 100 מניות</button></div>
        ${s ? _ohStratCard(s, false).replace('<div class="oh-chart">', '<div class="oh-chart oh-chart-lg">') : ''}`;
    if (s) _ohDrawPayoff(s, 'ohc-' + s.id, true);
}
function ohLegEdit(i, field, val) {
    const b = _ohBuilder, l = b.legs[i]; if (!l) return;
    b.template = 'custom'; const sel = document.getElementById('ohBldTpl'); if (sel) sel.value = 'custom';
    if (field === 'side') l.side = +val > 0 ? 1 : -1;
    else if (field === 'qty') l.qty = Math.max(1, Math.min(l.kind === 'stock' ? 10000 : 100, parseInt(val, 10) || 1));
    else if (field === 'kind' || field === 'strike') {
        const kind = field === 'kind' ? val : l.kind;
        const list = kind === 'call' ? b.chain.calls : b.chain.puts;
        const k = field === 'strike' ? +val : l.strike;
        const c = list.filter(x => x.mid > 0).reduce((best, x) => (!best || Math.abs(x.k - k) < Math.abs(best.k - k) ? x : best), null);
        if (c) Object.assign(l, _ohLeg(c, l.side, l.qty));
    }
    _ohPaintBuilder();
}
function ohLegAdd(kind) {
    const b = _ohBuilder; if (!b.chain) return;
    b.template = 'custom'; const sel = document.getElementById('ohBldTpl'); if (sel) sel.value = 'custom';
    if (b.legs.length >= 6) { if (typeof showToast === 'function') showToast('עד 6 רגליים באסטרטגיה', 'info'); return; }
    if (kind === 'stock') b.legs.push({ kind: 'stock', side: 1, qty: 100, premium: b.chain.price });
    else { const c = _ohPick(b.chain, kind, 0.5); if (c) b.legs.push(_ohLeg(c, 1)); }
    _ohPaintBuilder();
}
function ohLegRemove(i) { _ohBuilder.legs.splice(i, 1); _ohBuilder.template = 'custom'; _ohPaintBuilder(); }

// ═════ EXECUTION: paper book + broker ticket ═════
function _ohPanel(id) { const p = document.getElementById('ohp-' + id); if (p) { p.hidden = false; } return p; }
function ohPaperOpen(id) {
    const s = _ohStrats[id], p = _ohPanel(id); if (!s || !p) return;
    const pfs = ((typeof clients !== 'undefined' && clients) || []).map(c => `<option value="${c.id}">${_ohEsc(c.name)}</option>`).join('');
    p.innerHTML = `
        <div class="oh-exec">
            <div class="oh-exec-row"><label>כמות (יחידות אסטרטגיה)</label><input type="number" id="ohq-${id}" min="1" max="100" value="1" oninput="_ohExecPreview('${id}')"></div>
            <div class="oh-exec-row"><label>שיוך לתיק (אופציונלי)</label><select id="ohpf-${id}"><option value="">ללא</option>${pfs}</select></div>
            <div class="oh-exec-sum" id="ohsum-${id}"></div>
            <div class="oh-exec-btns"><button class="oh-btn" id="ohgo-${id}" onclick="ohPaperConfirm('${id}')">אשר ביצוע בתיק נייר</button><button class="oh-btn oh-btn-ghost" onclick="document.getElementById('ohp-${id}').hidden=true">ביטול</button></div>
            <div class="oh-muted">הביצוע מתבצע במחירי האמצע הנוכחיים ונשמר ב"התיק שלי" — לא משפיע על המזומן או על האחזקות בתיקים.</div>
        </div>`;
    _ohExecPreview(id);
}
function _ohExecPreview(id) {
    const s = _ohStrats[id], el = document.getElementById('ohsum-' + id), q = Math.max(1, Math.min(100, parseInt((document.getElementById('ohq-' + id) || {}).value, 10) || 1));
    if (!s || !el) return;
    const net = s.a.netPremium * q;
    el.innerHTML = `${net >= 0 ? 'עלות כוללת' : 'זיכוי כולל'}: <b>${_ohMoney(Math.abs(net))}</b> · הפסד מקסימלי: <b>${s.a.maxLoss === -Infinity ? 'ללא הגבלה' : _ohMoney(s.a.maxLoss * q)}</b>${s.collateral ? ` · בטחונות: <b>${_ohMoney(s.collateral * q)}</b>` : ''}`;
}
async function ohPaperConfirm(id) {
    const s = _ohStrats[id]; if (!s) return;
    const btn = document.getElementById('ohgo-' + id);
    const q = Math.max(1, Math.min(100, parseInt((document.getElementById('ohq-' + id) || {}).value, 10) || 1));
    const pfRaw = (document.getElementById('ohpf-' + id) || {}).value;
    if (typeof ensureSupabaseReady !== 'function' || !(await ensureSupabaseReady())) { if (typeof showToast === 'function') showToast('אין כרגע חיבור לשרת — נסה שוב בעוד רגע.', 'error'); return; }
    if (btn) { btn.disabled = true; btn.textContent = 'מבצע…'; }
    const legs = s.legs.map(l => ({ kind: l.kind, side: l.side, qty: l.qty, strike: l.strike != null ? l.strike : null, premium: +(+l.premium).toFixed(4), iv: l.iv || null, cs: l.cs || null }));
    const row = {
        symbol: s.symbol, strategy: s.tpl, legs, quantity: q,
        open_value: +s.a.netPremium.toFixed(2), underlying_open: s.spot, expiry: s.expiry,
        portfolio_id: pfRaw ? +pfRaw : null, notes: s.why ? String(s.why).replace(/<[^>]+>/g, '').slice(0, 480) : null,
    };
    try {
        const { error } = await _ohWithTimeout(supabaseClient.from('options_positions').insert(row), 15000);
        if (error) throw error;
        _ohBook = null;
        const p = document.getElementById('ohp-' + id);
        if (p) p.innerHTML = `<div class="oh-ok">בוצע בתיק הנייר: ${q} × ${(OH_STRATS[s.tpl] || {}).he || 'אסטרטגיה'} על ${_ohEsc(s.symbol)}. <button class="oh-link" onclick="ohSetTab('book')">לתיק שלי</button></div>`;
        if (typeof showToast === 'function') showToast('האסטרטגיה נוספה לתיק הנייר', 'success');
    } catch (e) {
        console.warn('[Options] paper insert failed:', e && e.message);
        if (btn) { btn.disabled = false; btn.textContent = 'אשר ביצוע בתיק נייר'; }
        if (typeof showToast === 'function') showToast('השמירה נכשלה — נסה שוב.', 'error');
    }
}

function _ohOcc(l, s) {   // human order line: BUY 1 AAPL 15JAN27 340 CALL
    const d = new Date(s.expiry + 'T12:00:00Z');
    const mon = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'][d.getUTCMonth()];
    const dd = String(d.getUTCDate()).padStart(2, '0') + mon + String(d.getUTCFullYear()).slice(2);
    if (l.kind === 'stock') return `${l.side > 0 ? 'BUY' : 'SELL'} ${l.qty} ${s.symbol} SHARES`;
    return `${l.side > 0 ? 'BUY' : 'SELL'} ${l.qty} ${s.symbol} ${dd} ${l.strike} ${l.kind.toUpperCase()}${l.cs ? '   (OCC ' + l.cs + ')' : ''}`;
}
async function ohTicket(id) {
    const s = _ohStrats[id], p = _ohPanel(id); if (!s || !p) return;
    const optLegs = s.legs.filter(l => l.kind !== 'stock');
    const perShare = optLegs.length ? Math.abs(optLegs.reduce((acc, l) => acc + l.side * l.qty * l.premium, 0)) / Math.max(1, optLegs[0].qty) : 0;
    const kind = s.a.netPremium >= 0 ? 'DEBIT' : 'CREDIT';
    const lines = [
        `${s.symbol} — ${(OH_STRATS[s.tpl] || {}).en || 'Custom'} — qty 1`,
        ...s.legs.map(l => _ohOcc(l, s)),
        `ORDER: LIMIT ${perShare.toFixed(2)} ${kind} (net, per share) · TIF: DAY`,
    ];
    const text = lines.join('\n');
    let brokerHtml = '<div class="oh-muted">אין ברוקר מחובר לשליחה ישירה — העתק את הפקודה לפלטפורמת המסחר שלך (כל ברוקר שתומך בפקודות אופציות מרובות רגליים).</div>';
    try {
        if (typeof supabaseClient !== 'undefined' && supabaseClient && supabaseConnected) {
            const { data } = await supabaseClient.from('broker_connections').select('id,broker,label,status,account_mode').eq('status', 'CONNECTED');
            const live = (data || []).find(c => c.broker !== 'PAPER');
            if (live && typeof _taBrokerAdapter === 'function') brokerHtml = `<button class="oh-btn" onclick="ohSendBroker('${id}',${live.id})">שלח ל-${_ohEsc(live.label || live.broker)}</button><div class="oh-muted" id="ohbr-${id}"></div>`;
        }
    } catch (e) { /* ticket still works */ }
    p.innerHTML = `
        <div class="oh-exec">
            <pre class="oh-ticket" id="oht-${id}" dir="ltr">${_ohEsc(text)}</pre>
            <div class="oh-exec-btns"><button class="oh-btn" onclick="ohCopyTicket('${id}')">העתק פקודה</button><button class="oh-btn oh-btn-ghost" onclick="document.getElementById('ohp-${id}').hidden=true">סגור</button></div>
            ${brokerHtml}
            <div class="oh-muted">מחיר הגבול = מחיר האמצע הנוכחי. בדוק אותו מול הציטוט בברוקר לפני שליחה.</div>
        </div>`;
}
function ohCopyTicket(id) {
    const el = document.getElementById('oht-' + id); if (!el) return;
    const t = el.textContent;
    const done = () => { if (typeof showToast === 'function') showToast('הפקודה הועתקה', 'success'); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(t).then(done).catch(() => { _ohSelect(el); });
    else _ohSelect(el);
}
function _ohSelect(el) { const r = document.createRange(); r.selectNodeContents(el); const s = window.getSelection(); s.removeAllRanges(); s.addRange(r); }
async function ohSendBroker(id, connId) {
    const s = _ohStrats[id], msg = document.getElementById('ohbr-' + id); if (!s) return;
    try {
        const { data } = await supabaseClient.from('broker_connections').select('*').eq('id', connId).maybeSingle();
        const res = await _taBrokerAdapter(data).placeOrder({ side: s.a.netPremium >= 0 ? 'BUY' : 'SELL', qtyLabel: '1 × ' + ((OH_STRATS[s.tpl] || {}).en || 'strategy'), symbol: s.symbol, price: Math.abs(s.a.netPremium) / 100, legs: s.legs });
        if (msg) msg.textContent = res && res.message ? res.message : 'לא התקבלה תשובה מהברוקר.';
    } catch (e) { if (msg) msg.textContent = 'השליחה לברוקר נכשלה — השתמש בפקודה המועתקת.'; }
}

// ═════ PAPER BOOK ═════
async function _ohRenderBook() {
    const body = _ohBody();
    body.innerHTML = '<div class="oh-card"><div class="oh-loading"><div class="rep-spinner"></div>טוען את תיק האופציות…</div></div>';
    if (typeof ensureSupabaseReady !== 'function' || !(await ensureSupabaseReady())) { body.innerHTML = '<div class="oh-card"><div class="oh-empty">אין כרגע חיבור לשרת — נסה שוב בעוד רגע.</div></div>'; return; }
    try {
        const { data, error } = await _ohWithTimeout(supabaseClient.from('options_positions').select('*').order('status', { ascending: false }).order('opened_at', { ascending: false }).limit(60), 15000);
        if (error) throw error;
        _ohBook = data || [];
    } catch (e) { body.innerHTML = `<div class="oh-card"><div class="oh-empty">${e && e.message === 'timeout' ? 'שרת הנתונים לא מגיב כרגע — התיק יוצג כשהחיבור יחזור.' : 'טעינת התיק נכשלה — נסה שוב בעוד רגע.'} <button class="oh-link" onclick="_ohRenderBook()">נסה שוב</button></div></div>`; return; }
    const open = _ohBook.filter(x => x.status === 'open'), closed = _ohBook.filter(x => x.status === 'closed');
    if (!_ohBook.length) { body.innerHTML = '<div class="oh-card"><div class="oh-empty">עוד אין אסטרטגיות בתיק הנייר. בחר אסטרטגיה בלשונית "אסטרטגיות מומלצות" או בנה אחת ב"בונה", ולחץ "ביצוע בתיק נייר".</div></div>'; return; }
    body.innerHTML = `<div class="oh-card">
        <div class="oh-book-sum" id="ohBookSum"><span class="oh-muted">מתמחר את הפוזיציות הפתוחות…</span></div>
        <div class="oh-book">${open.map(x => _ohBookRow(x)).join('')}</div>
        ${closed.length ? `<div class="oh-sub">סגורות</div><div class="oh-book">${closed.map(x => _ohBookRow(x)).join('')}</div>` : ''}
    </div>`;
    await _ohMarkBook(open);
}
function _ohBookRow(x) {
    const meta = OH_STRATS[x.strategy] || { he: 'אסטרטגיה מותאמת', en: 'Custom' };
    const pf = x.portfolio_id && typeof clients !== 'undefined' ? (clients.find(c => c.id === x.portfolio_id) || {}).name : '';
    const legs = (x.legs || []).map(l => l.kind === 'stock' ? `${l.side > 0 ? '+' : '−'}${l.qty} מניות` : `<bdi dir="ltr">${l.side > 0 ? '+' : '−'}${l.qty} ${l.kind === 'call' ? 'C' : 'P'}${l.strike}</bdi>`).join(' · ');
    const closedPart = x.status === 'closed' ? `<span class="${x.realized_pnl >= 0 ? 'oh-up' : 'oh-down'}">רווח/הפסד ממומש ${_ohMoney(x.realized_pnl)}</span>` : `<span id="ohm-${x.id}" class="oh-muted">…</span>`;
    return `<div class="oh-brow ${x.status === 'closed' ? 'oh-brow-closed' : ''}">
        <div class="oh-brow-main"><b>${_ohEsc(x.symbol)}</b> ${meta.he} <bdi dir="ltr" class="oh-strat-en">${meta.en}</bdi> · ${x.quantity}× · פקיעה ${_ohDate(x.expiry)}${pf ? ' · ' + _ohEsc(pf) : ''} · <span id="ohtv-${x.id}">${_ohTvLink(_ohTvChain(x.symbol), 'TradingView', 'oh-tv-sm')}</span></div>
        <div class="oh-brow-legs">${legs} · נפתח ב-${_ohDate(String(x.opened_at).slice(0, 10))} ב-${_ohMoney(x.open_value * x.quantity)} ${x.open_value >= 0 ? 'עלות' : 'זיכוי'}</div>
        ${x.status === 'open' ? `<div class="oh-brow-greeks" id="ohg-${x.id}"></div>` : ''}
        <div class="oh-brow-pnl">${closedPart}
            ${x.status === 'open' ? `<button class="oh-btn oh-btn-ghost" id="ohcl-${x.id}" onclick="ohCloseBook(${x.id})" disabled>סגור במחיר נוכחי</button>` : `<button class="oh-x" title="מחק מההיסטוריה" onclick="ohDeleteBook(${x.id})">✕</button>`}</div>
    </div>`;
}
// Current value (what closing would bring) per strategy unit: Σ side·qty·mult·mid_now.
async function _ohMarkBook(open) {
    let totalPnl = 0, priced = 0;
    const groups = {};
    for (const x of open) { const k = x.symbol + '|' + x.expiry; (groups[k] = groups[k] || []).push(x); }
    await Promise.all(Object.entries(groups).map(async ([k, rows]) => {
        const [sym, exp] = k.split('|');
        let ch = null;
        try {
            const first = await _ohChain(sym);
            const e = (first.expirations || []).find(z => z.date === exp);
            ch = e ? (e.epoch === first.expiryEpoch ? first : await _ohChain(sym, e.epoch)) : null;
            const expired = exp < new Date().toISOString().slice(0, 10);
            for (const x of rows) {
                let val = 0, ok = true;
                for (const l of x.legs || []) {
                    const m = (l.kind === 'stock' ? 1 : 100) * l.qty * l.side;
                    let px;
                    if (l.kind === 'stock') px = first.price;
                    else if (expired || !ch) px = l.kind === 'call' ? Math.max(0, first.price - l.strike) : Math.max(0, l.strike - first.price);   // settled at intrinsic
                    else { const c = (l.kind === 'call' ? ch.calls : ch.puts).find(z => z.cs === l.cs) || (l.kind === 'call' ? ch.calls : ch.puts).find(z => z.k === l.strike); px = c ? c.mid : null; }
                    if (px == null) { ok = false; break; }
                    val += m * px;
                }
                const el = document.getElementById('ohm-' + x.id), btn = document.getElementById('ohcl-' + x.id);
                if (!ok) { if (el) el.textContent = 'אין מחיר עדכני לרגל אחת'; continue; }
                const pnl = (val - x.open_value) * x.quantity;
                _ohBookMarks[x.id] = val; totalPnl += pnl; priced++;
                if (el) { el.className = pnl >= 0 ? 'oh-up' : 'oh-down'; el.innerHTML = `שווי ${_ohMoney(val * x.quantity)} · רווח/הפסד ${_ohMoney(pnl)}${expired ? ' · פג תוקף' : ''}`; }
                // Live position greeks — each leg at its CURRENT implied vol on today's chain.
                const gEl = document.getElementById('ohg-' + x.id);
                if (gEl && ch && !expired) {
                    const legsNow = (x.legs || []).map(l => {
                        if (l.kind === 'stock') return l;
                        const c = (l.kind === 'call' ? ch.calls : ch.puts).find(z => z.cs === l.cs) || (l.kind === 'call' ? ch.calls : ch.puts).find(z => z.k === l.strike);
                        return Object.assign({}, l, { iv: (c && c.iv) || l.iv || 0.3 });
                    });
                    const g = window.FinxOptMath.strategyGreeks(legsNow, first.price, ch.T, ch.r || _ohR(), 0);
                    gEl.innerHTML = ['delta', 'gamma', 'theta', 'vega', 'rho'].map(k => { const m = OH_GREEKS.find(z => z.k === k); return `<span title="${_ohEsc(m.he + ' — ' + m.unit)}"><b>${m.sym}</b> ${_ohGreekFmt(k, g[k] * x.quantity)}</span>`; }).join('');
                }
                // TradingView: the position itself, pre-built in its strategy builder (same series, strikes, size).
                const tvEl = document.getElementById('ohtv-' + x.id);
                if (tvEl && ch && !expired) { const u = _ohTvStrategy(sym, (first.val || {}).exchange, x.legs, _ohStrikeList(ch), x.quantity); if (u) tvEl.innerHTML = _ohTvLink(u, 'האסטרטגיה ב-TradingView', 'oh-tv-sm'); }
                if (btn) btn.disabled = false;
            }
        } catch (e) { rows.forEach(x => { const el = document.getElementById('ohm-' + x.id); if (el) el.textContent = 'התמחור נכשל כרגע'; }); }
    }));
    const sum = document.getElementById('ohBookSum');
    if (sum) sum.innerHTML = open.length ? `${open.length} פוזיציות פתוחות · רווח/הפסד פתוח: <b class="${totalPnl >= 0 ? 'oh-up' : 'oh-down'}">${_ohMoney(totalPnl)}</b>${priced < open.length ? ' <span class="oh-muted">(חלק מהפוזיציות לא תומחרו)</span>' : ''}` : 'אין פוזיציות פתוחות.';
}
async function ohCloseBook(id) {
    const x = (_ohBook || []).find(z => z.id === id), val = _ohBookMarks[id];
    if (!x || val == null) return;
    if (!confirm(`לסגור את ${x.symbol} במחיר הנוכחי? רווח/הפסד: ${((val - x.open_value) * x.quantity).toFixed(0)}$`)) return;
    if (!(await ensureSupabaseReady())) { if (typeof showToast === 'function') showToast('אין כרגע חיבור לשרת', 'error'); return; }
    const { error } = await supabaseClient.from('options_positions').update({ status: 'closed', close_value: +val.toFixed(2), realized_pnl: +((val - x.open_value) * x.quantity).toFixed(2), closed_at: new Date().toISOString() }).eq('id', id);
    if (error) { if (typeof showToast === 'function') showToast('הסגירה נכשלה — נסה שוב', 'error'); return; }
    if (typeof showToast === 'function') showToast('הפוזיציה נסגרה', 'success');
    _ohRenderBook();
}
async function ohDeleteBook(id) {
    if (!confirm('למחוק את הפוזיציה הסגורה מההיסטוריה?')) return;
    if (!(await ensureSupabaseReady())) return;
    const { error } = await supabaseClient.from('options_positions').delete().eq('id', id).eq('status', 'closed');
    if (!error) _ohRenderBook();
}

if (typeof window !== 'undefined') {
    Object.assign(window, { openOptionsPage, closeOptionsPage, ohSetTab, ohSetUniverse, ohAddToScan, ohIdeasFor, ohOpenBuilder, ohBuilderExpiry, ohBuilderTemplate,
        ohLegEdit, ohLegAdd, ohLegRemove, ohPaperOpen, ohPaperConfirm, ohTicket, ohCopyTicket, ohSendBroker, ohCloseBook, ohDeleteBook, _ohRunScan, _ohSuggest, _ohExecPreview });
}
