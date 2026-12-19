// Acceptance print-out for feat/reports-yoy-same-quarter (network; not part of run-all.js).
//
//   node tests/acceptance-yoy.js                      (defaults: ANET TER NVDA AAPL JPM)
//   node tests/acceptance-yoy.js NVDA TER
//
// Runs the same path as /api/technicals?mode=report (detail view: FMP + Yahoo + SEC, merged by
// period end ±20 days) in-process, then ReportsEngine.buildReport, and prints per ticker:
//   • every quarter: period end, calendar label, fiscal label, and which source filled each field
//   • Q vs Q−4 (same quarter a year earlier) revenue + net income, as the engine compares them
//   • checks: ≥ 8 quarters · each year-ago pair is 365 ± 20 days apart AND the same calendar
//     quarter · a derived Q4 equals FY − (Q1+Q2+Q3) and is marked derived (_src 'sec:fy-…')
// Exit code 1 if any check fails.
'use strict';
const D = require('../lib/reports-data.js');
const S = require('../lib/report-sanity.js');
const Engine = require('../js/reports-engine.js');

const syms = process.argv.slice(2).length ? process.argv.slice(2).map(s => s.toUpperCase()) : ['ANET', 'TER', 'NVDA', 'AAPL', 'JPM'];
const B = (v) => v == null ? '—' : (Math.abs(v) >= 1e9 ? (v < 0 ? '-' : '') + '$' + (Math.abs(v) / 1e9).toFixed(3) + 'B' : (v < 0 ? '-' : '') + '$' + (Math.abs(v) / 1e6).toFixed(1) + 'M');
const pc = (v) => v == null ? '—' : (v >= 0 ? '+' : '') + (v * 100).toFixed(1) + '%';
const days = (a, b) => Math.round((Date.parse(a) - Date.parse(b)) / 86400000);
const pad = (s, n) => String(s).padEnd(n);
const SRC_FIELDS = ['revenue', 'netIncome', 'eps', 'operatingIncome', 'operatingCashFlow', 'capex', 'totalEquity', 'cash'];
const SHORT = { revenue: 'rev', netIncome: 'ni', eps: 'eps', operatingIncome: 'opInc', operatingCashFlow: 'ocf', capex: 'capex', totalEquity: 'equity', cash: 'cash' };

let failures = 0;
const check = (ok, msg) => { if (!ok) failures++; console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${msg}`); };
const chg = (ch) => !ch || ch.reason === 'missing' || ch.reason === 'no_base' ? '—' : (ch.value != null ? pc(ch.value) : `${S.NC_LABEL} (${ch.reason})`);

(async () => {
    for (const sym of syms) {
        let rep;
        try { rep = await D.fetchReport(sym, 'us'); } catch (e) { console.log(`\n${sym}: FETCH FAILED — ${e.message}`); failures++; continue; }
        const qs = rep.quarters || [];
        const srcCount = {};
        for (const q of qs) for (const s of Object.values(q._src || {})) { const k = s.split(':')[0]; srcCount[k] = (srcCount[k] || 0) + 1; }
        console.log(`\n══ ${sym} — ${rep.companyName || ''} · ${qs.length} quarters · field values by source ${JSON.stringify(srcCount)}`);
        console.log(`   definition guard skipped: ${JSON.stringify(rep.mergeSkipped || [])} · SEC concepts: ${JSON.stringify(rep.secConcepts || {})}`);

        console.log('\n   period end  calendar  fiscal     ' + SRC_FIELDS.map(f => pad(SHORT[f], 13)).join(''));
        for (const q of qs) {
            const L = S.quarterLabels(q);
            const cells = SRC_FIELDS.map(f => pad(q[f] == null ? '—' : ((q._src && q._src[f]) || '?'), 13)).join('');
            console.log(`   ${q.date}  ${pad(L.cal, 8)}  ${pad(L.fiscal || '—', 9)}  ${cells}${q.q4Derived ? '  ← Q4 derived' : ''}`);
        }

        const m = Engine.buildReport(rep);
        const rows = m.rows || [];
        console.log('\n   Q vs Q−4 (same quarter a year earlier)');
        console.log('   quarter   vs        gap   revenue now → year ago      change      net income now → year ago   change');
        for (let i = 0; i < Math.min(8, rows.length); i++) {
            const c = Engine.compareQuarter(m, i, 'yoy');
            const b = c.base;
            const gap = b ? days(c.cur.date, b.date) : null;
            console.log(`   ${pad(c.curLabel, 8)}  ${pad(c.baseLabel || '—', 8)}  ${pad(gap == null ? '—' : gap + 'd', 5)} ` +
                `${pad(B(c.cur.revenue) + ' → ' + (b ? B(b.revenue) : 'אין נתון לרבעון המקביל'), 27)} ${pad(chg(c.changes.revenue), 11)} ` +
                `${pad(B(c.cur.netIncome) + ' → ' + (b ? B(b.netIncome) : '—'), 27)} ${chg(c.changes.netIncome)}`);
        }

        console.log('\n   checks');
        check(qs.length >= 8, `${qs.length} quarters (≥ 8)`);
        const paired = rows.slice(0, 8).filter(r => r._yoyIdx >= 0);
        const badPairs = paired.filter(r => {
            const ya = rows[r._yoyIdx];
            const g = days(r.date, ya.date);
            return Math.abs(g - 365) > 20 || S.quarterLabels(r).q !== S.quarterLabels(ya).q;
        });
        check(paired.length >= Math.min(8, rows.length - 4) && !badPairs.length,
            `${paired.length} of the latest ${Math.min(8, rows.length)} quarters paired with their year-ago quarter; all 365 ± 20 days apart and the same calendar quarter` +
            (badPairs.length ? ` — wrong: ${badPairs.map(r => r.date).join(', ')}` : ''));
        const derived = qs.filter(q => q.q4Parts);
        if (!derived.length) console.log('  info  no field of a Q4 here was filled from a derived SEC value (FMP/Yahoo had them)');
        for (const q of derived) {
            for (const [f, p] of Object.entries(q.q4Parts)) {
                const want = p.fy - p.q123.reduce((s, v) => s + v, 0);
                const ok = Math.abs((q[f] || 0) - want) < 0.5 && /:fy-/.test((q._src || {})[f] || '') && q.q4Derived === true;
                check(ok, `${q.date} ${f}: ${B(q[f])} = FY ${B(p.fy)} − (${p.q123.map(B).join(' + ')}) = ${B(want)} · marked ${(q._src || {})[f]}`);
            }
        }
    }
    console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
    if (failures) process.exitCode = 1;
})();
