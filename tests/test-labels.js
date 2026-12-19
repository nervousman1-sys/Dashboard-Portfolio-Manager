// Report-date header logic (lib/report-sanity.js headerFacts / releaseStatus / calendarQuarter).
// The bug: TER's header said "published 27.10.2026" next to Q2 data (quarter ended 2026-06-28) —
// that release was the Q3 report.
'use strict';
const { test, suite, assert, finishIfMain } = require('./_harness');
const S = require('../lib/report-sanity.js');

suite('Calendar quarter label (midpoint rule)');

test('NVDA quarter ending 2026-10-25 (Aug–Oct) → Q3 2026, not Q4', () => {
    assert.strictEqual(S.calendarQuarter('2026-10-25').label, 'Q3 2026');
});
test('quarter ending 2026-01-25 → Q4 2025', () => {
    assert.strictEqual(S.calendarQuarter('2026-01-25').label, 'Q4 2025');
});
test('TER 2026-09-27 → Q3 2026 · 2026-06-28 → Q2 2026 · ANET 2026-09-30 → Q3 2026 · 2026-12-31 → Q4 2026', () => {
    assert.strictEqual(S.calendarQuarter('2026-09-27').label, 'Q3 2026');
    assert.strictEqual(S.calendarQuarter('2026-06-28').label, 'Q2 2026');
    assert.strictEqual(S.calendarQuarter('2026-09-30').label, 'Q3 2026');
    assert.strictEqual(S.calendarQuarter('2026-12-31').label, 'Q4 2026');
});

suite('Release date vs. quarter');

test('releaseStatus boundaries: 0 and 100 days → same · 101 → behind · earlier → before', () => {
    assert.strictEqual(S.releaseStatus('2026-06-28', '2026-06-28'), 'same');
    assert.strictEqual(S.releaseStatus('2026-06-28', '2026-10-06'), 'same');     // 100 days
    assert.strictEqual(S.releaseStatus('2026-06-28', '2026-10-07'), 'behind');   // 101 days
    assert.strictEqual(S.releaseStatus('2026-06-28', '2026-05-01'), 'before');
    assert.strictEqual(S.releaseStatus('2026-06-28', null), 'unknown');
});

test('TER on Q2 data + feed date 27.10.2026 → NOT published; amber "newer report" text instead', () => {
    const h = S.headerFacts('2026-06-28', ['2026-10-27']);
    assert.strictEqual(h.published, null);
    assert.strictEqual(h.publishedText, null);
    assert.strictEqual(h.behindDate, '2026-10-27');
    assert.strictEqual(h.quarterText, 'רבעון אחרון: Q2 2026 (הסתיים 28.06.2026)');
    assert.strictEqual(h.behindText, 'הנתונים מעודכנים לרבעון שהסתיים ב-28.06.2026; דוח חדש יותר פורסם ב-27.10.2026');
});

test('TER on Q3 data + feed 27.10.2026 + 10-Q filed 30.10.2026 → published 27.10 (first consistent source)', () => {
    const h = S.headerFacts('2026-09-27', ['2026-10-27', '2026-10-30']);
    assert.strictEqual(h.published, '2026-10-27');
    assert.strictEqual(h.publishedText, 'פורסם: 27.10.2026');
    assert.strictEqual(h.behindDate, null);
    assert.strictEqual(h.behindText, null);
    assert.strictEqual(h.quarterText, 'רבעון אחרון: Q3 2026 (הסתיים 27.09.2026)');
});

test('missing feed date → falls back to the next consistent candidate (filing date)', () => {
    const h = S.headerFacts('2026-09-27', [null, '2026-10-30']);
    assert.strictEqual(h.published, '2026-10-30');
});

test('an OLDER release (before the quarter end) is neither published nor "newer"', () => {
    const h = S.headerFacts('2026-09-27', ['2026-07-29']);
    assert.strictEqual(h.published, null);
    assert.strictEqual(h.behindDate, null);
});

test('several newer releases → the latest one is named', () => {
    const h = S.headerFacts('2026-03-31', ['2026-08-04', '2026-11-04']);
    assert.strictEqual(h.behindDate, '2026-11-04');
});

test('NVDA: Q3 2026 ended 25.10.2026, published 09.12.2026 (45 days later) → consistent', () => {
    const h = S.headerFacts('2026-10-25', ['2026-12-09']);
    assert.strictEqual(h.quarterText, 'רבעון אחרון: Q3 2026 (הסתיים 25.10.2026)');
    assert.strictEqual(h.publishedText, 'פורסם: 09.12.2026');
});

finishIfMain(module);
