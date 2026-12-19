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
    function buildReport(report) {
        const quarters = (report && Array.isArray(report.quarters)) ? report.quarters.slice(0, 8).map(fillDerived) : [];
        const San = S();
        const sanity = [];   // non-comparable % changes on the LATEST quarter (the agent logs these)
        const rows = quarters.map((q, i) => {
            const m = quarterMetrics(q);
            // Same quarter last year / previous quarter, matched BY DATE (365±20 / 91±25 days) —
            // a missing quarter no longer shifts every comparison by one row.
            const yi = San ? San.findYoyIndex(quarters, q.date) : (i + 4 < quarters.length ? i + 4 : -1);
            const qi = San ? San.findQoqIndex(quarters, q.date) : (i + 1 < quarters.length ? i + 1 : -1);
            const yoy = yi >= 0 ? quarters[yi] : null;
            const qoq = qi >= 0 ? quarters[qi] : null;
            const ym = yoy ? quarterMetrics(yoy) : null;
            const out = { ...q, ...m, _yoyIdx: yi, _qoqIdx: qi };
            // % changes through the guard: |Δ| > 300% or a sign flip → null + a `<key>NC` reason
            // the view renders as "לא בר השוואה" (with a tooltip) instead of a misleading number.
            const change = (key, curr, base) => {
                if (!base) { out[key] = null; return; }
                if (!San) { out[key] = pct(curr, base); return; }
                const c = San.pctChange(curr, base);
                out[key] = c.value;
                if (!c.comparable && c.reason !== 'missing') {
                    out[key + 'NC'] = c.reason;
                    if (c.raw != null) out[key + 'NCRaw'] = c.raw;
                    if (i === 0) sanity.push({ field: key, reason: c.reason, raw: c.raw, curr, base, date: q.date });
                }
            };
            change('yoyRevenue', q.revenue, yoy && yoy.revenue);
            change('yoyNetIncome', q.netIncome, yoy && yoy.netIncome);
            change('yoyEps', q.eps, yoy && yoy.eps);
            out.yoyGrossMargin = ym ? (isNum(m.grossMargin) && isNum(ym.grossMargin) ? m.grossMargin - ym.grossMargin : null) : null;
            change('qoqRevenue', q.revenue, qoq && qoq.revenue);
            change('qoqNetIncome', q.netIncome, qoq && qoq.netIncome);
            change('qoqEps', q.eps, qoq && qoq.eps);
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
        const beat = computeBeat(latest);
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
            sanity,
        };
    }
    // Year-ago / previous-quarter row of rows[i] (date-matched when the sanity module is loaded).
    const yoyRow = (rows, i) => { const r = rows[i]; return (r && typeof r._yoyIdx === 'number') ? (r._yoyIdx >= 0 ? rows[r._yoyIdx] : null) : rows[i + 4]; };
    const qoqRow = (rows, i) => { const r = rows[i]; return (r && typeof r._qoqIdx === 'number') ? (r._qoqIdx >= 0 ? rows[r._qoqIdx] : null) : rows[i + 1]; };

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
        const QoQ = 'לעומת הרבעון הקודם', YoY = 'לעומת הרבעון המקביל אשתקד';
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
            const dq = (isNum(qPrev) && qPrev > 0) ? (cur - qPrev) / qPrev : null;
            const dy = (isNum(yPrev) && yPrev > 0) ? (cur - yPrev) / yPrev : null;

            // A real negative turn is always serious (regardless of seasonality).
            if (cur < 0) { notes.push({ he: `${m.subject} ${m.neg} ${QoQ}.`, severity: 'high' }); return; }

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
            const dq = (qoq && isNum(qoq[k])) ? a[k] - qoq[k] : null;
            const dy = (yoy && isNum(yoy[k])) ? a[k] - yoy[k] : null;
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

        if (isNum(a.yoyRevenue))
            add(`ההכנסות ${a.yoyRevenue >= 0 ? 'צמחו' : 'ירדו'} ב-${p1(Math.abs(a.yoyRevenue))} מול הרבעון המקביל אשתקד.`, a.yoyRevenue >= 0 ? 'pos' : 'neg');
        if (isNum(a.yoyNetIncome))
            add(`הרווח הנקי ${a.yoyNetIncome >= 0 ? 'עלה' : 'ירד'} ב-${p1(Math.abs(a.yoyNetIncome))} מול אשתקד.`, a.yoyNetIncome >= 0 ? 'pos' : 'neg');
        else if (a.yoyNetIncomeNC === 'sign_flip' && isNum(a.netIncome))
            add(`הרווח הנקי עבר ${a.netIncome > 0 ? 'מהפסד לרווח' : 'מרווח להפסד'} מול הרבעון המקביל אשתקד (שינוי באחוזים אינו בר השוואה).`, a.netIncome > 0 ? 'pos' : 'neg');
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
            add(`מכפיל רווח (P/E, 12ח') ${ctx.valuation.peTrailing.toFixed(1)}.`, 'neutral');
        if (ctx.beat && ctx.beat.label && ctx.beat.label !== 'אין נתונים')
            add(`מגמה: ${ctx.beat.label}.`, ctx.beat.improved ? 'pos' : 'neutral');
        return pts;
    }

    // ── Risk flags (deterministic). severity: 'high' (red) | 'warn' (amber) ──
    function computeFlags(rows) {
        const f = [];
        const a = rows[0], b = rows[1], c = rows[2];
        if (!a) return f;
        const push = (id, severity, he) => f.push({ id, severity, he });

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
            push('revDecline', 'high', `הכנסות בירידה של ${(a.yoyRevenue * 100).toFixed(1)}% מול הרבעון המקביל אשתקד.`);
        else if (isNum(a.yoyRevenue) && isNum(b?.yoyRevenue) && a.yoyRevenue < b.yoyRevenue && a.yoyRevenue < 0.05)
            push('growthDecel', 'warn', 'קצב צמיחת ההכנסות מאט — מומנטום עסקי נחלש.');
        if (isNum(a.yoyEps) && a.yoyEps < 0)
            push('epsDecline', 'warn', 'רווח למניה (EPS) נמוך מהרבעון המקביל אשתקד.');
        if (isNum(a.debtToEquity) && a.debtToEquity > 2)
            push('highLeverage', 'high', `מינוף גבוה — יחס חוב/הון של ${a.debtToEquity.toFixed(2)} (מעל 2).`);
        else if (isNum(a.debtToEquity) && isNum(b?.debtToEquity) && a.debtToEquity > 1 && a.debtToEquity > b.debtToEquity * 1.3)
            push('risingLeverage', 'warn', 'המינוף עולה במהירות מול הרבעון הקודם.');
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
        const b = rows[1], y = yoyRow(rows, 0);         // prior quarter, year-ago quarter (date-matched)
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
                add(`גיוס חוב נטו של ${money(dDebt)} מול הרבעון הקודם — צפוי להגדיל את הוצאות הריבית.`, 'neg', 'debt_up');
            else if (dDebt < -dB * 0.15)
                add(`פירעון חוב נטו של ${money(-dDebt)} מול הרבעון הקודם — מפחית את נטל הריבית.`, 'pos', 'debt_down');
        }
        // 7) Buyback / dilution — share-count change moves EPS even at flat net income.
        if (isNum(a.sharesOut) && isNum(y?.sharesOut) && y.sharesOut > 0) {
            const dSh = a.sharesOut / y.sharesOut - 1;
            if (dSh < -0.02)
                add(`רכישה עצמית של מניות — מצבת המניות ירדה ב-${(Math.abs(dSh) * 100).toFixed(1)}% מול אשתקד, מה שמגדיל את הרווח למניה (EPS).`, 'pos', 'buyback');
            else if (dSh > 0.03)
                add(`דילול — מצבת המניות עלתה ב-${(dSh * 100).toFixed(1)}% מול אשתקד (הנפקה/תגמול הוני), מה שמדלל את הרווח למניה.`, 'neg', 'dilution');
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
    function computeBeat(latest) {
        if (!latest) return { improved: false, yoy: false, qoq: false, label: 'אין נתונים' };
        const up = (x) => isNum(x) && x > 0;
        const yoy = up(latest.yoyRevenue) && up(latest.yoyNetIncome) && (latest.yoyEps == null || up(latest.yoyEps));
        const qoq = up(latest.qoqRevenue) && up(latest.qoqNetIncome);
        const improved = yoy || qoq;
        let label = 'ללא שיפור מובהק';
        if (yoy && qoq) label = 'שיפור מול אשתקד וגם מול הרבעון הקודם';
        else if (yoy) label = 'שיפור מול הרבעון המקביל אשתקד';
        else if (qoq) label = 'שיפור מול הרבעון הקודם';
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
        // GRANULAR per-quarter trend (last 6 q) — the raw numbers the AI must use to derive
        // PRECISE, data-grounded conclusions (e.g. exactly why FCF/margins moved) instead of
        // generic guesses. Each line is one quarter, newest first.
        const fmtPp = (x) => isNum(x) ? (x * 100).toFixed(1) + '%' : '—';
        const qLine = (r) => `${r.date}: הכנסה ${fmtMoney(r.revenue) || '—'} (YoY ${fmtPp(r.yoyRevenue)}), שולי-גולמי ${fmtPp(r.grossMargin)}, שולי-תפעולי ${fmtPp(r.operatingMargin)}, שולי-נקי ${fmtPp(r.netMargin)}, רווח-נקי ${fmtMoney(r.netIncome) || '—'} (YoY ${fmtPp(r.yoyNetIncome)}), תזרים-תפעולי ${fmtMoney(r.operatingCashFlow) || '—'}, CapEx ${fmtMoney(r.capex) || '—'}, FCF ${fmtMoney(r.fcf) || '—'}, מו"פ ${fmtMoney(r.rd) || '—'}, חוב-פיננסי ${fmtMoney(debtOf(r)) || '—'}, מזומן+ני"ע ${fmtMoney(liquidOf(r)) || '—'}`;
        const quartersTable = rows.slice(0, 6).map(qLine).join('\n');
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
            revenueYoY: fmtP(a.yoyRevenue),
            epsYoY: fmtP(a.yoyEps),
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

    const API = { buildReport, quarterMetrics, computeFlags, computeBeat, computeScore, computeKeyPoints, computeAttentionNotes, computeAccountingNotes, aiContext };
    if (typeof module !== 'undefined' && module.exports) module.exports = API;
    if (typeof root !== 'undefined') {
        root.ReportsEngine = API;
        root.buildReportModel = buildReport;
    }
})(typeof window !== 'undefined' ? window : globalThis);
