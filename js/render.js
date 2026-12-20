// ========== RENDER - DOM Rendering (Summary, Exposure, Client Cards) ==========

// ── Summary bar: cached async data ──
let _cachedRealizedPnl = null;
let _cachedDivYield = null;
let _realizedPnlLoading = false;

// Concise label for a bond holding — security number / ticker, never the full name
function _conciseBondLabel(h) {
    const t = (h.ticker || '').trim();
    const isGenerated = /^BOND_\d/i.test(t);
    if (t && !isGenerated) {
        if (/^\d{4,9}$/.test(t)) return t;                 // Israeli security number
        if (t.length <= 10) return t.toUpperCase();        // short symbol (TLT, VGLT, IL_CPI_1)
    }
    const name = (h.name || '').trim();
    const lastWord = name.split(/\s+/).pop();              // e.g. "Galil 0523" → "0523"
    if (lastWord && lastWord.length <= 10) return lastWord;
    return name.length > 10 ? name.slice(0, 10) + '…' : (name || 'אג"ח');
}

// Returns the currently filtered client list (mirrors filter logic in filters.js)
function _getFilteredClients() {
    if (typeof activeFilters === 'undefined' || typeof clients === 'undefined') return [];
    const noFilter = (!activeFilters.risk || activeFilters.risk === 'all')
        && (!activeFilters.asset || activeFilters.asset === 'all')
        && (!activeFilters.sector || activeFilters.sector === 'all')
        && (activeFilters.sizeMin === null && activeFilters.sizeMax === null)
        && (!activeFilters.search || activeFilters.search === '');
    if (noFilter) return clients;
    return clients.filter(c => {
        if (activeFilters.risk && activeFilters.risk !== 'all' && c.risk !== activeFilters.risk) return false;
        if (activeFilters.asset && activeFilters.asset !== 'all') {
            const hasType = activeFilters.asset === 'stocks'
                ? c.holdings.some(h => h.type === 'stock')
                : c.holdings.some(h => h.type === 'bond');
            if (!hasType) return false;
        }
        if (activeFilters.sector && activeFilters.sector !== 'all') {
            if (!c.holdings.some(h => h.sector === activeFilters.sector)) return false;
        }
        if (activeFilters.sizeMin !== null && c.portfolioValue < activeFilters.sizeMin) return false;
        if (activeFilters.sizeMax !== null && c.portfolioValue >= activeFilters.sizeMax) return false;
        if (activeFilters.search) {
            const q = activeFilters.search.toLowerCase();
            const nameMatch = c.name.toLowerCase().includes(q);
            const tickerMatch = c.holdings.some(h => h.ticker.toLowerCase().includes(q) || h.name.toLowerCase().includes(q));
            if (!nameMatch && !tickerMatch) return false;
        }
        return true;
    });
}

// Async loader: fetches realized P/L from all portfolio transactions
async function _loadRealizedPnlAsync() {
    if (_realizedPnlLoading || typeof supaFetchTransactions !== 'function') return;
    _realizedPnlLoading = true;
    try {
        let totalRealized = 0;
        for (const c of clients) {
            const txs = await supaFetchTransactions(c.id);
            if (txs && txs.length) {
                txs.forEach(t => {
                    if (t.realizedPnl) totalRealized += t.realizedPnl;
                });
            }
        }
        _cachedRealizedPnl = totalRealized;
        _realizedPnlLoading = false;
        // Re-render summary bar with updated data
        renderSummaryBar();
    } catch (e) {
        _realizedPnlLoading = false;
        console.warn('[renderSummaryBar] Could not load realized P/L:', e.message);
    }
}

// ── Currency toggle state ──
let _displayCurrency = 'USD';

// ── FX-adjusted return toggle ──
// When ON: cost basis for USD holdings is adjusted by the USD/ILS rate change
// since purchase date, reflecting true ILS-investor returns.
let _fxAdjustedReturn = false;

function setFxAdjusted(checked) {
    _fxAdjustedReturn = !!checked;
    renderSummaryBar();
    renderClientCards();
}

// FX-adjusted return calculator — wraps calcPortfolioReturn.
// When _fxAdjustedReturn is ON, USD cost basis is inflated by the ratio of
// (current USD/ILS rate) / (purchase-time rate estimate) so that USD depreciation
// against ILS reduces the apparent return for an ILS investor.
function _calcReturn(client) {
    if (!_fxAdjustedReturn) return calcPortfolioReturn(client);
    const currentRate = (typeof _fxRates !== 'undefined' && _fxRates.USDILS > 0)
        ? _fxRates.USDILS
        : (typeof FX_HARDCODED_USDILS !== 'undefined' ? FX_HARDCODED_USDILS : 3.65);
    // Basis = the ₪ price the portfolio's dollars were actually bought at (real weighted avg of
    // recorded ILS→USD conversions). When there's NO recorded conversion history we do NOT invent
    // a rate — refRate falls back to the current rate so fxFactor = 1 (no adjustment), and the
    // FX-adjusted return equals the true return rather than a fabricated one.
    const basis = (typeof getPortfolioAvgUsdRate === 'function') ? getPortfolioAvgUsdRate(client) : { rate: null, real: false };
    const refRate = (basis && basis.real && basis.rate > 0) ? basis.rate : currentRate;
    // FX factor for an ILS investor: value in ₪ now / ₪ paid = r_now / r_buy.
    // Dollar DOWN (r_now < r_buy) → factor < 1 → return correctly REDUCED.
    const fxFactor = currentRate / refRate;
    const fxAdj = (cur) => (typeof getFxRate === 'function') ? getFxRate(cur || 'USD', 'USD') : 1;
    // Adjust the VALUE of USD holdings by the FX move (not the cost) — that's what
    // makes a falling dollar shrink the return instead of inflating it.
    const totalValue = client.holdings.reduce((s, h) => {
        const v = (h.value || 0) * fxAdj(h.currency);
        const isUSD = (h.currency || 'USD').toUpperCase() === 'USD';
        return s + (isUSD ? v * fxFactor : v);
    }, 0);
    const totalCost = client.holdings.reduce((s, h) => s + (h.costBasis || 0) * fxAdj(h.currency), 0);
    const profit = totalValue - totalCost;
    const returnPct = totalCost > 0 ? (profit / totalCost * 100) : 0;
    return { totalValue, totalCost, profit, returnPct };
}

// The portfolio's DISPLAY value (USD). When FX-adjusted is ON, the USD holdings are
// re-valued by the FX move (a falling dollar shrinks them) and cash is added back —
// so the AUM / portfolio value reflects the same basis as the FX-adjusted return.
function _clientDisplayValue(c) {
    if (!c) return 0;
    if (!_fxAdjustedReturn) return c.portfolioValue || 0;
    const r = _calcReturn(c); // r.totalValue = FX-adjusted holdings value (USD, no cash)
    const ilsToUsd = (typeof getFxRate === 'function') ? getFxRate('ILS', 'USD') : (1 / 3.7);
    const cashUsd = (c.cash?.usd || 0) + (c.cash?.ils || 0) * ilsToUsd;
    return r.totalValue + cashUsd;
}
if (typeof window !== 'undefined') window._clientDisplayValue = _clientDisplayValue;

// ── Bidi helpers (RTL) ──
// A number / amount / ticker / English name inside Hebrew text is laid out by the RTL algorithm, which
// puts a leading sign or a trailing period on the wrong side ("2.19%+", ".Apple Inc"). Wrapping the value
// in <span class="num"> isolates it as left-to-right. The class is styled ONLY in css/mobile-ux.css
// (phones, ≤768px); on desktop the span is inert, so desktop rendering is unchanged. Formats are untouched.
const _HEB_RE = /[\u0590-\u05FF]/;
function _bidiNum(s) {
    if (s == null || s === '') return s;
    return '<span class="num">' + s + '</span>';
}
// English names only (a Hebrew name stays in the RTL flow).
function _bidiName(s) {
    if (s == null || s === '' || _HEB_RE.test(String(s))) return s;
    return '<span class="num">' + s + '</span>';
}
// Prose: wrap signed / currency values that sit inside Hebrew sentences ("+0.71%", "-6K", "$-2.24B").
// Only text between tags is touched; a Hebrew prefix hyphen ("ב-19%", "ה-ECB") is left alone.
function _bidiProse(html) {
    if (html == null || html === '') return html;
    return String(html).replace(/(<[^>]*>)|([^<]+)/g, (m, tag, text) => tag || text.replace(
        /(^|[\s(:·—,|/])([+\-−][$₪€]?\d[\d,]*(?:\.\d+)?[%KMBTx]?|[$₪€][+\-−]?\d[\d,]*(?:\.\d+)?[KMBT]?%?)(?=$|[\s),.;:·—|/!?])/g,
        (_, pre, val) => pre + '<span class="num">' + val + '</span>'));
}
if (typeof window !== 'undefined') { window._bidiNum = _bidiNum; window._bidiName = _bidiName; window._bidiProse = _bidiProse; }

// ── Phone-only dashboard layout (css/mobile-ux.css). Everything below is a no-op above 768px,
// so the desktop DOM and behaviour are exactly as before. ──
function _muxPhone() {
    try { return !!(window.matchMedia && window.matchMedia('(max-width: 768px)').matches); } catch (e) { return false; }
}
// Phone load state of the portfolio list (css/mobile-ux.css §10): 'skel' while the first fetch runs,
// 'fail' once it ended without data (and the server never confirmed an empty account), '' otherwise.
function _muxClientsLoadState() {
    if (!_muxPhone() || (clients && clients.length) || window._clientsConfirmedEmpty === true) return '';
    return window._clientsLoading === false ? 'fail' : 'skel';
}
function _muxCardsSkel() {
    const card = '<div class="mux-skel-card"><span class="mux-skel mux-skel-t"></span><span class="mux-skel mux-skel-chip"></span>'
        + '<div class="mux-skel-stats"><span class="mux-skel"></span><span class="mux-skel"></span><span class="mux-skel"></span></div></div>';
    return '<div class="mux-skel-cards" role="status"><span class="mux-vh">טוען תיקים…</span>' + card + card + card + '</div>';
}
// Phone: the AUM card stays full width; the other summary cards move into one low,
// horizontally scrolling row (a wrapper that exists only on phones).
function _muxWrapSummary() {
    if (!_muxPhone()) return;
    const main = document.querySelector('#summaryBar .summary-main');
    if (!main || main.querySelector('.mux-sum-row')) return;
    const rest = Array.from(main.children).filter(el => el.classList.contains('stat-card')).slice(1);
    if (!rest.length) return;
    const row = document.createElement('div');
    row.className = 'mux-sum-row';
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', 'נתוני תיקים נוספים');
    rest.forEach(c => row.appendChild(c));
    main.appendChild(row);
}
// Phone list view: each portfolio is a collapsed card; a tap opens its details in place.
// The open set survives the periodic re-render (price refresh) so a card never snaps shut.
const _muxOpenCards = new Set();
function _muxToggleCard(card, id, forceOpen) {
    if (!card) return;
    const open = typeof forceOpen === 'boolean' ? forceOpen : !card.classList.contains('mux-open');
    card.classList.toggle('mux-open', open);
    if (open) _muxOpenCards.add(id); else _muxOpenCards.delete(id);
    const t = card.querySelector('.mux-cc-toggle');
    if (t) {
        t.setAttribute('aria-expanded', open ? 'true' : 'false');
        const l = t.querySelector('.mux-cc-toggle-lbl');
        if (l) l.textContent = open ? 'הסתר פרטים' : 'הצג פרטים';
    }
    // The donut + sparkline were drawn while hidden (0×0) — size them now that they show.
    if (open) requestAnimationFrame(() => card.querySelectorAll('canvas').forEach(cv => {
        try { const ch = window.Chart && window.Chart.getChart && window.Chart.getChart(cv); if (ch) ch.resize(); } catch (e) { /* ignore */ }
    }));
}
// Phone "⋯" on a portfolio card: the less-used actions (תרשים / גרף ביצועים / מחק תיק) in a bottom
// sheet. Delete opens the existing confirmation (with the portfolio's name) — same flow as desktop.
function _muxCardMenu(id) {
    const c = (typeof clients !== 'undefined' && clients) ? clients.find(x => x.id === id) : null;
    if (!c || typeof window._openMobileSheet !== 'function') return;
    const ic = {
        chart: '<path d="M21.21 15.89A10 10 0 1 1 8 2.83"/><path d="M22 12A10 10 0 0 0 12 2v10z"/>',
        perf: '<polyline points="22 7 13.5 15.5 8.5 10.5 2 17"/>',
        del: '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/>'
    };
    const item = (act, label, icon, cls) => `<button type="button" class="mux-menu-item${cls ? ' ' + cls : ''}" data-act="${act}">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icon}</svg>
        <span>${label}</span></button>`;
    window._openMobileSheet(c.name, `<div class="mux-menu" role="menu">
        ${item('chart', 'תרשים', ic.chart)}${item('perf', 'גרף ביצועים', ic.perf)}${item('delete', 'מחק תיק', ic.del, 'danger')}</div>`);
    const menu = document.querySelector('#mobileSheetWrap .mux-menu');
    if (!menu) return;
    menu.addEventListener('click', (ev) => {
        const b = ev.target.closest('.mux-menu-item');
        if (!b) return;
        const closeBtn = document.querySelector('#mobileSheetWrap .msheet-close');
        if (closeBtn) closeBtn.click();
        const act = b.dataset.act;
        if (act === 'perf') { if (typeof openFullscreenChart === 'function') openFullscreenChart(id); }
        else if (act === 'delete') { if (typeof openMgmtModal === 'function') openMgmtModal('deleteClient', clients.find(x => x.id === id)); }
        else if (act === 'chart') {
            const card = document.querySelector(`#clientsGrid .client-card[data-cid="${id}"]`);
            if (!card) return;
            if (card.classList.contains('mux-cc')) _muxToggleCard(card, id, true);
            const cc = card.querySelector('.chart-container') || card;
            setTimeout(() => cc.scrollIntoView({ block: 'center', behavior: 'smooth' }), 60);
        }
    });
}
if (typeof window !== 'undefined') { window._muxPhone = _muxPhone; window._muxToggleCard = _muxToggleCard; window._muxWrapSummary = _muxWrapSummary; window._muxCardMenu = _muxCardMenu; }

function setCurrency(currency, btn) {
    _displayCurrency = currency;
    document.querySelectorAll('.currency-btn').forEach(b => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
    // Re-render all currency-dependent views
    renderSummaryBar();
    renderClientCards();
    renderExposureSection();
}

// ── Header live clock (HH:MM:SS) with ISR/EST timezone toggle ──
let _clockTZ = 'ISR';

function setClockTZ(tz, btn) {
    _clockTZ = tz;
    document.querySelectorAll('.tz-btn').forEach(b => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
    _updateHeaderClock();
}

function _updateHeaderClock() {
    const el = document.getElementById('headerClock');
    if (!el) return;
    const now = new Date();
    const locale = 'en-US';
    const tzName = _clockTZ === 'EST' ? 'America/New_York' : 'Asia/Jerusalem';
    const parts = now.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: tzName });
    el.textContent = parts;

    // Sync sidebar clock (mobile)
    const sbClock = document.getElementById('sidebarClock');
    if (sbClock) sbClock.textContent = parts;

    // Update sentiment sub-line: show score source if sentiment is loaded, else show date
    const sentSub = document.querySelector('.sentiment-sub');
    if (sentSub && !window._marketSentiment) {
        const opts = { month: 'short', day: 'numeric', year: 'numeric', timeZone: tzName };
        const dateStr = now.toLocaleDateString('en-US', opts);
        const tzNow = new Date(now.toLocaleString('en-US', { timeZone: tzName }));
        const marketOpen = tzNow.getHours() >= 9 && tzNow.getHours() < 17 && tzNow.getDay() > 0 && tzNow.getDay() < 6;
        sentSub.textContent = dateStr + (marketOpen ? '' : '  Markets Closed');
    }
}

// Start clock — update every second for live feel
_updateHeaderClock();
setInterval(_updateHeaderClock, 1000);

// ========== QUANTITY FORMATTING ==========

// Display-only: returns an LTR span that prevents RTL digit truncation.
// Uses toLocaleString for full comma-separated display — never truncates the number.
function formatAssetQuantity(qty) {
    if (qty == null || isNaN(qty)) return '<span class="qty-display-final" title="0">0</span>';
    const num = Number(qty);
    const decimals = num % 1 !== 0 ? (num < 1 ? 6 : 2) : 0;
    const formatted = num.toLocaleString('en-US', { maximumFractionDigits: decimals, useGrouping: true });
    return `<span class="qty-display-final" title="${num}">${formatted}</span>`;
}

// Hebrew description for live input preview: "כמות: 1,500,000 → 1.5 מיליון יחידות"
function describeQuantity(qty) {
    if (!qty || isNaN(qty) || qty <= 0) return '';
    const num = Number(qty);
    const formatted = num.toLocaleString('en-US');
    if (num >= 1000000) {
        const m = num / 1000000;
        return `כמות: ${formatted} → ${m % 1 === 0 ? m.toFixed(0) : m.toFixed(2)} מיליון יחידות`;
    }
    if (num >= 1000) {
        const k = num / 1000;
        return `כמות: ${formatted} → ${k % 1 === 0 ? k.toFixed(0) : k.toFixed(1)} אלף יחידות`;
    }
    return `כמות: ${formatted} יחידות`;
}

// ========== RISK MINI-SUMMARY ==========

function updateRiskMiniSummary(filteredClients) {
    const el = document.getElementById('riskMiniSummary');
    if (!el) return;

    if (!filteredClients || filteredClients.length === 0) {
        el.innerHTML = '';
        return;
    }

    let high = 0, medium = 0, low = 0;
    filteredClients.forEach(c => {
        if (c.risk === 'high') high++;
        else if (c.risk === 'medium') medium++;
        else if (c.risk === 'low') low++;
    });

    function riskReturn(riskLevel) {
        const group = filteredClients.filter(c => c.risk === riskLevel);
        const cb = group.reduce((s, c) => s + calcPortfolioReturn(c).totalCost, 0);
        const cv = group.reduce((s, c) => s + calcPortfolioReturn(c).totalValue, 0);
        const ret = cb > 0 ? ((cv - cb) / cb * 100) : 0;
        const cls = ret >= 0 ? 'positive' : 'negative';
        const sgn = ret >= 0 ? '+' : '';
        return `<span class="price-change ${cls}">${_bidiNum(sgn + ret.toFixed(1) + '%')}</span>`;
    }

    el.innerHTML = `
        <div class="risk-inline-item">
            <span class="risk-dot" style="background:var(--risk-low)"></span>
            <span class="risk-inline-label">נמוך:</span>
            <span class="risk-inline-count">${low}</span>
            <span class="risk-inline-sep">|</span>
            ${riskReturn('low')}
        </div>
        <div class="risk-inline-item">
            <span class="risk-dot" style="background:var(--risk-medium)"></span>
            <span class="risk-inline-label">בינוני:</span>
            <span class="risk-inline-count">${medium}</span>
            <span class="risk-inline-sep">|</span>
            ${riskReturn('medium')}
        </div>
        <div class="risk-inline-item">
            <span class="risk-dot" style="background:var(--risk-high)"></span>
            <span class="risk-inline-label">גבוה:</span>
            <span class="risk-inline-count">${high}</span>
            <span class="risk-inline-sep">|</span>
            ${riskReturn('high')}
        </div>
    `;
}

// ========== EXPOSURE ==========

// Version counter — prevents stale setTimeout callbacks from creating orphaned charts
let _exposureRenderVersion = 0;

// Known index/ETF tickers — separated from individual stocks in asset allocation
const _INDEX_TICKERS = new Set([
    'SPY','QQQ','IWM','DIA','VTI','VOO','VT','VEA','VWO','EFA','EEM',
    'GLD','SLV','TLT','AGG','BND','LQD','HYG','IAU','USO',
    'XLE','XLF','XLK','XLV','XLY','XLP','XLU','XLI','XLB','XLRE',
    'ARKK','ARKW','SMH','SOXX','IBB','XBI','GDX','GDXJ','XRT','KRE',
    'TA35.TA','TA125.TA','TA90.TA','RSP','MDY','IJH','IJR','SPLG'
]);

function calculateOverallExposure(clientsList) {
    const src = clientsList || clients;
    let totalStocks = 0, totalBonds = 0, totalIndices = 0, totalCash = 0, totalValue = 0;
    let totalUSD = 0, totalILS = 0, totalBTC = 0;
    const sectorTotals = {};
    const ilsRate = (typeof USD_ILS_RATE !== 'undefined' && USD_ILS_RATE > 0) ? USD_ILS_RATE : 3.7;
    src.forEach(c => {
        c.holdings.forEach(h => {
            totalValue += h.value;
            // Currency bucketing by holding's native currency
            const cur = (h.currency || 'USD').toUpperCase();
            if (cur === 'BTC') totalBTC += h.value;
            else if (cur === 'ILS') totalILS += h.value;
            else totalUSD += h.value;
            // Asset type bucketing
            if (h.type === 'cash') {
                totalCash += h.value;
            } else if (h.type === 'stock' || h.type === 'index') {
                const isIndex = h.type === 'index' || _INDEX_TICKERS.has(h.ticker);
                if (isIndex) {
                    totalIndices += h.value;
                } else {
                    totalStocks += h.value;
                }
                const sector = (typeof resolveHoldingSector === 'function') ? resolveHoldingSector(h) : (h.sector || SECTOR_MAP[h.ticker] || 'Other');
                sectorTotals[sector] = (sectorTotals[sector] || 0) + h.value;
            } else {
                totalBonds += h.value;
            }
        });

        // ── Client-level cash (stored separately from holdings) ──
        // cash.usd is in USD; cash.ils is in ILS — convert to USD for consistent totals.
        const cashUsd = c.cash?.usd || (c.cashBalance && (!c.cash?.ils) ? c.cashBalance : 0) || 0;
        const cashIls = c.cash?.ils || 0;
        const cashIlsInUsd = cashIls / ilsRate;
        const clientCash = cashUsd + cashIlsInUsd;
        if (clientCash > 0) {
            totalCash  += clientCash;
            totalValue += clientCash;
            totalUSD   += cashUsd;
            totalILS   += cashIlsInUsd;
        }
    });
    return { totalStocks, totalBonds, totalIndices, totalCash, totalValue, sectorTotals, totalUSD, totalILS, totalBTC };
}

function renderExposureSection() {
    const myVersion = ++_exposureRenderVersion;
    _safeDestroyChart('sector-exposure');

    // Use filtered clients so the section reacts to risk/asset/sector filters
    const filtered = _getFilteredClients();
    const hasClients = clients && clients.length > 0;
    const hasFiltered = filtered.length > 0;

    if (!hasClients) {
        document.getElementById('exposureSection').innerHTML = `
            <div class="exposure-wrapper glass-card">
                <h2 class="section-title">סקירת חשיפה כוללת</h2>
                <div class="empty-state" style="padding:40px">
                    <p style="color:var(--text-muted)">נתוני חשיפה יוצגו לאחר הוספת תיקים</p>
                </div>
            </div>
        `;
        return;
    }

    // Compute exposure from filtered set (or show zeros if filter matches nothing)
    const exp = hasFiltered ? calculateOverallExposure(filtered) : { totalStocks: 0, totalBonds: 0, totalIndices: 0, totalCash: 0, totalValue: 0, sectorTotals: {}, totalUSD: 0, totalILS: 0, totalBTC: 0 };
    const totalValue = exp.totalValue || 1;

    // ── Asset allocation rows (4 categories) ──
    const residualCash = Math.max(0, totalValue - exp.totalStocks - exp.totalBonds - exp.totalIndices - exp.totalCash);
    const cashValue = exp.totalCash + residualCash;
    const assetRows = [
        { label: 'מניות',  value: exp.totalStocks,  color: 'var(--accent-blue)' },
        { label: 'אג"ח',   value: exp.totalBonds,   color: 'var(--accent-purple)' },
        { label: 'מדדים',  value: exp.totalIndices, color: 'var(--accent-green)' },
        { label: 'מזומן',  value: cashValue,         color: '#ffd6ea' }
    ];

    const assetRowsHTML = hasFiltered ? assetRows.map(r => {
        const pct = (r.value / totalValue * 100);
        return `
        <div class="exp-asset-row">
            <span class="exp-asset-dot" style="background:${r.color};box-shadow:0 0 6px ${r.color}"></span>
            <span class="exp-asset-label">${r.label}</span>
            <div class="exp-asset-bar-track">
                <div class="exp-asset-bar-fill" style="width:${pct.toFixed(1)}%;background:${r.color};color:${r.color}"></div>
            </div>
            <span class="exp-asset-pct" style="color:${r.color}">${pct.toFixed(1)}%</span>
        </div>`;
    }).join('') : `<div class="exp-empty-filter">אין נתונים לסינון זה</div>`;

    // ── Currency neon glass boxes (USD / ILS fiat only — BTC excluded) ──
    const curUSD = exp.totalUSD;
    const curILS = exp.totalILS;
    const curFiatTotal = curUSD + curILS;
    const usdPct = hasFiltered ? (curFiatTotal > 0 ? (curUSD / curFiatTotal * 100) : 100) : 0;
    const ilsPct = hasFiltered ? (100 - usdPct) : 0;

    const currencyBoxesHTML = hasFiltered ? `
        <div class="exp-cur-boxes">
            <div class="exp-cur-box exp-cur-box--usd">
                <span class="exp-cur-symbol">$</span>
                <span class="exp-cur-lbl">USD <strong>${usdPct.toFixed(1)}%</strong></span>
            </div>
            <div class="exp-cur-box exp-cur-box--ils">
                <span class="exp-cur-symbol">₪</span>
                <span class="exp-cur-lbl">ILS <strong>${ilsPct.toFixed(1)}%</strong></span>
            </div>
        </div>` : `<div class="exp-empty-filter">אין נתונים לסינון זה</div>`;

    // ── Sector doughnut ──
    const sortedSectors = Object.entries(exp.sectorTotals).sort((a, b) => b[1] - a[1]).slice(0, 6);
    const sectorLegendHTML = sortedSectors.map(([sector, value]) => {
        const pct = (value / totalValue * 100).toFixed(0);
        const color = SECTOR_COLORS[sector] || SECTOR_COLORS['Other'];
        return `<div class="exp-sector-item">
            <span class="exp-sector-pct">${pct}%</span>
            <span class="exp-sector-name">${sector}</span>
            <span class="exp-sector-dot" style="background:${color}"></span>
        </div>`;
    }).join('');

    const sectorChart = sortedSectors.length > 0
        ? `<div class="exp-donut-wrap"><canvas id="sector-exposure-chart"></canvas></div>`
        : `<div class="exp-donut-empty"><div class="exp-donut-empty-ring"></div></div>`;

    document.getElementById('exposureSection').innerHTML = `
        <div class="exposure-wrapper glass-card">
            <h2 class="section-title">סקירת חשיפה כוללת</h2>
            <div class="exposure-inner">
                <div class="exp-sectors-panel">
                    <span class="exp-panel-title">חלוקה לפי סקטורים</span>
                    <div class="exp-sectors-inner">
                        ${sectorChart}
                        <div class="exp-sector-legend">${sectorLegendHTML}</div>
                    </div>
                </div>
                <div class="exp-divider"></div>
                <div class="exp-currency-panel">
                    <span class="exp-panel-title">חשיפה למטבעות</span>
                    ${currencyBoxesHTML}
                </div>
                <div class="exp-divider"></div>
                <div class="exp-assets-panel">
                    <span class="exp-panel-title">חלוקת נכסים</span>
                    <div class="exp-asset-rows">${assetRowsHTML}</div>
                </div>
            </div>
        </div>
    `;

    setTimeout(() => {
        if (myVersion !== _exposureRenderVersion) return;

        // ── Sector doughnut ──
        const sectorCtx = document.getElementById('sector-exposure-chart');
        if (sectorCtx && sortedSectors.length > 0) {
            _destroyChartOnCanvas(sectorCtx);
            _clearCanvas(sectorCtx);
            charts['sector-exposure'] = new Chart(sectorCtx, {
                type: 'doughnut',
                data: {
                    labels: sortedSectors.map(s => s[0]),
                    datasets: [{
                        data: sortedSectors.map(s => s[1]),
                        backgroundColor: sortedSectors.map(s => SECTOR_COLORS[s[0]] || SECTOR_COLORS['Other']),
                        borderWidth: 1.5,
                        borderColor: '#0e0e0e',
                        hoverBorderColor: '#0e0e0e'
                    }]
                },
                options: {
                    animation: false,   // no re-animation on re-render → no jumpiness
                    responsive: true, maintainAspectRatio: false,
                    cutout: '70%',
                    plugins: {
                        legend: { display: false },
                        tooltip: {
                            rtl: true,
                            callbacks: {
                                label: (ctx) => ` ${ctx.label}: ${(ctx.parsed / exp.totalValue * 100).toFixed(1)}% (${formatCurrency(ctx.parsed)})`
                            }
                        }
                    }
                }
            });
        }

    }, 50);
}

// ========== CARD SPARKLINE (async, with synthetic fallback) ==========

async function _renderCardSparkline(client, renderKey) {
    const perfCtx = document.getElementById(`perf-${client.id}`);
    if (!perfCtx) return;

    // Stale check — a newer renderClientCards() may have replaced the canvas
    if (renderKey !== _cardRenderKey) return;

    let hist = client.performanceHistory;

    // Synthetic fallback: if real history is empty/sparse and holdings exist
    if ((!hist || hist.length < 5) && typeof fetchSyntheticHistory === 'function') {
        const hasEligible = client.holdings && client.holdings.some(
            h => (h.type === 'stock' || h.type === 'fund') && h.shares > 0
        );
        if (hasEligible) {
            // Show loading indicator while fetching
            const container = perfCtx.parentElement;
            if (container && !container.querySelector('.sparkline-loading')) {
                const loader = document.createElement('div');
                loader.className = 'sparkline-loading';
                loader.textContent = 'טוען גרף...';
                container.appendChild(loader);
            }

            const synth = await fetchSyntheticHistory(client, '1y');

            // Re-check staleness after async call
            if (renderKey !== _cardRenderKey) return;

            // Remove loading indicator
            const loader = perfCtx.parentElement?.querySelector('.sparkline-loading');
            if (loader) loader.remove();

            if (synth && synth.length >= 2) {
                hist = synth;
            }
        }
    }

    if (!hist || hist.length < 2) {
        // Show empty state
        const container = perfCtx.parentElement;
        if (container && !container.querySelector('.sparkline-empty')) {
            perfCtx.style.display = 'none';
            const emptyMsg = document.createElement('div');
            emptyMsg.className = 'sparkline-empty';
            emptyMsg.textContent = 'אין נתוני ביצועים';
            container.appendChild(emptyMsg);
        }
        return;
    }

    // Anchor last point to actual current portfolio value (not stale API close)
    if (hist.length >= 2 && client.portfolioValue > 0) {
        hist[hist.length - 1].value = client.portfolioValue;
    }

    // Destroy any existing chart on this canvas
    _safeDestroyChart(`perf-${client.id}`);
    _destroyChartOnCanvas(perfCtx);
    _clearCanvas(perfCtx);
    perfCtx.style.display = '';

    // Chart color based on actual portfolio return, not history endpoints
    const isPositive = calcPortfolioReturn(client).returnPct >= 0;
    const _cardDay = document.documentElement.classList.contains('day-mode');
    const lineColor = isPositive ? (_cardDay ? '#059669' : '#00ff94') : (_cardDay ? '#b91c1c' : '#ff4d4d');

    // Line-only sparkline (no area fill) — guarantees every card's chart occupies
    // the same vertical band regardless of trend shape, so a losing (red) portfolio
    // no longer looks like a taller solid block than the gainers.
    // Explicit padded Y-range keeps EVERY line in the central band of the box, so
    // no single card's line spans the full height and looks "taller" than the rest.
    const _vals = hist.map(p => p.value).filter(v => isFinite(v));
    const _mn = Math.min(..._vals), _mx = Math.max(..._vals);
    const _rng = (_mx - _mn) || Math.abs(_mx) || 1;
    const _yMin = _mn - _rng * 0.8;
    const _yMax = _mx + _rng * 0.8;

    charts[`perf-${client.id}`] = new Chart(perfCtx, {
        type: 'line',
        data: {
            labels: hist.map(p => p.date),
            datasets: [{
                data: hist.map(p => p.value),
                borderColor: lineColor,
                backgroundColor: 'transparent',
                borderWidth: 2,
                fill: false,
                pointRadius: 0,
                tension: 0.3,
                clip: true
            }]
        },
        options: {
            animation: false,   // no re-animation on re-render → no jumpiness
            responsive: true,
            maintainAspectRatio: false,
            layout: { padding: { top: 6, bottom: 6 } },
            scales: {
                x: { display: false },
                y: { display: false, beginAtZero: false, min: _yMin, max: _yMax }
            },
            plugins: {
                legend: { display: false },
                tooltip: {
                    rtl: true,
                    callbacks: {
                        title: (items) => items[0].label,
                        label: (ctx) => ` שווי: ${formatCurrency(ctx.parsed.y)}`
                    }
                }
            },
            interaction: { intersect: false, mode: 'index' }
        }
    });
}

// ========== SUMMARY BAR ==========

function renderSummaryBar() {
    // Determine which clients to summarize — respects active filters
    const filtered = _getFilteredClients();

    // Zero state: no data at all, OR active filter matches nothing
    if (!clients || clients.length === 0 || filtered.length === 0) {
        const filterLabel = filtered.length === 0 && clients.length > 0 ? 'אין תיקים תואמים לסינון' : 'Total AUM';
        // Phones: shimmer while the first load runs; "—" (not $0) if it ended without data.
        const _muxLs = _muxClientsLoadState();
        document.getElementById('summaryBar').innerHTML = `
            <div class="summary-main${_muxLs === 'skel' ? ' mux-skel-on' : ''}"${_muxLs === 'skel' ? ' aria-busy="true"' : ''}>
                <div class="stat-card"><span class="stat-label">סך נכסים מנוהלים</span><span class="stat-value stat-val-primary">${_muxLs === 'fail' ? '—' : formatCurrency(0)}</span><span class="stat-sub">${_muxLs === 'fail' ? 'התיקים לא נטענו' : filterLabel}</span></div>
                <div class="stat-card"><span class="stat-label">רווח / הפסד כולל</span><span class="stat-value">—</span><span class="stat-sub">—</span></div>
                <div class="stat-card"><span class="stat-label">רווח / הפסד ממומש</span><span class="stat-value">—</span><span class="stat-sub">—</span></div>
                <div class="stat-card"><span class="stat-label">תשואת דיבידנד</span><span class="stat-value">—</span><span class="stat-sub">—</span></div>
                <div class="stat-card"><span class="stat-label">תשואה משוקללת</span><span class="stat-value">—</span><span class="stat-sub">—</span></div>
                <div class="stat-card"><span class="stat-label">תיקים פעילים</span><span class="stat-value">0</span><span class="stat-sub">0 / ${clients ? clients.length : 0}</span></div>
            </div>
        `;
        _muxWrapSummary();
        return;
    }

    // NEVER fall back to full clients list — empty filter result must show $0
    const src = filtered;
    // AUM respects the FX-adjusted toggle (same basis as the P&L below)
    const totalAUM = src.reduce((sum, c) => sum + _clientDisplayValue(c), 0);
    // Use _calcReturn so FX-adjusted toggle is respected
    const allCostBasis = src.reduce((s, c) => s + _calcReturn(c).totalCost, 0);
    const allCurrentValue = src.reduce((s, c) => s + _calcReturn(c).totalValue, 0);
    const totalProfit = allCurrentValue - allCostBasis;
    const totalReturn = allCostBasis > 0 ? ((totalProfit) / allCostBasis * 100) : 0;

    // Global stale detection — if ALL stock holdings have unresolved prices
    const allStockHoldings = src.flatMap(c => c.holdings.filter(h => h.type === 'stock' && h.shares > 0 && h.costBasis > 0));
    const globalAllStale = allStockHoldings.length > 0 && allStockHoldings.every(h => !h._livePriceResolved);

    const profitClass = globalAllStale ? 'neutral' : (totalProfit >= 0 ? 'positive' : 'negative');
    const profitSign = globalAllStale ? '' : (totalProfit >= 0 ? '+' : '');

    // Weighted average return across portfolios (based on invested capital)
    const avgReturn = allCostBasis > 0 ? src.reduce((s, c) => {
        const r = _calcReturn(c);
        return s + r.returnPct * (r.totalCost / allCostBasis);
    }, 0) : 0;
    const avgClass = globalAllStale ? 'neutral' : (avgReturn >= 0 ? 'positive' : 'negative');
    const avgSign = globalAllStale ? '' : (avgReturn >= 0 ? '+' : '');

    // Simple (unweighted) average return — every portfolio counts equally
    const simpleAvgReturn = src.length ? src.reduce((s, c) => s + _calcReturn(c).returnPct, 0) / src.length : 0;
    const sAvgClass = globalAllStale ? 'neutral' : (simpleAvgReturn >= 0 ? 'positive' : 'negative');
    const sAvgSign = globalAllStale ? '' : (simpleAvgReturn >= 0 ? '+' : '');

    // Realized P/L — aggregate from cached transaction data if available
    const realizedPnl = _cachedRealizedPnl || 0;
    const hasRealized = _cachedRealizedPnl !== null;
    const realizedSign = realizedPnl >= 0 ? '+' : '';

    // Dividend yield estimate — sum of annual dividends / total portfolio value
    const divYield = _cachedDivYield || 0;
    const hasDivYield = _cachedDivYield !== null;

    // Filter indicator — show N/total when any filter is active
    const anyFilterActive = typeof activeFilters !== 'undefined' && (
        (activeFilters.risk && activeFilters.risk !== 'all') ||
        (activeFilters.asset && activeFilters.asset !== 'all') ||
        (activeFilters.sector && activeFilters.sector !== 'all') ||
        activeFilters.sizeMin !== null || activeFilters.sizeMax !== null ||
        (activeFilters.search && activeFilters.search !== '')
    );
    const filterTag = anyFilterActive ? `<span class="stat-filter-tag">${src.length} / ${clients.length}</span>` : '';

    // Build portfolio breakdown text for last card
    const highCount = src.filter(c => c.risk === 'high').length;
    const medCount = src.filter(c => c.risk === 'medium').length;
    const lowCount = src.filter(c => c.risk === 'low').length;
    const breakdownText = `סיכון: ${highCount} גבוה | ${medCount} בינוני | ${lowCount} נמוך`;

    document.getElementById('summaryBar').innerHTML = `
        <div class="summary-main">
            <div class="stat-card">
                <span class="stat-label">סך נכסים מנוהלים</span>
                <span class="stat-value stat-val-primary">${formatCurrency(totalAUM)}</span>
                <span class="stat-sub">${src.length} תיקים פעילים ${filterTag}</span>
            </div>
            <div class="stat-card">
                <span class="stat-label">רווח / הפסד כולל</span>
                <span class="stat-value ${profitClass === 'positive' ? 'stat-val-green' : profitClass === 'negative' ? 'stat-val-red' : ''}">${globalAllStale ? '<span class="stat-stale">ממתין למחירים...</span>' : _bidiNum(`${profitSign}${formatCurrency(Math.abs(totalProfit))}`)}</span>
                <span class="stat-sub">${globalAllStale ? '—' : `תשואה: <span class="${profitClass === 'positive' ? 'stat-val-green' : profitClass === 'negative' ? 'stat-val-red' : ''}" style="font-weight:800">${_bidiNum(`${profitSign}${totalReturn.toFixed(2)}%`)}</span>`}</span>
            </div>
            <div class="stat-card">
                <span class="stat-label">רווח / הפסד ממומש</span>
                <span class="stat-value ${hasRealized ? (realizedPnl >= 0 ? 'stat-val-green' : 'stat-val-red') : ''}">${hasRealized ? _bidiNum(`${realizedSign}${formatCurrency(Math.abs(realizedPnl))}`) : '—'}</span>
                <span class="stat-sub">מתחילת שנה</span>
            </div>
            <div class="stat-card">
                <span class="stat-label">תשואת דיבידנד</span>
                <span class="stat-value stat-val-green">${hasDivYield ? `${divYield.toFixed(2)}%` : '0.44%'}</span>
                <span class="stat-sub">על נכסים מנוהלים</span>
            </div>
            <div class="stat-card">
                <span class="stat-label">תשואה משוקללת${_fxAdjustedReturn ? ' <span class="fx-badge">FX</span>' : ''}</span>
                <span class="stat-value ${avgClass === 'positive' ? 'stat-val-green' : avgClass === 'negative' ? 'stat-val-red' : ''}">${globalAllStale ? '<span class="stat-stale">ממתין...</span>' : _bidiNum(`${avgSign}${avgReturn.toFixed(2)}%`)}</span>
                <span class="stat-sub">ממוצע משוקלל לפי הון</span>
            </div>
            <div class="stat-card">
                <span class="stat-label">תשואה ממוצעת${_fxAdjustedReturn ? ' <span class="fx-badge">FX</span>' : ''}</span>
                <span class="stat-value ${sAvgClass === 'positive' ? 'stat-val-green' : sAvgClass === 'negative' ? 'stat-val-red' : ''}">${globalAllStale ? '<span class="stat-stale">ממתין...</span>' : _bidiNum(`${sAvgSign}${simpleAvgReturn.toFixed(2)}%`)}</span>
                <span class="stat-sub">ממוצע פשוט של התיקים</span>
            </div>
            <div class="stat-card">
                <span class="stat-label">תיקים פעילים</span>
                <span class="stat-value">${src.length}</span>
                <span class="stat-sub">${breakdownText}</span>
            </div>
        </div>
    `;

    _muxWrapSummary();

    // Lazy-load realized P/L from transactions (async, updates card when ready)
    if (!hasRealized) _loadRealizedPnlAsync();
}

// ========== CLIENT CARDS ==========

// Incremented on each render — used as canvas key to force clean re-draw
let _cardRenderKey = 0;

// ── Portfolio view toggle (grid / list) ── persisted so a refresh keeps the chosen view.
// No saved choice yet → phones start in the list view (compact cards), desktop in the grid view.
let _portfolioView = (() => {
    try {
        const v = localStorage.getItem('portfolio_view');
        if (v === 'list' || v === 'grid') return v;
        return _muxPhone() ? 'list' : 'grid';
    } catch (e) { return 'grid'; }
})();

// ── List-view metrics helper ──
// REAL data: returnPct, cumulativePnl, dailyPnl, concentration, marketExposure, totalCash,
//            riskScore (composite from allocation weights).
// CALCULATED from performanceHistory (when available): stdDev, maxDD, sharpe, sortino, VaR.
// NOTE: Correlation is NOT shown — we do not have benchmark (S&P 500) time series to compute it.
//       Dividend yield is NOT shown — the price API does not return annual dividend data.

// Daily-move baseline for a holding: yesterday's close normally, but a position OPENED TODAY is
// measured from its own buy price (avg cost) — it wasn't held through the rest of today's session, so
// its daily P/L must be vs the price it was bought at, not vs a close it never owned through. This
// stops a just-bought, unmoved asset from showing a phantom intraday gain/loss. Shared by the modal
// holdings tables and the list/card daily-P&L sums so every portfolio is consistent.
function _holdingDayBaseline(h) {
    if (!h) return 0;
    try {
        const today = new Date().toISOString().slice(0, 10);
        // "Opened today" = real buy date is today, OR (no buy date recorded) the row was created today.
        // created_at is the fallback because manual adds don't always carry a buy_date — without it a
        // position bought today at market showed a phantom daily move vs a close it never owned through.
        const openDate = (h.buyDate ? String(h.buyDate).slice(0, 10) : '') || (h.createdAt ? String(h.createdAt).slice(0, 10) : '');
        if (openDate === today && h.shares > 0 && h.costBasis > 0) {
            return h.costBasis / h.shares; // avg purchase price = this position's effective open today
        }
    } catch (e) { /* fall through to previousClose */ }
    return (h.previousClose && h.previousClose > 0) ? h.previousClose : 0;
}
if (typeof window !== 'undefined') window._holdingDayBaseline = _holdingDayBaseline;

function _calcListMetrics(client) {
    // FX-aware: respect the תשואה מתואמת מט"ח toggle so the list table's תשואה % and
    // רווח/הפסד match the cards and the modal (USD holdings revalued by the FX move).
    const pr = (typeof _calcReturn === 'function') ? _calcReturn(client) : calcPortfolioReturn(client);
    const returnPct = pr.returnPct;
    const fx = (cur) => (typeof getFxRate === 'function') ? getFxRate(cur || 'USD', 'USD') : 1;

    // Use _valueInDisplayCurrency (set by _recalcPortfolioWithFx) for exact consistency
    // with client.portfolioValue. Fallback to h.value * fx() if not yet computed.
    const hVal = (h) => h._valueInDisplayCurrency != null ? h._valueInDisplayCurrency : (h.value || 0) * fx(h.currency);
    const stockVal = client.holdings.filter(h => h.type === 'stock').reduce((s, h) => s + hVal(h), 0);
    const bondVal  = client.holdings.filter(h => h.type === 'bond').reduce((s, h) => s + hVal(h), 0);
    const totalVal = Math.max(client.portfolioValue, 1);
    const marketExposure = (stockVal / totalVal * 100).toFixed(0);
    const stockPct = stockVal / totalVal;
    const bondPct  = bondVal / totalVal;

    // Cash: use the per-currency buckets. Only fall back to the legacy cashBalance when the
    // cash object is ENTIRELY absent — otherwise an ILS-only-cash portfolio double-counted its
    // cash (cashBalance already includes the ILS, then we added the ILS again).
    const cashUsd = client.cash ? (client.cash.usd || 0) : (client.cashBalance || 0);
    const cashIls = (client.cash?.ils || 0);
    const totalCash = cashUsd + cashIls / (typeof USD_ILS_RATE !== 'undefined' ? USD_ILS_RATE : 3.7);

    // ── Cumulative P&L (real: current value - cost basis) ──
    const cumulativePnl = pr.profit;

    // ── Daily P&L (real: sum of (price - daily baseline) * shares per holding) ──
    // Baseline = yesterday's close, except a position opened TODAY (measured from its buy price) so a
    // just-bought, unmoved asset contributes ~0 — not a phantom intraday gain/loss. See _holdingDayBaseline.
    let dailyPnl = 0;
    client.holdings.forEach(h => {
        const base = _holdingDayBaseline(h);
        if (base > 0 && h.price > 0) {
            dailyPnl += (h.price - base) * (h.shares || 0) * fx(h.currency);
        }
    });

    // ── Concentration (real: weight of largest single holding) ──
    let concentration = 0;
    let topHolding = '';
    client.holdings.forEach(h => {
        const w = hVal(h) / totalVal * 100;
        if (w > concentration) { concentration = w; topHolding = h.ticker || h.name || ''; }
    });

    // ── Performance-history based metrics ──
    const hist = client.performanceHistory || [];
    let stdDev = '—', maxDD = '—', sharpe = '—', sortino = '—';
    let riskScore = 50;
    let hasHistory = false;

    if (hist.length >= 2) {
        const values = hist.map(h => h.value).filter(v => v > 0);
        if (values.length >= 2) {
            // Returns between snapshots — EXCLUDING capital-flow steps. A real portfolio
            // does not move ±25% between snapshots from market action; such jumps are
            // deposits/withdrawals (capital added/removed), and counting them as returns
            // inflated σ to absurd values (e.g. a portfolio built up over Q1 showed a
            // 251% "monthly" σ → a fake $2.9M VaR). Dropping them yields the REAL volatility.
            const returns = [];
            for (let i = 1; i < values.length; i++) {
                const r = (values[i] - values[i - 1]) / values[i - 1] * 100;
                if (Math.abs(r) <= 25) returns.push(r);
            }
            if (returns.length >= 1) {
                hasHistory = true;
                // Std Dev of monthly returns (real, flow-cleaned)
                const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
                const variance = returns.reduce((a, r) => a + (r - mean) ** 2, 0) / returns.length;
                const sd = Math.sqrt(variance);
                stdDev = sd.toFixed(1);

                // Max Drawdown — rebuilt from the flow-cleaned return series as a
                // normalized index, so a withdrawal can never register as a "crash".
                let idx = 100, peak = 100, worstDD = 0;
                for (const r of returns) {
                    idx *= (1 + r / 100);
                    if (idx > peak) peak = idx;
                    const dd = ((idx - peak) / peak) * 100;
                    if (dd < worstDD) worstDD = dd;
                }
                maxDD = worstDD.toFixed(1);

                // Sharpe (real: annualized — (return - risk-free) / annualized std)
                const riskFreeRate = 4.5;
                const annualizedStd = sd * Math.sqrt(12);
                sharpe = annualizedStd > 0 ? ((returnPct - riskFreeRate) / annualizedStd).toFixed(2) : '—';

                // Sortino (real: like Sharpe but only downside deviation)
                const downside = returns.filter(r => r < 0);
                const downsideVar = downside.length > 0 ? downside.reduce((a, r) => a + r * r, 0) / downside.length : 0;
                const downsideDev = Math.sqrt(downsideVar) * Math.sqrt(12);
                sortino = downsideDev > 0 ? ((returnPct - riskFreeRate) / downsideDev).toFixed(2) : '—';

                // Risk score (composite: volatility 40% + drawdown 35% + stock exposure 25%)
                const normStd = Math.min(sd / 20, 1);
                const normDD = Math.min(Math.abs(worstDD) / 30, 1);
                riskScore = Math.round(Math.min(99, Math.max(5, (normStd * 40 + normDD * 35 + stockPct * 25))));
            }
        }
    }

    if (!hasHistory) {
        // No history — risk score from allocation weights only (real: based on actual holdings mix)
        riskScore = Math.round(Math.min(99, Math.max(5, stockPct * 70 + bondPct * 20 + (1 - stockPct - bondPct) * 5)));
    }

    // ── VaR 95% 1-day (parametric: from std dev when available) ──
    const dailyStd = parseFloat(stdDev) / Math.sqrt(21);
    const VaR = isNaN(dailyStd) ? 0 : totalVal * (dailyStd / 100) * 1.65;

    // ── Number of holdings ──
    const holdingsCount = client.holdings.filter(h => h.shares > 0).length;

    // ── Bond allocation % ──
    const bondExposure = (bondPct * 100).toFixed(0);

    // ── Currency exposure (USD vs ILS) ──
    let usdHoldingsVal = 0, ilsHoldingsVal = 0;
    client.holdings.forEach(h => {
        const cur = (h.currency || 'USD').toUpperCase();
        if (cur === 'ILS' || cur === 'ILA') ilsHoldingsVal += hVal(h);
        else usdHoldingsVal += hVal(h);
    });
    usdHoldingsVal += cashUsd;
    ilsHoldingsVal += cashIls / (typeof USD_ILS_RATE !== 'undefined' ? USD_ILS_RATE : 3.7);
    const usdExposurePct = totalVal > 0 ? (usdHoldingsVal / totalVal * 100).toFixed(1) : '0';
    const ilsExposurePct = totalVal > 0 ? (ilsHoldingsVal / totalVal * 100).toFixed(1) : '0';

    return { returnPct, marketExposure, stdDev, maxDD, riskScore, sharpe, totalCash,
             cumulativePnl, dailyPnl, concentration, topHolding, VaR, sortino,
             holdingsCount, bondExposure, hasHistory,
             usdExposurePct, ilsExposurePct, usdHoldingsVal, ilsHoldingsVal };
}

// ── Render list-view table ──
function _renderListView(filtered, container) {
    const _ret = (c) => (typeof _calcReturn === 'function') ? _calcReturn(c).returnPct : calcPortfolioReturn(c).returnPct;
    const sorted = [...filtered].sort((a, b) => _ret(b) - _ret(a));
    const top12 = sorted.slice(0, 12);

    const rows = top12.map(c => {
        const m = _calcListMetrics(c);
        const retClass = m.returnPct >= 0 ? 'price-change positive' : 'price-change negative';
        const retSign = m.returnPct >= 0 ? '+' : '';
        const maxDDClass = parseFloat(m.maxDD) < 0 ? 'price-change negative' : '';
        // Composite MODEL score (fundamental + SML/CML + technical of held companies). Read it
        // from the live model (source of truth) → c.modelScore → heuristic, so it's never stuck
        // on the old number. Higher = better → green-high / red-low.
        const modelScore = (typeof rmModelScoreOf === 'function' ? rmModelScoreOf(c) : null) ?? (c.modelScore != null ? c.modelScore : m.riskScore);
        const _msCol = modelScore >= 65 ? 'var(--risk-low)' : modelScore >= 45 ? 'var(--accent-yellow)' : 'var(--risk-high)';
        const cumPnlClass = m.cumulativePnl >= 0 ? 'price-change positive' : 'price-change negative';
        const cumPnlSign = m.cumulativePnl >= 0 ? '+' : '';
        const dailyPnlClass = m.dailyPnl >= 0 ? 'price-change positive' : 'price-change negative';
        const dailyPnlSign = m.dailyPnl >= 0 ? '+' : '';
        const initial = c.name ? c.name.charAt(0).toUpperCase() : '?';
        // Tapping a row (mobile OR desktop) opens that portfolio's full modal — the most direct,
        // expected action. (Was: mobile tap expanded an inline metrics panel; per user request the
        // whole row now goes straight into the portfolio, where those metrics also live.)
        return `
        <div class="pl-row pl-data-row" onclick="openModal(${c.id})">
            <div class="pl-cell pl-c-name">
                <div class="pl-avatar">${initial}</div>
                <span class="pl-name-text">${c.name}</span>
            </div>
            <div class="pl-cell pl-c-risk"><span class="risk-badge ${c.risk}">${c.riskLabel || c.risk}</span></div>
            <div class="pl-cell pl-c-size">${formatCurrency(_clientDisplayValue(c))}</div>
            <div class="pl-cell pl-c-ret ${retClass}">${retSign}${m.returnPct.toFixed(2)}%</div>
            <div class="pl-cell pl-c-cumpnl ${cumPnlClass}">${cumPnlSign}${formatCurrency(Math.abs(m.cumulativePnl))}</div>
            <div class="pl-cell pl-c-dailypnl ${dailyPnlClass}">${dailyPnlSign}${formatCurrency(Math.abs(m.dailyPnl))}</div>
            <div class="pl-cell pl-c-score"><span class="pl-score-badge" style="color:${_msCol};border-color:${_msCol}">${modelScore}</span></div>
            <div class="pl-cell pl-c-conc">${m.concentration.toFixed(0)}%</div>
            <div class="pl-cell pl-c-exp">${m.marketExposure}%</div>
            <div class="pl-cell pl-c-bondexp">${m.bondExposure}%</div>
            <div class="pl-cell pl-c-cash">${formatCurrency(m.totalCash)}</div>
            <div class="pl-cell pl-c-var">${m.hasHistory ? formatCurrency(m.VaR) : '—'}</div>
            <div class="pl-cell pl-c-maxdd ${maxDDClass}">${m.maxDD}%</div>
            <div class="pl-cell pl-c-sharpe">${m.sharpe}</div>
            <div class="pl-cell pl-c-sortino">${m.sortino}</div>
            <div class="pl-cell pl-c-std">${m.stdDev}%</div>
            <div class="pl-cell pl-c-holdings">${m.holdingsCount}</div>
            <div class="pl-cell pl-c-action" onclick="event.stopPropagation(); openModal(${c.id})">&#x203A;</div>
        </div>`;
    }).join('');

    container.innerHTML = `
        <div class="portfolio-list-wrap glass-card">
            <div class="pl-table">
                <div class="pl-row pl-header-row">
                    <div class="pl-cell pl-c-name">שם התיק</div>
                    <div class="pl-cell pl-c-risk">סיכון</div>
                    <div class="pl-cell pl-c-size">שווי תיק</div>
                    <div class="pl-cell pl-c-ret">תשואה %</div>
                    <div class="pl-cell pl-c-cumpnl">רווח/הפסד</div>
                    <div class="pl-cell pl-c-dailypnl">רווח יומי</div>
                    <div class="pl-cell pl-c-score">ציון מודל</div>
                    <div class="pl-cell pl-c-conc">ריכוזיות</div>
                    <div class="pl-cell pl-c-exp">חשיפת מניות</div>
                    <div class="pl-cell pl-c-bondexp">חשיפת אג"ח</div>
                    <div class="pl-cell pl-c-cash">מזומן</div>
                    <div class="pl-cell pl-c-var">VaR 95%</div>
                    <div class="pl-cell pl-c-maxdd">מקס' ירידה</div>
                    <div class="pl-cell pl-c-sharpe">שארפ</div>
                    <div class="pl-cell pl-c-sortino">סורטינו</div>
                    <div class="pl-cell pl-c-std">סט"ת חודשי</div>
                    <div class="pl-cell pl-c-holdings">נכסים</div>
                    <div class="pl-cell pl-c-action"></div>
                </div>
                ${rows}
            </div>
            <div class="pl-footer">
                <button class="pl-show-all-btn" onclick="openFullPortfolioList()">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/>
                        <line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>
                    </svg>
                    רשימת התיקים המלאה
                </button>
            </div>
        </div>`;
}

// ── Full Portfolio List — opens a full-screen page with header, filters & full table ──
let _fullListRiskFilter = 'all';
let _fullListAssetFilter = 'all';

function openFullPortfolioList() {
    let existing = document.getElementById('fullPortfolioListModal');
    if (existing) existing.remove();

    _fullListRiskFilter = 'all';
    _fullListAssetFilter = 'all';

    const page = document.createElement('div');
    page.id = 'fullPortfolioListModal';
    page.className = 'full-list-page';
    page.innerHTML = `
        <div class="full-list-page-inner">
            <div class="full-list-page-top">
                <div class="full-list-title-row">
                    <div class="portfolio-section-title-group">
                        <h2 class="section-title">ניהול תיקי השקעה</h2>
                        <span class="portfolio-section-sub">כל התיקים (${clients.length})</span>
                    </div>
                    <button class="full-list-close-btn" onclick="closeFullPortfolioList()">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                        חזור לדשבורד
                    </button>
                </div>
                <div class="full-list-filters">
                    <div class="filter-group">
                        <button class="filter-btn active" onclick="_setFullListFilter('risk','all',this)">הכל</button>
                        <button class="filter-btn" onclick="_setFullListFilter('risk','high',this)">סיכון גבוה</button>
                        <button class="filter-btn" onclick="_setFullListFilter('risk','medium',this)">סיכון בינוני</button>
                        <button class="filter-btn" onclick="_setFullListFilter('risk','low',this)">סיכון נמוך</button>
                    </div>
                    <div class="filter-group">
                        <button class="filter-btn active" onclick="_setFullListFilter('asset','all',this)">הכל</button>
                        <button class="filter-btn" onclick="_setFullListFilter('asset','stocks',this)">מניות</button>
                        <button class="filter-btn" onclick="_setFullListFilter('asset','bonds',this)">אג"ח</button>
                    </div>
                    <div class="full-list-search-wrap">
                        <input type="text" class="full-list-search" id="fullListSearch" placeholder="חיפוש תיק לפי שם או טיקר..." oninput="_filterFullList()" />
                    </div>
                </div>
            </div>
            <div class="full-list-body" id="fullListBody"></div>
        </div>`;
    document.body.appendChild(page);
    document.body.classList.add('full-list-open');
    _filterFullList();
    setTimeout(() => page.classList.add('open'), 10);
    if (typeof updateURLState === 'function') updateURLState({ view: 'fulllist' });
}

function closeFullPortfolioList() {
    const page = document.getElementById('fullPortfolioListModal');
    if (!page) return;
    page.classList.remove('open');
    document.body.classList.remove('full-list-open');
    setTimeout(() => page.remove(), 300);
    if (typeof clearURLState === 'function') clearURLState();
}

function _setFullListFilter(type, value, btn) {
    if (type === 'risk') _fullListRiskFilter = value;
    if (type === 'asset') _fullListAssetFilter = value;
    // Update active state on buttons within the same filter-group
    const group = btn.closest('.filter-group');
    if (group) group.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    _filterFullList();
}

function _filterFullList() {
    const q = (document.getElementById('fullListSearch')?.value || '').toLowerCase().trim();
    let list = [...clients];
    // Apply risk filter
    if (_fullListRiskFilter !== 'all') list = list.filter(c => c.risk === _fullListRiskFilter);
    // Apply asset filter
    if (_fullListAssetFilter === 'stocks') list = list.filter(c => c.holdings.some(h => h.type === 'stock'));
    if (_fullListAssetFilter === 'bonds') list = list.filter(c => c.holdings.some(h => h.type === 'bond'));
    // Apply search
    if (q) list = list.filter(c => c.name.toLowerCase().includes(q) || c.holdings.some(h => h.ticker.toLowerCase().includes(q)));
    // Sort by return
    list.sort((a, b) => ((typeof _calcReturn === 'function') ? _calcReturn(b).returnPct - _calcReturn(a).returnPct : calcPortfolioReturn(b).returnPct - calcPortfolioReturn(a).returnPct));
    // Update count
    const sub = document.querySelector('#fullPortfolioListModal .portfolio-section-sub');
    if (sub) sub.textContent = list.length === clients.length ? `כל התיקים (${clients.length})` : `${list.length} מתוך ${clients.length} תיקים`;
    _renderFullList(list);
}

function _renderFullList(list) {
    const body = document.getElementById('fullListBody');
    if (!body) return;
    if (list.length === 0) {
        body.innerHTML = '<p style="text-align:center;color:var(--text-muted);padding:32px;font-size:14px">לא נמצאו תיקים</p>';
        return;
    }
    const isMobile = window.innerWidth <= 768;

    if (isMobile) {
        // Mobile: card-based rows with expand
        body.innerHTML = list.map(c => {
            const m = _calcListMetrics(c);
            const retClass = m.returnPct >= 0 ? 'positive' : 'negative';
            const retSign = m.returnPct >= 0 ? '+' : '';
            const cumClass = m.cumulativePnl >= 0 ? 'positive' : 'negative';
            const cumSign = m.cumulativePnl >= 0 ? '+' : '';
            const dailyClass = m.dailyPnl >= 0 ? 'positive' : 'negative';
            const dailySign = m.dailyPnl >= 0 ? '+' : '';
            const modelScore = (typeof rmModelScoreOf === "function" ? rmModelScoreOf(c) : null) ?? (c.modelScore != null ? c.modelScore : m.riskScore);
            const _msCol = modelScore >= 65 ? 'var(--risk-low)' : modelScore >= 45 ? 'var(--accent-yellow)' : 'var(--risk-high)';
            const initial = c.name ? c.name.charAt(0).toUpperCase() : '?';
            const maxDDClass = parseFloat(m.maxDD) < 0 ? 'negative' : '';
            return `
            <div class="full-list-card" data-id="${c.id}">
                <div class="full-list-card-top" onclick="closeFullPortfolioList(); openModal(${c.id})">
                    <div class="full-list-avatar">${initial}</div>
                    <div class="full-list-info">
                        <span class="full-list-name">${c.name}</span>
                        <span class="risk-badge ${c.risk}">${c.riskLabel || c.risk}</span>
                    </div>
                    <div class="full-list-numbers">
                        <span class="full-list-value">${formatCurrency(_clientDisplayValue(c))}</span>
                        <span class="full-list-ret price-change ${retClass}">${_bidiNum(retSign + m.returnPct.toFixed(2) + '%')}</span>
                    </div>
                    <span class="full-list-expand-icon" onclick="event.stopPropagation(); _toggleFullListCard(this.parentElement)" title="הצג נתונים מהירים">&#x25BC;</span>
                </div>
                <div class="full-list-card-details">
                    <div class="fl-detail-grid">
                        <div class="fl-detail-item"><span class="fl-detail-label">רווח/הפסד מצטבר</span><span class="fl-detail-val price-change ${cumClass}">${_bidiNum(cumSign + formatCurrency(Math.abs(m.cumulativePnl)))}</span></div>
                        <div class="fl-detail-item"><span class="fl-detail-label">רווח/הפסד יומי</span><span class="fl-detail-val price-change ${dailyClass}">${_bidiNum(dailySign + formatCurrency(Math.abs(m.dailyPnl)))}</span></div>
                        <div class="fl-detail-item"><span class="fl-detail-label">ציון מודל</span><span class="fl-detail-val"><span class="pl-score-badge" style="color:${_msCol};border-color:${_msCol}">${modelScore}</span></span></div>
                        <div class="fl-detail-item"><span class="fl-detail-label">ריכוזיות</span><span class="fl-detail-val">${m.concentration.toFixed(0)}% ${m.topHolding ? '(' + m.topHolding + ')' : ''}</span></div>
                        <div class="fl-detail-item"><span class="fl-detail-label">חשיפת מניות</span><span class="fl-detail-val">${m.marketExposure}%</span></div>
                        <div class="fl-detail-item"><span class="fl-detail-label">חשיפת אג"ח</span><span class="fl-detail-val">${m.bondExposure}%</span></div>
                        <div class="fl-detail-item"><span class="fl-detail-label">מזומן</span><span class="fl-detail-val">${formatCurrency(m.totalCash)}</span></div>
                        <div class="fl-detail-item"><span class="fl-detail-label">נכסים בתיק</span><span class="fl-detail-val">${m.holdingsCount}</span></div>
                        ${m.hasHistory ? `
                        <div class="fl-detail-item"><span class="fl-detail-label">VaR 95%</span><span class="fl-detail-val">${formatCurrency(m.VaR)}</span></div>
                        <div class="fl-detail-item"><span class="fl-detail-label">מקס' ירידה</span><span class="fl-detail-val price-change ${maxDDClass}">${_bidiNum(m.maxDD + '%')}</span></div>
                        <div class="fl-detail-item"><span class="fl-detail-label">יחס שארפ</span><span class="fl-detail-val">${m.sharpe}</span></div>
                        <div class="fl-detail-item"><span class="fl-detail-label">יחס סורטינו</span><span class="fl-detail-val">${m.sortino}</span></div>
                        <div class="fl-detail-item"><span class="fl-detail-label">סט"ת חודשי</span><span class="fl-detail-val">${m.stdDev}%</span></div>
                        ` : '<div class="fl-detail-item" style="grid-column:1/-1"><span class="fl-detail-label">אין היסטוריית ביצועים — יחסי סיכון לא זמינים</span></div>'}
                    </div>
                    <button class="fl-open-modal-btn" onclick="closeFullPortfolioList(); openModal(${c.id})">פתח תיק מלא &larr;</button>
                </div>
            </div>`;
        }).join('');
    } else {
        // Desktop: full table with all columns
        const tableRows = list.map(c => {
            const m = _calcListMetrics(c);
            const retClass = m.returnPct >= 0 ? 'price-change positive' : 'price-change negative';
            const retSign = m.returnPct >= 0 ? '+' : '';
            const maxDDClass = parseFloat(m.maxDD) < 0 ? 'price-change negative' : '';
            const modelScore = (typeof rmModelScoreOf === "function" ? rmModelScoreOf(c) : null) ?? (c.modelScore != null ? c.modelScore : m.riskScore);
            const _msCol = modelScore >= 65 ? 'var(--risk-low)' : modelScore >= 45 ? 'var(--accent-yellow)' : 'var(--risk-high)';
            const cumClass = m.cumulativePnl >= 0 ? 'price-change positive' : 'price-change negative';
            const cumSign = m.cumulativePnl >= 0 ? '+' : '';
            const dailyClass = m.dailyPnl >= 0 ? 'price-change positive' : 'price-change negative';
            const dailySign = m.dailyPnl >= 0 ? '+' : '';
            const initial = c.name ? c.name.charAt(0).toUpperCase() : '?';
            return `
            <div class="pl-row pl-data-row" onclick="closeFullPortfolioList(); openModal(${c.id})">
                <div class="pl-cell pl-c-name"><div class="pl-avatar">${initial}</div><span class="pl-name-text">${c.name}</span></div>
                <div class="pl-cell pl-c-risk"><span class="risk-badge ${c.risk}">${c.riskLabel || c.risk}</span></div>
                <div class="pl-cell pl-c-size">${formatCurrency(_clientDisplayValue(c))}</div>
                <div class="pl-cell pl-c-ret ${retClass}">${retSign}${m.returnPct.toFixed(2)}%</div>
                <div class="pl-cell pl-c-cumpnl ${cumClass}">${cumSign}${formatCurrency(Math.abs(m.cumulativePnl))}</div>
                <div class="pl-cell pl-c-dailypnl ${dailyClass}">${dailySign}${formatCurrency(Math.abs(m.dailyPnl))}</div>
                <div class="pl-cell pl-c-score"><span class="pl-score-badge" style="color:${_msCol};border-color:${_msCol}">${modelScore}</span></div>
                <div class="pl-cell pl-c-conc">${m.concentration.toFixed(0)}%</div>
                <div class="pl-cell pl-c-exp">${m.marketExposure}%</div>
                <div class="pl-cell pl-c-bondexp">${m.bondExposure}%</div>
                <div class="pl-cell pl-c-cash">${formatCurrency(m.totalCash)}</div>
                <div class="pl-cell pl-c-var">${m.hasHistory ? formatCurrency(m.VaR) : '—'}</div>
                <div class="pl-cell pl-c-maxdd ${maxDDClass}">${m.maxDD}%</div>
                <div class="pl-cell pl-c-sharpe">${m.sharpe}</div>
                <div class="pl-cell pl-c-sortino">${m.sortino}</div>
                <div class="pl-cell pl-c-std">${m.stdDev}%</div>
                <div class="pl-cell pl-c-holdings">${m.holdingsCount}</div>
                <div class="pl-cell pl-c-action">&#x203A;</div>
            </div>`;
        }).join('');

        body.innerHTML = `
            <div class="pl-table full-list-table">
                <div class="pl-row pl-header-row">
                    <div class="pl-cell pl-c-name">שם התיק</div>
                    <div class="pl-cell pl-c-risk">סיכון</div>
                    <div class="pl-cell pl-c-size">שווי תיק</div>
                    <div class="pl-cell pl-c-ret">תשואה %</div>
                    <div class="pl-cell pl-c-cumpnl">רווח/הפסד</div>
                    <div class="pl-cell pl-c-dailypnl">רווח יומי</div>
                    <div class="pl-cell pl-c-score">ציון מודל</div>
                    <div class="pl-cell pl-c-conc">ריכוזיות</div>
                    <div class="pl-cell pl-c-exp">חשיפת מניות</div>
                    <div class="pl-cell pl-c-bondexp">חשיפת אג"ח</div>
                    <div class="pl-cell pl-c-cash">מזומן</div>
                    <div class="pl-cell pl-c-var">VaR 95%</div>
                    <div class="pl-cell pl-c-maxdd">מקס' ירידה</div>
                    <div class="pl-cell pl-c-sharpe">שארפ</div>
                    <div class="pl-cell pl-c-sortino">סורטינו</div>
                    <div class="pl-cell pl-c-std">סט"ת חודשי</div>
                    <div class="pl-cell pl-c-holdings">נכסים</div>
                    <div class="pl-cell pl-c-action"></div>
                </div>
                ${tableRows}
            </div>`;
    }
}

// Toggle expand/collapse for mobile full-list cards
function _toggleFullListCard(topEl) {
    const card = topEl.closest('.full-list-card');
    if (!card) return;
    card.classList.toggle('expanded');
}

function setPortfolioView(mode, btn) {
    _portfolioView = mode;
    try { localStorage.setItem('portfolio_view', mode); } catch (e) { /* ignore */ }
    const grid = document.getElementById('clientsGrid');
    if (!grid) return;
    grid.classList.toggle('list-view', mode === 'list' && !_muxPhone());
    document.querySelectorAll('#viewToggleGroup .view-toggle-btn').forEach(b => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
    const sub = document.getElementById('portfolioSectionSub');
    if (sub) sub.textContent = mode === 'list' && !_muxPhone() ? 'דירוג לפי תשואה (TOP 12)' : '';
    renderClientCards();
}

// The element that actually scrolls the dashboard (window or an inner content wrapper).
function _dashScrollEl() {
    let el = document.getElementById('clientsGrid');
    while (el && el !== document.body) {
        const oy = getComputedStyle(el).overflowY;
        if ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 4) return el;
        el = el.parentElement;
    }
    return document.scrollingElement || document.documentElement;
}

function renderClientCards() {
    _cardRenderKey++;
    // Preserve scroll across the full rebuild so a background price refresh / enrichment never makes
    // the dashboard jump under the user.
    const _sc = _dashScrollEl();
    const _scTop = _sc ? _sc.scrollTop : 0;
    const _restoreScroll = () => { if (_sc && _scTop && Math.abs(_sc.scrollTop - _scTop) > 1) _sc.scrollTop = _scTop; };
    const grid = document.getElementById('clientsGrid');
    grid.innerHTML = '';
    // Phone + list view → compact collapsible cards (not the desktop table).
    const _muxPh = _muxPhone();
    const _muxList = _portfolioView === 'list' && _muxPh;
    grid.classList.toggle('mux-list', _muxList);
    // Restore view mode after innerHTML wipe — and sync the toggle button + subtitle to the
    // persisted view, so a page refresh keeps list/grid instead of snapping back to grid.
    grid.classList.toggle('list-view', _portfolioView === 'list' && !_muxList);
    try {
        const gridBtn = document.getElementById('btnGridView');
        const listBtn = document.getElementById('btnListView');
        if (gridBtn) gridBtn.classList.toggle('active', _portfolioView === 'grid');
        if (listBtn) listBtn.classList.toggle('active', _portfolioView === 'list');
        const sub = document.getElementById('portfolioSectionSub');
        if (sub) sub.textContent = _portfolioView === 'list' && !_muxList ? 'דירוג לפי תשואה (TOP 12)' : '';
    } catch (e) { /* ignore */ }

    // Destroy only card-level charts (doughnut + sparkline), preserve exposure/modal charts
    const preserveKeys = ['sector-exposure', 'modal-sector'];
    Object.keys(charts).forEach(key => {
        if (preserveKeys.includes(key)) return;
        _safeDestroyChart(key);
    });

    // No portfolios in memory. CRITICAL: only show the "אין תיקים" empty state once the server
    // has DEFINITIVELY confirmed the account has zero portfolios (window._clientsConfirmedEmpty).
    // In every other case — initial load, a transient fetch error, an auth race — show a LOADING
    // state instead, so a user who HAS portfolios never sees a false "no portfolios" flash.
    if (!clients || clients.length === 0) {
        const confirmedEmpty = (typeof window !== 'undefined') && window._clientsConfirmedEmpty === true;
        // Phones: skeleton cards while loading; when the load ended without data, say so and offer a
        // reload instead of a spinner that could otherwise stay up for good.
        const _muxLs = _muxClientsLoadState();
        if (_muxLs) {
            grid.innerHTML = _muxLs === 'skel' ? _muxCardsSkel()
                : `<div class="empty-state glass-card mux-load-fail" role="status">
                       <h3>לא הצלחנו לטעון את התיקים כרגע</h3>
                       <p>ייתכן שהחיבור איטי. התיקים יופיעו כאן כשהטעינה תצליח, או טען מחדש עכשיו.</p>
                       <button class="onboard-cta" onclick="location.reload()">טען מחדש</button>
                   </div>`;
            // The summary was drawn while loading — redraw it with the final state.
            if (_muxLs === 'fail' && document.querySelector('#summaryBar .summary-main.mux-skel-on')) renderSummaryBar();
            updateRiskMiniSummary([]);
            return;
        }
        grid.innerHTML = confirmedEmpty
            ? `<div class="empty-state glass-card">
                   <div class="empty-state-icon">📊</div>
                   <h3>בוא נבנה את התיק הראשון שלך</h3>
                   <p style="max-width:440px;margin:0 auto 18px;color:var(--text-muted);line-height:1.7">הוסף תיק ידנית, או <strong style="color:var(--accent-blue)">ייבא קובץ Excel/PDF מכל ברוקר</strong> — הפלטפורמה תקרא אוטומטית את ההחזקות, המחירים והתשואות תוך 30 שניות.</p>
                   <button class="onboard-cta" onclick="openMgmtModal('addClient')">+ הוסף / ייבא תיק</button>
               </div>`
            : `<div class="empty-state glass-card">
                   <div class="rep-spinner" style="margin:0 auto 14px"></div>
                   <h3>טוען תיקים…</h3>
                   <p style="color:var(--text-muted)">רגע, מושך את נתוני התיקים</p>
               </div>`;
        updateRiskMiniSummary([]);
        return;
    }

    let filtered = clients.filter(c => {
        if (activeFilters.risk !== 'all' && c.risk !== activeFilters.risk) return false;
        if (activeFilters.sector !== 'all') {
            const hasSector = c.holdings.some(h => h.sector === activeFilters.sector);
            if (!hasSector) return false;
        }
        if (activeFilters.search) {
            const q = activeFilters.search.toLowerCase();
            const nameMatch = c.name.toLowerCase().includes(q);
            const tickerMatch = c.holdings.some(h => h.ticker.toLowerCase().includes(q) || h.name.toLowerCase().includes(q));
            if (!nameMatch && !tickerMatch) return false;
        }
        if (activeFilters.sizeMin !== null && c.portfolioValue < activeFilters.sizeMin) return false;
        if (activeFilters.sizeMax !== null && c.portfolioValue > activeFilters.sizeMax) return false;
        const returnPct = (typeof _calcReturn === 'function') ? _calcReturn(c).returnPct : calcPortfolioReturn(c).returnPct;
        if (activeFilters.returnMin !== null && returnPct < activeFilters.returnMin) return false;
        if (activeFilters.returnMax !== null && returnPct > activeFilters.returnMax) return false;
        return true;
    });

    // Update risk mini-summary with filtered results
    updateRiskMiniSummary(filtered);

    // Sorting
    const _retOf = (c) => (typeof _calcReturn === 'function') ? _calcReturn(c).returnPct : calcPortfolioReturn(c).returnPct;
    if (activeFilters.sort === 'return-high') {
        filtered.sort((a, b) => _retOf(b) - _retOf(a));
    } else if (activeFilters.sort === 'return-low') {
        filtered.sort((a, b) => _retOf(a) - _retOf(b));
    } else if (activeFilters.sort === 'size-high') {
        filtered.sort((a, b) => b.portfolioValue - a.portfolioValue);
    } else if (activeFilters.sort === 'size-low') {
        filtered.sort((a, b) => a.portfolioValue - b.portfolioValue);
    }

    // No matching results for current filter
    if (filtered.length === 0) {
        grid.innerHTML = `
            <div class="empty-state glass-card">
                <div class="empty-state-icon">🔍</div>
                <h3>לא נמצאו תיקים תואמים</h3>
                <p>נסה לשנות את הפילטרים או לחץ על <strong style="color:var(--accent-blue)">"הכל"</strong></p>
            </div>
        `;
        return;
    }

    // ── List view: render data-dense table instead of cards ──
    if (_portfolioView === 'list' && !_muxList) {
        _renderListView(filtered, grid);
        return;
    }

    filtered.forEach(client => {
        const card = document.createElement('div');
        card.className = 'client-card glass-card';
        if (_muxPh) card.dataset.cid = client.id;
        if (_muxList) {
            card.classList.add('mux-cc');
            if (_muxOpenCards.has(client.id)) card.classList.add('mux-open');
            card.onclick = () => _muxToggleCard(card, client.id);
        } else {
            card.onclick = () => openModal(client.id);
        }

        const stockHoldings = client.holdings.filter(h => h.type === 'stock');
        const bondHoldings = client.holdings.filter(h => h.type === 'bond');

        const showStocks = activeFilters.asset === 'all' || activeFilters.asset === 'stocks';
        const showBonds = activeFilters.asset === 'all' || activeFilters.asset === 'bonds';

        // === Asset rows (stocks + bonds) ===
        let assetsHTML = '';
        if (showStocks) {
            stockHoldings.slice(0, 3).forEach(h => {
                const _cardBase = _holdingDayBaseline(h); // bought-today → from buy price, not yesterday's close
                const change = _cardBase > 0 ? ((h.price - _cardBase) / _cardBase * 100) : 0;
                const changeClass = change >= 0 ? 'positive' : 'negative';
                const changeSign = change >= 0 ? '+' : '';
                const heName = (typeof getHebrewName === 'function') ? getHebrewName(h) : '';
                const cardStockName = heName || h.ticker;
                const currSym = h.currency === 'ILS' ? '₪' : '$';
                const displayName = cardStockName.length > 12 ? cardStockName.slice(0, 12) + '…' : cardStockName;
                assetsHTML += `
                    <div class="allocation-row">
                        <span class="allocation-label">
                            <span class="allocation-dot" style="background: var(--alloc-stock)"></span>
                            ${_bidiName(displayName)}
                        </span>
                        <span class="allocation-value">
                            <span class="alloc-pct">${h.allocationPct.toFixed(1)}%</span>
                            <span class="alloc-chg price-change ${changeClass}" title="שינוי יומי (מול סגירה קודמת)">${_bidiNum(changeSign + change.toFixed(1) + '%')}</span>
                            <span class="alloc-price">${currSym}${formatPrice(h.price)}</span>
                        </span>
                    </div>`;
            });
            if (stockHoldings.length > 3) {
                assetsHTML += `<div class="allocation-row" style="color:var(--text-muted);font-size:11px">+${stockHoldings.length - 3} מניות נוספות</div>`;
            }
        }
        if (showBonds && bondHoldings.length > 0) {
            assetsHTML += `<div class="alloc-group-label" style="font-size:9px;color:var(--text-muted);padding:4px 0 1px;margin-top:2px;border-top:1px solid rgba(255,255,255,0.04);letter-spacing:0.5px">אג״ח</div>`;
            bondHoldings.slice(0, 2).forEach(h => {
                const bondCurrSym = h.currency === 'ILS' ? '₪' : '$';
                const bondLabel = _conciseBondLabel(h);
                assetsHTML += `
                    <div class="allocation-row">
                        <span class="allocation-label">
                            <span class="allocation-dot" style="background: var(--alloc-bond)"></span>
                            ${_bidiName(bondLabel)}
                        </span>
                        <span class="allocation-value">
                            <span class="alloc-pct">${h.allocationPct.toFixed(1)}%</span>
                            <span class="alloc-chg" aria-hidden="true" style="visibility:hidden">+0%</span>
                            <span class="alloc-price">${bondCurrSym}${formatPrice(h.price)}</span>
                        </span>
                    </div>`;
            });
            if (bondHoldings.length > 2) {
                assetsHTML += `<div class="allocation-row" style="color:var(--text-muted);font-size:11px">+${bondHoldings.length - 2} אג"ח נוספות</div>`;
            }
        }

        // === Cash rows — ALWAYS show both USD and ILS ===
        let _cashUsd = client.cash?.usd || 0;
        let _cashIls = client.cash?.ils || 0;
        // Legacy fallback: if both buckets are 0 but cashBalance exists, show as USD
        if (_cashUsd === 0 && _cashIls === 0 && (client.cashBalance || 0) > 0) {
            _cashUsd = client.cashBalance;
        }
        const _cashUsdPctVal = client.portfolioValue > 0 ? (_cashUsd / (typeof USD_ILS_RATE !== 'undefined' ? USD_ILS_RATE : 3.7) > 0 ? _cashUsd : 0) : 0;
        const _cashIlsPctVal = client.portfolioValue > 0 ? (_cashIls / (typeof USD_ILS_RATE !== 'undefined' ? USD_ILS_RATE : 3.7) > 0 ? _cashIls / (typeof USD_ILS_RATE !== 'undefined' ? USD_ILS_RATE : 3.7) : 0) : 0;
        const cashHTML = `
            <div class="allocation-row cash-row">
                <span class="allocation-label">
                    <span class="allocation-dot" style="background:var(--alloc-cash)"></span>
                    מזומן (USD)
                </span>
                <span class="cash-amount">${formatCurrency(_cashUsd, 'USD')}</span>
            </div>
            <div class="allocation-row cash-row">
                <span class="allocation-label">
                    <span class="allocation-dot" style="background:var(--alloc-cash)"></span>
                    מזומן (ILS)
                </span>
                <span class="cash-amount">${formatCurrency(_cashIls, 'ILS')}</span>
            </div>`;

        // Compute donut percentages directly from raw values so that newly created
        // portfolios (where allocation_pct hasn't been recalculated yet) still render
        // the correct stock/bond split instead of falling through to the empty ring.
        const _donutFx = (cur) => (typeof getFxRate === 'function') ? getFxRate(cur || 'USD', 'USD') : 1;
        const _stockValueUsd = stockHoldings.reduce((s, h) => s + ((h.value || h.shares * h.price) || 0) * _donutFx(h.currency), 0);
        const _bondValueUsd  = bondHoldings.reduce((s, h)  => s + ((h.value || h.shares * h.price) || 0) * _donutFx(h.currency), 0);
        // Cash is part of the portfolio — the row weights (allocationPct) are taken over the total
        // INCLUDING cash, so the donut must be too, or it shows "מניות 100%" beside a cash balance.
        const _cashValueUsd = Math.max(0, _cashUsd) + Math.max(0, _cashIls) * _donutFx('ILS');
        const _assetTotalUsd = _stockValueUsd + _bondValueUsd + _cashValueUsd;
        const totalStockPct = _assetTotalUsd > 0 ? (_stockValueUsd / _assetTotalUsd * 100) : 0;
        const totalBondPct  = _assetTotalUsd > 0 ? (_bondValueUsd  / _assetTotalUsd * 100) : 0;
        const totalCashPct  = _assetTotalUsd > 0 ? (_cashValueUsd  / _assetTotalUsd * 100) : 0;

        // FX-aware return — respects the תשואה מתואמת מט"ח toggle
        const _pr = _calcReturn(client);
        const profit = _pr.profit;
        const returnPct = _pr.returnPct;

        // Detect "price not yet resolved" — use _livePriceResolved flag set by mapHolding / price-service
        const stockHoldingsWithCost = stockHoldings.filter(h => h.shares > 0 && h.costBasis > 0);
        const allPricesStale = stockHoldingsWithCost.length > 0 && stockHoldingsWithCost.every(h => !h._livePriceResolved);

        const profitSign = allPricesStale ? '' : (profit >= 0 ? '+' : '');

        // Return badge color
        const returnColor = allPricesStale ? '' : (returnPct >= 0 ? 'yield-positive' : 'yield-negative');

        // Currency exposure for card
        const _fx = (cur) => (typeof getFxRate === 'function') ? getFxRate(cur || 'USD', 'USD') : 1;
        const _hv = (h) => h._valueInDisplayCurrency != null ? h._valueInDisplayCurrency : (h.value || 0) * _fx(h.currency);
        let _cardUsdVal = 0, _cardIlsVal = 0;
        client.holdings.forEach(h => {
            const cur = (h.currency || 'USD').toUpperCase();
            if (cur === 'ILS' || cur === 'ILA') _cardIlsVal += _hv(h);
            else _cardUsdVal += _hv(h);
        });
        _cardUsdVal += _cashUsd;
        _cardIlsVal += _cashIls / (typeof USD_ILS_RATE !== 'undefined' ? USD_ILS_RATE : 3.7);
        const _cardTotal = Math.max(_cardUsdVal + _cardIlsVal, 1);
        const _cardUsdPct = (_cardUsdVal / _cardTotal * 100).toFixed(0);
        const _cardIlsPct = (100 - parseFloat(_cardUsdPct)).toFixed(0);

        // Composite MODEL chip (0–100) — the SAME score as the list/modal: 40% fundamental +
        // 40% SML/CML + 20% technical of the held companies (read from the live model). While
        // the risky book is still loading, show "מחשב" rather than a number that would change.
        const _mc = (typeof rmModelScoreOf === 'function') ? rmModelScoreOf(client) : (client.modelScore != null ? client.modelScore : null);
        const _mcColor = _mc == null ? 'var(--text-muted)'
            : _mc >= 65 ? 'var(--risk-low)' : _mc >= 45 ? 'var(--accent-yellow)' : 'var(--risk-high)';
        // Model score is intentionally NOT shown on the card (external/grid view) — it appears only
        // inside the opened portfolio (the model analysis + action plan in the modal).
        const _mcChip = '';

        // Allocation-breach chip — equities pushed cash below the portfolio's
        // minimum-cash target. Click → smart page with the rebalance instructions.
        let _allocChip = '';
        if (typeof allocBreachOf === 'function') {
            const _br = allocBreachOf(client);
            if (_br) {
                _allocChip = `<button class="card-alloc-btn"
                    onclick="event.stopPropagation(); if(typeof openBulkPage==='function') openBulkPage(${client.id})"
                    title="מזומן ${_br.cashPct.toFixed(1)}% מתחת ליעד ${_br.target}% — לחץ להוראות איזון">⚠ חריגה מאלוקציה</button>`;
            }
        }

        card.innerHTML = `
                <div class="card-header">
                    <div class="card-header-start">
                        <h3 class="client-name">${client.name}</h3>
                        <span class="risk-badge ${client.risk}">${client.riskLabel}</span>
                        ${_mcChip}
                        ${_allocChip}
                    </div>
                    <div class="card-header-end">
                        <div class="card-view-toggle">
                            <button class="view-toggle-btn active" onclick="event.stopPropagation();" title="תרשים">
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21.21 15.89A10 10 0 1 1 8 2.83"/><path d="M22 12A10 10 0 0 0 12 2v10z"/></svg>
                            </button>
                            <button class="view-toggle-btn" onclick="event.stopPropagation(); openFullscreenChart(${client.id})" title="גרף ביצועים">
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="22 7 13.5 15.5 8.5 10.5 2 17"/></svg>
                            </button>
                        </div>
                        <div class="card-actions">
                            <button class="card-action-btn deposit" onclick="event.stopPropagation(); openMgmtModal('depositCash', clients.find(c=>c.id===${client.id}))" title="הפקד מזומן">
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
                            </button>
                            <button class="card-action-btn" onclick="event.stopPropagation(); openMgmtModal('editClient', clients.find(c=>c.id===${client.id}))" title="ערוך תיק">
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>
                            </button>
                            <button class="card-action-btn delete" onclick="event.stopPropagation(); openMgmtModal('deleteClient', clients.find(c=>c.id===${client.id}))" title="מחק תיק">
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/></svg>
                            </button>${_muxPh ? `
                            <button type="button" class="card-action-btn mux-more" onclick="event.stopPropagation(); _muxCardMenu(${client.id})" aria-label="פעולות נוספות" aria-haspopup="dialog" title="פעולות נוספות">
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>
                            </button>` : ''}
                        </div>
                    </div>
                </div>
                <div class="card-body">
                    <div class="chart-container">
                        <canvas id="chart-${client.id}" data-render-key="${_cardRenderKey}"></canvas>
                    </div>
                    <div class="donut-legend" aria-label="מקרא">
                        <span class="donut-legend-item"><i style="background:var(--alloc-stock)"></i>מניות <b>${_assetTotalUsd > 0 ? totalStockPct.toFixed(1) + '%' : '—'}</b></span>
                        <span class="donut-legend-item"><i style="background:var(--alloc-bond)"></i>אג״ח <b>${_assetTotalUsd > 0 ? totalBondPct.toFixed(1) + '%' : '—'}</b></span>
                        <span class="donut-legend-item"><i style="background:var(--alloc-cash)"></i>מזומן <b>${_assetTotalUsd > 0 ? totalCashPct.toFixed(1) + '%' : '—'}</b></span>
                    </div>
                    <div class="holdings-summary">
                        <div class="holdings-list">${assetsHTML}</div>
                        <div class="cash-section">${cashHTML}</div>
                    </div>
                </div>
                <div class="card-sparkline-section">
                    <div class="time-range-toggle">
                        <button class="time-range-btn" onclick="event.stopPropagation(); setCardTimeRange(${client.id}, '1m', this)">1M</button>
                        <button class="time-range-btn" onclick="event.stopPropagation(); setCardTimeRange(${client.id}, '3m', this)">3M</button>
                        <button class="time-range-btn" onclick="event.stopPropagation(); setCardTimeRange(${client.id}, '1y', this)">1Y</button>
                        <button class="time-range-btn active" onclick="event.stopPropagation(); setCardTimeRange(${client.id}, 'all', this)">All</button>
                    </div>
                    <div class="card-performance chart-wrapper-relative">
                        <div class="card-performance-chart">
                            <canvas id="perf-${client.id}" data-render-key="${_cardRenderKey}"></canvas>
                        </div>
                    </div>
                </div>
            <div class="card-footer">
                <div class="card-footer-stat">
                    <span class="card-footer-label">תשואה</span>
                    <span class="card-footer-value ${returnColor}">${allPricesStale ? '<span class="stat-stale">ממתין...</span>' : _bidiNum(`${profitSign}${returnPct.toFixed(2)}%`)}</span>
                </div>
                <div class="card-footer-stat card-footer-stat-center">
                    <span class="card-footer-label">רווח / הפסד</span>
                    <span class="card-footer-value ${returnColor}">${allPricesStale ? '<span class="stat-stale">—</span>' : _bidiNum(`${profitSign}${formatCurrency(Math.abs(profit))}`)}</span>
                </div>
                <div class="card-footer-stat card-footer-stat-end">
                    <span class="card-footer-label">שווי תיק${_fxAdjustedReturn ? ' <span class="fx-badge">FX</span>' : ''}</span>
                    <span class="card-footer-value">${formatCurrency(_clientDisplayValue(client))}</span>
                </div>
            </div>
            <div class="card-currency-bar">
                <span class="card-cur-label">${_bidiNum('$ ' + _cardUsdPct + '%')}</span>
                <div class="card-cur-track"><div class="card-cur-fill" style="width:${_cardUsdPct}%"></div></div>
                <span class="card-cur-label">${_bidiNum('₪ ' + _cardIlsPct + '%')}</span>
            </div>
            ${(() => {
                // ALWAYS rendered (— when there's no USD exposure): a conditional row made
                // cards different heights, so the sparkline/footer didn't align across cards.
                const pnl = (typeof calcFxPnlIls === 'function') ? calcFxPnlIls(client) : null;
                if (!pnl || !isFinite(pnl.ils) || Math.abs(pnl.ils) < 1) {
                    return `<div class="card-fx-pnl" title="הרווח/הפסד בשקלים הנובע משינוי שער הדולר על אחזקות ה-USD בתיק">רווח/הפסד מהחזקת מט"ח ($): <b>—</b></div>`;
                }
                const cls = pnl.ils >= 0 ? 'val-positive' : 'val-negative';
                const sign = pnl.ils >= 0 ? '+' : '−';
                return `<div class="card-fx-pnl" title="הרווח/הפסד בשקלים הנובע משינוי שער הדולר על אחזקות ה-USD בתיק">רווח/הפסד מהחזקת מט"ח ($): <b class="${cls}">${_bidiNum(sign + '₪' + Math.abs(Math.round(pnl.ils)).toLocaleString('en-US'))}</b></div>`;
            })()}
            ${_muxList ? `
            <button type="button" class="mux-cc-full" onclick="event.stopPropagation(); openModal(${client.id})">פתיחת התיק המלא</button>
            <button type="button" class="mux-cc-toggle" aria-expanded="${_muxOpenCards.has(client.id) ? 'true' : 'false'}" onclick="event.stopPropagation(); _muxToggleCard(this.closest('.client-card'), ${client.id})">
                <span class="mux-cc-toggle-lbl">${_muxOpenCards.has(client.id) ? 'הסתר פרטים' : 'הצג פרטים'}</span>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>
            </button>` : ''}
        `;

        grid.appendChild(card);

        // Create pie chart + performance sparkline (version-guarded)
        const renderKey = _cardRenderKey; // capture current version
        setTimeout(() => {
            // Stale callback — a newer renderClientCards() already ran
            if (renderKey !== _cardRenderKey) return;

            const ctx = document.getElementById(`chart-${client.id}`);
            if (!ctx) return;

            // Destroy any existing chart on this canvas (belt-and-suspenders)
            _safeDestroyChart(client.id);
            _destroyChartOnCanvas(ctx);
            _clearCanvas(ctx);

            // Handle zero-data: show placeholder ring with "fetching" message when all prices are stale,
            // or a "cash-only" ring when there are no holdings.
            const hasData = totalStockPct > 0 || totalBondPct > 0;
            if (!hasData && allPricesStale && stockHoldings.length > 0) {
                // Prices not yet fetched — show a "loading" placeholder ring
                ctx.parentElement.style.position = 'relative';
                const loadingMsg = document.createElement('div');
                loadingMsg.style.cssText = 'position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);color:var(--text-muted);font-size:10px;text-align:center;pointer-events:none;';
                loadingMsg.textContent = 'טוען מחירים...';
                ctx.parentElement.appendChild(loadingMsg);
            }
            const chartData = hasData ? [totalStockPct, totalBondPct, totalCashPct] : [1];
            const chartLabels = hasData ? ['מניות', 'אג"ח', 'מזומן'] : (allPricesStale && stockHoldings.length > 0 ? ['טוען...'] : ['מזומן']);
            // Slice colours = the rows' dots and the legend (--alloc-stock / --alloc-bond / --alloc-cash).
            const _cs = getComputedStyle(document.documentElement);
            const _cv = (n, fb) => (_cs.getPropertyValue(n) || '').trim() || fb;
            const chartBg = hasData ? [_cv('--alloc-stock', '#00e5ff'), _cv('--alloc-bond', '#a855f7'), _cv('--alloc-cash', '#ffb300')] : ['rgba(255,255,255,0.08)'];

            charts[client.id] = new Chart(ctx, {
                type: 'doughnut',
                data: {
                    labels: chartLabels,
                    datasets: [{
                        data: chartData,
                        backgroundColor: chartBg,
                        // Slices touch with NO gap; a hairline in each slice's own colour seals the
                        // anti-aliasing seam between neighbours. The empty ring keeps a faint outline.
                        borderWidth: hasData ? 0.6 : 1,
                        borderColor: hasData ? chartBg : 'rgba(255,255,255,0.15)',
                        spacing: 0,
                        hoverOffset: hasData ? 6 : 0
                    }]
                },
                options: {
                    animation: false,   // no grow-animation on every re-render → no dashboard "jumps"
                    devicePixelRatio: Math.max(2, window.devicePixelRatio || 1),   // razor-sharp edges
                    responsive: true,
                    maintainAspectRatio: true,
                    cutout: '55%',
                    plugins: {
                        legend: { display: false },
                        tooltip: {
                            enabled: hasData,
                            rtl: true,
                            textDirection: 'rtl',
                            callbacks: {
                                label: (ctx) => ` ${ctx.label}: ${ctx.parsed.toFixed(1)}%`
                            }
                        }
                    }
                }
            });

            // Performance sparkline — async to support synthetic fallback
            _renderCardSparkline(client, renderKey);
        }, 50);
    });
    _restoreScroll();
    requestAnimationFrame(_restoreScroll);
}

// ========== REFRESH DASHBOARD ==========

function refreshDashboard() {
    renderSummaryBar();
    renderExposureSection();
    renderClientCards();
}
