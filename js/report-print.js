// ========== FINANCIAL REPORT → PDF ("ייצוא PDF") ==========
//
// Client-side and print-based. A dedicated light A4 sheet (#repPrint) is built from the report
// model on screen (_repCurrent), never copied from the dark UI, and only that sheet is printed via
// window.print():
//   • desktop / mobile browsers → the browser's print dialog ("Save as PDF");
//   • the Finextium app → js/app-shell.js routes window.print() to the native print sheet
//     (Android PrintManager / iOS UIPrintInteractionController), which lays out this same sheet with
//     the same print CSS (css/report-print.css).
// The browser's own print engine shapes Hebrew and resolves RTL/LTR correctly. JS PDF libraries
// that draw text themselves (jsPDF) break Hebrew, so none is used.
//
// Lifecycle: build the sheet → wait for the logo, fonts and chart images → html.rep-print-mode on →
// document.title = file name → window.print() → button back to idle. The sheet stays in the DOM
// (hidden on screen) until the next tap / key press or navigation, because the Android print sheet
// lays the page out again whenever the user changes paper or orientation and must still find it.
//
// Reuses the report page's own logic (js/reports-view.js): the table rows and formatters
// (_repTableDefs), the change rules (_repChangeParts, _repGridChange), the year-over-year chart config
// (_repYoyBarConfig in print mode) and the engine's comparisons (ReportsEngine.compareQuarter /
// yoySeries), so the PDF shows exactly the figures of the screen.

const _RP_LOGO = 'icons/logo-light.png?v=3';                 // navy-on-light lockup, readable on white
const _RP_UP = '#157a3c', _RP_DOWN = '#b42318';              // ≥ 5:1 on white
const _RP_FONT_FAMILY = "Heebo, Assistant, 'Segoe UI', Arial, sans-serif";
const _RP_CHART_W = 330, _RP_CHART_H = 172;                   // CSS px ≈ 87 × 45 mm on the sheet
const _RP_PAIRS = 6;                                          // quarter pairs per chart (fits 87 mm)
let _rpBusy = false;
let _rpPrevTitle = null;
let _rpArmed = null;

// ── Small pure helpers (also used by tests/test-report-print.js) ──
function _rpEsc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
// Numbers, dates, tickers and currency amounts sit in an LTR isolate inside the RTL text.
function _rpL(t) { return `<span dir="ltr">${t}</span>`; }
function _rpPad(n) { return String(n).padStart(2, '0'); }
// 'DD.MM.YYYY HH:MM' (local time): when the PDF was produced.
function _rpStamp(d) { return `${_rpPad(d.getDate())}.${_rpPad(d.getMonth() + 1)}.${d.getFullYear()} ${_rpPad(d.getHours())}:${_rpPad(d.getMinutes())}`; }
function _rpSanity() { return (typeof ReportSanity !== 'undefined' && ReportSanity) ? ReportSanity : null; }
// "Finextium_<TICKER>_<Qx-YYYY>_<YYYY-MM-DD>" — the print job / PDF file name.
function _rpFileName(m, now) {
    const tk = String((m && m.symbol) || '').replace(/\.TA$/i, '').replace(/[^A-Za-z0-9-]/g, '') || 'REPORT';
    const San = _rpSanity();
    const cq = San && m && m.asOf ? San.calendarQuarter(m.asOf) : null;
    const d = now || new Date();
    const ymd = `${d.getFullYear()}-${_rpPad(d.getMonth() + 1)}-${_rpPad(d.getDate())}`;
    return `Finextium_${tk}${cq ? `_Q${cq.q}-${cq.year}` : ''}_${ymd}`;
}
// Providers behind the printed quarters, from each figure's source tag (lib/reports-data.js
// _tagSource: 'fmp' | 'yahoo' | 'sec' | 'sec:fy-q123' …) → "FMP + Yahoo + SEC".
function _rpSources(m) {
    const NAMES = { fmp: 'FMP', yahoo: 'Yahoo', sec: 'SEC' };
    const seen = new Set();
    ((m && m.rows) || []).slice(0, 8).forEach(q => {
        const src = q && q._src;
        if (src && typeof src === 'object') Object.values(src).forEach(v => { const p = String(v || '').split(':')[0].toLowerCase(); if (NAMES[p]) seen.add(p); });
    });
    if (!seen.size && m && m.source && NAMES[String(m.source).toLowerCase()]) seen.add(String(m.source).toLowerCase());
    return ['fmp', 'yahoo', 'sec'].filter(k => seen.has(k)).map(k => NAMES[k]).join(' + ');
}
// Money with a trillions step for market caps ("$4.32T"); everything else uses the screen formatter.
function _rpMoneyBig(v, cur) {
    if (v == null || isNaN(v)) return '—';
    if (Math.abs(v) >= 1e12) return `${v < 0 ? '-' : ''}${cur}${(Math.abs(v) / 1e12).toFixed(2)}T`;
    return _repFmtMoney(v, cur);
}
// Units line of a chart: the statement currency + the scale its axis uses.
function _rpUnits(series, cur) {
    const vals = [];
    (series || []).forEach(p => { if (p.value != null) vals.push(Math.abs(p.value)); if (p.yaValue != null) vals.push(Math.abs(p.yaValue)); });
    const mx = vals.length ? Math.max(...vals) : 0;
    const word = cur === '₪' ? 'שקלים' : (cur === '$' ? 'דולרים' : String(cur || '').trim());
    const scale = mx >= 1e9 ? ['B', 'מיליארד'] : (mx >= 1e6 ? ['M', 'מיליון'] : (mx >= 1e3 ? ['K', 'אלף'] : null));
    return `סכומים ב${word} (${_rpL(String(cur || '').trim())})${scale ? ` · ${_rpL(scale[0])} = ${scale[1]}` : ''}`;
}

// ── Change chips (same rules as the screen table, print classes) ──
function _rpChange(ch, cur) {
    const p = _repChangeParts(ch, cur);
    if (!p) return '<span class="rp-chg rp-chg-none">—</span>';
    if (p.nc) return `<span class="rp-chg rp-nc">${p.text}</span>`;
    const cls = p.tone === 'neutral' ? 'rp-neutral' : (p.tone ? 'rp-' + p.tone : '');
    return `<span class="rp-chg ${cls}">${_rpL(p.num)}${p.unit}</span>`;
}

// ── Sheet sections ──
function _rpSectorHe(m) {
    const he = (typeof _REP_SECTOR_HE !== 'undefined' && m.sector) ? _REP_SECTOR_HE[m.sector] : null;
    return he || (m.sector ? `<bdi>${_rpEsc(m.sector)}</bdi>` : '');
}
function _rpHeaderHtml(m, logoOk) {
    const tk = _rpEsc(String(m.symbol || '').replace(/\.TA$/i, ''));
    const sector = _rpSectorHe(m);
    return `<div class="rp-head">
        <div class="rp-head-id">
            <div class="rp-head-name"><bdi>${_rpEsc(m.companyName || m.symbol)}</bdi></div>
            <div class="rp-head-sub">${_rpL(tk)}${sector ? ` · ${sector}` : ''}</div>
        </div>
        <div class="rp-logo">${logoOk ? `<img src="${_RP_LOGO}" alt="Finextium">` : '<span class="rp-logo-text">FINEXTIUM</span>'}</div>
    </div>`;
}
function _rpStaleHtml(m) {
    const behind = m.dates && m.dates.behindText;
    if (!behind) return '';
    const domNote = (typeof document !== 'undefined' && document.getElementById('repStaleNote')) ? document.getElementById('repStaleNote').textContent : '';
    const note = domNote || (typeof _repRefreshNoteText === 'function' ? _repRefreshNoteText(m.refreshState) : '');
    return `<div class="rp-stale" role="note"><span class="rp-stale-mark" aria-hidden="true">!</span><span>${_rpEsc(behind)}${note ? `<span class="rp-stale-note">${_rpEsc(note)}</span>` : ''}</span></div>`;
}
function _rpScoreHtml(score) {
    const v = score && score.value != null ? Math.round(score.value) : null;
    const tone = v == null ? 'none' : (v >= 65 ? 'good' : (v >= 50 ? 'mid' : 'bad'));
    const r = 34, circ = 2 * Math.PI * r, frac = v == null ? 0 : Math.max(0, Math.min(100, v)) / 100;
    const arc = frac > 0 ? `<circle class="rp-score-arc" cx="42" cy="42" r="${r}" stroke-dasharray="${(circ * frac).toFixed(2)} ${circ.toFixed(2)}" transform="rotate(-90 42 42)"/>` : '';
    return `<div class="rp-score rp-score-${tone}">
        <svg viewBox="0 0 84 84" role="img" aria-label="ציון הדו&quot;ח ${v == null ? 'לא זמין' : v + ' מתוך 100'}">
            <circle class="rp-score-track" cx="42" cy="42" r="${r}"/>${arc}
            <text class="rp-score-num" x="42" y="42" text-anchor="middle" dominant-baseline="central" direction="ltr">${v == null ? '—' : v}</text>
        </svg>
        <div class="rp-score-verdict">${_rpEsc((score && score.verdict) || '')}</div>
        <div class="rp-score-cap">ציון הדו"ח, מתוך 100</div>
    </div>`;
}
function _rpCoverHtml(m, cur) {
    const San = _rpSanity();
    const r0 = (m.rows || [])[0] || {};
    const L = San ? San.quarterLabels(r0) : { cal: r0.date, end: r0.date, fiscal: null };
    const facts = [];
    facts.push([L.annual ? 'תקופה אחרונה' : 'רבעון אחרון',
        `${_rpL(_rpEsc(L.cal))}, הסתיים ${_rpL(L.end)}${L.fiscal ? ` <span class="rp-muted">(רבעון פיסקלי ${_rpL(L.fiscal)})</span>` : ''}`]);
    if (m.dates && m.dates.published) facts.push(['פרסום הדוח', _rpL(San ? San.heDate(m.dates.published) : m.dates.published)]);
    if (m.price != null) {
        const px = `${cur}${Number(m.price).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
        const when = m.priceAsOf ? _rpL(_repHeDateTime(m.priceAsOf)) : '';
        facts.push(['מחיר', `${_rpL(px)} <span class="rp-muted">${m.priceLive ? (when ? `נכון ל-${when}` : '') : `מחיר לא עדכני${when ? `, נכון ל-${when}` : ''}`}</span>`]);
    }
    if (m.marketCap != null) facts.push(['שווי שוק', _rpL(_rpMoneyBig(m.marketCap, cur))]);
    return `<section class="rp-cover">
        <div class="rp-cover-main">
            <h1 class="rp-title"><bdi>${_rpEsc(m.companyName || m.symbol)}</bdi></h1>
            <p class="rp-title-sub">ניתוח הדוח הכספי הרבעוני</p>
            <dl class="rp-facts">${facts.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>
        </div>
        ${_rpScoreHtml(m.score)}
    </section>`;
}
// Key figures of the latest quarter, each flow line with its change against the same quarter a
// year earlier (pp for margins). Lines without a value are left out (same rule as the screen).
function _rpKeyFigsHtml(m, cur) {
    const c = ReportsEngine.compareQuarter(m, 0, 'yoy');
    if (!c) return '';
    const q = c.cur;
    const defs = {};
    _repTableDefs(cur).forEach(d => { defs[d.key] = d; });
    const San = _rpSanity();
    const baseShort = c.base && San ? San.quarterLabels(c.base).calShort : null;
    const money = (v) => _rpL(_repFmtMoney(v, cur));
    const noDebt = !!(q.noFinancialDebt || q.financialDebt === 0);
    const items = [];
    const add = (label, valueHtml, chgHtml, sub) => items.push({ label, valueHtml, chgHtml, sub });
    const flow = (key, label) => {
        if (!_repHas(q[key])) return;
        const ch = c.changes[key];
        add(label, _rpL(defs[key].fmt(q[key], q)) + _repDerivedMark(q, key), ch && ch.reason !== 'missing' ? _rpChange(ch, cur) : '');
    };
    flow('revenue', 'הכנסות');
    flow('netIncome', 'רווח נקי');
    flow('eps', 'רווח למניה (EPS)');
    flow('grossMargin', 'שולי רווח גולמי');
    flow('operatingMargin', 'שולי רווח תפעולי');
    flow('netMargin', 'שולי רווח נקי');
    flow('fcf', 'תזרים חופשי (FCF)');
    if (_repHas(q.cashAndShortTermInvestments)) add('מזומן + ני"ע סחירים', money(q.cashAndShortTermInvestments));
    else if (_repHas(q.cash)) add('מזומן ושווי מזומן', money(q.cash));
    if (noDebt) add('חוב פיננסי', '<span class="rp-nodebt">אין חוב פיננסי</span>');
    else if (_repHas(q.financialDebt)) add('חוב פיננסי', money(q.financialDebt));
    if (noDebt) add('חוב נטו', '<span class="rp-nodebt">אין חוב פיננסי</span>', '', _repHas(q.netDebt) && q.netDebt < 0 ? `עודף מזומן ${money(-q.netDebt)}` : '');
    else if (_repHas(q.netDebt)) add('חוב נטו', money(q.netDebt), '', q.netDebt < 0 ? 'ערך שלילי = עודף מזומן' : '');
    if (!items.length) return '';
    const noBase = San ? San.NO_BASE_LABEL : 'אין נתון לרבעון המקביל';
    const sub = c.base ? `השינוי: מול ${_rpL(c.baseLabel)}, אותו רבעון אשתקד` : noBase;
    return `<section class="rp-sec">
        <h2 class="rp-h2">נתונים עיקריים · ${_rpL(c.curLabel)}<span class="rp-h2-sub">${sub}</span></h2>
        <div class="rp-figs">${items.map(it => `<div class="rp-fig">
            <span class="rp-fig-label">${it.label}</span>
            <span class="rp-fig-val"><span class="rp-fig-num">${it.valueHtml}</span>${it.chgHtml ? `<span class="rp-fig-chg">${it.chgHtml}${baseShort ? ` <span class="rp-vs">מול ${_rpL(baseShort)}</span>` : ''}</span>` : ''}${it.sub ? `<span class="rp-fig-sub">${it.sub}</span>` : ''}</span>
        </div>`).join('')}</div>
    </section>`;
}
const _RP_TABLE_LEGEND = 'בהכנסות, ברווחים, ב-EPS ובתזרים: שינוי באחוזים (ירוק = עלייה, אדום = ירידה). בשיעורי הרווח וב-ROE: הפרש בנקודות אחוז (נק׳). בסעיפי המאזן: שינוי בצבע ניטרלי. «לא בר השוואה» = בסיס שלילי, שינוי מעל 300%, מעבר בין רווח להפסד, או מקורות שמגדירים את הסעיף אחרת.';
function _rpDerivedNote(qs) {
    return qs.some(q => q && q._src && Object.values(q._src).some(s => /:fy-/.test(s)))
        ? ' * רבעון רביעי שחושב מהדוח השנתי (10-K) פחות שלושת הרבעונים הראשונים.' : '';
}
// "מול אשתקד": the latest quarter against the same quarter a year earlier.
function _rpCompareTableHtml(m, cur) {
    const c = ReportsEngine.compareQuarter(m, 0, 'yoy');
    if (!c) return '';
    const San = _rpSanity();
    const defs = _repTableDefs(cur);
    const missing = San ? San.NO_BASE_LABEL : 'אין נתון לרבעון המקביל';
    const head = (q, label, fiscal) => q
        ? `<th>${_rpL(_rpEsc(label))}<span class="rp-th-sub">${fiscal ? `פיסקלי ${_rpL(fiscal)} · ` : ''}${_rpL(San ? San.quarterLabels(q).end : q.date)}</span></th>`
        : `<th>${_rpL(_rpEsc(label || ''))}<span class="rp-th-sub rp-th-missing">${missing}</span></th>`;
    const rows = defs.map(d => {
        const a = c.cur[d.key], b = c.base ? c.base[d.key] : null;
        if (!_repHas(a) && !_repHas(b)) return '';
        return `<tr><td class="rp-param">${d.label}</td>` +
            `<td>${_rpL(d.fmt(a, c.cur))}${_repDerivedMark(c.cur, d.key)}</td>` +
            `<td class="rp-base">${c.base ? _rpL(d.fmt(b, c.base)) + _repDerivedMark(c.base, d.key) : '—'}</td>` +
            `<td>${_rpChange(c.changes[d.key], cur)}</td></tr>`;
    }).join('');
    return `<section class="rp-sec">
        <h2 class="rp-h2">מול אשתקד · ${_rpL(_rpEsc(c.curLabel))} מול ${_rpL(_rpEsc(c.baseLabel || ''))}</h2>
        <table class="rp-table rp-table-cmp">
            <colgroup><col class="rp-col-param"><col><col><col></colgroup>
            <thead><tr><th class="rp-param">פרמטר</th>${head(c.cur, c.curLabel, c.curFiscal)}${head(c.base, c.baseLabel, c.baseFiscal)}<th>שינוי</th></tr></thead>
            <tbody>${rows}</tbody>
        </table>
        <p class="rp-legend-note">${_RP_TABLE_LEGEND}${_rpDerivedNote([c.cur, c.base])}</p>
    </section>`;
}
// The latest 4 quarters; every growth / margin cell carries its own year-over-year chip.
function _rpGridTableHtml(m, cur) {
    const qs = (m.rows || []).slice(0, 4);
    if (qs.length < 2) return '';
    const San = _rpSanity();
    const defs = _repTableDefs(cur);
    const growth = _repGrowthKeys();
    const head = qs.map(q => {
        const L = San ? San.quarterLabels(q) : { calShort: q.date, end: q.date };
        const noBase = !(q._yoyIdx >= 0);
        return `<th>${_rpL(_rpEsc(L.calShort))}<span class="rp-th-sub">${_rpL(L.end)}</span>${noBase ? `<span class="rp-th-sub rp-th-missing">${San ? San.NO_BASE_LABEL : 'אין נתון לרבעון המקביל'}</span>` : ''}</th>`;
    }).join('');
    const rows = defs.map(d => {
        if (!qs.some(q => _repHas(q[d.key]))) return '';
        const cells = qs.map(q => {
            const ch = _repGridChange(q, d.key, growth);
            return `<td>${_rpL(d.fmt(q[d.key], q))}${_repDerivedMark(q, d.key)}${ch ? `<span class="rp-cell-chg">${_rpChange(ch, cur)}</span>` : ''}</td>`;
        }).join('');
        return `<tr><td class="rp-param">${d.label}</td>${cells}</tr>`;
    }).join('');
    return `<section class="rp-sec">
        <h2 class="rp-h2">4 רבעונים אחרונים<span class="rp-h2-sub">מתחת לכל ערך: השינוי מול אותו רבעון שנה קודם</span></h2>
        <table class="rp-table rp-table-grid">
            <colgroup><col class="rp-col-param">${qs.map(() => '<col>').join('')}</colgroup>
            <thead><tr><th class="rp-param">פרמטר</th>${head}</tr></thead>
            <tbody>${rows}</tbody>
        </table>
        <p class="rp-legend-note">${_RP_TABLE_LEGEND}${_rpDerivedNote(qs)}</p>
    </section>`;
}
// Charts → static images: built off-screen with the light print colours, animation off,
// devicePixelRatio 2, then chart.toBase64Image(). Empty charts are skipped (same rule as the screen).
function _rpRenderCharts(m, cur) {
    if (typeof Chart === 'undefined' || typeof _repYoyBarConfig !== 'function' || typeof document === 'undefined') return [];
    const host = document.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = `position:fixed;left:-10000px;top:0;width:${_RP_CHART_W}px;height:${_RP_CHART_H}px;overflow:hidden;pointer-events:none;`;
    document.body.appendChild(host);
    const out = [];
    try {
        for (const def of _REP_CHARTS) {
            if (!(m.rows || []).some(q => _repHas(q[def.key]))) continue;
            const series = ReportsEngine.yoySeries(m, def.key, { max: _RP_PAIRS, min: 4 });
            if (!series.length) continue;
            const cv = document.createElement('canvas');
            cv.width = _RP_CHART_W; cv.height = _RP_CHART_H;
            cv.style.width = _RP_CHART_W + 'px'; cv.style.height = _RP_CHART_H + 'px';
            host.appendChild(cv);
            let chart = null;
            try {
                chart = new Chart(cv, _repYoyBarConfig(def, series, cur, false, { up: _RP_UP, down: _RP_DOWN, family: _RP_FONT_FAMILY, dpr: 2 }));
                out.push({ def, series, img: chart.toBase64Image('image/png', 1) });
            } catch (e) {
                console.warn('[report-pdf] chart failed:', def.key, e && e.message);
            } finally {
                if (chart) { try { chart.destroy(); } catch (e) { } }
                cv.remove();
            }
        }
    } finally {
        host.remove();
    }
    return out;
}
function _rpChartsHtml(charts, cur) {
    if (!charts.length) return '';
    const fig = (c) => `<figure class="rp-chart">
        <figcaption><span class="rp-chart-t">${c.def.title}</span><span class="rp-chart-u">${_rpUnits(c.series, cur)}</span></figcaption>
        <div class="rp-legend"><span><i style="background:${c.def.dayColor || c.def.color}"></i>השנה</span><span><i style="background:${c.def.yaDayColor || '#8c8576'}"></i>אשתקד</span></div>
        <img src="${c.img}" alt="${_rpEsc(c.def.title)}: כל רבעון מול אותו רבעון שנה קודם">
    </figure>`;
    const rows = [];
    for (let i = 0; i < charts.length; i += 2) {
        rows.push(`<div class="rp-chart-row">${fig(charts[i])}${charts[i + 1] ? fig(charts[i + 1]) : '<div class="rp-chart rp-chart-empty"></div>'}</div>`);
    }
    return `<section class="rp-sec">
        <h2 class="rp-h2">השוואה לרבעון המקביל אשתקד<span class="rp-h2-sub">${Math.max(...charts.map(c => c.series.length))} הרבעונים האחרונים</span></h2>
        <p class="rp-intro">כל זוג עמודות: רבעון (השנה) מול אותו רבעון שנה קודם (אשתקד). האחוז מעל הזוג הוא השינוי השנתי; ערך שלילי יורד מתחת לקו האפס.</p>
        ${rows.join('')}
    </section>`;
}
// Key points, risk flags and attention notes as short lists (marker + text, never colour alone).
function _rpListsHtml(m) {
    // Short lists: up to 6 key points (the good / bad ones before the neutral facts, in the
    // engine's order), 5 risk flags and 4 attention notes — the full lists stay on screen.
    const allKp = Array.isArray(m.keyPoints) ? m.keyPoints : [];
    const keep = new Set([...allKp.filter(p => p.tone !== 'neutral'), ...allKp.filter(p => p.tone === 'neutral')].slice(0, 6));
    const kp = allKp.filter(p => keep.has(p));
    const flags = (Array.isArray(m.flags) ? m.flags : []).slice(0, 5);
    const attn = (Array.isArray(m.attentionNotes) ? m.attentionNotes : []).slice(0, 4);
    const MARK = { pos: ['▲', 'rp-mark-up'], good: ['▲', 'rp-mark-up'], neg: ['▼', 'rp-mark-down'], bad: ['▼', 'rp-mark-down'] };
    const SEV = { high: ['גבוה', 'rp-sev-high'], warn: ['בינוני', 'rp-sev-warn'] };
    const kpHtml = kp.map(p => {
        const [g, cls] = MARK[p.tone] || ['•', 'rp-mark-neutral'];
        return `<li><span class="rp-mark ${cls}" aria-hidden="true">${g}</span><span>${p.he}</span></li>`;
    }).join('');
    const sevLi = (x) => {
        const [t, cls] = SEV[x.severity] || SEV.warn;
        return `<li><span class="rp-sev ${cls}">${t}</span><span>${x.he}</span></li>`;
    };
    const flagsHtml = flags.length ? flags.map(sevLi).join('')
        : '<li><span class="rp-mark rp-mark-up" aria-hidden="true">✓</span><span>לא זוהו דגלי סיכון מהותיים בנתוני הדו"ח.</span></li>';
    return `${kp.length ? `<section class="rp-sec rp-sec-list"><h2 class="rp-h2">נקודות מפתח מהדוח</h2><ul class="rp-list">${kpHtml}</ul></section>` : ''}
        <section class="rp-sec rp-sec-list"><h2 class="rp-h2">דגלי סיכון</h2><ul class="rp-list">${flagsHtml}</ul></section>
        ${attn.length ? `<section class="rp-sec rp-sec-list"><h2 class="rp-h2">הערות לתשומת לב</h2><ul class="rp-list">${attn.map(sevLi).join('')}</ul></section>` : ''}`;
}
// The AI summary + SWOT, only when they were really generated for this report (never the
// deterministic fallback), marked "ניתוח AI".
function _rpAiHtml(m) {
    const j = m && m._ai;
    if (!j) return '';
    const s = j.summary || {};
    const sumRows = [
        ['סקטור ותחום פעילות', s.activitySector],
        ['ענף שצומח', s.growthDivision || s.mainGrowthDivision],
        ['ענף שנפגע', s.hurtDivision],
    ].filter(([, v]) => v && String(v).trim());   // the declines themselves are in "הערות לתשומת לב"
    const swot = j.swot || {};
    const quads = [['strengths', 'חוזקות'], ['weaknesses', 'חולשות'], ['opportunities', 'הזדמנויות'], ['threats', 'איומים']];
    const hasSwot = quads.some(([k]) => Array.isArray(swot[k]) && swot[k].length);
    if (!sumRows.length && !hasSwot) return '';
    const tag = '<span class="rp-ai-tag">ניתוח AI</span>';
    const quad = ([k, t]) => `<div class="rp-swot-q"><h3>${t}</h3><ul>${(Array.isArray(swot[k]) && swot[k].length ? swot[k] : ['—']).slice(0, 3).map(x => `<li>${_rpEsc(x)}</li>`).join('')}</ul></div>`;
    return `${sumRows.length ? `<section class="rp-sec"><h2 class="rp-h2">סיכום קצר${tag}</h2>
            <dl class="rp-sum">${sumRows.map(([k, v]) => `<dt>${k}</dt><dd>${_rpEsc(v)}</dd>`).join('')}</dl></section>` : ''}
        ${hasSwot ? `<section class="rp-sec"><h2 class="rp-h2">ניתוח SWOT${tag}</h2>
            <div class="rp-swot-row">${quad(quads[0])}${quad(quads[1])}</div>
            <div class="rp-swot-row">${quad(quads[2])}${quad(quads[3])}</div></section>` : ''}
        <p class="rp-ai-note">סעיפים המסומנים «ניתוח AI» נוצרו אוטומטית על בסיס נתוני הדוח ויש לאמת אותם מול המקור.</p>`;
}
function _rpFooterHtml(m, now) {
    const San = _rpSanity();
    const parts = [];
    const src = _rpSources(m);
    if (src) parts.push(`מקור הנתונים: ${_rpL(src)}`);
    if (m.asOf) parts.push(`הנתונים נכונים ל-${_rpL(San ? San.heDate(m.asOf) : m.asOf)}`);
    if (m.priceAsOf) parts.push(`המחיר נכון ל-${_rpL(_repHeDateTime(m.priceAsOf))}`);
    parts.push(`הופק ב-${_rpL(_rpStamp(now))} מתוך Finextium`);
    return `<div class="rp-foot"><div class="rp-foot-line">${parts.join(' · ')}</div><div class="rp-foot-disc">המסמך נועד למידע בלבד ואינו ייעוץ השקעות.</div></div>`;
}
// The whole sheet. A frame table repeats the header (thead) and reserves the footer's room
// (tfoot) on every page; the footer itself is position:fixed, which prints at the bottom of every page.
function _rpBuildHtml(m, opts) {
    const cur = _repCurSym(m);
    const isApp = typeof document !== 'undefined' && document.documentElement.classList.contains('is-app');
    // The app's native print uses the print sheet's own margins (0 for "Save as PDF"), so its page
    // margin is drawn as padding instead (css/report-print.css, html.is-app).
    const appPage = isApp ? '<style>@page rep { margin: 0; }</style>' : '';
    return `${appPage}
    <div class="rp-foot-fixed">${_rpFooterHtml(m, opts.now)}</div>
    <table class="rp-frame" role="presentation">
        <thead><tr><td>${_rpHeaderHtml(m, opts.logoOk)}</td></tr></thead>
        <tfoot><tr><td><div class="rp-foot-space"></div></td></tr></tfoot>
        <tbody><tr><td>
            ${_rpStaleHtml(m)}
            ${_rpCoverHtml(m, cur)}
            ${_rpKeyFigsHtml(m, cur)}
            ${_rpCompareTableHtml(m, cur)}
            ${_rpGridTableHtml(m, cur)}
            ${_rpChartsHtml(opts.charts || [], cur)}
            ${_rpListsHtml(m)}
            ${_rpAiHtml(m)}
        </td></tr></tbody>
    </table>`;
}

// ── Waiting for assets ──
function _rpTimeout(p, ms, fallback) { return Promise.race([p, new Promise(res => setTimeout(() => res(fallback), ms))]); }
function _rpPreload(src) {
    return _rpTimeout(new Promise(res => {
        const im = new Image();
        im.onload = () => { (im.decode ? im.decode().catch(() => { }) : Promise.resolve()).then(() => res(true)); };
        im.onerror = () => res(false);
        im.src = src;
    }), 8000, false);
}
function _rpFontsReady() {
    if (typeof document === 'undefined' || !document.fonts || !document.fonts.load) return Promise.resolve();
    const sample = 'אבגדה abc 0123 ₪$%';
    const specs = ['400 12px Assistant', '600 12px Assistant', '700 12px Assistant', '400 12px Heebo', '500 12px Heebo', '700 12px Heebo', '800 12px Heebo'];
    return _rpTimeout(Promise.all(specs.map(s => document.fonts.load(s, sample).catch(() => null))).then(() => document.fonts.ready), 6000);
}
function _rpImagesReady(root) {
    const imgs = Array.from(root.querySelectorAll('img'));
    return _rpTimeout(Promise.all(imgs.map(im => (im.complete && im.naturalWidth)
        ? (im.decode ? im.decode().catch(() => { }) : null)
        : new Promise(res => { im.addEventListener('load', res, { once: true }); im.addEventListener('error', res, { once: true }); }))), 8000);
}
function _rpNextFrame() {
    return new Promise(res => {
        let done = false;
        const fin = () => { if (!done) { done = true; res(); } };
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => requestAnimationFrame(fin));
        setTimeout(fin, 120); // background tabs don't run rAF
    });
}

// ── State ──
function _rpToast(msg) { if (typeof window !== 'undefined' && typeof window.showToast === 'function') window.showToast(msg, 'error'); }
function _rpSetBtn(busy) {
    const btn = typeof document !== 'undefined' ? document.getElementById('repPdfBtn') : null;
    if (!btn) return;
    btn.disabled = !!busy;
    btn.setAttribute('aria-busy', busy ? 'true' : 'false');
    const lab = btn.querySelector('.rep-pdf-label');
    if (lab) lab.textContent = busy ? 'מכין PDF…' : 'ייצוא PDF';
}
function _rpRestoreTitle() {
    if (_rpPrevTitle != null) { document.title = _rpPrevTitle; _rpPrevTitle = null; }
}
function _rpDisarm() {
    if (!_rpArmed) return;
    clearTimeout(_rpArmed.t);
    ['pointerdown', 'touchstart', 'keydown'].forEach(ev => document.removeEventListener(ev, _rpArmed.handler, true));
    _rpArmed = null;
}
// After printing: keep the sheet until the user taps / types again (see the lifecycle note on top).
function _rpArmCleanup() {
    _rpDisarm();
    const handler = () => _rpCleanup();
    const t = setTimeout(() => { ['pointerdown', 'touchstart', 'keydown'].forEach(ev => document.addEventListener(ev, handler, true)); }, 400);
    _rpArmed = { handler, t };
}
function _rpCleanup() {
    if (typeof document === 'undefined') return;
    _rpDisarm();
    document.documentElement.classList.remove('rep-print-mode');
    const el = document.getElementById('repPrint');
    if (el) el.remove();
    _rpRestoreTitle();
}

// ── The button ──
async function exportReportPdf() {
    if (_rpBusy) return;
    const m = (typeof _repCurrent !== 'undefined') ? _repCurrent : null;
    if (!m || (typeof _repHasData === 'function' && !_repHasData(m))) { _rpToast('אין נתונים לייצוא עבור חברה זו'); return; }
    _rpBusy = true;
    _rpSetBtn(true);
    let printed = false;
    try {
        _rpCleanup();
        const now = new Date();
        const [logoOk] = await Promise.all([_rpPreload(_RP_LOGO), _rpFontsReady()]);
        if (_repCurrent !== m) return;                       // switched company while preparing
        const charts = _rpRenderCharts(m, _repCurSym(m));
        const root = document.createElement('div');
        root.id = 'repPrint';
        root.setAttribute('dir', 'rtl');
        root.setAttribute('lang', 'he');
        root.innerHTML = _rpBuildHtml(m, { now, logoOk, charts });
        document.body.appendChild(root);
        await _rpImagesReady(root);
        if (_repCurrent !== m) { _rpCleanup(); return; }
        document.documentElement.classList.add('rep-print-mode');
        _rpPrevTitle = document.title;
        document.title = _rpFileName(m, now);
        await _rpNextFrame();
        printed = true;
        // Desktop browsers block here until the dialog closes; the app returns the native call's promise.
        const ret = window.print();
        if (ret && typeof ret.then === 'function') await ret.catch(() => { });
    } catch (e) {
        console.warn('[report-pdf] export failed:', e && e.message);
        _rpToast('הפקת ה-PDF נכשלה. נסו שוב.');
        printed = false;
        _rpCleanup();
    } finally {
        _rpBusy = false;
        _rpSetBtn(false);
        if (printed) _rpArmCleanup();
    }
}
if (typeof window !== 'undefined') {
    window.exportReportPdf = exportReportPdf;
    window.addEventListener('afterprint', () => { if (document.getElementById('repPrint')) _rpRestoreTitle(); });
}
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { _rpFileName, _rpSources, _rpStamp, _rpUnits, _rpEsc };
}
