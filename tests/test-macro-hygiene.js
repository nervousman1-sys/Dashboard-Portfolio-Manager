// lib/macro-hygiene.js — the rules the macro-feed agent applies before writing macro_data —
// plus a guard that no client/server code in js/, lib/, api/ writes macro_data directly.
'use strict';
const fs = require('fs');
const path = require('path');
const { test, suite, assert, finishIfMain } = require('./_harness');
const H = require('../lib/macro-hygiene.js');

const NOW = Date.parse('2026-12-20T12:00:00Z');

suite('macro-hygiene — stale / numeric checks (same rules as js/macro.js)');

test('isTooStale: >370 days old is stale, recent or undated is not', () => {
    assert.strictEqual(H.isTooStale({ value: 1, date: '2025-03-01' }, NOW), true);
    assert.strictEqual(H.isTooStale({ value: 1, date: '2026-11-01' }, NOW), false);
    assert.strictEqual(H.isTooStale({ value: 1 }, NOW), false);
    assert.strictEqual(H.isTooStale({ value: 1, date: 'not a date' }, NOW), false);
});

test('toNumber: numbers and numeric strings pass; NaN, null, empty, objects do not', () => {
    assert.strictEqual(H.toNumber(3.5), 3.5);
    assert.strictEqual(H.toNumber('-0.12'), -0.12);
    assert.strictEqual(H.toNumber(NaN), null);
    assert.strictEqual(H.toNumber(Infinity), null);
    assert.strictEqual(H.toNumber(null), null);
    assert.strictEqual(H.toNumber(''), null);
    assert.strictEqual(H.toNumber({}), null);
});

test('cleanIndicators drops null/NaN/stale entries and normalises numeric strings', () => {
    const { kept, dropped } = H.cleanIndicators({
        fed_rate: { value: 3.88, date: '2026-11-01', label: 'ריבית הפד' },
        cpi: { value: null, date: '2026-11-01' },
        core_cpi: { value: NaN },
        il_cpi_dead: { value: 3.34, date: '2025-03-01' },
        nfp: { value: '-6', date: '2026-11-01' },
        junk: null,
        arr: [1, 2],
    }, { now: NOW });
    assert.deepStrictEqual(Object.keys(kept).sort(), ['fed_rate', 'nfp']);
    assert.strictEqual(kept.nfp.value, -6);
    assert.strictEqual(kept.fed_rate.label, 'ריבית הפד');
    assert.deepStrictEqual(dropped.map(d => d.key).sort(), ['arr', 'core_cpi', 'cpi', 'il_cpi_dead', 'junk']);
    assert.ok(dropped.find(d => d.key === 'il_cpi_dead').reason.startsWith('stale 2025-03-01'));
});

suite('macro-hygiene — forecast + IL priority');

test('withBaseForecast keeps the stored forecast unless the entry sets its own (even null)', () => {
    assert.strictEqual(H.withBaseForecast({ value: 3.88 }, { value: 4, forecast: 3.75 }).forecast, 3.75);
    assert.strictEqual(H.withBaseForecast({ value: 1.4, forecast: null }, { forecast: 1.8 }).forecast, null);
    assert.strictEqual('forecast' in H.withBaseForecast({ value: 1 }, null), false);
    assert.strictEqual('forecast' in H.withBaseForecast({ value: 1 }, { forecast: null }), false);
});

test('overlay: later layers win key by key; entries without a usable value never override', () => {
    const api = { boi_rate: { value: 3.5, date: '2026-07-06' }, il_cpi: { value: 1.6 }, il_bond10y: { value: 4.23 } };
    const agent = { boi_rate: { value: 3.25, date: '2026-11-23' }, il_cpi: { value: null }, il_gdp: { value: 1.9 } };
    const out = H.overlay(api, agent, null);
    assert.strictEqual(out.boi_rate.value, 3.25);     // il_macro (agent) wins over /api/macro
    assert.strictEqual(out.il_cpi.value, 1.6);        // agent's null does not erase the API value
    assert.strictEqual(out.il_bond10y.value, 4.23);   // API-only key kept
    assert.strictEqual(out.il_gdp.value, 1.9);        // agent-only key added
});

suite('macro-hygiene — change detection');

test('stableStringify ignores key order and undefined', () => {
    assert.strictEqual(H.stableStringify({ b: 1, a: { d: 2, c: [1, { y: 1, x: 2 }] }, u: undefined }),
        H.stableStringify({ a: { c: [1, { x: 2, y: 1 }], d: 2 }, b: 1 }));
});

test('payloadChanges: only the sent keys matter', () => {
    const stored = { fed_rate: { value: 3.88, date: '2026-11-01' }, ism: { value: 48 } };
    assert.strictEqual(H.payloadChanges({ fed_rate: { date: '2026-11-01', value: 3.88 } }, stored), false);
    assert.strictEqual(H.payloadChanges({ fed_rate: { value: 3.63, date: '2026-12-01' } }, stored), true);
    assert.strictEqual(H.payloadChanges({ cpi: { value: 3.1 } }, stored), true);     // new key
    assert.strictEqual(H.payloadChanges({ cpi: { value: 3.1 } }, null), true);       // no row yet
});

suite('macro_data is read-only outside the agent');

test('js/, lib/, api/ only ever select from macro_data (no upsert/insert/update/delete)', () => {
    const root = path.join(__dirname, '..');
    const files = [];
    const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
            const p = path.join(d, e.name);
            if (e.isDirectory()) walk(p); else if (/\.(js|ts|mjs|cjs)$/.test(e.name)) files.push(p);
        }
    };
    ['js', 'lib', 'api'].forEach(d => walk(path.join(root, d)));
    const offenders = [];
    let reads = 0;
    for (const f of files) {
        const src = fs.readFileSync(f, 'utf8');
        const re = /from\(\s*['"`]macro_data['"`]\s*\)([\s\S]{0,240})/g;
        let m;
        while ((m = re.exec(src)) !== null) {
            const chain = m[1].split(/;|\n\s*\n/)[0];
            if (/\.(upsert|insert|update|delete)\s*\(/.test(chain) || !/\.select\s*\(/.test(chain)) offenders.push(path.relative(root, f));
            else reads++;
        }
    }
    assert.deepStrictEqual(offenders, [], 'files that write macro_data: ' + offenders.join(', '));
    assert.ok(reads >= 2, `expected the two known readers, found ${reads}`);
});

finishIfMain(module);
