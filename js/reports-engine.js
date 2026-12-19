// ========== REPORTS ENGINE — מנוע ניתוח דוחות כספיים (פונקציות טהורות) ==========
//
// Pure, DOM-free analysis over the normalized report from /api/reports:
//   • per-quarter derived metrics (margins, working capital, leverage, FCF, OCF/NI)
//     + YoY (same quarter last year) and QoQ deltas
//   • deterministic risk flags (red/warn) with Hebrew explanations
//   • a green "השתפרה" verdict (improvement vs. prior period — not vs. analyst
//     consensus, which is Premium-locked on the FMP key)
//   • a weighted 0–100 report score across 5 pillars
//   • a compact context object for the AI SWOT/strategy call
//
// Unit-verifiable with node `vm` like js/risk-models.js — no globals required.

(function (root) {
    'use strict';

    const isNum = (v) => typeof v === 'number' && isFinite(v);
    const div = (a, b) => (isNum(a) && isNum(b) && b !== 0) ? a / b : null;
    const pct = (curr, prev) => (isNum(curr) && isNum(prev) && prev !== 0) ? (curr - prev) / Math.abs(prev) : null;
    const clamp01 = (x) => Math.max(0, Math.min(1, x));

    // Shared sanity guards (lib/report-sanity.js): date-matched periods + the "not comparable" rule.
    // node: required relative to this file; browser: window.ReportSanity (loaded before this script).
    // Resolved lazily; if it's missing the engine falls back to its previous positional behaviour.
    let _sanity;
    function S() {
        if (_sanity !== undefined) return _sanity;
        _sanity = null;
        try {
            if (typeof module !== 'undefined' && module.exports && typeof require === 'function') _sanity = require('../lib/report-sanity.js');
        } catch (e) { /* fall through to the global */ }
        if (!_sanity && root && root.ReportSanity) _sanity = root.ReportSanity;
        return _sanity;
    }

    // ── Period comparisons ──
    // Every comparison is matched BY DATE (lib/report-sanity.js): the year-ago quarter ends 365 ± 20
    // days earlier, the previous quarter 91 ± 20 days earlier. Never "the row 4 positions down" — a
    // missing quarter used to shift every comparison onto the wrong period.
    const findYearAgo = (quarters, q) => (S() ? S().findYearAgo(quarters, q) : null);
    const findPrevQuarter = (quarters, q) => (S() ? S().findPrevQuarter(quarters, q) : null);
    // Metrics compared in % (flows) and in percentage points (margins).
    const PCT_METRICS = ['revenue', 'grossProfit', 'operatingIncome', 'ebitda', 'netIncome', 'eps', 'operatingCashFlow', 'fcf'];
    const PP_METRICS = ['grossMargin', 'operatingMargin', 'ebitdaMargin', 'netMargin', 'fcfMargin'];
    // How the comparison table expresses the change of each line:
    //   pct  — % change, green up / red down        pp   — percentage points, green/red
    //   pctN — % change, neutral colour (balance-sheet stocks: more debt or more cash isn't
    //          simply good or bad)                    diff — money difference, neutral
    //   abs  — ratio difference, neutral
    const CHANGE_TYPE = {
        revenue: 'pct', grossProfit: 'pct', operatingIncome: 'pct', ebitda: 'pct', netIncome: 'pct', eps: 'pct',
        operatingCashFlow: 'pct', fcf: 'pct',
        grossMargin: 'pp', operatingMargin: 'pp', ebitdaMargin: 'pp', netMargin: 'pp', fcfMargin: 'pp', roe: 'pp',
        totalEquity: 'pctN', totalLiabilities: 'pctN', cash: 'pctN', cashAndShortTermInvestments: 'pctN',
        longTermInvestments: 'pctN', financialDebt: 'pctN', leaseLiabilities: 'pctN', rpo: 'pctN',
        netDebt: 'diff', workingCapital: 'diff', currentRatio: 'abs', debtToEquity: 'abs',
    };
    // The reported fields a metric is built from — for the "different source definitions" rule.
    const METRIC_FIELDS = {
        ebitda: ['ebitda', 'operatingIncome'], fcf: ['operatingCashFlow', 'capex'],
        grossMargin: ['grossProfit', 'revenue'], operatingMargin: ['operatingIncome', 'revenue'],
        ebitdaMargin: ['ebitda', 'operatingIncome', 'revenue'], netMargin: ['netIncome', 'revenue'],
        fcfMargin: ['operatingCashFlow', 'capex', 'revenue'], roe: ['netIncome', 'totalEquity'],
    };
    const cap1 = (k) => k.charAt(0).toUpperCase() + k.slice(1);
    // Source family of a field in a quarter: 'fmp' | 'yahoo' | 'sec' (from 'sec:ytd' etc.).
    const famOf = (q, f) => { const s = q && q._src && q._src[f]; return s ? String(s).split(':')[0] : null; };
    // report.mergeSkipped ['sec:operatingIncome', …] → { operatingIncome: Set('sec') }: sources whose
    // definition of that field disagreed with the primary source when the report was merged.
    function skipMapOf(list) {
        const m = {};
        for (const e of (list || [])) { const [fam, f] = String(e).split(':'); if (fam && f) (m[f] || (m[f] = new Set())).add(fam); }
        return m;
    }
    function mixedSource(cur, base, key, skipMap) {
        for (const f of (METRIC_FIELDS[key] || [key])) {
            const a = famOf(cur, f), b = famOf(base, f);
            if (a && b && a !== b && skipMap[f] && (skipMap[f].has(a) || skipMap[f].has(b))) return true;
        }
        return false;
    }
    // Change of one metric between a quarter and its comparison quarter.
    // → { type, value, reason, raw } — reason: null | 'no_base' (no comparison quarter) | 'missing'
    //   | 'mixed_source' | the pctChange reasons ('zero_base', 'neg_base', 'sign_flip', 'too_large').
    function changeBetween(cur, base, key, skipMap) {
        const type = CHANGE_TYPE[key] || 'pct';
        if (!base) return { type, value: null, reason: 'no_base', raw: null };
        const c = cur ? cur[key] : null, b = base[key];
        if (!isNum(c) || !isNum(b)) return { type, value: null, reason: 'missing', raw: null };
        if (mixedSource(cur, base, key, skipMap || {})) return { type, value: null, reason: 'mixed_source', raw: null };
        if (type === 'pct' || type === 'pctN') {
            if (!S()) return { type, value: pct(c, b), reason: null, raw: pct(c, b) };
            const r = S().pctChange(c, b);
            return { type, value: r.value, reason: r.comparable ? null : r.reason, raw: r.raw };
        }
        return { type, value: c - b, reason: null, raw: c - b };
    }
    // Calendar label of a quarter ('Q3 2026'), its fiscal label ('Q3 FY27' | null), and the label
    // of the quarter expected one year / one quarter earlier (named even when it's missing).
    function labelOf(q) { const L = S() ? S().quarterLabels(q) : null; return L ? L.cal : (q && q.date) || ''; }
    function fiscalOf(q) { const L = S() ? S().quarterLabels(q) : null; return L ? L.fiscal : null; }
    function yearAgoLabelOf(q) { return S() ? S().yearAgoLabel(q) : ''; }
    function prevLabelOf(q) { return S() ? S().prevQuarterLabel(q) : ''; }

    // The debt figure leverage is judged on: FINANCIAL debt (loans, bonds, commercial paper)
    // when the source could separate it from lease liabilities, else the reported total.
    const debtOf = (q) => isNum(q.financialDebt) ? q.financialDebt : (isNum(q.totalDebt) ? q.totalDebt : null);
    // Liquid resources: cash + short-term marketable securities when known, else cash alone.
    const liquidOf = (q) => isNum(q.cashAndShortTermInvestments) ? q.cashAndShortTermInvestments : (isNum(q.cash) ? q.cash : null);

    // ── Per-quarter derived metrics ──
    function quarterMetrics(q) {
        const grossMargin = div(q.grossProfit, q.revenue);
        const operatingMargin = div(q.operatingIncome, q.revenue);
        const netMargin = div(q.netIncome, q.revenue);
        const workingCapital = (isNum(q.currentAssets) && isNum(q.currentLiabilities)) ? q.currentAssets - q.currentLiabilities : null;
        const currentRatio = div(q.currentAssets, q.currentLiabilities);
        const debt = debtOf(q);
        const debtToEquity = div(debt, q.totalEquity);
        // No bank/bond debt at all → the view shows "אין חוב פיננסי" instead of a 0.00 ratio.
        const noFinancialDebt = q.financialDebt === 0;
        const fcf = (isNum(q.operatingCashFlow)) ? q.operatingCashFlow - Math.abs(isNum(q.capex) ? q.capex : 0) : null;
        const fcfMargin = div(fcf, q.revenue);
        const ocfToNI = div(q.operatingCashFlow, q.netIncome);
        // EBITDA = reported, else operating income + D&A. EBITDA margin off revenue.
        const ebitda = isNum(q.ebitda) ? q.ebitda
            : ((isNum(q.operatingIncome) && isNum(q.dna)) ? q.operatingIncome + q.dna : null);
        const ebitdaMargin = div(ebitda, q.revenue);
        // Net debt = financial debt − (cash + short-term marketable securities). Negative = net cash.
        const liquid = liquidOf(q);
        const netDebt = isNum(debt) ? debt - (isNum(liquid) ? liquid : 0) : null;
        // Return on equity for the quarter (annualized ≈ ×4 at model level).
        const roe = div(q.netIncome, q.totalEquity);
        return { grossMargin, operatingMargin, netMargin, workingCapital, currentRatio, debtToEquity, noFinancialDebt, fcf, fcfMargin, ocfToNI, ebitda, ebitdaMargin, netDebt, roe };
    }

    // Fill cells that a data source left blank but which are derivable from siblings,
    // so the table isn't peppered with "—" for values we can reconstruct.
    function fillDerived(q) {
        const out = { ...q };
        if (!isNum(out.eps) && isNum(out.netIncome) && isNum(out.sharesOut) && out.sharesOut > 0) out.eps = out.netIncome / out.sharesOut;
        // EBITDA = operating income + D&A. For financials (no operating income line)
        // fall back to pre-tax income + D&A so EBITDA still shows.
        if (!isNum(out.ebitda) && isNum(out.dna)) {
            const base = isNum(out.operatingIncome) ? out.operatingIncome : (isNum(out.pretaxIncome) ? out.pretaxIncome : null);
            if (isNum(base)) out.ebitda = base + out.dna;
        }
        if (!isNum(out.grossProfit) && isNum(out.revenue) && isNum(out.costOfRevenue)) out.grossProfit = out.revenue - out.costOfRevenue;
        return out;
    }

    // Build the full enriched model from a normalized report (quarters newest-first).
    // Up to 12 quarters: 4 shown quarters each need their year-ago quarter (8), and the
    // year-over-year charts compare up to 8 quarters against theirs (12).
    const MAX_QUARTERS = 12;
    function buildReport(report) {
        const quarters = (report && Array.isArray(report.quarters)) ? report.quarters.slice(0, MAX_QUARTERS).map(fillDerived) : [];
        const skipMap = skipMapOf(report && report.mergeSkipped);
        const sanity = [];   // non-comparable % changes on the LATEST quarter (the agent logs these)
        const enriched = quarters.map(q => ({ ...q, ...quarterMetrics(q) }));
        const rows = enriched.map((r, i) => {
            const y = findYearAgo(enriched, r);       // same quarter one year earlier (365 ± 20 days)
            const p = findPrevQuarter(enriched, r);   // previous quarter (91 ± 20 days)
            const out = {
                ...r,
                _yoyIdx: y ? enriched.indexOf(y) : -1, _qoqIdx: p ? enriched.indexOf(p) : -1,
                _yoyDate: y ? y.date : null, _qoqDate: p ? p.date : null,
                label: labelOf(r), fiscalLabel: fiscalOf(r),
                yoyLabel: y ? labelOf(y) : yearAgoLabelOf(r), qoqLabel: p ? labelOf(p) : prevLabelOf(r),
            };
            // `yoy<Key>` / `qoq<Key>` = the change (null when there is none); a guard rejection
            // (> 300%, negative base, sign flip, different source definitions) also sets
            // `<name>NC` = reason, which the view renders as "לא בר השוואה" with a tooltip.
            for (const k of PCT_METRICS.concat(PP_METRICS)) {
                for (const [pre, base] of [['yoy', y], ['qoq', p]]) {
                    const ch = changeBetween(r, base, k, skipMap);
                    const name = pre + cap1(k);
                    out[name] = ch.value;
                    if (ch.reason && ch.reason !== 'missing' && ch.reason !== 'no_base') {
                        out[name + 'NC'] = ch.reason;
                        if (ch.raw != null) out[name + 'NCRaw'] = ch.raw;
                        if (i === 0) sanity.push({ field: name, reason: ch.reason, raw: ch.raw, curr: r[k], base: base[k], date: r.date, baseDate: base.date });
                    }
                }
            }
            return out;
        });

        const latest = rows[0] || null;
        // Trailing-twelve-month aggregates (sum of last 4 quarters) for valuation multiples.
        const ttm = rows.slice(0, 4);
        const sumTTM = (key) => ttm.reduce((s, r) => s + (isNum(r[key]) ? r[key] : 0), 0);
        const ttmNetIncome = sumTTM('netIncome');
        const ttmHasFull = ttm.length === 4 && ttm.every(r => isNum(r.netIncome));
        const ttmRevenue = sumTTM('revenue');
        const ttmFcf = sumTTM('fcf');
        const ttmEbitda = sumTTM('ebitda');
        // Valuation multiples require a POSITIVE denominator to be meaningful — a negative
        // figure (a loss, or negative shareholder equity from heavy buybacks like MCD/SBUX/HD)
        // would otherwise produce a misleading negative/inflated multiple. Show "—" (N/M) instead.
        const peTrailing = (ttmHasFull && isNum(report.marketCap) && ttmNetIncome > 0) ? div(report.marketCap, ttmNetIncome) : null;
        const pb = (latest && isNum(report.marketCap) && isNum(latest.totalEquity) && latest.totalEquity > 0) ? div(report.marketCap, latest.totalEquity) : null;
        const roeTTM = (ttmHasFull && latest && isNum(latest.totalEquity) && latest.totalEquity > 0) ? div(ttmNetIncome, latest.totalEquity) : null;
        // FCF yield CAN be negative (a cash-burning company) — that's meaningful, so only guard marketCap.
        const fcfYield = (ttmHasFull && isNum(report.marketCap) && report.marketCap > 0) ? div(ttmFcf, report.marketCap) : null;
        const evToEbitda = (isNum(report.marketCap) && latest && isNum(latest.netDebt) && ttm.length === 4 && ttmEbitda > 0)
            ? div(report.marketCap + latest.netDebt, ttmEbitda) : null;

        const flags = computeFlags(rows);
        const beat = computeBeat(latest, rows);
        const score = computeScore(rows, { peTrailing, pb, beat, flags });
        const valuation = { peTrailing, pb, roeTTM, fcfYield, evToEbitda, ttmNetIncome: ttmHasFull ? ttmNetIncome : null, ttmRevenue: ttmHasFull ? ttmRevenue : null };
        const keyPoints = computeKeyPoints(rows, { beat, valuation, currency: report.currency });
        const attentionNotes = computeAttentionNotes(rows, { currency: report.currency });
        const accountingNotes = computeAccountingNotes(rows, { currency: report.currency });

        return {
            symbol: report.symbol,
            market: report.market,
            source: report.source,
            companyName: report.companyName,
            sector: report.sector,
            industry: report.industry,
            currency: report.currency,
            price: report.price,
            priceAsOf: report.priceAsOf || report.price_as_of || null,
            priceLive: !!report.priceLive,
            marketCap: report.marketCap,
            beta: report.beta,
            asOf: report.asOf,
            reportedDate: report.reportedDate || null,
            nextEarningsDate: report.nextEarningsDate || null,
            earningsIsEstimate: report.earningsIsEstimate || false,
            rows,
            latest,
            valuation,
            flags,
            beat,
            score,
            keyPoints,
            attentionNotes,
            accountingNotes,
            insiders: report.insiders || null,
            rpo: report.rpo || null,
            mergeSkipped: report.mergeSkipped || [],
            sanity,
        };
    }
    // Year-ago / previous-quarter row of a row (date-matched in buildReport; null when absent).
    const yoyOf = (rows, r) => (r && r._yoyIdx >= 0) ? rows[r._yoyIdx] : null;
    const qoqOf = (rows, r) => (r && r._qoqIdx >= 0) ? rows[r._qoqIdx] : null;
    const yoyRow = (rows, i) => yoyOf(rows, rows[i]);
    const qoqRow = (rows, i) => qoqOf(rows, rows[i]);

    // ── Comparison table for one quarter (the view's "מול אשתקד" / "מול רבעון קודם" modes) ──
    // rows[i] against its year-ago quarter (mode 'yoy') or the quarter before it ('qoq').
    // → { cur, base|null, mode, curLabel, curFiscal, baseLabel, baseFiscal, changes: { key: change } }
    //   baseLabel names the expected quarter even when it is missing from the data.
    function compareQuarter(model, i, mode) {
        const rows = (model && model.rows) || [];
        const cur = rows[i];
        if (!cur) return null;
        const base = mode === 'qoq' ? qoqOf(rows, cur) : yoyOf(rows, cur);
        const skipMap = skipMapOf(model.mergeSkipped);
        const changes = {};
        for (const key of Object.keys(CHANGE_TYPE)) changes[key] = changeBetween(cur, base, key, skipMap);
        return {
            cur, base, mode,
            curLabel: cur.label || labelOf(cur), curFiscal: cur.fiscalLabel || null,
            baseLabel: base ? (base.label || labelOf(base)) : (mode === 'qoq' ? cur.qoqLabel : cur.yoyLabel),
            baseFiscal: base ? (base.fiscalLabel || null) : null,
            changes,
        };
    }
    // Year-over-year series for a chart: the latest quarters (newest first, up to `max`) that have
    // the metric, each with its year-ago value. Older quarters without a year-ago match are dropped
    // as long as at least `min` remain (so a 5-quarter ת"א history still shows 4 bars).
    // → [{ date, label, fiscal, value, yaLabel, yaValue|null, change }] oldest → newest
    function yoySeries(model, key, opts) {
        const max = (opts && opts.max) || 8, min = (opts && opts.min) || 4;
        const rows = (model && model.rows) || [];
        const skipMap = skipMapOf(model && model.mergeSkipped);
        let list = rows.filter(r => isNum(r[key])).slice(0, max).map(r => {
            const y = yoyOf(rows, r);
            return {
                date: r.date, label: r.label || labelOf(r), short: S() ? S().quarterLabels(r).calShort : (r.label || ''),
                fiscal: r.fiscalLabel || null, value: r[key],
                yaLabel: y ? (y.label || labelOf(y)) : r.yoyLabel, yaValue: y && isNum(y[key]) ? y[key] : null,
                change: changeBetween(r, y, key, skipMap),
            };
        });
        while (list.length > min && list[list.length - 1].yaValue == null) list.pop();
        return list.reverse();
    }

    // ── Attention notes — sharp deteriorations worth flagging in the table area.
    // Compares the latest quarter vs the prior quarter (QoQ) and the same quarter
    // last year (YoY). severity: 'high' (steep) | 'warn'. Deterministic, no API cost.
    // Reports the FACTS of sharp deteriorations (no robotic "assessment" text — the
    // intelligent, company-specific explanation is generated by the AI, see report-ai).
    function computeAttentionNotes(rows, ctx) {
        const a = rows[0], qoq = qoqRow(rows, 0), yoy = yoyRow(rows, 0);
        if (!a) return [];
        const cur$ = (ctx && ctx.currency) === 'ILS' ? '₪' : ((ctx && ctx.currency) === 'USD' ? '$' : '');
        const money = (v) => {
            if (!isNum(v)) return '—';
            const abs = Math.abs(v), sign = v < 0 ? '-' : '';
            if (abs >= 1e9) return `${sign}${cur$}${(abs / 1e9).toFixed(2)}B`;
            if (abs >= 1e6) return `${sign}${cur$}${(abs / 1e6).toFixed(1)}M`;
            return `${sign}${cur$}${abs.toFixed(0)}`;
        };
        const notes = [];
        const pp = (x) => (x * 100).toFixed(1);
        // Name the quarters being compared ("לעומת Q3 2025 (הרבעון המקביל אשתקד)").
        const aL = a.label || labelOf(a);
        const QoQ = `לעומת ${qoq ? (qoq.label || labelOf(qoq)) : (a.qoqLabel || '')} (הרבעון הקודם)`;
        const YoY = `לעומת ${yoy ? (yoy.label || labelOf(yoy)) : (a.yoyLabel || '')} (הרבעון המקביל אשתקד)`;
        // A comparison the engine rejected as mixing two sources' definitions is not used here either.
        const mixed = (name) => a[name + 'NC'] === 'mixed_source';
        // Same ceiling as the table's "לא בר השוואה" guard (lib/report-sanity.js): a % above it is noise.
        const MAX_CHG = (S() && S().MAX_ABS_CHANGE) || 3;

        // SEASONALITY-AWARE: a QoQ dip is only an alarm if the YoY (same quarter last year)
        // ALSO shows weakness. If YoY is positive/flat, the QoQ drop is seasonal — we reframe
        // it as a calm "seasonal" note anchored to the accurate YoY comparison, instead of a
        // red deterioration flag. Genuine YoY declines are always flagged.
        [{ k: 'revenue', subject: 'ההכנסות', down: 'ירדו', up: 'צמחו', neg: 'הפכו לשליליות' },
         { k: 'ebitda', subject: 'ה-EBITDA', down: 'ירד', up: 'עלה', neg: 'הפך לשלילי' },
         { k: 'operatingIncome', subject: 'הרווח התפעולי', down: 'ירד', up: 'עלה', neg: 'הפך להפסד תפעולי' },
         { k: 'netIncome', subject: 'הרווח הנקי', down: 'ירד', up: 'עלה', neg: 'הפך להפסד נקי' },
         { k: 'fcf', subject: 'התזרים החופשי (FCF)', down: 'ירד', up: 'עלה', neg: 'הפך לשלילי' }].forEach(m => {
            const cur = a[m.k];
            if (!isNum(cur)) return;
            const qPrev = qoq && qoq[m.k], yPrev = yoy && yoy[m.k];
            const dq = (isNum(qPrev) && qPrev > 0 && !mixed('qoq' + cap1(m.k))) ? (cur - qPrev) / qPrev : null;
            const dy = (isNum(yPrev) && yPrev > 0 && !mixed('yoy' + cap1(m.k))) ? (cur - yPrev) / yPrev : null;

            // A real negative turn is always serious (regardless of seasonality). Name the comparison
            // it turned negative against; a value already negative before isn't a "turn".
            if (cur < 0) {
                const vs = (isNum(qPrev) && qPrev >= 0) ? QoQ : ((isNum(yPrev) && yPrev >= 0) ? YoY : null);
                notes.push({ he: vs ? `${m.subject} ${m.neg} ב-${aL} ${vs}.` : `${m.subject} ב-${aL}: ${money(cur)} — שלילי גם ברבעון הקודם.`, severity: 'high' });
                return;
            }

            // Genuine YoY decline → the accurate deterioration signal.
            if (dy != null && dy <= -0.10) {
                notes.push({ he: `${m.subject} ${m.down} ב-${pp(-dy)}% ${YoY}.`, severity: dy <= -0.25 ? 'high' : 'warn' });
                return; // YoY note covers it — don't also raise the QoQ dip
            }
            // QoQ decline:
            if (dq != null && dq <= -0.10) {
                if (dy != null && dy > -0.03) {
                    // YoY is flat/positive → the QoQ drop is seasonal, not a deterioration.
                    notes.push({
                        he: `${m.subject} ${m.down} ב-${pp(-dq)}% ${QoQ}, אך זו ככל הנראה עונתיות: ${YoY} ${dy >= 0 ? m.up + (dy > MAX_CHG ? ' מ-' + money(yPrev) + ' ל-' + money(cur) + ' (בסיס השוואה נמוך — שינוי באחוזים לא בר השוואה)' : ' ב-' + pp(dy) + '%') : 'כמעט ללא שינוי'} — ההשוואה הרלוונטית היא השנתית.`,
                        severity: 'warn', seasonal: true,
                    });
                } else if (dy == null) {
                    // No prior-year data to verify seasonality — flag the QoQ dip as-is.
                    notes.push({ he: `${m.subject} ${m.down} ב-${pp(-dq)}% ${QoQ}.`, severity: dq <= -0.25 ? 'high' : 'warn' });
                }
                // (dy <= -0.03 but > -0.10 → mild YoY softness; the QoQ dip plus that is minor — skip)
            }
        });

        // Margins (percentage-point deltas) — same seasonality logic.
        [{ k: 'grossMargin', he: 'שיעור הרווח הגולמי' }, { k: 'operatingMargin', he: 'שיעור הרווח התפעולי' },
         { k: 'ebitdaMargin', he: 'שיעור ה-EBITDA' }, { k: 'netMargin', he: 'שיעור הרווח הנקי' }].forEach(({ k, he }) => {
            if (!isNum(a[k])) return;
            const dq = isNum(a['qoq' + cap1(k)]) ? a['qoq' + cap1(k)] : null;   // pp vs previous quarter
            const dy = isNum(a['yoy' + cap1(k)]) ? a['yoy' + cap1(k)] : null;   // pp vs year-ago quarter
            if (isNum(dy) && dy <= -0.03) {
                notes.push({ he: `${he} ירד בכ-${pp(-dy)} נק׳ אחוז ${YoY}.`, severity: dy <= -0.06 ? 'high' : 'warn' });
                return;
            }
            if (isNum(dq) && dq <= -0.03) {
                if (isNum(dy) && dy > -0.01) {
                    notes.push({ he: `${he} ירד בכ-${pp(-dq)} נק׳ אחוז ${QoQ}, אך ${YoY} השיעור יציב/עלה — כלומר ירידה עונתית ולא שחיקה מגמתית.`, severity: 'warn', seasonal: true });
                } else if (!isNum(dy)) {
                    notes.push({ he: `${he} ירד בכ-${pp(-dq)} נק׳ אחוז ${QoQ}.`, severity: dq <= -0.06 ? 'high' : 'warn' });
                }
            }
        });
        return notes;
    }

    // ── Key points — deterministic, plain-Hebrew highlights pulled from the numbers.
    // tone: 'pos' | 'neg' | 'neutral' (the view colors them). No API cost.
    function computeKeyPoints(rows, ctx) {
        const a = rows[0];
        if (!a) return [];
        const pts = [];
        const cur = ctx.currency === 'ILS' ? '₪' : (ctx.currency === 'USD' ? '$' : '');
        const money = (v) => {
            if (!isNum(v)) return '—';
            const abs = Math.abs(v), sign = v < 0 ? '-' : '';
            if (abs >= 1e9) return `${sign}${cur}${(abs / 1e9).toFixed(2)}B`;
            if (abs >= 1e6) return `${sign}${cur}${(abs / 1e6).toFixed(1)}M`;
            return `${sign}${cur}${abs.toFixed(0)}`;
        };
        const p1 = (x) => (x * 100).toFixed(1) + '%';
        const add = (he, tone) => pts.push({ he, tone: tone || 'neutral' });
        // Every comparison names its two quarters: "הכנסות Q3 2026 עלו ב-58.5% לעומת Q3 2025".
        const y = yoyRow(rows, 0);
        const aL = a.label || labelOf(a), yL = y ? (y.label || labelOf(y)) : a.yoyLabel;

        if (!y) {
            add(`${S() ? S().NO_BASE_LABEL : 'אין נתון לרבעון המקביל'} (${yL}) — ההשוואה השנתית של ${aL} אינה זמינה.`, 'neutral');
        }
        if (isNum(a.yoyRevenue))
            add(`הכנסות ${aL} ${a.yoyRevenue >= 0 ? 'עלו' : 'ירדו'} ב-${p1(Math.abs(a.yoyRevenue))} לעומת ${yL}.`, a.yoyRevenue >= 0 ? 'pos' : 'neg');
        else if (a.yoyRevenueNC === 'too_large' && y)
            add(`הכנסות ${aL} עלו מ-${money(y.revenue)} ל-${money(a.revenue)} לעומת ${yL} (בסיס השוואה נמוך — שינוי באחוזים לא בר השוואה).`, 'pos');
        if (isNum(a.yoyNetIncome))
            add(`הרווח הנקי ב-${aL} ${a.yoyNetIncome >= 0 ? 'עלה' : 'ירד'} ב-${p1(Math.abs(a.yoyNetIncome))} לעומת ${yL}.`, a.yoyNetIncome >= 0 ? 'pos' : 'neg');
        else if (a.yoyNetIncomeNC === 'sign_flip' && isNum(a.netIncome))
            add(`הרווח הנקי ב-${aL} עבר ${a.netIncome > 0 ? 'מהפסד לרווח' : 'מרווח להפסד'} לעומת ${yL}: מ-${money(y && y.netIncome)} ל-${money(a.netIncome)} (שינוי באחוזים אינו בר השוואה).`, a.netIncome > 0 ? 'pos' : 'neg');
        else if (a.yoyNetIncomeNC === 'neg_base' && y && isNum(a.netIncome))
            add(`ההפסד הנקי ב-${aL} ${a.netIncome > y.netIncome ? 'הצטמצם' : 'התרחב'} לעומת ${yL}: מ-${money(y.netIncome)} ל-${money(a.netIncome)} (שינוי באחוזים אינו בר השוואה).`, a.netIncome > y.netIncome ? 'pos' : 'neg');
        else if (a.yoyNetIncomeNC === 'too_large' && y)
            add(`הרווח הנקי ב-${aL} עלה מ-${money(y.netIncome)} ל-${money(a.netIncome)} לעומת ${yL} (בסיס השוואה נמוך — שינוי באחוזים לא בר השוואה).`, 'pos');
        if (isNum(a.yoyOperatingMargin) && Math.abs(a.yoyOperatingMargin) >= 0.01)
            add(`שיעור הרווח התפעולי ב-${aL} ${a.yoyOperatingMargin >= 0 ? 'עלה' : 'ירד'} ב-${(Math.abs(a.yoyOperatingMargin) * 100).toFixed(1)} נק׳ אחוז לעומת ${yL}.`, a.yoyOperatingMargin >= 0 ? 'pos' : 'neg');
        if (isNum(a.netMargin))
            add(`שיעור הרווח הנקי עומד על ${p1(a.netMargin)}.`, a.netMargin >= 0.10 ? 'pos' : (a.netMargin < 0 ? 'neg' : 'neutral'));
        if (isNum(a.ebitdaMargin))
            add(`שיעור ה-EBITDA עומד על ${p1(a.ebitdaMargin)} (רווחיות תפעולית-תזרימית).`, a.ebitdaMargin >= 0.20 ? 'pos' : 'neutral');
        if (isNum(a.fcf))
            add(`תזרים מזומנים חופשי (FCF) ${a.fcf >= 0 ? 'חיובי' : 'שלילי'} של ${money(a.fcf)} ברבעון.`, a.fcf >= 0 ? 'pos' : 'neg');
        if (isNum(ctx.valuation.roeTTM))
            add(`תשואה על ההון (ROE, שנים-עשר חודשים) ${p1(ctx.valuation.roeTTM)}.`, ctx.valuation.roeTTM >= 0.15 ? 'pos' : (ctx.valuation.roeTTM < 0 ? 'neg' : 'neutral'));
        if (a.noFinancialDebt)
            add(`אין חוב פיננסי${isNum(a.netDebt) && a.netDebt < 0 ? ` · עודף מזומן (כולל ני"ע סחירים) של ${money(-a.netDebt)}` : ''}.`, 'pos');
        else if (isNum(a.debtToEquity))
            add(`מינוף (חוב פיננסי/הון) ${a.debtToEquity.toFixed(2)}${isNum(a.netDebt) ? ` · חוב נטו ${money(a.netDebt)}` : ''}.`, a.debtToEquity > 2 ? 'neg' : (a.debtToEquity <= 1 ? 'pos' : 'neutral'));
        if (isNum(a.currentRatio))
            add(`יחס שוטף ${a.currentRatio.toFixed(2)} — ${a.currentRatio >= 1.5 ? 'נזילות איתנה' : (a.currentRatio < 1 ? 'נזילות מתוחה' : 'נזילות סבירה')}.`, a.currentRatio >= 1.5 ? 'pos' : (a.currentRatio < 1 ? 'neg' : 'neutral'));
        if (isNum(ctx.valuation.peTrailing))
            add(`מכפיל רווח (P/E, שנים-עשר חודשים) ${ctx.valuation.peTrailing.toFixed(1)}.`, 'neutral');
        if (ctx.beat && ctx.beat.label && ctx.beat.label !== 'אין נתונים')
            add(`מגמה: ${ctx.beat.label}.`, ctx.beat.improved ? 'pos' : 'neutral');
        return pts;
    }

    // ── Risk flags (deterministic). severity: 'high' (red) | 'warn' (amber) ──
    function computeFlags(rows) {
        const f = [];
        // b = the quarter before a, c = the quarter before b — matched by date, not by position.
        const a = rows[0], b = qoqOf(rows, a), c = qoqOf(rows, b);
        if (!a) return f;
        const push = (id, severity, he) => f.push({ id, severity, he });
        const y = yoyOf(rows, a);
        const aL = a.label || labelOf(a), yL = y ? (y.label || labelOf(y)) : a.yoyLabel;

        if (isNum(a.totalEquity) && a.totalEquity < 0)
            push('negEquity', 'high', 'הון עצמי שלילי — החברה ממונפת מעבר לנכסיה (סיכון סולבנטיות).');
        if (isNum(a.netIncome) && a.netIncome < 0)
            push('netLoss', 'high', 'הרבעון נסגר בהפסד נקי.');
        if (isNum(a.netIncome) && a.netIncome > 0 && isNum(a.operatingCashFlow) && a.operatingCashFlow < 0)
            push('earningsQuality', 'high', 'רווח חשבונאי חיובי אך תזרים תפעולי שלילי — איכות רווחים נמוכה (דגל אדום).');
        // Margin compression — two consecutive declines in gross or operating margin.
        if (b && c) {
            const decl = (x, y, z) => isNum(x) && isNum(y) && isNum(z) && x < y && y < z;
            if (decl(a.grossMargin, b.grossMargin, c.grossMargin))
                push('grossCompression', 'warn', 'הרווחיות הגולמית מתכווצת שני רבעונים ברציפות — לחץ על כוח התמחור.');
            else if (decl(a.operatingMargin, b.operatingMargin, c.operatingMargin))
                push('opCompression', 'warn', 'הרווחיות התפעולית מתכווצת שני רבעונים ברציפות.');
        }
        if (isNum(a.yoyRevenue) && a.yoyRevenue < 0)
            push('revDecline', 'high', `הכנסות ${aL} ירדו ב-${(Math.abs(a.yoyRevenue) * 100).toFixed(1)}% לעומת ${yL} (הרבעון המקביל אשתקד).`);
        else if (isNum(a.yoyRevenue) && isNum(b?.yoyRevenue) && a.yoyRevenue < b.yoyRevenue && a.yoyRevenue < 0.05)
            push('growthDecel', 'warn', `קצב צמיחת ההכנסות מאט — ${(a.yoyRevenue * 100).toFixed(1)}% ב-${aL} לעומת ${(b.yoyRevenue * 100).toFixed(1)}% ב-${b.label || labelOf(b)} (כל רבעון מול המקביל לו אשתקד).`);
        if (isNum(a.yoyEps) && a.yoyEps < 0)
            push('epsDecline', 'warn', `רווח למניה (EPS) ב-${aL} נמוך ב-${(Math.abs(a.yoyEps) * 100).toFixed(1)}% מ-${yL}.`);
        if (isNum(a.debtToEquity) && a.debtToEquity > 2)
            push('highLeverage', 'high', `מינוף גבוה — יחס חוב/הון של ${a.debtToEquity.toFixed(2)} (מעל 2).`);
        else if (isNum(a.debtToEquity) && isNum(b?.debtToEquity) && a.debtToEquity > 1 && a.debtToEquity > b.debtToEquity * 1.3)
            push('risingLeverage', 'warn', `המינוף עולה במהירות: ${a.debtToEquity.toFixed(2)} ב-${aL} לעומת ${b.debtToEquity.toFixed(2)} ב-${b.label || labelOf(b)}.`);
        if (isNum(a.currentRatio) && a.currentRatio < 1)
            push('liquidity', 'high', `יחס שוטף מתחת ל-1 (${a.currentRatio.toFixed(2)}) — הון חוזר שלילי, סיכון נזילות.`);
        if (isNum(a.fcf) && a.fcf < 0)
            push('fcfNeg', 'warn', 'תזרים מזומנים חופשי (FCF) שלילי ברבעון האחרון.');
        if (isNum(a.operatingMargin) && a.operatingMargin > 0 && isNum(a.netMargin) && a.netMargin < a.operatingMargin * 0.4)
            push('netVsOp', 'warn', 'הרווח הנקי נמוך משמעותית מהתפעולי — נטל ריבית/מס או הוצאות חד-פעמיות.');
        return f;
    }

    // ── "ביאורים" — accounting notes derived from the REAL statements ──
    // Surfaces concrete items behind the headline numbers — capital spending on plant/equipment
    // (machinery bought), proceeds from asset disposals (machinery sold), non-cash D&A, one-time
    // gaps between operating and net income, unusual effective tax, debt raised/repaid, buybacks/
    // dilution and R&D load — i.e. the things that actually move the net income / cash. Every note
    // is computed from the fetched financials (no fabrication). Returns [{ he, tone, tag }].
    function computeAccountingNotes(rows, ctx) {
        const a = rows[0];
        if (!a) return [];
        const cur = ctx && ctx.currency === 'ILS' ? '₪' : (ctx && ctx.currency === 'USD' ? '$' : '');
        const money = (v) => {
            if (!isNum(v)) return '—';
            const abs = Math.abs(v), sign = v < 0 ? '-' : '';
            if (abs >= 1e9) return `${sign}${cur}${(abs / 1e9).toFixed(2)}B`;
            if (abs >= 1e6) return `${sign}${cur}${(abs / 1e6).toFixed(1)}M`;
            if (abs >= 1e3) return `${sign}${cur}${(abs / 1e3).toFixed(0)}K`;
            return `${sign}${cur}${abs.toFixed(0)}`;
        };
        const notes = [];
        const add = (he, tone, tag) => notes.push({ he, tone: tone || 'neutral', tag });
        const b = qoqRow(rows, 0), y = yoyRow(rows, 0);  // prior quarter, year-ago quarter (date-matched)
        const aL = a.label || labelOf(a);
        const bL = b ? (b.label || labelOf(b)) : '', yL = y ? (y.label || labelOf(y)) : '';
        const recent = rows.slice(1, 5).filter(r => isNum(r.capex));
        const avgCapex = recent.length ? recent.reduce((s, r) => s + Math.abs(r.capex), 0) / recent.length : null;

        // 1) CapEx — investment in property/plant/equipment (machinery). Yahoo/FMP report capex as a
        //    cash OUTFLOW (negative); its magnitude is the spend. A jump vs the trailing average is a
        //    meaningful "bought new machinery/equipment" signal that depresses near-term FCF.
        if (isNum(a.capex) && a.capex < 0) {
            const spend = Math.abs(a.capex);
            if (avgCapex && spend > avgCapex * 1.4 && spend > 0)
                add(`השקעה מוגברת ברכוש קבוע (מכונות/ציוד/מתקנים): ${money(spend)} ברבעון — כ-${((spend / avgCapex - 1) * 100).toFixed(0)}% מעל הממוצע. מקטין תזרים חופשי בטווח הקצר, אך מרחיב כושר ייצור.`, 'neutral', 'capex_up');
            else
                add(`השקעה ברכוש קבוע (CapEx): ${money(spend)} ברבעון.`, 'neutral', 'capex');
        }
        // 2) Asset disposals — capex turning POSITIVE means net proceeds from selling fixed assets
        //    (machinery sold). Often a one-time boost to cash / non-operating income.
        if (isNum(a.capex) && a.capex > 0)
            add(`תקבולים ממימוש רכוש קבוע (מכירת מכונות/נכסים): ${money(a.capex)} — ייתכן רווח/הכנסה חד-פעמית שאינה מהפעילות השוטפת.`, 'neutral', 'asset_sale');

        // 3) Depreciation & amortization — non-cash charge that reduces reported net income.
        if (isNum(a.dna) && a.dna > 0 && isNum(a.revenue) && a.revenue > 0)
            add(`פחת והפחתות: ${money(a.dna)} ברבעון (${(a.dna / a.revenue * 100).toFixed(1)}% מההכנסות) — הוצאה לא-תזרימית שמקטינה את הרווח הנקי המדווח.`, 'neutral', 'dna');

        // 4) One-time gap between operating and net income (beyond normal interest/tax) — a likely
        //    non-recurring item (impairment, legal settlement, asset write-down, or a one-off gain).
        if (isNum(a.operatingIncome) && isNum(a.netIncome) && a.operatingIncome !== 0) {
            const ratio = a.netIncome / a.operatingIncome;
            if (a.operatingIncome > 0 && a.netIncome > a.operatingIncome * 1.15)
                add(`הרווח הנקי (${money(a.netIncome)}) גבוה מהרווח התפעולי (${money(a.operatingIncome)}) — סימן לרווח חד-פעמי/הכנסה מימונית או הטבת מס מחוץ לפעילות השוטפת.`, 'pos', 'oneoff_gain');
            else if (a.operatingIncome > 0 && ratio < 0.4 && ratio > -5)
                add(`הרווח הנקי (${money(a.netIncome)}) נמוך משמעותית מהתפעולי (${money(a.operatingIncome)}) — נטל ריבית/מס כבד או הוצאה חד-פעמית (מחיקה/הפרשה).`, 'neg', 'oneoff_loss');
        }
        // 5) Effective tax rate — an unusual rate (very low, or a tax benefit) swings net income.
        if (isNum(a.pretaxIncome) && isNum(a.netIncome) && a.pretaxIncome > 0) {
            const taxRate = 1 - a.netIncome / a.pretaxIncome;
            if (taxRate < 0)
                add(`הטבת מס ברבעון (שיעור מס אפקטיבי שלילי) — הגדילה את הרווח הנקי באופן חד-פעמי.`, 'pos', 'tax_benefit');
            else if (taxRate > 0.4)
                add(`שיעור מס אפקטיבי גבוה (${(taxRate * 100).toFixed(0)}%) — מכביד על הרווח הנקי.`, 'neg', 'tax_high');
        }
        // 6) Debt raised / repaid — moves interest expense → net income. Financial debt only, so a
        //    new office lease isn't reported as "debt raised".
        const dA = b ? debtOf(a) : null, dB = b ? debtOf(b) : null;
        if (isNum(dA) && isNum(dB) && dB > 0) {
            const dDebt = dA - dB;
            if (dDebt > dB * 0.15)
                add(`גיוס חוב נטו של ${money(dDebt)} ב-${aL} לעומת ${bL} (הרבעון הקודם) — צפוי להגדיל את הוצאות הריבית.`, 'neg', 'debt_up');
            else if (dDebt < -dB * 0.15)
                add(`פירעון חוב נטו של ${money(-dDebt)} ב-${aL} לעומת ${bL} (הרבעון הקודם) — מפחית את נטל הריבית.`, 'pos', 'debt_down');
        }
        // 7) Buyback / dilution — share-count change moves EPS even at flat net income.
        if (isNum(a.sharesOut) && isNum(y?.sharesOut) && y.sharesOut > 0) {
            const dSh = a.sharesOut / y.sharesOut - 1;
            if (dSh < -0.02)
                add(`רכישה עצמית של מניות — מצבת המניות ירדה ב-${(Math.abs(dSh) * 100).toFixed(1)}% ב-${aL} לעומת ${yL}, מה שמגדיל את הרווח למניה (EPS).`, 'pos', 'buyback');
            else if (dSh > 0.03)
                add(`דילול — מצבת המניות עלתה ב-${(dSh * 100).toFixed(1)}% ב-${aL} לעומת ${yL} (הנפקה/תגמול הוני), מה שמדלל את הרווח למניה.`, 'neg', 'dilution');
        }
        // 8) R&D load — a discretionary expense that weighs on operating profit but funds growth.
        if (isNum(a.rd) && a.rd > 0 && isNum(a.revenue) && a.revenue > 0) {
            const rdPct = a.rd / a.revenue;
            if (rdPct > 0.08)
                add(`הוצאות מחקר ופיתוח: ${money(a.rd)} (${(rdPct * 100).toFixed(1)}% מההכנסות) — מכבידות על הרווח התפעולי אך מממנות צמיחה עתידית.`, 'neutral', 'rd');
        }
        // 9) Earnings quality — operating cash flow well below net income hints at non-cash earnings.
        if (isNum(a.ocfToNI) && isNum(a.netIncome) && a.netIncome > 0) {
            if (a.ocfToNI < 0.6)
                add(`התזרים התפעולי נמוך מהרווח הנקי (יחס ${a.ocfToNI.toFixed(2)}) — חלק מהרווח אינו מגובה במזומן (רווח "על הנייר").`, 'neg', 'earnings_quality');
        }
        return notes;
    }

    // ── Green "השתפרה" verdict — improvement vs. prior period ──
    // rows (optional) names the compared quarters in the label: "שיפור מול Q3 2025 (הרבעון המקביל אשתקד)".
    function computeBeat(latest, rows) {
        if (!latest) return { improved: false, yoy: false, qoq: false, label: 'אין נתונים' };
        const up = (x) => isNum(x) && x > 0;
        const yoy = up(latest.yoyRevenue) && up(latest.yoyNetIncome) && (latest.yoyEps == null || up(latest.yoyEps));
        const qoq = up(latest.qoqRevenue) && up(latest.qoqNetIncome);
        const improved = yoy || qoq;
        const y = rows ? yoyOf(rows, latest) : null, p = rows ? qoqOf(rows, latest) : null;
        const yL = y ? (y.label || labelOf(y)) : (latest.yoyLabel || ''), pL = p ? (p.label || labelOf(p)) : (latest.qoqLabel || '');
        let label = 'ללא שיפור מובהק';
        if (yoy && qoq) label = yL && pL ? `שיפור מול ${yL} (אשתקד) וגם מול ${pL} (הרבעון הקודם)` : 'שיפור מול אשתקד וגם מול הרבעון הקודם';
        else if (yoy) label = yL ? `שיפור מול ${yL} (הרבעון המקביל אשתקד)` : 'שיפור מול הרבעון המקביל אשתקד';
        else if (qoq) label = pL ? `שיפור מול ${pL} (הרבעון הקודם)` : 'שיפור מול הרבעון הקודם';
        return { improved, yoy, qoq, label };
    }

    // ── Weighted 0–100 score across 5 pillars. Missing pillars renormalize the weight. ──
    function computeScore(rows, ctx) {
        const a = rows[0];
        if (!a) return { value: null, verdict: 'אין נתונים', pillars: {} };
        const pillars = {};

        // Profitability (25) — margin levels.
        pillars.profitability = scorePillar([
            band(a.netMargin, 0, 0.20),
            band(a.operatingMargin, 0, 0.25),
            band(a.grossMargin, 0.10, 0.60),
        ]);
        // Growth (20) — revenue + EPS YoY, with acceleration bonus.
        pillars.growth = scorePillar([
            band(a.yoyRevenue, -0.05, 0.25),
            band(a.yoyEps, -0.10, 0.30),
        ]);
        // Financial health (25) — leverage + liquidity + solvency.
        pillars.health = scorePillar([
            (isNum(a.debtToEquity) ? clamp01(1 - a.debtToEquity / 2.5) : null),
            band(a.currentRatio, 1, 2.5),
            (isNum(a.totalEquity) ? (a.totalEquity > 0 ? 1 : 0) : null),
        ]);
        // Cash-flow quality (15) — OCF backing earnings + positive FCF.
        pillars.cash = scorePillar([
            band(a.ocfToNI, 0.6, 1.3),
            (isNum(a.fcf) ? (a.fcf > 0 ? 1 : 0.2) : null),
        ]);
        // Momentum / improvement (15).
        pillars.momentum = scorePillar([
            ctx.beat.yoy ? 1 : (ctx.beat.qoq ? 0.6 : 0.2),
            band(a.yoyGrossMargin, -0.03, 0.03),
        ]);

        const weights = { profitability: 25, growth: 20, health: 25, cash: 15, momentum: 15 };
        let acc = 0, wsum = 0;
        for (const k of Object.keys(weights)) {
            if (pillars[k] != null) { acc += pillars[k] * weights[k]; wsum += weights[k]; }
        }
        let value = wsum > 0 ? Math.round(acc / wsum * 100) : null;
        // Hard penalty for severe red flags so a single strong pillar can't mask insolvency risk.
        const highFlags = (ctx.flags || []).filter(x => x.severity === 'high').length;
        if (value != null && highFlags) value = Math.max(0, value - highFlags * 8);

        return { value, verdict: verdictFor(value), pillars };
    }

    // Linear band: <lo → 0, >hi → 1, linear between. Null-safe.
    function band(v, lo, hi) {
        if (!isNum(v) || hi === lo) return null;
        return clamp01((v - lo) / (hi - lo));
    }
    // Average the non-null sub-scores of a pillar; null if none available.
    function scorePillar(parts) {
        const vals = parts.filter(p => p != null);
        if (!vals.length) return null;
        return vals.reduce((s, x) => s + x, 0) / vals.length;
    }
    function verdictFor(v) {
        if (v == null) return 'אין נתונים';
        if (v >= 80) return 'מצוין';
        if (v >= 65) return 'טוב';
        if (v >= 50) return 'בינוני';
        if (v >= 35) return 'חלש';
        return 'מסוכן';
    }

    // ── Compact context for the AI SWOT/strategy prompt (small, numbers only) ──
    function aiContext(model) {
        const a = model.latest || {};
        const fmtP = (x) => isNum(x) ? (x * 100).toFixed(1) + '%' : 'n/a';
        const cur = model.currency === 'ILS' ? '₪' : '$';
        const fmtMoney = (x) => {
            if (!isNum(x)) return null;
            const v = Math.abs(x);
            if (v >= 1e9) return `${cur}${(x / 1e9).toFixed(2)}B`;
            if (v >= 1e6) return `${cur}${(x / 1e6).toFixed(1)}M`;
            return `${cur}${Math.round(x).toLocaleString('en-US')}`;
        };
        // TTM R&D (sum of last 4 quarters) + share of revenue — context for "what they develop".
        const rows = model.rows || [];
        const ttm = rows.slice(0, 4);
        const ttmRd = ttm.reduce((s, r) => s + (isNum(r.rd) ? r.rd : 0), 0);
        const ttmRev = ttm.reduce((s, r) => s + (isNum(r.revenue) ? r.revenue : 0), 0);
        const rdStr = ttmRd > 0 ? `${fmtMoney(ttmRd)}${ttmRev > 0 ? ` (${(ttmRd / ttmRev * 100).toFixed(1)}% מההכנסות)` : ''}` : null;
        // Compact recent-insider summary (real data when available) for the AI to cite.
        const ins = Array.isArray(model.insiders) ? model.insiders : null;
        const insStr = ins && ins.length
            ? ins.slice(0, 6).map(x => `${x.date} ${x.type === 'buy' ? 'קנייה' : 'מכירה'} ${x.name || ''}${x.role ? ' (' + x.role + ')' : ''}${x.value != null ? ' ~' + fmtMoney(x.value) : (x.shares != null ? ' ' + x.shares.toLocaleString('en-US') + ' מניות' : '')}`).join('; ')
            : null;
        // GRANULAR per-quarter trend (last 8 q) — the raw numbers the AI must use to derive
        // PRECISE, data-grounded conclusions (e.g. exactly why FCF/margins moved) instead of
        // generic guesses. Each line is one quarter, newest first, NAMED by its calendar quarter
        // (fiscal label alongside) and with every YoY naming the year-ago quarter it compares to.
        const fmtPp = (x) => isNum(x) ? (x * 100).toFixed(1) + '%' : '—';
        const fmtChg = (r, name) => isNum(r[name]) ? (r[name] > 0 ? '+' : '') + (r[name] * 100).toFixed(1) + '%' : (r[name + 'NC'] ? 'לא בר השוואה' : '—');
        const fmtPpChg = (x) => isNum(x) ? (x > 0 ? '+' : '') + (x * 100).toFixed(1) + ' נק׳' : '—';
        const qLine = (r) => {
            const y = yoyOf(rows, r);
            const vs = y ? `מול ${y.label || labelOf(y)}` : `אין נתון ל-${r.yoyLabel || 'רבעון המקביל'}`;
            return `${r.label || labelOf(r)}${r.fiscalLabel ? ` (פיסקלי ${r.fiscalLabel})` : ''}, הסתיים ${r.date}: ` +
                `הכנסה ${fmtMoney(r.revenue) || '—'} (YoY ${vs}: ${fmtChg(r, 'yoyRevenue')}), ` +
                `רווח-תפעולי ${fmtMoney(r.operatingIncome) || '—'} (YoY ${fmtChg(r, 'yoyOperatingIncome')}), ` +
                `רווח-נקי ${fmtMoney(r.netIncome) || '—'} (YoY ${fmtChg(r, 'yoyNetIncome')}), EPS ${isNum(r.eps) ? r.eps.toFixed(2) : '—'} (YoY ${fmtChg(r, 'yoyEps')}), ` +
                `שולי-גולמי ${fmtPp(r.grossMargin)} (${fmtPpChg(r.yoyGrossMargin)} YoY), שולי-תפעולי ${fmtPp(r.operatingMargin)} (${fmtPpChg(r.yoyOperatingMargin)} YoY), שולי-נקי ${fmtPp(r.netMargin)} (${fmtPpChg(r.yoyNetMargin)} YoY), ` +
                `תזרים-תפעולי ${fmtMoney(r.operatingCashFlow) || '—'} (YoY ${fmtChg(r, 'yoyOperatingCashFlow')}), CapEx ${fmtMoney(r.capex) || '—'}, FCF ${fmtMoney(r.fcf) || '—'} (YoY ${fmtChg(r, 'yoyFcf')}), ` +
                `מו"פ ${fmtMoney(r.rd) || '—'}, חוב-פיננסי ${fmtMoney(debtOf(r)) || '—'}, מזומן+ני"ע ${fmtMoney(liquidOf(r)) || '—'}`;
        };
        const quartersTable = rows.slice(0, 8).map(qLine).join('\n');
        const y0 = yoyOf(rows, a), p0 = qoqOf(rows, a);
        const aL = a.label || labelOf(a), yL = y0 ? (y0.label || labelOf(y0)) : (a.yoyLabel || ''), pL = p0 ? (p0.label || labelOf(p0)) : (a.qoqLabel || '');
        const named = (name) => `${fmtChg(a, name)} (${aL} מול ${yL})`;
        return {
            company: model.companyName,
            symbol: model.symbol,
            sector: model.sector,
            score: model.score?.value,
            verdict: model.score?.verdict,
            grossMargin: fmtP(a.grossMargin),
            operatingMargin: fmtP(a.operatingMargin),
            ebitdaMargin: fmtP(a.ebitdaMargin),
            netMargin: fmtP(a.netMargin),
            roeTTM: fmtP(model.valuation?.roeTTM),
            latestQuarter: `${aL}${a.fiscalLabel ? ` (פיסקלי ${a.fiscalLabel})` : ''}, הסתיים ${a.date || ''}`,
            // Which quarters every comparison pits against each other — the AI must name them.
            comparisonBasis: `השוואה שנתית (YoY) = הרבעון מול אותו רבעון שנה קודם: ${aL} מול ${yL}${y0 ? '' : ' (אין נתון לרבעון המקביל)'}; השוואה רבעונית (QoQ) = ${aL} מול ${pL}.`,
            revenueYoY: named('yoyRevenue'),
            netIncomeYoY: named('yoyNetIncome'),
            epsYoY: named('yoyEps'),
            revenueQoQ: `${fmtChg(a, 'qoqRevenue')} (${aL} מול ${pL})`,
            debtToEquity: isNum(a.debtToEquity) ? a.debtToEquity.toFixed(2) : 'n/a',
            currentRatio: isNum(a.currentRatio) ? a.currentRatio.toFixed(2) : 'n/a',
            peTrailing: isNum(model.valuation?.peTrailing) ? model.valuation.peTrailing.toFixed(1) : 'n/a',
            improved: model.beat?.label,
            flags: (model.flags || []).map(x => x.he),
            declines: (model.attentionNotes || []).map(n => n.he), // facts the AI should explain
            sector: model.sector,
            industry: model.industry || null,
            rdExpenseTTM: rdStr,                 // real R&D spend → "what they develop" context
            recentInsiderTrades: insStr,         // real recent insider transactions (US)
            quartersTable,                       // granular per-quarter numbers for precise grounding
        };
    }

    const API = {
        buildReport, quarterMetrics, computeFlags, computeBeat, computeScore, computeKeyPoints, computeAttentionNotes, computeAccountingNotes, aiContext,
        compareQuarter, yoySeries, changeBetween, findYearAgo, findPrevQuarter,
        PCT_METRICS, PP_METRICS, CHANGE_TYPE, MAX_QUARTERS,
    };
    if (typeof module !== 'undefined' && module.exports) module.exports = API;
    if (typeof root !== 'undefined') {
        root.ReportsEngine = API;
        root.buildReportModel = buildReport;
    }
})(typeof window !== 'undefined' ? window : globalThis);
