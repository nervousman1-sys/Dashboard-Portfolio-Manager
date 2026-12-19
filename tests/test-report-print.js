// PDF export of the financial report (feat/reports-pdf-export) — the pure helpers of
// js/report-print.js: the file name, the data-source line, the chart units and the timestamp.
// (The sheet itself is checked end to end in the browser; see the PR.)
'use strict';
const { test, suite, assert, finishIfMain } = require('./_harness');
require('../lib/report-sanity.js');               // sets globalThis.ReportSanity (quarter labels)
const P = require('../js/report-print.js');

suite('report PDF — file name');
test('Finextium_<TICKER>_<Qx-YYYY>_<YYYY-MM-DD>, calendar quarter by the period midpoint', () => {
    const now = new Date(2026, 11, 20, 14, 32);      // local 20.12.2026 14:32
    // NVDA's quarter ended 2026-10-25 is calendar Q3 2026 (fiscal Q3 FY27).
    assert.strictEqual(P._rpFileName({ symbol: 'NVDA', asOf: '2026-10-25' }, now), 'Finextium_NVDA_Q3-2026_2026-12-20');
    assert.strictEqual(P._rpFileName({ symbol: 'ANET', asOf: '2026-09-30' }, now), 'Finextium_ANET_Q3-2026_2026-12-20');
});
test('.TA suffix dropped, unsafe characters removed, a missing quarter is left out', () => {
    const now = new Date(2026, 0, 5);
    assert.strictEqual(P._rpFileName({ symbol: 'ESLT.TA', asOf: '2025-12-31' }, now), 'Finextium_ESLT_Q4-2025_2026-01-05');
    assert.strictEqual(P._rpFileName({ symbol: 'BRK/B', asOf: null }, now), 'Finextium_BRKB_2026-01-05');
});

suite('report PDF — data sources');
test('providers from the per-field source tags, in a fixed order', () => {
    const m = { source: 'fmp', rows: [
        { _src: { revenue: 'fmp', netIncome: 'fmp' } },
        { _src: { revenue: 'sec:fy-q123', eps: 'yahoo' } },
    ] };
    assert.strictEqual(P._rpSources(m), 'FMP + Yahoo + SEC');
});
test('falls back to the report source when no field is tagged; unknown sources are ignored', () => {
    assert.strictEqual(P._rpSources({ source: 'yahoo', rows: [{}, {}] }), 'Yahoo');
    assert.strictEqual(P._rpSources({ source: 'agent', rows: [{ _src: { revenue: 'other' } }] }), '');
});

suite('report PDF — chart units and timestamp');
test('units name the currency and the axis scale', () => {
    const u = P._rpUnits([{ value: 5.7e10, yaValue: 3.5e10 }], '$');
    assert.ok(u.includes('דולרים') && u.includes('>B<') && u.includes('מיליארד'), u);
    const il = P._rpUnits([{ value: 8.2e8, yaValue: null }], '₪');
    assert.ok(il.includes('שקלים') && il.includes('>M<') && il.includes('מיליון'), il);
});
test('produced-at stamp is DD.MM.YYYY HH:MM', () => {
    assert.strictEqual(P._rpStamp(new Date(2026, 2, 7, 9, 5)), '07.03.2026 09:05');
});
test('escaping of AI / company text', () => {
    assert.strictEqual(P._rpEsc('<b>"A&B"</b>'), '&lt;b&gt;&quot;A&amp;B&quot;&lt;/b&gt;');
});

finishIfMain(module);
