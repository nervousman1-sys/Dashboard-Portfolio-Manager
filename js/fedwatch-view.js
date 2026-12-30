// ========== FedWatch — FOMC rate-decision probabilities (macro page section) ==========
// Data: /api/fred?fedwatch=1 (lib/fedwatch.js — CME methodology on CBOT Fed Funds futures, FRED
// rates, federalreserve.gov meeting dates; "yesterday"/"last week" recomputed from earlier closes).
// Renders into #fedWatchSection, which _renderMacroPage() (macro.js) creates at the top of the page.

const _FW_LRM = '‎';
let _fwData = null;
let _fwLoading = false;
let _fwCollapsed = false;
try { _fwCollapsed = localStorage.getItem('fw_collapsed') === '1'; } catch (e) { }
const _FW_CACHE_KEY = 'fw_cache_v1';
const _FW_CACHE_TTL = 15 * 60 * 1000;

const _fwPct = (p, dec = 1) => _FW_LRM + (p * 100).toFixed(dec) + '%' + _FW_LRM;
const _fwRate = (v) => _FW_LRM + Number(v).toFixed(2) + '%' + _FW_LRM;
const _fwRange = (lo, hi) => _FW_LRM + Number(lo).toFixed(2) + '%–' + Number(hi).toFixed(2) + '%' + _FW_LRM;
const _fwBp = (bp) => _FW_LRM + (bp > 0 ? '+' : bp < 0 ? '−' : '') + Math.abs(Math.round(bp)) + ' נ״ב' + _FW_LRM;
function _fwDate(iso) { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '')); return m ? `${+m[3]}.${+m[2]}.${m[1]}` : ''; }
function _fwDaysUntil(iso) { const t = Date.parse(iso + 'T18:00:00Z'); return isFinite(t) ? Math.max(0, Math.ceil((t - Date.now()) / 86400000)) : null; }

// Difference in percentage points between now and an earlier snapshot, as a small chip.
function _fwDelta(now, before, label) {
    if (before == null || !isFinite(before)) return `<span class="fw-delta fw-delta-na">${label}: —</span>`;
    const d = (now - before) * 100;
    if (Math.abs(d) < 0.05) return `<span class="fw-delta">${label}: ללא שינוי</span>`;
    const up = d > 0;
    return `<span class="fw-delta ${up ? 'fw-up' : 'fw-down'}">${label}: ${_FW_LRM}${up ? '▲ +' : '▼ −'}${Math.abs(d).toFixed(1)}${_FW_LRM} נק׳</span>`;
}

async function loadFedWatch(force) {
    const el = document.getElementById('fedWatchSection');
    if (!el || _fwLoading) return;
    // Instant paint from the last good result (≤15 min old), then refresh in the background.
    if (!_fwData) {
        try { const c = JSON.parse(localStorage.getItem(_FW_CACHE_KEY) || 'null'); if (c && c.d && c.d.meetings) { _fwData = c.d; if (Date.now() - c.ts < _FW_CACHE_TTL && !force) { _fwRender(); return; } } } catch (e) { }
    }
    if (_fwData) _fwRender(); else _fwRenderShell('<div class="macro-loading fw-loading">טוען הסתברויות ריבית…</div>');
    _fwLoading = true;
    try {
        const r = await fetch('/api/fred?fedwatch=1', { headers: { Accept: 'application/json' } });
        const j = await r.json();
        if (!r.ok || !j || !Array.isArray(j.meetings) || !j.meetings.length) throw new Error((j && j.error) || 'no data');
        _fwData = j;
        try { localStorage.setItem(_FW_CACHE_KEY, JSON.stringify({ ts: Date.now(), d: j })); } catch (e) { }
        _fwRender();
    } catch (e) {
        console.warn('[FedWatch] load failed:', e.message);
        if (!_fwData) _fwRenderShell('<div class="fw-error">לא ניתן לטעון כרגע את נתוני הריבית — לחץ ⟳ לניסיון נוסף.</div>');
    } finally { _fwLoading = false; }
}

function _fwRenderShell(bodyHtml) {
    const el = document.getElementById('fedWatchSection');
    if (!el) return;
    const d = _fwData;
    el.classList.toggle('ec-collapsed', !!_fwCollapsed);
    el.innerHTML = `
        <div class="ec-head fw-head">
            <button type="button" class="ec-collapse" id="fwCollapseBtn" title="קפל / פתח" onclick="fwToggleCollapse()">${_fwCollapsed ? '▸' : '▾'}</button>
            <span class="ec-title">🏦 FedWatch<span class="fw-title-sub">הסתברויות להחלטות הריבית של הפד</span></span>
            ${d ? `<span class="fw-asof">נכון ל-${_fwDate(d.asOf)}</span>` : ''}
            <button type="button" class="gm-refresh" title="רענן" onclick="fwRefresh()">⟳</button>
        </div>
        <div class="fw-body" id="fwBody"${_fwCollapsed ? ' style="display:none"' : ''}>${bodyHtml}</div>`;
}

function _fwRender() {
    const d = _fwData;
    if (!d) return;
    const ms = d.meetings;
    const next = ms[0];
    const last = ms[ms.length - 1];
    const days = _fwDaysUntil(next.date);
    const stepsTo = Math.round(last.impliedCumulativeBp / 25);
    const pathWord = stepsTo > 0 ? `כ-${stepsTo} העלאות` : stepsTo < 0 ? `כ-${-stepsTo} הורדות` : 'ללא שינוי נטו';

    // ── KPI strip ──
    const kpis = `
        <div class="fw-kpis">
            <div class="fw-kpi"><span class="fw-kpi-lbl">טווח הריבית היום</span><span class="fw-kpi-val">${_fwRange(d.target.lower, d.target.upper)}</span><span class="fw-kpi-sub">ריבית אפקטיבית ${_fwRate(d.effr)}</span></div>
            <div class="fw-kpi"><span class="fw-kpi-lbl">ההחלטה הבאה</span><span class="fw-kpi-val">${_fwDate(next.date)}</span><span class="fw-kpi-sub">${days === 0 ? 'היום' : `בעוד ${days} ימים`}</span></div>
            <div class="fw-kpi"><span class="fw-kpi-lbl">השוק מתמחר עד ${_fwDate(last.date)}</span><span class="fw-kpi-val">${_fwRate(last.impliedRate)}</span><span class="fw-kpi-sub">${_fwBp(last.impliedCumulativeBp)} · ${pathWord}</span></div>
        </div>`;

    // ── Next meeting: cut / hold / hike with change vs yesterday and last week ──
    const rows = [['cut', 'הורדה'], ['hold', 'ללא שינוי'], ['hike', 'העלאה']].map(([k, he]) => {
        const p = next.pMove[k] || 0;
        return `<div class="fw-bar-row fw-${k}">
            <span class="fw-bar-lbl">${he}</span>
            <span class="fw-bar"><i style="width:${Math.max(0, Math.min(100, p * 100)).toFixed(1)}%"></i></span>
            <b class="fw-bar-val">${_fwPct(p)}</b>
            <span class="fw-bar-deltas">${_fwDelta(p, next.prevDay && next.prevDay.pMove[k], 'מאתמול')}${_fwDelta(p, next.prevWeek && next.prevWeek.pMove[k], 'משבוע')}</span>
        </div>`;
    }).join('');
    const dist = next.probs.filter(x => x.p >= 0.005).map(x =>
        `<span class="fw-pill${x.steps === 0 ? ' fw-pill-now' : ''}">${_fwRange(x.lower, x.upper)} <b>${_fwPct(x.p)}</b></span>`).join('');
    const nextCard = `
        <div class="fw-next">
            <div class="fw-sub">ההחלטה ב-${_fwDate(next.date)} — מה השוק מתמחר</div>
            ${rows}
            <div class="fw-dist"><span class="fw-dist-lbl">טווח היעד אחרי ההחלטה:</span>${dist}</div>
        </div>`;

    // ── All meetings × target ranges (desktop matrix) + compact list (phones) ──
    const ranges = new Map();
    for (const m of ms) for (const x of m.probs) if (x.p >= 0.01) ranges.set(x.steps, x);
    const cols = [...ranges.values()].sort((a, b) => a.steps - b.steps);
    const head = cols.map(c => `<th class="${c.steps === 0 ? 'fw-col-now' : ''}">${_fwRange(c.lower, c.upper)}${c.steps === 0 ? '<small>היום</small>' : ''}</th>`).join('');
    const body = ms.map(m => {
        const top = m.probs.reduce((a, b) => (b.p > a.p ? b : a), m.probs[0]);
        const cells = cols.map(c => {
            const x = m.probs.find(y => y.steps === c.steps); const p = x ? x.p : 0;
            const tone = c.steps < 0 ? '0,229,255' : c.steps > 0 ? '245,158,11' : '148,163,184';
            return `<td class="${x && x === top ? 'fw-top' : ''}" style="background:rgba(${tone},${(p * 0.55).toFixed(3)})">${p >= 0.001 ? _fwPct(p) : ''}</td>`;
        }).join('');
        return `<tr><th class="fw-row-date">${_fwDate(m.date)}</th>${cells}<td class="fw-cum">${_fwBp(m.impliedCumulativeBp)}</td></tr>`;
    }).join('');
    const matrix = `
        <div class="fw-sub">כל ישיבות הפד הקרובות — הסתברות לכל טווח ריבית</div>
        <div class="fw-matrix-wrap"><table class="fw-matrix">
            <thead><tr><th>ישיבה</th>${head}<th>שינוי מצטבר</th></tr></thead>
            <tbody>${body}</tbody>
        </table></div>
        <div class="fw-mlist">${ms.map(m => {
            const top = m.probs.reduce((a, b) => (b.p > a.p ? b : a), m.probs[0]);
            return `<div class="fw-mrow"><span class="fw-mdate">${_fwDate(m.date)}</span><span class="fw-mtop">${_fwRange(top.lower, top.upper)} <b>${_fwPct(top.p, 0)}</b></span><span class="fw-mcum">${_fwBp(m.impliedCumulativeBp)}</span></div>`;
        }).join('')}</div>`;

    _fwPaint(_fwRegimeHtml(d, next), kpis, nextCard, matrix);
}

function _fwPaint(regime, kpis, nextCard, matrix) {
    _fwRenderShell(`${kpis}<div class="fw-grid">${nextCard}${regime}</div>${matrix}
        <div class="fw-foot">מקור: חוזי <bdi dir="ltr">30-Day Fed Funds (CBOT)</bdi> · <bdi>FRED</bdi> · מועדי הישיבות מאתר הפד — אותה שיטת חישוב כמו <bdi dir="ltr">CME FedWatch</bdi>. תמונת מצב לתמיכה בהחלטות, לא ייעוץ השקעות.</div>`);
}

// ── Market regime: rate path + volatility + trend, and what it means for options ──
function _fwRegimeHtml(d, next) {
    const g = d.regime || {};
    const asOf = Date.parse(d.asOf);
    const horizon = d.meetings.filter(m => Date.parse(m.date) - asOf <= 183 * 86400000).pop() || next;
    const cum = horizon.impliedCumulativeBp;
    const policy = cum >= 12.5 ? 'hawk' : cum <= -12.5 ? 'dove' : 'neutral';
    const policyTxt = { hawk: 'ניצית — השוק מתמחר העלאות', dove: 'יונית — השוק מתמחר הורדות', neutral: 'ניטרלית — ללא שינוי משמעותי' }[policy];
    const vix = g.vix;
    const vol = vix == null ? null : vix < 15 ? 'low' : vix < 20 ? 'normal' : vix < 30 ? 'high' : 'extreme';
    const volTxt = { low: 'נמוכה', normal: 'רגילה', high: 'גבוהה', extreme: 'קיצונית' }[vol] || '—';
    const ivTag = vol === 'low' ? 'Low-IV' : (vol === 'high' || vol === 'extreme') ? 'High-IV' : 'Normal-IV';
    const trend = g.spyVs200Pct == null ? null : g.spyVs200Pct >= 2 ? 'bull' : g.spyVs200Pct <= -2 ? 'bear' : 'neutral';
    const trendTxt = { bull: 'שורית', bear: 'דובית', neutral: 'ניטרלית' }[trend] || '—';
    const trendTag = { bull: 'Bullish', bear: 'Bearish', neutral: 'Neutral' }[trend] || '';
    const tsTxt = g.termStructure === 'backwardation' ? 'מבנה הפוך — לחץ לטווח קצר' : g.termStructure === 'contango' ? 'מבנה רגיל' : '';

    const notes = [];
    // English terms sit in <bdi> so the RTL paragraph never splits or reorders them.
    if (policy === 'hawk') notes.push('ציפייה להעלאות מכבידה בדרך כלל על מניות צמיחה ועל אג״ח ארוכות. ריבית חסרת סיכון גבוהה יותר מייקרת מעט אופציות <bdi>Call</bdi> ומוזילה <bdi>Put</bdi>.');
    else if (policy === 'dove') notes.push('ציפייה להורדות תומכת בדרך כלל במניות צמיחה ובאג״ח ארוכות. ריבית נמוכה יותר מוזילה מעט אופציות <bdi>Call</bdi> ומייקרת <bdi>Put</bdi>.');
    else notes.push('השוק לא מתמחר שינוי משמעותי בריבית — השפעת המדיניות על התמחור קטנה כרגע.');
    if (ivTag === 'High-IV') notes.push('התנודתיות גבוהה — פרמיות האופציות יקרות. מכירת פרמיה עם סיכון מוגדר מתאימה יותר מקניית אופציות חשופות: <bdi dir="ltr">Covered Call, Cash-Secured Put, Credit Spread</bdi>.');
    else if (ivTag === 'Low-IV') notes.push('התנודתיות נמוכה — פרמיות האופציות זולות יחסית. קניית אופציות ו-<bdi>Debit Spreads</bdi> משתלמת יותר.');
    else if (vol) notes.push('התנודתיות ברמה רגילה — אין יתרון מובהק לקניית פרמיה או למכירתה.');
    notes.push(`סביב יום ההחלטה (${_fwDate(next.date)}) התנודתיות המשתמעת נוטה לעלות ולרדת מיד אחריו (<bdi>Vol Crush</bdi>) — חשוב לבחירת מועד הפקיעה.`);

    const chip = (lbl, val, sub, cls) => `<div class="fw-rchip ${cls || ''}"><span class="fw-rchip-lbl">${lbl}</span><b>${val}</b>${sub ? `<small>${sub}</small>` : ''}</div>`;
    return `
        <div class="fw-regime">
            <div class="fw-sub">מצב השוק${trendTag ? ` <span class="fw-regime-tag" dir="ltr">${trendTag} · ${ivTag}</span>` : ''}</div>
            <div class="fw-rchips">
                ${chip('מדיניות הפד', policyTxt, `עד ${_fwDate(horizon.date)}: ${_fwBp(cum)}`, 'fw-' + policy)}
                ${chip('תנודתיות (VIX)', vix != null ? `${_FW_LRM}${vix.toFixed(1)}${_FW_LRM} · ${volTxt}` : '—', tsTxt)}
                ${chip('מגמת S&P 500', trendTxt, g.spyVs200Pct != null ? `${_FW_LRM}${g.spyVs200Pct > 0 ? '+' : ''}${g.spyVs200Pct.toFixed(1)}%${_FW_LRM} מול ממוצע 200 יום` : '', trend ? 'fw-' + trend : '')}
            </div>
            <ul class="fw-notes">${notes.map(n => `<li>${n}</li>`).join('')}</ul>
            <button type="button" class="fw-to-options" onclick="navigateTo('options')">אסטרטגיות אופציות שמתאימות למצב הזה</button>
        </div>`;
}

function fwToggleCollapse() {
    _fwCollapsed = !_fwCollapsed;
    try { localStorage.setItem('fw_collapsed', _fwCollapsed ? '1' : '0'); } catch (e) { }
    const body = document.getElementById('fwBody'), btn = document.getElementById('fwCollapseBtn');
    if (body) body.style.display = _fwCollapsed ? 'none' : '';
    if (btn) btn.textContent = _fwCollapsed ? '▸' : '▾';
    document.getElementById('fedWatchSection')?.classList.toggle('ec-collapsed', _fwCollapsed);
}
function fwRefresh() { loadFedWatch(true); }

if (typeof window !== 'undefined') {
    window.loadFedWatch = loadFedWatch; window.fwToggleCollapse = fwToggleCollapse; window.fwRefresh = fwRefresh;
}
