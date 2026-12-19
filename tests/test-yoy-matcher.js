// Date-based period matching (lib/report-sanity.js findYoyIndex / findQoqIndex) and its use in
// the engine. The old code compared quarter i with quarter i+4 / i+1 by POSITION, so one missing
// quarter silently compared against the wrong period.
'use strict';
const { test, suite, assert, near, finishIfMain } = require('./_harness');
const S = require('../lib/report-sanity.js');
const Engine = require('../js/reports-engine.js');

// TER-style 13-week fiscal calendar, newest first.
const TER_DATES = ['2026-09-27', '2026-06-28', '2026-03-29', '2025-12-31', '2025-09-28', '2025-06-29', '2025-03-30', '2024-12-31'];
const pts = (dates) => dates.map(date => ({ date }));

suite('YoY / QoQ matcher (by date)');

test('52/53-week fiscal year: Q3-2026 (09-27) matches Q3-2025 (09-28, 364 days)', () => {
    const q = pts(TER_DATES);
    assert.strictEqual(S.findYoyIndex(q, '2026-09-27'), 4);
    assert.strictEqual(q[S.findYoyIndex(q, '2026-09-27')].date, '2025-09-28');
});

test('a missing quarter does not shift the YoY base (positional i+4 would pick 2025-06-29)', () => {
    const q = pts(TER_DATES.filter(d => d !== '2026-03-29'));
    const i = S.findYoyIndex(q, '2026-09-27');
    assert.strictEqual(q[i].date, '2025-09-28');
    assert.notStrictEqual(q[4].date, '2025-09-28', 'fixture sanity: position 4 is the wrong quarter');
});

test('QoQ with the previous quarter missing → no base (not a 6-month-old one)', () => {
    const q = pts(TER_DATES.filter(d => d !== '2026-03-29'));
    assert.strictEqual(S.findQoqIndex(q, '2026-06-28'), -1);
});

test('QoQ normal case: 2026-09-27 → 2026-06-28 (91 days)', () => {
    const q = pts(TER_DATES);
    assert.strictEqual(q[S.findQoqIndex(q, '2026-09-27')].date, '2026-06-28');
});

test('sources stamping the same quarter a few days apart still match (06-30 vs 06-28 → 367 days)', () => {
    assert.strictEqual(S.findYoyIndex(pts(['2025-06-28']), '2026-06-30'), 0);
});

test('outside the 365±20 window → no match', () => {
    assert.strictEqual(S.findYoyIndex(pts(['2025-08-01']), '2026-09-27'), -1);   // 422 days
    assert.strictEqual(S.findYoyIndex(pts(['2025-11-15']), '2026-09-27'), -1);   // 316 days
});

test('closest candidate wins when two fall inside the window', () => {
    const q = pts(['2025-10-10', '2025-09-26', '2025-09-12']);
    assert.strictEqual(q[S.findYoyIndex(q, '2026-09-27')].date, '2025-09-26');
});

test('later or same-day points are never a base', () => {
    assert.strictEqual(S.findYoyIndex(pts(['2026-09-27', '2027-09-27']), '2026-09-27'), -1);
});

suite('Engine uses the date matcher');

test('buildReport: revenue YoY against the same quarter last year despite a gap', () => {
    const revs = { '2026-09-27': 130, '2026-06-28': 120, '2025-12-31': 110, '2025-09-28': 100, '2025-06-29': 90, '2025-03-30': 80 };
    const quarters = Object.keys(revs).map(date => ({ date, revenue: revs[date], netIncome: revs[date] / 10 }));
    const m = Engine.buildReport({ symbol: 'T', quarters });
    near(m.latest.yoyRevenue, 0.30, 1e-9, 'yoyRevenue (130 vs 100)');
    assert.strictEqual(m.rows[0]._yoyIdx, 3);
    near(m.latest.qoqRevenue, 130 / 120 - 1, 1e-9, 'qoqRevenue');
});

test('buildReport: no same-quarter-last-year point → YoY is null, not a wrong number', () => {
    const quarters = [
        { date: '2026-09-27', revenue: 130 }, { date: '2026-06-28', revenue: 120 },
        { date: '2026-03-29', revenue: 115 }, { date: '2025-12-31', revenue: 110 },
    ];
    const m = Engine.buildReport({ symbol: 'T', quarters });
    assert.strictEqual(m.latest.yoyRevenue, null);
});

finishIfMain(module);
