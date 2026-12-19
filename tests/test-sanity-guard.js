// The general "not comparable" guard (lib/report-sanity.js pctChange) and the debt / cash rules
// it sits next to in the engine (financial debt vs leases, cash incl. short-term securities).
'use strict';
const { test, suite, assert, near, finishIfMain } = require('./_harness');
const S = require('../lib/report-sanity.js');
const Engine = require('../js/reports-engine.js');
const { splitDebt } = require('../lib/reports-data.js');

suite('% change guard');

test('loss → profit is a sign flip → not comparable', () => {
    const c = S.pctChange(30, -50);
    assert.strictEqual(c.comparable, false);
    assert.strictEqual(c.reason, 'sign_flip');
    assert.strictEqual(c.value, null);
});
test('profit → loss is a sign flip too', () => {
    assert.strictEqual(S.pctChange(-5, 40).reason, 'sign_flip');
});
test('|change| > 300% → too_large (raw kept for the tooltip/log)', () => {
    const c = S.pctChange(50, 10);
    assert.strictEqual(c.reason, 'too_large');
    near(c.raw, 4, 1e-12, 'raw');
    assert.ok(S.ncTooltip(c.reason, c.raw).includes('+400%'));
});
test('exactly +300% is still comparable', () => {
    near(S.pctChange(40, 10).value, 3, 1e-12, 'value');
});
test('zero base / missing values', () => {
    assert.strictEqual(S.pctChange(5, 0).reason, 'zero_base');
    assert.strictEqual(S.pctChange(null, 5).reason, 'missing');
});
test('drop to exactly 0 against a positive base is a clean −100%', () => {
    near(S.pctChange(0, 25).value, -1, 1e-12, 'value');
});
test('a negative base is never a % base (loss −10 → −20, or −10 → −5) → neg_base, raw kept', () => {
    const c = S.pctChange(-20, -10);
    assert.strictEqual(c.comparable, false);
    assert.strictEqual(c.reason, 'neg_base');
    assert.strictEqual(c.value, null);
    near(c.raw, -1, 1e-12, 'raw');
    assert.strictEqual(S.pctChange(-5, -10).reason, 'neg_base');
    assert.ok(S.ncTooltip('neg_base').includes('שלילי'));
});

suite('Engine applies the guard');

test('net income loss → profit YoY: null + "sign_flip" flag + logged sanity case', () => {
    const quarters = [
        { date: '2026-09-30', revenue: 120, netIncome: 15 }, { date: '2026-06-30', revenue: 110, netIncome: 5 },
        { date: '2026-03-31', revenue: 105, netIncome: -2 }, { date: '2025-12-31', revenue: 100, netIncome: -4 },
        { date: '2025-09-30', revenue: 95, netIncome: -8 },
    ];
    const m = Engine.buildReport({ symbol: 'X', quarters });
    assert.strictEqual(m.latest.yoyNetIncome, null);
    assert.strictEqual(m.latest.yoyNetIncomeNC, 'sign_flip');
    assert.ok(m.sanity.some(c => c.field === 'yoyNetIncome' && c.reason === 'sign_flip'));
    near(m.latest.yoyRevenue, 120 / 95 - 1, 1e-9, 'revenue YoY still shown');
});

suite('Debt and cash');

test('splitDebt: LT + current debt (leases excluded)', () => {
    assert.strictEqual(splitDebt({ longTermDebt: 800, currentDebt: 200, totalDebt: 1300, leases: 300 }), 1000);
});
test('splitDebt: total minus leases when the split is missing', () => {
    assert.strictEqual(splitDebt({ totalDebt: 1300, leases: 300 }), 1000);
});
test('splitDebt: balance sheet present but no debt tags → 0 (no financial debt)', () => {
    assert.strictEqual(splitDebt({ hasBalanceSheet: true }), 0);
    assert.strictEqual(splitDebt({}), null);
});
test('TER-like quarter: no financial debt, only leases → D/E shows "no debt", net cash uses cash + securities', () => {
    const q = { date: '2026-09-27', revenue: 1306e6, totalEquity: 2.9e9, totalDebt: 137.1e6, financialDebt: 0, leaseLiabilities: 137.1e6, cash: 460.7e6, cashAndShortTermInvestments: 466.6e6 };
    const m = Engine.buildReport({ symbol: 'TER', quarters: [q] });
    assert.strictEqual(m.latest.noFinancialDebt, true);
    near(m.latest.netDebt, -466.6e6, 1, 'netDebt');
    near(m.latest.debtToEquity, 0, 1e-12, 'D/E');
});
test('ANET-like quarter: net cash includes marketable securities (≈ −14.36B, not −2.29B)', () => {
    const q = { date: '2026-09-30', revenue: 3.658e9, totalEquity: 20e9, financialDebt: 0, cash: 2.288e9, cashAndShortTermInvestments: 14.359e9 };
    const m = Engine.buildReport({ symbol: 'ANET', quarters: [q] });
    near(m.latest.netDebt, -14.359e9, 1, 'netDebt');
});
test('NVDA-like quarter: net debt = financial debt − (cash + STI), leases left out', () => {
    const q = { date: '2026-10-25', revenue: 115.8e9, totalEquity: 150e9, totalDebt: 38.148e9, financialDebt: 32.371e9, leaseLiabilities: 5.777e9, cash: 29.089e9, cashAndShortTermInvestments: 97.731e9 };
    const m = Engine.buildReport({ symbol: 'NVDA', quarters: [q] });
    near(m.latest.netDebt, 32.371e9 - 97.731e9, 1, 'netDebt');
    near(m.latest.debtToEquity, 32.371e9 / 150e9, 1e-12, 'D/E on financial debt');
});
test('legacy blob without the new fields still works (falls back to totalDebt / cash)', () => {
    const q = { date: '2026-06-30', revenue: 100, totalEquity: 50, totalDebt: 30, cash: 10 };
    const m = Engine.buildReport({ symbol: 'OLD', quarters: [q] });
    near(m.latest.netDebt, 20, 1e-12, 'netDebt');
    assert.strictEqual(m.latest.noFinancialDebt, false);
});

finishIfMain(module);
