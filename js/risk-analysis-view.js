// Chart line colors follow the theme: day mode gets DEEPER, calmer tones (per the user
// — the neon frontier green / glowing cyan CML read harsh on the cream skin).
function _rmFrontierGreen() { return (typeof document !== 'undefined' && document.documentElement.classList.contains('day-mode')) ? '#059669' : '#22ff88'; }
function _rmCmlBlue() { return (typeof document !== 'undefined' && document.documentElement.classList.contains('day-mode')) ? '#0284c7' : '#38bdf8'; }
// ========== CML / SML RISK ANALYSIS VIEW ==========
//
// Per-portfolio CML/SML view: the "CML / SML" tab, correlation and news inside the client modal,
// and the recommended-stocks dialog. Driven by risk-models.js. (The standalone page was removed.)


// Splits the Markowitz frontier into the EFFICIENT branch (GMV upward — the
// optimal region, drawn bright/thick) and the INEFFICIENT branch (below GMV —
// dim/dashed). Returns ready-to-use Chart.js datasets (values already ×100).
function _frontierDatasets(fr) {
    if (!fr || !fr.points || fr.points.length < 5) return [];
    const pts = fr.points.map(p => ({ x: p.x * 100, y: p.y * 100 }));
    const gmvY = fr.gmv ? fr.gmv.y * 100 : null;
    if (gmvY == null) {
        return [{ type: 'line', label: 'חזית יעילה', data: pts, borderColor: _rmFrontierGreen(), borderWidth: 3, pointRadius: 0, fill: false, tension: 0.4, order: 5 }];
    }
    const lower = pts.filter(p => p.y <= gmvY + 1e-6);
    const upper = pts.filter(p => p.y >= gmvY - 1e-6);
    const out = [];
    if (lower.length > 1) out.push({
        type: 'line', label: 'חזית — לא יעיל', data: lower,
        borderColor: 'rgba(148,163,184,0.45)', borderWidth: 2, borderDash: [4, 3],
        pointRadius: 0, fill: false, tension: 0.4, order: 6,
    });
    if (upper.length > 1) out.push({
        type: 'line', label: 'אזור אופטימלי (חזית יעילה)', data: upper,
        borderColor: _rmFrontierGreen(), borderWidth: 4, pointRadius: 0, fill: false, tension: 0.4,
        borderCapStyle: 'round', order: 5,
    });
    return out;
}

// Projects a portfolio onto the EFFICIENT frontier at its expected return:
// returns the {x:σ, y:return} point on the green region for that return level
// (clamped to the efficient range). Lets the portfolio dot slide along the curve.
function _projectOntoEfficient(fr, retPct) {
    if (!fr || !fr.points || fr.points.length < 3) return null;
    const gmvY = fr.gmv ? fr.gmv.y * 100 : -Infinity;
    const eff = fr.points.map(p => ({ x: p.x * 100, y: p.y * 100 }))
        .filter(p => p.y >= gmvY - 1e-6)
        .sort((a, b) => a.y - b.y);
    if (eff.length < 2) return null;
    const r = Math.max(eff[0].y, Math.min(eff[eff.length - 1].y, retPct));
    for (let i = 1; i < eff.length; i++) {
        if (eff[i].y >= r) {
            const a = eff[i - 1], b = eff[i];
            const t = (b.y - a.y) ? (r - a.y) / (b.y - a.y) : 0;
            return { x: a.x + t * (b.x - a.x), y: r };
        }
    }
    return eff[eff.length - 1];
}

// Day-mode aware chart inks: light charts get BLACK numbers/labels, night keeps
// the existing light ink. Charts are re-rendered on theme toggle.
function _chartDay() {
    return typeof document !== 'undefined' && document.documentElement.classList.contains('day-mode');
}

// Forces the legend to reserve at least TWO rows of height. CML's legend (6 items)
// naturally wraps to 2 rows while SML's (≤5) fits in 1 — which left the two chart
// panels' plot areas (and their points) at different heights. Pinning a minimum
// legend height on BOTH makes them align, so the SML icons sit at the CML height.
const _minLegendHeightPlugin = {
    id: 'minLegendHeight',
    beforeInit(chart) {
        const legend = chart.legend;
        if (!legend || legend.__pinned) return;
        legend.__pinned = true;
        const origFit = legend.fit;
        legend.fit = function () {
            origFit.call(this);
            this.height = Math.max(this.height, 54); // ≈ two legend rows
        };
    }
};

function _scatterOpts(xLabel, yLabel) {
    const day = _chartDay();
    const tick = day ? '#0f172a' : '#64748b';
    const axisTitle = day ? '#334155' : '#94a3b8';
    const grid = day ? 'rgba(15,23,42,0.1)' : 'rgba(148,163,184,0.12)';
    const legend = day ? '#0f172a' : '#cbd5e1';
    return {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
            legend: { labels: { color: legend, font: { family: 'Assistant' }, usePointStyle: true } },
            tooltip: {
                callbacks: {
                    label: (ctx) => {
                        const d = ctx.raw || {};
                        const name = d.name != null ? d.name : ctx.dataset.label;
                        const x = typeof d.x === 'number' ? d.x.toFixed(2) : d.x;
                        const y = typeof d.y === 'number' ? d.y.toFixed(1) : d.y;
                        return `${name}:  ${x} , ${y}%`;
                    }
                }
            }
        },
        scales: {
            // type:'linear' is ESSENTIAL — without it, a chart that mixes a 'line'
            // dataset (the SML/CML/frontier) with 'scatter' points defaults the
            // x-axis to 'category', which drops every point onto index 0 and renders
            // the whole thing as a meaningless vertical line. Forcing linear axes is
            // what makes the points spread by their real β / σ values.
            x: { type: 'linear', position: 'bottom', bounds: 'data', offset: false,
                 title: { display: true, text: xLabel, color: axisTitle },
                 ticks: { color: tick }, grid: { color: grid } },
            y: { type: 'linear',
                 title: { display: true, text: yLabel, color: axisTitle },
                 ticks: { color: tick }, grid: { color: grid } }
        }
    };
}

// ── 4b. Per-portfolio CML/SML advisory ──

// ── util ──
function _riskEsc(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ════════ PER-PORTFOLIO CML/SML (client modal tab) ════════
const _modalRiskCharts = {};

async function _renderModalRiskCharts(clientId) {
    const client = (typeof clients !== 'undefined') ? clients.find(c => c.id === clientId) : null;
    if (!client) return;
    const advBox = document.getElementById('modalCmlSmlAdvisory');

    // Always (re)build — buildRiskModel is cached by a holdings signature, so this is
    // instant when nothing changed, but rebuilds (and moves the dot) after any
    // buy/sell. This is what makes holdings changes reflect directly on the curve.
    let model = null;
    try { model = await buildRiskModel(clients); } catch (e) { model = window._lastRiskModel; }
    if (!model) {
        if (advBox) advBox.innerHTML = '<div class="adv-empty">לא ניתן לבנות ניתוח כרגע — נסה לרענן.</div>';
        return;
    }
    window._lastRiskModel = model;

    for (const k of Object.keys(_modalRiskCharts)) {
        try { _modalRiskCharts[k].destroy(); } catch (e) { /* noop */ }
        delete _modalRiskCharts[k];
    }
    requestAnimationFrame(() => {
        _drawModalCML(model, client);
        _drawModalSML(model, client);
    });

    if (advBox && typeof buildPortfolioAdvisory === 'function' && typeof renderAdvisoryHTML === 'function') {
        try {
            const adv = buildPortfolioAdvisory(client, model);
            // The candidate grid is reachable via the "המלצות מניות לאיזון התיק" button
            // above — don't duplicate it inline in this tab.
            advBox.innerHTML = renderAdvisoryHTML(adv, { clientId, noCandidates: true });
        } catch (e) {
            advBox.innerHTML = '<div class="adv-empty">לא ניתן לבנות ניתוח כרגע.</div>';
        }
    }
}

function _drawModalCML(model, client) {
    const canvas = document.getElementById('modal-cml-chart');
    if (!canvas || typeof Chart === 'undefined') return;
    const rfPct = model.rf * 100;
    const fr = model.frontier;
    const tang = (fr && fr.tangency) ? { x: fr.tangency.x * 100, y: fr.tangency.y * 100, name: 'תיק אופטימלי' } : null;
    const marketPt = { x: model.marketVol * 100, y: model.rm * 100, name: model.marketLabel };
    const p = model.portfolios.find(x => x.id === client.id);

    // Plot THE PORTFOLIO at its TRUE position (σ, expected return). If it's efficient
    // it lands on/above the CML line near the frontier; if not, it sits below/right —
    // which matches the verdict (no contradiction) and moves directly with holdings.
    const portPt = (p && p.hasData) ? { x: p.vol * 100, y: p.expReturn * 100, name: 'התיק שלך' } : null;

    const anchor = tang || marketPt;
    const slope = anchor.x > 0 ? (anchor.y - rfPct) / anchor.x : 0;
    // Axes from the global frontier, but always wide/tall enough to show the
    // portfolio dot at its true position.
    const bx = (fr && fr.bounds) ? fr.bounds.sigMax * 100 : Math.max(marketPt.x, 20) * 1.2;
    const by = (fr && fr.bounds) ? fr.bounds.retMax * 100 : null;
    const byMin = (fr && fr.bounds) ? fr.bounds.retMin * 100 : Math.min(0, rfPct - 2);
    const maxX = Math.max(bx, portPt ? portPt.x * 1.12 : 0, marketPt.x * 1.2);
    const yTop = Math.max(by || 0, portPt ? portPt.y * 1.12 : 0, marketPt.y * 1.2);
    const cmlLine = [{ x: 0, y: rfPct }, { x: maxX, y: rfPct + slope * maxX }];

    const datasets = [];
    for (const ds of _frontierDatasets(fr)) datasets.push(ds);
    datasets.push({ type: 'line', label: 'CML', data: cmlLine, borderColor: _rmCmlBlue(), borderWidth: 2.5, borderDash: [7, 4], pointRadius: 0, fill: false, order: 3 });
    datasets.push({ type: 'scatter', label: model.marketLabel, data: [marketPt], pointStyle: 'rectRot', pointRadius: 9, backgroundColor: '#a855f7', borderColor: '#fff', borderWidth: 1.5, order: 2 });
    if (tang) datasets.push({ type: 'scatter', label: 'תיק אופטימלי', data: [tang], pointStyle: 'star', pointRadius: 12, backgroundColor: '#facc15', borderColor: '#fff', borderWidth: 1.5, order: 1 });
    // Connector: from the portfolio to the efficient frontier at the SAME return —
    // visualizes the gap to the optimum (how much risk could be cut by rebalancing).
    if (portPt) {
        const effPoint = (typeof _projectOntoEfficient === 'function') ? _projectOntoEfficient(fr, portPt.y) : null;
        if (effPoint && Math.abs(effPoint.x - portPt.x) > 0.4) {
            datasets.push({
                type: 'line', label: 'פער מהחזית', data: [{ x: effPoint.x, y: effPoint.y }, { x: portPt.x, y: portPt.y }],
                borderColor: _chartDay() ? 'rgba(15,23,42,0.45)' : 'rgba(255,255,255,0.45)',
                borderWidth: 1.5, borderDash: [3, 3], pointRadius: 0, fill: false, order: 1.5,
            });
        }
    }
    if (portPt) datasets.push({ type: 'scatter', label: 'התיק שלך', data: [portPt], pointRadius: 8, pointHoverRadius: 10, backgroundColor: '#00e5ff', borderColor: '#fff', borderWidth: 2.5, order: 0 });

    const opts = _scatterOpts('סיכון כולל σ (%)', 'תשואה צפויה (%)');
    opts.scales.x.min = 0; opts.scales.x.max = maxX;
    opts.scales.y.min = byMin; opts.scales.y.max = Math.max(yTop, byMin + 10);
    _modalRiskCharts.mcml = new Chart(canvas.getContext('2d'), { data: { datasets }, options: opts, plugins: [_minLegendHeightPlugin] });
}

function _drawModalSML(model, client) {
    const canvas = document.getElementById('modal-sml-chart');
    if (!canvas || typeof Chart === 'undefined') return;
    const rfPct = model.rf * 100;
    const rmPct = model.rm * 100;
    const clampB = (b) => Math.max(-0.5, Math.min(2.5, (b == null || !isFinite(b)) ? 1 : b));

    const held = (client.holdings || []).filter(h => model.assets[h.ticker] && model.assets[h.ticker].hasData);
    const holdPts = held.map(h => { const a = model.assets[h.ticker]; return { x: clampB(a.beta), y: a.expReturn * 100, name: h.ticker, rec: a.recommendation }; });
    const p = model.portfolios.find(x => x.id === client.id);
    const portPt = (p && p.hasData) ? { x: clampB(p.beta), y: p.expReturn * 100, name: 'התיק שלך' } : null;
    const marketPt = { x: 1, y: rmPct, name: model.marketLabel };

    // FIXED β axis, but the AXIS is wider than the β clamp so points clamped to the
    // edges (β=2.5 / −0.5) still have margin and are fully visible (not half-cut).
    const xMin = -0.8, xMax = 2.8;
    const smlLine = [{ x: xMin, y: rfPct + xMin * (rmPct - rfPct) }, { x: xMax, y: rfPct + xMax * (rmPct - rfPct) }];

    // Auto-fit the frame with generous headroom — SAME positioning style as the CML
    // chart: every point sits in the lower-middle with clear space above, so the
    // portfolio dot (and the legend) never crowd the top axis number.
    const ys = holdPts.map(q => q.y).concat([marketPt.y, rfPct, portPt ? portPt.y : rfPct, smlLine[0].y, smlLine[1].y]);
    const yLo = Math.min(...ys), yHi = Math.max(...ys);
    const yHiPt = Math.max(yHi, portPt ? portPt.y : 0, marketPt.y);
    const yMax = Math.max(yHiPt * 1.2, marketPt.y * 1.25, 25);   // ~20% headroom above the top point
    const yMin = Math.min(yLo - Math.abs(yLo) * 0.15 - 6, -8);

    // Portfolio holdings, split by SML verdict into THREE legend entries (green =
    // suitable, yellow = neutral, red = unsuitable) so it's clear the red dots are
    // ALSO portfolio assets — not a different series.
    const _smlGroups = [
        { key: 'buy', label: 'נכס מתאים (מעל/על SML)', color: '#22c55e' },
        { key: 'neutral', label: 'נכס ניטרלי (על SML)', color: '#eab308' },
        { key: 'avoid', label: 'נכס לא מתאים (מתחת SML)', color: '#ef4444' },
    ];
    const datasets = [
        { type: 'line', label: 'SML', data: smlLine, borderColor: _rmCmlBlue(), borderWidth: 2.5, borderDash: [7, 4], pointRadius: 0, fill: false, order: 3 },
    ];
    for (const g of _smlGroups) {
        const pts = holdPts.filter(q => q.rec === g.key);
        if (pts.length) datasets.push({ type: 'scatter', label: g.label, data: pts, pointRadius: 6, pointHoverRadius: 8, backgroundColor: g.color, borderColor: '#0b0b0f', borderWidth: 1, order: 2 });
    }
    const _smlOther = holdPts.filter(q => !['buy', 'neutral', 'avoid'].includes(q.rec));
    if (_smlOther.length) datasets.push({ type: 'scatter', label: 'נכס בתיק (ללא דירוג)', data: _smlOther, pointRadius: 6, pointHoverRadius: 8, backgroundColor: '#64748b', borderColor: '#0b0b0f', borderWidth: 1, order: 2 });
    datasets.push({ type: 'scatter', label: model.marketLabel, data: [marketPt], pointStyle: 'rectRot', pointRadius: 9, backgroundColor: '#a855f7', borderColor: '#fff', borderWidth: 1.5, order: 1 });
    // Semi-transparent fill so an asset point sitting under the big portfolio dot
    // still shows through (the dot no longer hides data).
    if (portPt) datasets.push({ type: 'scatter', label: 'התיק שלך', data: [portPt], pointRadius: 8, pointHoverRadius: 10, backgroundColor: '#00e5ff', borderColor: '#fff', borderWidth: 2.5, order: 0 });

    const opts = _scatterOpts('β (סיכון שיטתי)', 'תשואה צפויה (%)');
    opts.scales.x.min = xMin; opts.scales.x.max = xMax;
    opts.scales.y.min = yMin; opts.scales.y.max = yMax;
    _modalRiskCharts.msml = new Chart(canvas.getContext('2d'), { data: { datasets }, options: opts, plugins: [_minLegendHeightPlugin] });
}

// ── News relevance profiles ──
// To keep the "עדכונים מהותיים" column tight, a headline is shown ONLY if it actually
// names the company — its ticker, a company-name alias, or its CEO. This drops generic
// market roundups and multi-company pieces that merely brush past the holding.
// names = English aliases, he = Hebrew aliases (apostrophe-stripped to match any geresh),
// ceo = executive names (matched in either language when present in the headline).
const _NEWS_PROFILE = {
    NVDA: { names: ['nvidia'], he: ['אנבידיה', 'נבידיה'], ceo: ['jensen huang', 'huang', 'הואנג'] },
    AAPL: { names: ['apple'], he: ['אפל'], ceo: ['tim cook', 'טים קוק'] },
    GOOGL: { names: ['google', 'alphabet'], he: ['גוגל', 'אלפאבית', 'אלפבית'], ceo: ['sundar pichai', 'pichai', 'פיצאי'] },
    GOOG: { names: ['google', 'alphabet'], he: ['גוגל', 'אלפאבית', 'אלפבית'], ceo: ['pichai', 'פיצאי'] },
    AMD: { names: ['advanced micro'], he: ['איי.אם.די'], ceo: ['lisa su', 'ליסה סו'] },
    AVGO: { names: ['broadcom'], he: ['ברודקום'], ceo: ['hock tan'] },
    APP: { names: ['applovin'], he: ['אפלוביין'], ceo: [] },
    MSFT: { names: ['microsoft'], he: ['מיקרוסופט'], ceo: ['satya nadella', 'nadella', 'נאדלה'] },
    META: { names: ['meta platforms', 'facebook', 'instagram'], he: ['מטא', 'פייסבוק', 'אינסטגרם'], ceo: ['mark zuckerberg', 'zuckerberg', 'צוקרברג'] },
    AMZN: { names: ['amazon'], he: ['אמזון'], ceo: ['andy jassy', 'jassy'] },
    TSLA: { names: ['tesla'], he: ['טסלה'], ceo: ['elon musk', 'musk', 'מאסק'] },
    JPM: { names: ['jpmorgan', 'jp morgan'], he: ['גיי.פי מורגן', 'מורגן'], ceo: ['jamie dimon', 'dimon', 'דיימון'] },
    XOM: { names: ['exxon'], he: ['אקסון'], ceo: ['darren woods'] },
    CVX: { names: ['chevron'], he: ['שברון'], ceo: [] },
    LLY: { names: ['eli lilly', 'lilly'], he: ['אלי לילי', 'לילי'], ceo: [] },
    JNJ: { names: ['johnson & johnson'], he: ['גונסון אנד גונסון', 'גונסון'], ceo: [] },
    UNH: { names: ['unitedhealth'], he: ['יונייטדהלת'], ceo: [] },
    CSCO: { names: ['cisco'], he: ['סיסקו'], ceo: ['chuck robbins'] },
    MSTR: { names: ['microstrategy'], he: ['מיקרוסטרטגי', 'סטרטגי'], ceo: ['michael saylor', 'saylor', 'סיילור'] },
    V: { names: ['visa inc'], he: ['ויזה'], ceo: [] },
    INTC: { names: ['intel'], he: ['אינטל'], ceo: ['lip-bu tan', 'gelsinger'] },
    NFLX: { names: ['netflix'], he: ['נטפליקס'], ceo: [] },
    CAT: { names: ['caterpillar'], he: ['קטרפילר'], ceo: [] },
    ORCL: { names: ['oracle'], he: ['אורקל'], ceo: ['safra catz'] },
    CRM: { names: ['salesforce'], he: ['סיילספורס'], ceo: ['marc benioff', 'benioff'] },
    PLTR: { names: ['palantir'], he: ['פלנטיר'], ceo: ['alex karp', 'karp'] },
    COIN: { names: ['coinbase'], he: ['קוינבייס'], ceo: ['brian armstrong'] },
    // ETFs / funds — match the ticker and the fund/theme name only.
    GLD: { names: ['gold'], he: ['זהב'], ceo: [] }, SCHD: { names: ['schwab dividend'], he: [], ceo: [] },
    VOO: { names: ['vanguard s&p', 's&p 500'], he: [], ceo: [] }, VNQ: { names: ['vanguard real estate', 'reit'], he: [], ceo: [] },
    XLE: { names: ['energy select', 'energy sector'], he: [], ceo: [] }, SMH: { names: ['semiconductor'], he: ['שבבים', 'מוליכים למחצה'], ceo: [] },
    SOXX: { names: ['semiconductor'], he: ['שבבים', 'מוליכים למחצה'], ceo: [] }, TLT: { names: ['treasury'], he: [], ceo: [] }, IEF: { names: ['treasury'], he: [], ceo: [] },
};
// Strip apostrophes/geresh so "מיקרוסטרטג׳י" / "ג'ונסון" match their stripped aliases.
const _newsNorm = (s) => String(s || '').toLowerCase().replace(/['׳’‘"״“”]/g, '');
// Build the match terms for a ticker: the ticker itself (word-boundary), any profile
// aliases (EN + HE) + CEO, and the significant words of the stored company name.
function _newsMatchTerms(ticker, heldName) {
    const T = String(ticker || '').toUpperCase();
    const terms = [{ s: T, word: true }];
    const prof = _NEWS_PROFILE[T];
    if (prof) {
        for (const n of prof.names) terms.push({ s: _newsNorm(n), word: false });
        for (const h of (prof.he || [])) terms.push({ s: _newsNorm(h), word: false });
        for (const c of prof.ceo) terms.push({ s: _newsNorm(c), word: false });
    }
    // Significant words from the stored holding name (e.g. "NVIDIA Corp" → "nvidia").
    const STOP = new Set(['inc', 'corp', 'co', 'ltd', 'plc', 'the', 'group', 'holdings', 'company', 'class', 'etf', 'fund', 'trust', 'index']);
    for (const w of _newsNorm(heldName).split(/[^a-z0-9]+/)) {
        if (w.length >= 4 && !STOP.has(w)) terms.push({ s: w, word: false });
    }
    return terms;
}
function _newsIsRelevant(item, terms) {
    const hay = _newsNorm(`${item.en || ''} ${item.he || ''}`);
    if (!hay.trim()) return false;
    for (const t of terms) {
        if (!t.s) continue;
        if (t.word) { if (new RegExp(`(^|[^a-z0-9])${t.s.toLowerCase()}([^a-z0-9]|$)`, 'i').test(hay)) return true; }
        else if (hay.includes(t.s)) return true;
    }
    return false;
}

// Daily Hebrew news headlines for the portfolio's HELD US tickers. Because it reads
// the current holdings, a sold ticker is simply not requested → its news disappears.
async function _renderPortfolioNews(clientId) {
    const box = document.getElementById('modalPortfolioNews');
    if (!box) return;
    const client = (typeof clients !== 'undefined') ? clients.find(c => c.id === clientId) : null;
    if (!client) return;

    // Any US-listed holding (stocks AND ETFs) — not bonds/cash/TASE. Built from the
    // CURRENT holdings, so a sold ticker is dropped automatically.
    const tickers = [...new Set((client.holdings || [])
        .filter(h => h.ticker && h.type !== 'bond' && h.type !== 'cash' && !/\.TA$/i.test(h.ticker))
        .map(h => h.ticker.toUpperCase()))].slice(0, 12);
    if (!tickers.length) {
        box.innerHTML = '<div class="adv-empty">אין נכסים סחירים אמריקאים בתיק להצגת עדכונים.</div>';
        return;
    }

    if (!box.querySelector('.pf-news-item')) box.innerHTML = '<div class="adv-empty">טוען עדכונים…</div>';

    // One news request, returning parsed {ok, data}. `bust` forces a fresh edge entry.
    const fetchNews = async (bust) => {
        // 1-hour bucket key → the edge runs a fresh scan every hour, so a new relevant
        // headline appears through the day; combined with the auto-refresh below this is
        // a continuous 24/7 hourly scan.
        const bucket = Math.floor(Date.now() / 3600000);
        const extra = bust ? `&fresh=${Date.now()}` : '';
        try {
            const res = await fetch(`/api/news?symbols=${encodeURIComponent(tickers.join(','))}&b=${bucket}&tr=2${extra}`, { headers: { Accept: 'application/json' } });
            if (!res.ok) return { ok: false, data: null };
            const data = await res.json();
            if (!data || typeof data !== 'object' || data.error) return { ok: false, data: null };
            return { ok: true, data };
        } catch (e) { return { ok: false, data: null }; }
    };

    let { ok, data } = await fetchNews(false);
    // Empty/failed? retry ONCE with a cache-busting key — recovers from a stale empty
    // edge entry or a transient upstream miss (the reason updates "never arrived").
    if (!ok || !Object.keys(data || {}).length) {
        const retry = await fetchNews(true);
        if (retry.ok) { ok = true; data = retry.data; }
    }

    if (!ok) {
        if (!box.querySelector('.pf-news-item')) box.innerHTML = '<div class="adv-empty">לא ניתן לטעון עדכונים כרגע — ננסה שוב אוטומטית בעוד מספר דקות.</div>';
    } else {
        const items = [];
        const seenHeadlines = new Set();
        let _dropped = 0;
        for (const t of tickers) {
            const arr = data[t];
            if (!arr || !arr.length) continue;
            const held = (client.holdings || []).find(h => (h.ticker || '').toUpperCase() === t.toUpperCase());
            const terms = _newsMatchTerms(t, held && held.name);
            for (const n of arr) {
                const key = (n.he || n.en || '').trim();
                if (key && seenHeadlines.has(key)) continue; // skip market-wide dupes
                // STRICT relevance: keep only headlines that actually name THIS company
                // (ticker / alias / CEO). Drops generic market & multi-company roundups.
                if (!_newsIsRelevant(n, terms)) { _dropped++; continue; }
                if (key) seenHeadlines.add(key);
                items.push({ t, ...n });
            }
        }
        console.log(`[PortfolioNews] ${tickers.length} tickers → ${Object.keys(data || {}).length} with news, ${items.length} relevant headlines (${_dropped} generic dropped)`);
        if (items.length) {
            box.innerHTML = items.map(n => `
                <a class="pf-news-item" href="${n.url || '#'}" target="_blank" rel="noopener">
                    <span class="pf-news-tk">${_riskEsc(n.t)}</span>
                    <span class="pf-news-he">${_riskEsc(n.he || n.en || '')}</span>
                    ${n.date ? `<span class="pf-news-date">${_riskEsc(n.date)}</span>` : ''}
                </a>`).join('');
        } else if (!box.querySelector('.pf-news-item')) {
            box.innerHTML = '<div class="adv-empty">אין כרגע עדכונים זמינים לנכסי התיק — הסריקה ממשיכה ברקע.</div>';
        }
    }

    // 24/7 scanning: while the Portfolio Data tab stays open, re-scan every 10 min.
    // The interval kills itself once the news box leaves the DOM (modal closed).
    if (window._pfNewsTimer) clearInterval(window._pfNewsTimer);
    window._pfNewsTimer = setInterval(() => {
        const el = document.getElementById('modalPortfolioNews');
        if (!el || !document.body.contains(el)) {
            clearInterval(window._pfNewsTimer);
            window._pfNewsTimer = null;
            return;
        }
        _renderPortfolioNews(clientId);
    }, 10 * 60 * 1000);
}

// Correlation table for THIS portfolio: per-asset average correlation to the rest,
// a level column (high/mid/low), a diversification score, and a concrete recommendation
// (sell the most-correlated holding / add a low-correlation diversifier). A compact,
// fixed-column table that never gets clipped — replaces the old N×N heatmap.
async function _renderModalCorrelation(clientId) {
    const box = document.getElementById('modalCorrMatrix');
    if (!box) return;
    const client = (typeof clients !== 'undefined') ? clients.find(c => c.id === clientId) : null;
    if (!client) return;

    // Display the fund/ETF NAME for numeric Israeli ids (5122957 → "קסם S&P 500 KTF"), not the bare number.
    const dispName = (t) => {
        const tk = String(t || '').replace(/\.TA$/i, '').toUpperCase();
        if (/^\d{4,9}$/.test(tk) && typeof window !== 'undefined' && window._ilFundInfo && window._ilFundInfo[tk] && window._ilFundInfo[tk].name) return window._ilFundInfo[tk].name;
        return t;
    };

    let model = window._lastRiskModel;
    if (!model || !model.correlation) {
        try { model = await buildRiskModel(clients); } catch (e) { /* ignore */ }
    }
    if (!model || !model.correlation) { box.innerHTML = '<div class="adv-empty">אין נתוני קורלציה כרגע.</div>'; return; }
    window._lastRiskModel = model;

    const idx = {}; model.correlation.tickers.forEach((t, i) => { idx[t] = i; });
    const M = model.correlation.matrix;
    const seen = new Set(); const tickers = [];
    for (const h of (client.holdings || [])) {
        if (idx[h.ticker] != null && !seen.has(h.ticker)) { seen.add(h.ticker); tickers.push(h.ticker); }
    }
    if (tickers.length < 2) {
        box.innerHTML = '<div class="adv-empty">דרושים לפחות 2 נכסים סחירים עם היסטוריה כדי לחשב קורלציות.</div>';
        return;
    }

    // Per-asset: correlation to the market (S&P 500 — the systematic tie the user
    // expects to see), average correlation to the OTHER holdings, and the single
    // most-correlated partner.
    const rows = tickers.map(ti => {
        let sum = 0, k = 0, topV = -2, topT = null;
        for (const tj of tickers) {
            if (tj === ti) continue;
            const v = M[idx[ti]][idx[tj]];
            if (v == null || !isFinite(v)) continue;
            sum += v; k++;
            if (v > topV) { topV = v; topT = tj; }
        }
        const a = model.assets ? model.assets[ti] : null;
        const mkt = (a && a.corrToMarket != null && isFinite(a.corrToMarket)) ? a.corrToMarket : null;
        return { ticker: ti, mkt, avg: k ? sum / k : 0, topT, topV };
    }).sort((a, b) => (b.mkt == null ? -1 : b.mkt) - (a.mkt == null ? -1 : a.mkt));

    // Overall average pairwise correlation → diversification score
    let pSum = 0, pK = 0;
    for (let i = 0; i < tickers.length; i++) {
        for (let j = i + 1; j < tickers.length; j++) {
            const v = M[idx[tickers[i]]][idx[tickers[j]]];
            if (v != null && isFinite(v)) { pSum += v; pK++; }
        }
    }
    const avgPair = pK ? pSum / pK : 0;
    const divScore = Math.max(0, Math.min(100, Math.round(100 * (1 - Math.max(0, avgPair)))));
    const highCount = rows.filter(r => r.avg > 0.6).length;
    const scoreColor = divScore >= 70 ? 'var(--risk-low)' : divScore >= 45 ? 'var(--accent-yellow)' : 'var(--risk-high)';

    // Recommendation: SELL the most-correlated holding; BUY the lowest-correlation candidate
    const sellX = rows[0];
    let buyY = null;
    try {
        const adv = buildPortfolioAdvisory(client, model);
        const cands = (adv && adv.candidates) ? adv.candidates.slice() : [];
        cands.sort((a, b) => ((a.corrToPort == null ? 1 : a.corrToPort) - (b.corrToPort == null ? 1 : b.corrToPort)));
        buyY = cands[0] || null;
    } catch (e) { /* ignore */ }

    const lvl = (a) => a > 0.6 ? '<span class="corr-lvl high">גבוהה</span>'
        : a > 0.35 ? '<span class="corr-lvl mid">בינונית</span>'
            : '<span class="corr-lvl low">נמוכה</span>';

    const recText = highCount > 0
        ? `כדי לצמצם קורלציה: מכור את <b>${_riskEsc(dispName(sellX.ticker))}</b> (ρ̄=${sellX.avg.toFixed(2)} — הכי מתואם)${buyY ? ` או הוסף <b>${_riskEsc(dispName(buyY.ticker))}</b> (קורלציה נמוכה ${buyY.corrToPort != null ? buyY.corrToPort.toFixed(2) : ''} — מגוון)` : ''}.`
        : `הפיזור טוב — אין נכסים בקורלציה גבוהה מדי. שמור על ההרכב.`;

    const summary = `
        <div class="corr-summary">
            <div class="corr-score" style="--c:${scoreColor}"><span>${divScore}</span><small>/100 פיזור</small></div>
            <div class="corr-rec-txt">
                <div class="corr-rec-title" style="color:${scoreColor}">${highCount > 0 ? `התיק מכיל ${highCount} נכסים בקורלציה גבוהה ביניהם` : 'פיזור טוב'} · קורלציה ממוצעת ${avgPair.toFixed(2)}</div>
                <div class="corr-rec-sub">${recText}</div>
            </div>
        </div>`;

    const tableRows = rows.map(r => `
        <tr>
            <td class="corr-td-tk">${_riskEsc(dispName(r.ticker))}</td>
            <td class="corr-td-num">${r.mkt != null ? r.mkt.toFixed(2) : '—'}</td>
            <td class="corr-td-num">${r.avg.toFixed(2)}</td>
            <td>${lvl(r.mkt != null ? r.mkt : r.avg)}</td>
            <td class="corr-td-partner">${r.topT ? `${_riskEsc(dispName(r.topT))} (${r.topV.toFixed(2)})` : '—'}</td>
        </tr>`).join('');

    // Transparency: how many trading days the statistics are based on
    const ptsArr = tickers.map(t => (model.assets && model.assets[t] && model.assets[t].points) ? model.assets[t].points : 0).filter(x => x > 0);
    const minPts = ptsArr.length ? Math.min(...ptsArr) : 0;
    const foot = minPts ? `<div class="corr-foot">מחושב על כל ימי המסחר בשנה האחרונה (~${minPts} ימי מסחר), נתוני מחירים יומיים אמיתיים.</div>` : '';

    box.innerHTML = `${summary}
        <div class="corr-table-wrap">
            <table class="corr-table">
                <thead><tr><th>נכס</th><th>ρ לשוק (S&P 500)</th><th>ρ ממוצע לתיק</th><th>רמת קורלציה</th><th>הכי מתואם עם</th></tr></thead>
                <tbody>${tableRows}</tbody>
            </table>
        </div>
        ${foot}`;
}

// Land DIRECTLY on the stock ready to buy: open the buy form, SELECT the chosen
// ticker (fills the security field + shows its badge), auto-fill the live market
// price, and focus the quantity — so the user only enters the amount and confirms.
function addCandidateToPortfolio(clientId, ticker) {
    const client = (typeof clients !== 'undefined') ? clients.find(c => c.id === clientId) : null;
    if (!client || typeof openMgmtModal !== 'function') return;
    openMgmtModal('addHolding', client);
    const trySelect = (attempt) => {
        const searchEl = document.getElementById('mgmt-ticker-search');
        if (searchEl && typeof selectSearchResult === 'function') {
            // Select the ticker in the buy form (fills hidden fields, shows the badge,
            // fetches the market-price preview).
            selectSearchResult(ticker, ticker, 'USD', 'NASDAQ');
            // Auto-fill the buy price with the live price and focus the quantity field.
            if (typeof fetchSingleTickerPrice === 'function') {
                fetchSingleTickerPrice(ticker, 'USD').then((r) => {
                    const priceEl = document.getElementById('mgmt-price');
                    if (priceEl && r && r.price > 0 && !priceEl.value) {
                        priceEl.value = r.price.toFixed(2);
                        if (typeof updateBuyCost === 'function') updateBuyCost();
                    }
                    const qtyEl = document.getElementById('mgmt-qty');
                    if (qtyEl) qtyEl.focus();
                }).catch(() => {});
            }
        } else if (attempt < 14) {
            setTimeout(() => trySelect(attempt + 1), 60);
        }
    };
    requestAnimationFrame(() => trySelect(0));
}

// ════════ Recommended-stocks popup dialog ════════
async function openStockRecommendations(clientId, _fromHistory) {
    const client = (typeof clients !== 'undefined') ? clients.find(c => c.id === clientId) : null;
    if (!client) return;
    const model = window._lastRiskModel;
    let cands = [];
    let adv = null;
    if (model && typeof buildPortfolioAdvisory === 'function') {
        try { adv = buildPortfolioAdvisory(client, model); cands = (adv && adv.candidates) || []; } catch (e) { /* ignore */ }
    }

    let ov = document.getElementById('stockRecoOverlay');
    if (!ov) {
        ov = document.createElement('div'); ov.id = 'stockRecoOverlay'; ov.className = 'reco-overlay';
        ov.addEventListener('click', (e) => { if (e.target === ov) closeStockRecommendations(); });
        document.body.appendChild(ov);
    }

    // PAINT IMMEDIATELY using whatever technical data is already cached (today's localStorage
    // cache, or neutral 50 on the very first open). No blocking network wait — the score is
    // 80% fundamental+SML which we have synchronously. Real technical scores are then filled
    // in the BACKGROUND (see _recoEnrichAndRepaint) so the user never waits on a 130-ticker scan.
    if (cands.length && typeof _rmApplyFinalScore === 'function') {
        _rmApplyFinalScore(cands, _recoCachedTechMap());
        cands.sort((x, y) => (y.finalScore - x.finalScore) || (y.fit - x.fit));
    }
    _recoPaint(clientId, client, cands, adv, ov);
    ov.classList.add('active');
    if (typeof syncBodyScrollLock === 'function') syncBodyScrollLock();
    // Tag this history entry so browser Back FROM a technical/reports deep-link returns here.
    if (!_fromHistory) { try { history.pushState({ popup: 'reco', recoClient: clientId }, '', location.href); } catch (e) { /* ignore */ } }

    _recoEnrichAndRepaint(clientId, client, cands, adv, ov);
}

// Background: fetch real technical readings for the candidates, re-score, and repaint
// once — only if some tickers weren't already in the (daily) cache, and the overlay is
// still showing this client. Keeps the first paint instant.
async function _recoEnrichAndRepaint(clientId, client, cands, adv, ov) {
    if (!cands.length || typeof _rmApplyFinalScore !== 'function') return;
    _recoHydrateTechCache();
    const need = [...new Set(cands.map(c => c.ticker))].filter(t => !_recoTechCache[t]);
    if (!need.length) return;                       // first paint already had real scores
    let techMap;
    try { techMap = await _recoFetchTechMap(cands.map(c => c.ticker)); } catch (e) { return; }
    _rmApplyFinalScore(cands, techMap);
    cands.sort((x, y) => (y.finalScore - x.finalScore) || (y.fit - x.fit));
    if (ov && ov.classList.contains('active') && window._recoState && window._recoState.clientId === clientId) {
        _recoPaint(clientId, client, cands, adv, ov);
    }
}

// Render the recommendations overlay body (efficiency banner + sector-grouped cards) into
// `ov`. Pure paint — called for the instant first render AND the background re-render.
function _recoPaint(clientId, client, cands, adv, ov) {
    const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, '&#39;');

    // Rebalance-to-efficient banner.
    let effHTML = '';
    const eff = adv && adv.efficiency;
    if (adv && adv.p && adv.p.partial) {
        effHTML = `<div class="reco-eff">
            <div class="reco-eff-title">מחשב את עמידת התיק במודל…</div>
            <div class="reco-eff-sub">ממתין לטעינת נתוני השוק לכל אחזקות התיק. הניתוח יוצג ברגע שהנתונים מלאים — כדי שהקביעה תהיה יציבה ולא תשתנה ללא שינוי בתיק.</div>
        </div>`;
    } else if (eff) {
        if (eff.isEfficient) {
            effHTML = `<div class="reco-eff reco-eff-ok">
                <div class="reco-eff-title">התיק כבר באיזור היעיל (על/מעל קו ה-CML) ✓</div>
                <div class="reco-eff-sub">Sharpe ${rmFmtNum(eff.sharpe, 2)} מול ${rmFmtNum(eff.marketSharpe, 2)} של השוק — תשואה מרבית לרמת הסיכון. ההוספות למטה ישמרו/ישפרו את הפיזור.</div>
            </div>`;
        } else {
            const wm = eff.wMarket != null ? Math.round(Math.max(0, Math.min(1, eff.wMarket)) * 100) : null;
            const mix = (wm != null) ? `<div class="reco-eff-mix">יעד איזון (CML): <b>${wm}%</b> ${esc(adv.marketSymbol)} + <b>${100 - wm}%</b> אג"ח קצר/מזומן</div>` : '';
            effHTML = `<div class="reco-eff reco-eff-bad">
                <div class="reco-eff-title">התיק מתחת לקו ה-CML — לא יעיל</div>
                <div class="reco-eff-sub">בסיכון σ=${rmFmtPct(eff.portfolioSigma, 1)} התשואה ${rmFmtPct(eff.portfolioReturn, 1)}, בעוד שעל הקו ניתן ${rmFmtPct(eff.cmlReturn, 1)} (פער ${rmFmtPct(eff.returnGap, 1)}). הוסף מהנכסים הבאים — מתומחרים בחסר ובקורלציה נמוכה — כדי לאזן את התיק לאיזור היעיל.</div>
                ${mix}
            </div>`;
        }
    }

    const OPT = ['א', 'ב', 'ג', 'ד', 'ה'];
    let cardsHTML;
    if (!cands.length) {
        cardsHTML = '<div class="adv-empty">אין כרגע מועמדים מתאימים — ייתכן שהמודל עדיין נטען, נסה שוב בעוד רגע.</div>';
        window._recoState = null;
    } else {
        const bySector = {};
        for (const c of cands) { (bySector[c.sector || 'אחר'] = bySector[c.sector || 'אחר'] || []).push(c); }
        const state = { clientId, bySector, slots: {}, cards: {}, allCands: cands };
        let seq = 0;
        // Order: US/global stock sectors first, then Israeli-market stocks, then ETFs last.
        const _grpRank = (s) => s === 'תעודות סל' ? 2 : s === 'מניות מהשוק הישראלי' ? 1 : 0;
        cardsHTML = Object.entries(bySector)
            .sort((a, b) => _grpRank(a[0]) - _grpRank(b[0]))
            .map(([sector, list]) => {
                const slots = Math.min(list.length, 3);
                state.slots[sector] = slots;
                const multi = slots > 1;
                const hasAlt = list.length > 1;
                const head = list.length > 1 ? `${_riskEsc(sector)} — ${list.length} אופציות (לחץ "בדוק אופציה חלופית" לעוד)` : _riskEsc(sector);
                let grid = '';
                for (let slot = 0; slot < slots; slot++) {
                    const cardId = `recoCard_${seq++}`;
                    const optLetter = multi ? `${OPT[slot] || (slot + 1)}'` : '';
                    state.cards[cardId] = { sector, shownIdx: slot, optLetter, ticker: list[slot].ticker };
                    grid += `<div class="reco-card" id="${cardId}" onclick="addCandidateToPortfolio(${clientId}, '${_riskEsc(list[slot].ticker)}'); closeStockRecommendations();">${_recoCardInner(list[slot], cardId, optLetter, hasAlt)}</div>`;
                }
                return `<div class="reco-group"><div class="reco-group-head">${head}</div><div class="reco-grid">${grid}</div></div>`;
            }).join('');
        window._recoState = state;
    }

    ov.innerHTML = `<div class="reco-box" dir="rtl">
        <div class="reco-head">
            <div><h3>המלצות לאיזון התיק וייעולו</h3><span class="reco-sub">${esc(client.name)} — בחר מניה להוספה</span></div>
            <button class="reco-close" onclick="closeStockRecommendations()">✕</button>
        </div>
        ${effHTML}
        <p class="reco-hint">לכל מנייה: מספר המניות לקנייה ו-% מהתיק (יעד ~10% לכל הוספה), קישור לגוגל פיננס, ומדדים. לא מאמין בחברה? לחץ <b>"↻ בדוק אופציה חלופית"</b> כדי לראות מנייה אחרת מאותו סקטור.</p>
        ${cardsHTML}
    </div>`;
}

// Fetch MA200/WMA200/Weekly-RSI/FVG for the candidate tickers and return them as a
// { ticker -> scanResult } map. Cached in-session AND in localStorage (daily) so the
// second open of recommendations — even in a new session the same day — is instant.
const _recoTechCache = {};
let _recoTechCacheHydrated = false;
function _recoHydrateTechCache() {
    if (_recoTechCacheHydrated) return;
    _recoTechCacheHydrated = true;
    try {
        const c = JSON.parse(localStorage.getItem('reco_tech_v1') || '{}');
        if (c && c.day === new Date().toISOString().slice(0, 10) && c.data) Object.assign(_recoTechCache, c.data);
    } catch (e) { /* ignore */ }
}
function _recoPersistTechCache() {
    try { localStorage.setItem('reco_tech_v1', JSON.stringify({ day: new Date().toISOString().slice(0, 10), data: _recoTechCache })); } catch (e) { /* quota — session cache still serves */ }
}
// Synchronous cached technical map (no network) for the instant first paint.
function _recoCachedTechMap() { _recoHydrateTechCache(); return _recoTechCache; }
async function _recoFetchTechMap(tickers) {
    _recoHydrateTechCache();
    const out = {};
    const need = [];
    for (const t of [...new Set(tickers)]) {
        if (_recoTechCache[t]) out[t] = _recoTechCache[t]; else need.push(t);
    }
    if (need.length) {
        const today = new Date().toISOString().slice(0, 10);
        const BATCH = 45;
        for (let i = 0; i < need.length; i += BATCH) {
            const b = need.slice(i, i + BATCH);
            try {
                const r = await fetch(`/api/technicals?mode=scan&symbols=${b.map(encodeURIComponent).join(',')}&d=${today}&v=2`, { headers: { Accept: 'application/json' } });
                const j = await r.json();
                if (j && j.results) for (const [k, v] of Object.entries(j.results)) { _recoTechCache[k] = v; out[k] = v; }
            } catch (e) { /* skip batch */ }
        }
        _recoPersistTechCache();
    }
    return out;
}

function closeStockRecommendations() {
    const ov = document.getElementById('stockRecoOverlay');
    if (ov) ov.classList.remove('active');
    if (typeof syncBodyScrollLock === 'function') syncBodyScrollLock();
}

// Inner HTML of a recommendation card (so a card can be re-rendered in place when the
// user asks for an alternative). `optLetter` is e.g. "א'" (empty for a single option).
// The letter + ticker are kept on ONE line (nowrap). The Google Finance link, the alt
// button and the buy CTA all live in a footer pinned to the bottom — fixed positions
// that never move when the card is swapped, regardless of ticker-name length.
// One short technical line on the card: 1–2 of the platform's technical-table params
// (weekly RSI + distance above the 200-week MA) + a near-ATH warning when relevant.
function _recoTechLine(c) {
    if (!c.hasTech) return '';
    const bits = [];
    if (c.techRsiW != null) bits.push(`RSI שבועי <b>${Math.round(c.techRsiW)}</b>`);
    if (c.techDistW != null) bits.push(`<b>${c.techDistW >= 0 ? '+' : ''}${Math.round(c.techDistW)}%</b> מול ממוצע 200ש׳`);
    else if (c.techDistD != null) bits.push(`<b>${c.techDistD >= 0 ? '+' : ''}${Math.round(c.techDistD)}%</b> מול ממוצע 200י׳`);
    if (!bits.length) return '';
    const warn = c.nearATH ? '<span class="reco-tech-warn">⚠ קרוב לשיא</span>' : '';
    return `<div class="reco-tech">${bits.join(' · ')} ${warn}</div>`;
}

function _recoCardInner(c, cardId, optLetter, hasAlt) {
    const gf = (typeof googleFinanceUrl === 'function') ? googleFinanceUrl(c.ticker) : `https://www.google.com/finance/quote/${c.ticker}:NASDAQ`;
    const buy = c.shares != null ? `קנה ≈ <b>${c.shares.toLocaleString('en-US')}</b> מניות (~${c.pct.toFixed(0)}% מהתיק)` : 'הוסף לתיק';
    const altBtn = hasAlt ? `<button class="reco-alt" onclick="event.stopPropagation(); swapRecommendation('${cardId}')" title="הצג מנייה חלופית מאותו סקטור">↻ בדוק אופציה חלופית</button>` : '';
    const heading = optLetter
        ? `<span class="reco-opt-lead">אופציה</span> <span class="reco-opt">${_riskEsc(optLetter)} · ${_riskEsc(c.ticker)}</span>`
        : `<span class="reco-opt">${_riskEsc(c.ticker)}</span>`;
    // For Israeli-market names, show the real sector inside the card (e.g. פיננסים).
    const subSec = c.subSector ? `<div class="reco-subsec">סקטור: ${_riskEsc(c.subSector)}</div>` : '';
    // Final Score (40% דוחות · 40% SML/CML · 20% טכני) — the headline ranking number.
    const fs = (c.finalScore != null) ? c.finalScore : null;
    const fsCol = fs == null ? 'var(--text-muted)' : fs >= 65 ? 'var(--risk-low)' : fs >= 45 ? 'var(--accent-yellow)' : 'var(--risk-high)';
    const scoreHtml = fs == null ? '' : `
            <div class="reco-score" style="--fsc:${fsCol}" title="ציון משוקלל: 40% דוחות · 40% SML/CML · 20% טכני">
                <span class="reco-score-num">${fs}<small>/100</small></span>
                <span class="reco-score-brk">דוחות ${c.fundScore ?? '—'} · מודל ${c.smlScore ?? '—'} · טכני ${c.techScore ?? '—'}</span>
            </div>`;
    return `
            <div class="reco-card-top">
                <span class="reco-tk">${heading}${subSec}</span>
            </div>
            ${scoreHtml}
            <div class="reco-buy">${buy}</div>
            <div class="reco-stats">
                <span>α <b class="pos">${rmFmtPct(c.alpha, 1)}</b></span>
                <span>β <b>${rmFmtNum(c.beta, 2)}</b></span>
                <span>σ <b>${rmFmtPct(c.vol, 0)}</b></span>
                <span>ρ <b>${c.corrToPort == null ? '—' : rmFmtNum(c.corrToPort, 2)}</b></span>
            </div>
            ${_recoTechLine(c)}
            <div class="reco-links">
                <a class="reco-gf" href="${gf}" target="_blank" rel="noopener" onclick="event.stopPropagation()" title="מידע על המנייה בגוגל פיננס">גוגל פיננס ↗</a>
                <a class="reco-gf" href="javascript:void(0)" onclick="event.stopPropagation(); openTechnicalForTicker('${_riskEsc(c.ticker)}')" title="ניתוח טכני ואינדיקטורים בפלטפורמה">ניתוח טכני ↗</a>
                <a class="reco-gf" href="javascript:void(0)" onclick="event.stopPropagation(); openReportForTicker('${_riskEsc(c.ticker)}')" title="ניתוח דוחות כספיים של החברה">דוחות ↗</a>
            </div>
            <div class="reco-foot">
                ${altBtn}
                <div class="reco-add">+ הוסף לתיק וקנה</div>
            </div>`;
}

// Cycle a card to the next candidate FROM THE SAME SECTOR ONLY — so the alternative is
// always a real peer (never a cross-sector name like MU under "Crypto"). Prefers a name
// not currently on another card; if the small sector is exhausted it still rotates
// through the sector's own list, so several clicks reveal several same-sector options.
function swapRecommendation(cardId) {
    const st = window._recoState;
    if (!st || !st.cards || !st.cards[cardId]) return;
    const cs = st.cards[cardId];
    const list = st.bySector[cs.sector] || [];   // STRICT same sector
    if (list.length < 2) return;
    const curIdx = Math.max(0, list.findIndex(c => c.ticker === cs.ticker));
    const othersShown = new Set(
        Object.entries(st.cards).filter(([id, s]) => id !== cardId && s.sector === cs.sector).map(([, s]) => s.ticker)
    );
    let pick = null, fallback = null;
    for (let step = 1; step <= list.length; step++) {
        const c = list[(curIdx + step) % list.length];
        if (c.ticker === cs.ticker) continue;
        if (!fallback) fallback = c;                       // next same-sector name (allows a dup if needed)
        if (!othersShown.has(c.ticker)) { pick = c; break; } // prefer one not shown elsewhere
    }
    pick = pick || fallback;
    if (!pick) return;
    cs.ticker = pick.ticker;
    const el = document.getElementById(cardId);
    if (!el) return;
    el.setAttribute('onclick', `addCandidateToPortfolio(${st.clientId}, '${_riskEsc(pick.ticker)}'); closeStockRecommendations();`);
    el.innerHTML = _recoCardInner(pick, cardId, cs.optLetter, true);
}

if (typeof window !== 'undefined') {
    window.addCandidateToPortfolio = addCandidateToPortfolio;
    window._renderModalRiskCharts = _renderModalRiskCharts;
    window._renderModalCorrelation = _renderModalCorrelation;
    window._renderPortfolioNews = _renderPortfolioNews;
    window.openStockRecommendations = openStockRecommendations;
    window.swapRecommendation = swapRecommendation;
    window.closeStockRecommendations = closeStockRecommendations;
}
