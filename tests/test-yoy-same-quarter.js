// Same-quarter-last-year comparisons (feat/reports-yoy-same-quarter):
//   • SEC XBRL quarters: 80–100-day facts, YTD differences, Q4 = FY − (Q1+Q2+Q3) marked derived,
//     the split guard on a derived Q4 EPS, fiscal labels from the filing that first reported a period
//   • cross-source merge by period end ±20 days (not 'YYYY-MM'), primary wins, up to 12 quarters,
//     per-field provenance, and the "different definitions" guard
//   • engine: findYearAgo / findPrevQuarter, compareQuarter, yoySeries, quarter names in the text
'use strict';
const { test, suite, assert, near, finishIfMain } = require('./_harness');
const S = require('../lib/report-sanity.js');
const Engine = require('../js/reports-engine.js');
const D = require('../lib/reports-data.js');

// ── fixtures ──
// A fact as _secFacts returns it (latest value, first filing's fiscal year/period).
const fact = (start, end, val, fy, fp, filed) => ({ start, end, val, filed: filed || end, firstFiled: filed || end, firstFy: fy, firstFp: fp });
// NVDA fiscal 2026: 52-week year 2025-01-27 → 2026-01-25.
const NV = { s: '2025-01-27', q1: '2025-04-27', q2: '2025-07-27', q3: '2025-10-26', fy: '2026-01-25' };
const NV_FILED = { q1: '2025-05-28', q2: '2025-08-27', q3: '2025-11-19', fy: '2026-02-25' };

suite('SEC quarters (_secQuarterly)');

test('income statement: direct 3-month facts + Q4 = FY − (Q1+Q2+Q3), marked sec:fy-q123', () => {
    const facts = [
        fact(NV.s, NV.q1, 44062, 2026, 'Q1', NV_FILED.q1),
        fact('2025-04-28', NV.q2, 46743, 2026, 'Q2', NV_FILED.q2),
        fact('2025-07-28', NV.q3, 57006, 2026, 'Q3', NV_FILED.q3),
        fact(NV.s, NV.q2, 90805, 2026, 'Q2', NV_FILED.q2),       // 6-month YTD
        fact(NV.s, NV.q3, 147811, 2026, 'Q3', NV_FILED.q3),      // 9-month YTD
        fact(NV.s, NV.fy, 215938, 2026, 'FY', NV_FILED.fy),      // fiscal year
    ];
    const q = D._secQuarterly(facts, true, true);
    assert.strictEqual(q[NV.q1].src, 'sec');
    assert.strictEqual(q[NV.q3].val, 57006);
    assert.strictEqual(q[NV.fy].src, 'sec:fy-q123');
    assert.strictEqual(q[NV.fy].val, 215938 - (44062 + 46743 + 57006));
    assert.strictEqual(q[NV.fy].val, 68127);
    assert.deepStrictEqual(q[NV.fy].parts, { fy: 215938, q123: [44062, 46743, 57006] });
    assert.strictEqual(q[NV.fy].fp, 'Q4');
    assert.strictEqual(q[NV.fy].fy, '2026');
    assert.strictEqual(q[NV.q3].fp, 'Q3');
});

test('cash flow (filed YTD only): Q2 = 6M − Q1, Q3 = 9M − 6M, Q4 = FY − (Q1+Q2+Q3)', () => {
    const facts = [
        fact(NV.s, NV.q1, 27414, 2026, 'Q1', NV_FILED.q1),
        fact(NV.s, NV.q2, 42779, 2026, 'Q2', NV_FILED.q2),
        fact(NV.s, NV.q3, 66530, 2026, 'Q3', NV_FILED.q3),
        fact(NV.s, NV.fy, 102718, 2026, 'FY', NV_FILED.fy),
    ];
    const q = D._secQuarterly(facts, true, true);
    assert.strictEqual(q[NV.q2].val, 15365); assert.strictEqual(q[NV.q2].src, 'sec:ytd');
    assert.strictEqual(q[NV.q3].val, 23751); assert.strictEqual(q[NV.q3].src, 'sec:ytd');
    assert.strictEqual(q[NV.fy].val, 102718 - (27414 + 15365 + 23751));
    assert.strictEqual(q[NV.fy].src, 'sec:fy-q123');
});

test('a quarter must be 80–100 days: a 70-day stub or a 120-day period is not a quarter', () => {
    const q = D._secQuarterly([fact('2025-01-01', '2025-03-12', 5, 2025, 'Q1'), fact('2025-01-01', '2025-05-01', 9, 2025, 'Q1')], false, false);
    assert.deepStrictEqual(Object.keys(q), []);
});

test('Q4 with one of Q1–Q3 missing falls back to FY − 9-month YTD (sec:fy-ytd)', () => {
    const facts = [fact(NV.s, NV.q3, 147811, 2026, 'Q3'), fact(NV.s, NV.fy, 215938, 2026, 'FY')];
    const q = D._secQuarterly(facts, true, true);
    assert.strictEqual(q[NV.fy].val, 68127);
    assert.strictEqual(q[NV.fy].src, 'sec:fy-ytd');
});

test('share counts are never derived for Q4 (deriveQ4 = false)', () => {
    const facts = [fact(NV.s, NV.q1, 1, 2026, 'Q1'), fact('2025-04-28', NV.q2, 1, 2026, 'Q2'), fact('2025-07-28', NV.q3, 1, 2026, 'Q3'), fact(NV.s, NV.fy, 4, 2026, 'FY')];
    assert.strictEqual(D._secQuarterly(facts, false, false)[NV.fy], undefined);
});

test('fiscal label comes from the FIRST filing of a period, not a later comparative', () => {
    const gaap = { Revenues: { units: { USD: [
        { start: '2025-07-28', end: NV.q3, val: 57006, form: '10-Q', fy: 2026, fp: 'Q3', filed: '2025-11-19' },
        { start: '2025-07-28', end: NV.q3, val: 57006, form: '10-Q', fy: 2027, fp: 'Q3', filed: '2026-12-09' },   // comparative a year later
    ] } } };
    const f = D._secFacts(gaap, 'Revenues', 'USD');
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].firstFy, 2026);
    assert.strictEqual(f[0].filed, '2026-12-09', 'value of the latest filing');
    const q = D._secQuarterly(f, true, true);
    assert.strictEqual(q[NV.q3].fy, '2026');
});

test('derived Q4 EPS: kept (rounded) when it matches Q4 net income / implied shares', () => {
    const flow = {
        eps: { [NV.q3]: { val: 1.30, src: 'sec' }, [NV.fy]: { val: 1.7600000001, src: 'sec:fy-q123' } },
        netIncome: { [NV.q3]: { val: 31910 }, [NV.fy]: { val: 42960 } },
    };
    assert.strictEqual(D._secCheckQ4Eps(flow, NV.fy), true);
    assert.strictEqual(flow.eps[NV.fy].val, 1.76);
});

test('derived Q4 EPS on mixed split bases (ANET Q4-2023 = −3.00) is dropped', () => {
    const flow = {
        eps: { '2023-09-30': { val: 0.58, src: 'sec' }, '2023-12-31': { val: -3.0, src: 'sec:fy-q123' } },
        netIncome: { '2023-09-30': { val: 545.4e6 }, '2023-12-31': { val: 613.6e6 } },
    };
    assert.strictEqual(D._secCheckQ4Eps(flow, '2023-12-31'), false);
    assert.strictEqual(flow.eps['2023-12-31'], undefined);
});

suite('Cross-source merge (by period end ±20 days)');

const F = ['revenue', 'netIncome', 'eps', 'operatingIncome'];
const tag = (qs, src) => qs.map(q => ({ ...q, _src: Object.fromEntries(F.filter(f => q[f] != null).map(f => [f, src])) }));

test('the same quarter stamped in different months (2026-01-02 vs 2025-12-31) is ONE quarter', () => {
    const a = tag([{ date: '2026-01-02', revenue: 100 }], 'fmp');
    const b = tag([{ date: '2025-12-31', revenue: 999, netIncome: 7 }], 'sec');
    const m = S.mergeQuarters(a, b, { fields: F });
    assert.strictEqual(m.length, 1);
    assert.strictEqual(m[0].revenue, 100, 'primary value wins');
    assert.strictEqual(m[0].netIncome, 7, 'gap filled from secondary');
    assert.strictEqual(m[0]._src.revenue, 'fmp');
    assert.strictEqual(m[0]._src.netIncome, 'sec');
});

test('secondary adds older quarters; the result keeps the newest 12, newest first', () => {
    const a = tag([{ date: '2026-09-27', revenue: 1 }], 'yahoo');
    const ends = [];
    for (let i = 0; i < 14; i++) { const d = new Date(Date.UTC(2026, 8, 27) - i * 91 * 864e5); ends.push(d.toISOString().slice(0, 10)); }
    const b = tag(ends.map((date, i) => ({ date, revenue: 100 + i })), 'sec');
    const m = S.mergeQuarters(a, b, { fields: F, max: 12 });
    assert.strictEqual(m.length, 12);
    assert.strictEqual(m[0].date, '2026-09-27');
    assert.strictEqual(m[0].revenue, 1);
    assert.ok(m.every((q, i) => i === 0 || q.date < m[i - 1].date));
});

test('quarters more than 20 days apart are NOT joined', () => {
    const m = S.mergeQuarters([{ date: '2026-06-30', revenue: 1 }], [{ date: '2026-06-05', revenue: 2 }], { fields: F });
    assert.strictEqual(m.length, 2);
});

test('fiscal period + year travel together from a source that has them', () => {
    const m = S.mergeQuarters([{ date: '2026-10-31', period: null, fiscalYear: null, revenue: 1 }], [{ date: '2026-10-25', period: 'Q3', fiscalYear: '2027' }], { fields: F });
    assert.strictEqual(m[0].period, 'Q3');
    assert.strictEqual(m[0].fiscalYear, '2027');
});

test('skip: a field whose definitions disagree is not filled into older quarters, but a NEWER quarter keeps it', () => {
    const a = tag([{ date: '2026-06-30', operatingIncome: 440 }, { date: '2025-06-30', operatingIncome: 93 }], 'yahoo');
    const b = tag([{ date: '2026-09-27', operatingIncome: 500 }, { date: '2026-06-28', operatingIncome: 437 }, { date: '2024-06-30', operatingIncome: 80 }], 'sec');
    const m = S.mergeQuarters(a, b, { fields: F, skip: new Set(['operatingIncome']) });
    const by = Object.fromEntries(m.map(q => [q.date, q]));
    assert.strictEqual(by['2026-09-27'].operatingIncome, 500, 'fresh SEC-only quarter keeps its value');
    assert.strictEqual(by['2024-06-30'].operatingIncome, null, 'older SEC-only quarter: field dropped');
    assert.strictEqual(by['2026-06-30'].operatingIncome, 440);
});

test('a derived Q4 that fills a gap keeps its mark + the parts it was computed from', () => {
    const fmp = tag([{ date: '2025-12-31', revenue: 900, netIncome: null }], 'fmp');
    const sec = [{ date: '2025-12-31', revenue: 905, netIncome: 120, q4Derived: true,
        q4Parts: { revenue: { fy: 3500, q123: [800, 850, 945] }, netIncome: { fy: 400, q123: [90, 90, 100] } },
        _src: { revenue: 'sec:fy-q123', netIncome: 'sec:fy-ytd' } }];
    const q = S.mergeQuarters(fmp, sec, { fields: F })[0];
    assert.strictEqual(q.revenue, 900, 'primary value stays');
    assert.strictEqual(q.netIncome, 120);
    assert.strictEqual(q._src.netIncome, 'sec:fy-ytd');
    assert.strictEqual(q.q4Derived, true, 'fy-ytd counts as derived too');
    assert.deepStrictEqual(Object.keys(q.q4Parts), ['netIncome'], 'only the parts of fields SEC actually filled');
    const noFill = S.mergeQuarters(tag([{ date: '2025-12-31', revenue: 900, netIncome: 110 }], 'fmp'), sec, { fields: F })[0];
    assert.ok(!noFill.q4Derived && !noFill.q4Parts, 'nothing derived was used → no mark');
});

test('mergeReports flags a bank-style revenue definition mismatch (gross vs net) and does not mix it', () => {
    const fmp = { source: 'fmp', quarters: tag([{ date: '2026-09-30', revenue: 76192 }, { date: '2025-09-30', revenue: 71903 }], 'fmp') };
    const sec = { source: 'sec', quarters: tag([{ date: '2026-09-30', revenue: 50172 }, { date: '2025-09-30', revenue: 47100 }, { date: '2025-06-30', revenue: 44900, netIncome: 1 }], 'sec') };
    const m = D.mergeReports(fmp, sec);
    assert.deepStrictEqual(m.mergeSkipped, ['sec:revenue']);
    const q = m.quarters.find(x => x.date === '2025-06-30');
    assert.strictEqual(q.revenue, null);
    assert.strictEqual(q.netIncome, 1);
});

test('a skipped field also drops its derived-Q4 parts (no audit trail for a value that is not shown)', () => {
    const fmp = tag([{ date: '2026-09-30', revenue: 76192 }], 'fmp');
    const sec = [{ date: '2024-12-31', revenue: 42768, netIncome: 14005, q4Derived: true,
        q4Parts: { revenue: { fy: 177556, q123: [41934, 50200, 42654] }, netIncome: { fy: 58471, q123: [13419, 18149, 12898] } },
        _src: { revenue: 'sec:fy-q123', netIncome: 'sec:fy-q123' } }];
    const q = S.mergeQuarters(fmp, sec, { fields: F, skip: new Set(['revenue']) }).find(x => x.date === '2024-12-31');
    assert.strictEqual(q.revenue, null);
    assert.deepStrictEqual(Object.keys(q.q4Parts), ['netIncome']);
    assert.strictEqual(q.q4Derived, true);
});

test('EPS rounding to the cent is not a definition mismatch', () => {
    const bad = D._inconsistentFlowFields([{ date: '2026-03-31', eps: 0.25 }], [{ date: '2026-03-29', eps: 0.26 }]);
    assert.strictEqual(bad.size, 0);
});

suite('Engine — year-ago by date, comparison table, series, text');

// 12 NVDA quarters (52/53-week fiscal year ending late January), newest first.
const NVDA = [
    ['2026-10-25', 'Q3', '2027', 115844, 65287], ['2026-07-26', 'Q2', '2027', 96221, 59688], ['2026-04-26', 'Q1', '2027', 81615, 58321],
    ['2026-01-25', 'Q4', '2026', 68127, 42960], ['2025-10-26', 'Q3', '2026', 57006, 31910], ['2025-07-27', 'Q2', '2026', 46743, 26422],
    ['2025-04-27', 'Q1', '2026', 44062, 18775], ['2025-01-26', 'Q4', '2025', 39331, 22091], ['2024-10-27', 'Q3', '2025', 35082, 19309],
    ['2024-07-28', 'Q2', '2025', 30040, 16599], ['2024-04-28', 'Q1', '2025', 26044, 14881], ['2024-01-28', 'Q4', '2024', 22103, 12286],
].map(([date, period, fiscalYear, revenue, netIncome]) => ({ date, period, fiscalYear, revenue, netIncome, grossProfit: revenue * 0.7, operatingIncome: netIncome * 1.1, operatingCashFlow: netIncome * 0.9, capex: -1000 }));

test('findYearAgo / findPrevQuarter take quarter objects and match by date', () => {
    assert.strictEqual(S.findYearAgo(NVDA, NVDA[0]).date, '2025-10-26');     // 364 days
    assert.strictEqual(S.findPrevQuarter(NVDA, NVDA[0]).date, '2026-07-26');  // 91 days
    assert.strictEqual(Engine.findYearAgo(NVDA, '2026-01-25').date, '2025-01-26');
    assert.strictEqual(S.findYearAgo(NVDA, NVDA[11]), null);
});

test('labels: calendar quarter for the column, fiscal quarter for the tooltip (NVDA Q3 FY27 = Q3 2026)', () => {
    const L = S.quarterLabels(NVDA[0]);
    assert.strictEqual(L.cal, 'Q3 2026');
    assert.strictEqual(L.fiscal, 'Q3 FY27');
    assert.strictEqual(S.quarterLabels(NVDA[3]).cal, 'Q4 2025');    // ended 2026-01-25 → calendar Q4 2025
    assert.strictEqual(S.quarterLabels(NVDA[3]).fiscal, 'Q4 FY26');
    assert.strictEqual(S.yearAgoLabel(NVDA[0]), 'Q3 2025');
    assert.strictEqual(S.prevQuarterLabel({ date: '2026-03-31' }), 'Q4 2025');
});

test('NVDA: every one of the first 8 rows has its year-ago row, 364 ± 7 days earlier', () => {
    const m = Engine.buildReport({ symbol: 'NVDA', quarters: NVDA });
    assert.strictEqual(m.rows.length, 12);
    for (let i = 0; i < 8; i++) {
        const r = m.rows[i];
        assert.strictEqual(r._yoyIdx, i + 4, `row ${i}`);
        const d = S.daysBetween(r._yoyDate, r.date);
        assert.ok(d >= 357 && d <= 371, `row ${i}: ${d} days`);
        assert.strictEqual(r.yoyLabel, S.quarterLabels(m.rows[i + 4]).cal);
    }
    near(m.rows[0].yoyRevenue, 115844 / 57006 - 1, 1e-12, 'Q3 2026 vs Q3 2025');
    near(m.rows[3].yoyNetIncome, 42960 / 22091 - 1, 1e-12, 'Q4 2025 vs Q4 2024');
});

test('TER (quarters end on the last Sunday; Q4 on Dec 31): the right year-ago quarter', () => {
    const TER = ['2026-09-27', '2026-06-28', '2026-03-29', '2025-12-31', '2025-09-28', '2025-06-29', '2025-03-30', '2024-12-31', '2024-09-29']
        .map((date, i) => ({ date, revenue: 100 + i }));
    const m = Engine.buildReport({ symbol: 'TER', quarters: TER });
    const pairs = m.rows.slice(0, 5).map(r => [r.date, r._yoyDate]);
    assert.deepStrictEqual(pairs, [
        ['2026-09-27', '2025-09-28'], ['2026-06-28', '2025-06-29'], ['2026-03-29', '2025-03-30'], ['2025-12-31', '2024-12-31'], ['2025-09-28', '2024-09-29'],
    ]);
});

test('YoY computed for all flow metrics and pp for margins', () => {
    const r = Engine.buildReport({ symbol: 'NVDA', quarters: NVDA }).rows[0];
    for (const k of ['yoyRevenue', 'yoyGrossProfit', 'yoyOperatingIncome', 'yoyNetIncome', 'yoyOperatingCashFlow', 'yoyFcf']) assert.ok(typeof r[k] === 'number', k);
    near(r.yoyGrossMargin, 0, 1e-12, 'gross margin pp (both 70%)');
    assert.ok(typeof r.yoyNetMargin === 'number');
    assert.ok(typeof r.qoqRevenue === 'number');
});

test('compareQuarter: Q3 2026 vs Q3 2025 with typed changes', () => {
    const m = Engine.buildReport({ symbol: 'NVDA', quarters: NVDA });
    const c = Engine.compareQuarter(m, 0, 'yoy');
    assert.strictEqual(c.curLabel, 'Q3 2026');
    assert.strictEqual(c.baseLabel, 'Q3 2025');
    assert.strictEqual(c.curFiscal, 'Q3 FY27');
    assert.strictEqual(c.baseFiscal, 'Q3 FY26');
    assert.strictEqual(c.changes.revenue.type, 'pct');
    near(c.changes.revenue.value, 115844 / 57006 - 1, 1e-12, 'revenue');
    assert.strictEqual(c.changes.netMargin.type, 'pp');
    const q = Engine.compareQuarter(m, 0, 'qoq');
    assert.strictEqual(q.baseLabel, 'Q2 2026');
});

test('missing year-ago quarter (ת"א with 5 quarters): base null, the expected quarter is still named', () => {
    const il = NVDA.slice(0, 5).map(q => ({ ...q, period: null, fiscalYear: null }));
    const m = Engine.buildReport({ symbol: 'X.TA', quarters: il });
    const c = Engine.compareQuarter(m, 1, 'yoy');
    assert.strictEqual(c.base, null);
    assert.strictEqual(c.baseLabel, 'Q2 2025');
    assert.strictEqual(c.changes.revenue.reason, 'no_base');
    assert.ok(m.keyPoints.every(p => !/Q2 2025/.test(p.he)));
});

test('a negative base or a different-definition pair → not comparable, with the reason', () => {
    const qs = [
        { date: '2026-09-27', netIncome: 5, operatingIncome: 500, revenue: 10, _src: { netIncome: 'sec', operatingIncome: 'sec', revenue: 'sec' } },
        { date: '2025-09-28', netIncome: -4, operatingIncome: 150, revenue: 8, _src: { netIncome: 'yahoo', operatingIncome: 'yahoo', revenue: 'yahoo' } },
    ];
    const m = Engine.buildReport({ symbol: 'T', quarters: qs, mergeSkipped: ['sec:operatingIncome'] });
    assert.strictEqual(m.latest.yoyNetIncomeNC, 'sign_flip');
    assert.strictEqual(m.latest.yoyOperatingIncomeNC, 'mixed_source');
    assert.strictEqual(m.latest.yoyOperatingIncome, null);
    assert.ok(typeof m.latest.yoyRevenue === 'number', 'revenue agrees across sources → comparable');
    const neg = Engine.buildReport({ symbol: 'L', quarters: [{ date: '2026-09-30', netIncome: -2 }, { date: '2025-09-30', netIncome: -8 }] });
    assert.strictEqual(neg.latest.yoyNetIncomeNC, 'neg_base');
});

test('yoySeries: up to 8 quarters each paired with its year-ago value; short history keeps ≥ 4', () => {
    const m = Engine.buildReport({ symbol: 'NVDA', quarters: NVDA });
    const s = Engine.yoySeries(m, 'revenue');
    assert.strictEqual(s.length, 8);
    assert.strictEqual(s[s.length - 1].label, 'Q3 2026');
    assert.strictEqual(s[s.length - 1].yaLabel, 'Q3 2025');
    assert.strictEqual(s[s.length - 1].yaValue, 57006);
    assert.ok(s.every(p => p.yaValue != null));
    const il = Engine.buildReport({ symbol: 'X.TA', quarters: NVDA.slice(0, 5) });
    const s2 = Engine.yoySeries(il, 'revenue');
    assert.strictEqual(s2.length, 4);
    assert.strictEqual(s2.filter(p => p.yaValue != null).length, 1);
});

test('key points / flags name both quarters ("הכנסות Q3 2026 עלו ב-…% לעומת Q3 2025")', () => {
    const m = Engine.buildReport({ symbol: 'NVDA', quarters: NVDA, currency: 'USD' });
    const kp = m.keyPoints.map(p => p.he).join('\n');
    assert.ok(kp.includes(`הכנסות Q3 2026 עלו ב-${((115844 / 57006 - 1) * 100).toFixed(1)}% לעומת Q3 2025.`), kp);
    assert.ok(/הרווח הנקי ב-Q3 2026 עלה ב-[\d.]+% לעומת Q3 2025/.test(kp), kp);
    assert.ok(m.beat.label.includes('Q3 2025'), m.beat.label);
    const down = NVDA.map((q, i) => (i === 0 ? { ...q, revenue: 50000 } : q));
    const f = Engine.buildReport({ symbol: 'NVDA', quarters: down }).flags.find(x => x.id === 'revDecline');
    assert.ok(f && f.he.includes('Q3 2026') && f.he.includes('Q3 2025'), f && f.he);
});

test('AI context names the compared quarters', () => {
    const m = Engine.buildReport({ symbol: 'NVDA', quarters: NVDA, currency: 'USD' });
    const ctx = Engine.aiContext(m);
    assert.ok(ctx.comparisonBasis.includes('Q3 2026 מול Q3 2025'), ctx.comparisonBasis);
    assert.ok(ctx.revenueYoY.includes('(Q3 2026 מול Q3 2025)'), ctx.revenueYoY);
    assert.ok(ctx.quartersTable.split('\n')[0].startsWith('Q3 2026 (פיסקלי Q3 FY27)'), ctx.quartersTable.split('\n')[0]);
    assert.strictEqual(ctx.quartersTable.split('\n').length, 8);
});

finishIfMain(module);
