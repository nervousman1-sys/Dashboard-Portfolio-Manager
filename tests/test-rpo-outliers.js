// RPO outlier check (lib/report-sanity.js markOutliers / analyzeSeries). Fixtures are the real
// SEC XBRL instant facts (10-Q/10-K, deduped) as fetched on 2026-12-19.
'use strict';
const { test, suite, assert, near, finishIfMain } = require('./_harness');
const S = require('../lib/report-sanity.js');

const series = (rows) => rows.map(([date, val]) => ({ date, val }));
// Teradyne: from FY2025 Q4 on, the filing reports only contracts with an original duration > 1
// year, so the series drops ~10× — the 1.74B spike and the first 100.8M point are both "jumps".
const TER = series([
    ['2024-12-31', 1162200000], ['2025-03-30', 1003000000], ['2025-06-29', 930800000], ['2025-09-28', 1744400000],
    ['2025-12-31', 100800000], ['2026-03-29', 117400000], ['2026-06-28', 130200000], ['2026-09-27', 131100000],
]);
const NVDA = series([
    ['2025-01-26', 1.7e9], ['2025-04-27', 1.8e9], ['2025-07-27', 1.9e9], ['2025-10-26', 2.5e9],
    ['2026-01-25', 2.3e9], ['2026-04-26', 2.6e9], ['2026-07-26', 3.2e9], ['2026-10-25', 3.9e9],
]);

suite('RPO outliers');

test('TER: exactly the two definition-change points are suspect', () => {
    const h = S.markOutliers(TER);
    assert.deepStrictEqual(h.filter(p => p.suspect).map(p => p.date), ['2025-09-28', '2025-12-31']);
});

test('TER: YoY base (2025-09-28, 1.74B) is suspect → no −92% shown, reason "suspect"', () => {
    const a = S.analyzeSeries(TER);
    assert.strictEqual(a.latest.date, '2026-09-27');
    assert.strictEqual(a.yoy.date, '2025-09-28');
    assert.strictEqual(a.yoyChange.comparable, false);
    assert.strictEqual(a.yoyChange.reason, 'suspect');
    assert.strictEqual(a.yoyChange.value, null);
});

test('TER: QoQ (130.2M → 131.1M) stays a normal +0.69%', () => {
    const a = S.analyzeSeries(TER);
    assert.strictEqual(a.prev.date, '2026-06-28');
    near(a.qoq.value, 131.1 / 130.2 - 1, 1e-9, 'qoq');
});

test('NVDA: steady growth → nothing suspect; YoY +56%, QoQ +21.9%', () => {
    const a = S.analyzeSeries(NVDA);
    assert.strictEqual(a.history.some(p => p.suspect), false);
    near(a.yoyChange.value, 0.56, 1e-9, 'yoy');
    near(a.qoq.value, 0.21875, 1e-9, 'qoq');
});

test('single spike (10× neighbours) is the only suspect point; edge points next to it are not dragged in', () => {
    const h = S.markOutliers(series([['2025-03-31', 100], ['2025-06-30', 105], ['2025-09-30', 1000], ['2025-12-31', 110], ['2026-03-31', 112]]));
    assert.deepStrictEqual(h.filter(p => p.suspect).map(p => p.date), ['2025-09-30']);
});

test('a value under ⅓ of its neighbours is suspect too', () => {
    const h = S.markOutliers(series([['2025-03-31', 300], ['2025-06-30', 310], ['2025-09-30', 50], ['2025-12-31', 320], ['2026-03-31', 330]]));
    assert.deepStrictEqual(h.filter(p => p.suspect).map(p => p.date), ['2025-09-30']);
});

test('boundary: exactly 3× the neighbour median is NOT suspect', () => {
    const h = S.markOutliers(series([['2025-03-31', 100], ['2025-06-30', 100], ['2025-09-30', 300], ['2025-12-31', 100], ['2026-03-31', 100]]));
    assert.strictEqual(h.find(p => p.date === '2025-09-30').suspect, false);
});

test('fewer than 3 neighbours (≤ 3 points) → cannot judge, nothing flagged', () => {
    assert.strictEqual(S.markOutliers(series([['2026-06-30', 100], ['2026-09-30', 900]])).some(p => p.suspect), false);
    // 3 points: which one is the outlier is ambiguous → no verdict (not a false flag on 100).
    assert.strictEqual(S.markOutliers(series([['2026-03-31', 100], ['2026-06-30', 105], ['2026-09-30', 1000]])).some(p => p.suspect), false);
});

test('suspect LATEST value → both QoQ and YoY are withheld', () => {
    const a = S.analyzeSeries(series([
        ['2025-06-30', 100], ['2025-09-30', 102], ['2025-12-31', 104], ['2026-03-31', 106], ['2026-06-30', 108], ['2026-09-30', 1500],
    ]));
    assert.strictEqual(a.latest.suspect, true);
    assert.strictEqual(a.qoq.reason, 'suspect');
    assert.strictEqual(a.yoyChange.reason, 'suspect');
});

test('input order does not matter (history is returned oldest → newest)', () => {
    const h = S.markOutliers(TER.slice().reverse());
    assert.strictEqual(h[0].date, '2024-12-31');
    assert.strictEqual(h[h.length - 1].date, '2026-09-27');
});

finishIfMain(module);
