// Acceptance print-out for the reports detail view (network; not part of run-all.js).
// Mirrors js/reports-view.js openReportDetail: report (rv=7) + stored row + earnings-feed date +
// live quote → pick the newer quarter → live price → headerFacts → ReportsEngine.buildReport.
//
//   node tests/local-api-server.js 3999                      (serves the working-tree api/)
//   node tests/acceptance-reports.js ANET TER NVDA           (SITE_URL defaults to localhost:3999)
//
// The stored row is read from Supabase with the PUBLIC anon key (company_reports is world-readable)
// taken from agent-scanner/.env or SUPABASE_URL / SUPABASE_ANON_KEY; it is never printed.
'use strict';
const fs = require('fs');
const path = require('path');
const S = require('../lib/report-sanity.js');
const Engine = require('../js/reports-engine.js');

const SITE = (process.env.SITE_URL || 'http://localhost:3999').replace(/\/+$/, '');
function env(name) {
    if (process.env[name]) return process.env[name];
    try {
        const txt = fs.readFileSync(path.join(__dirname, '..', 'agent-scanner', '.env'), 'utf8');
        const m = txt.match(new RegExp('^' + name + '=(.*)$', 'm'));
        return m ? m[1].trim().replace(/^["']|["']$/g, '') : null;
    } catch (e) { return null; }
}
const SB_URL = env('SUPABASE_URL'), SB_KEY = env('SUPABASE_ANON_KEY') || env('SUPABASE_KEY');

async function getJson(url, headers) {
    try { const r = await fetch(url, { headers: { Accept: 'application/json', ...(headers || {}) } }); return r.ok ? await r.json() : null; }
    catch (e) { return null; }
}
async function storedReport(sym) {
    if (!SB_URL || !SB_KEY) return null;
    const j = await getJson(`${SB_URL}/rest/v1/company_reports?symbol=eq.${encodeURIComponent(sym)}&select=report,as_of`, { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` });
    const rep = j && j[0] && j[0].report;
    return rep && Array.isArray(rep.quarters) && rep.quarters.length ? rep : null;
}
const ym = (d) => String(d || '').slice(0, 7);
const B = (v) => v == null ? '—' : (Math.abs(v) >= 1e9 ? '$' + (v / 1e9).toFixed(3) + 'B' : '$' + (v / 1e6).toFixed(1) + 'M');
const pc = (v) => v == null ? '—' : (v >= 0 ? '+' : '') + (v * 100).toFixed(1) + '%';

// Same rules as _repApplyLivePrice in js/reports-view.js.
function applyLivePrice(report, quote) {
    const storedAsOf = report.price_as_of || report.priceAsOf || null;
    if (!quote || !(quote.price > 0)) { report.priceLive = false; report.priceAsOf = storedAsOf; return; }
    let px = Number(quote.price), qCur = quote.currency || null;
    if (qCur === 'ILA') { px /= 100; qCur = 'ILS'; }
    const oldPx = report.price;
    const shares = ((report.quarters || []).find(q => q && q.sharesOut > 0) || {}).sharesOut || null;
    const sameCur = !qCur || !report.currency || qCur === report.currency;
    if (shares && sameCur) report.marketCap = px * shares;
    else if (report.marketCap != null && oldPx > 0) report.marketCap *= px / oldPx;
    report.price = px;
    report.priceAsOf = quote.time ? new Date(quote.time).toISOString() : new Date().toISOString();
    report.priceLive = true;
}

function printModel(sym, report, facts, label) {
    const m = Engine.buildReport(report);
    const a = m.latest || {};
    const q0 = report.quarters[0] || {};
    const yoyRev = a.yoyRevenue != null ? pc(a.yoyRevenue) : (a.yoyRevenueNC ? `לא בר השוואה (${a.yoyRevenueNC})` : '—');
    console.log([
        `── ${sym}${label ? ' · ' + label : ''} ──`,
        `  header : ${facts.quarterText}${facts.publishedText ? '  |  ' + facts.publishedText : ''}`,
        facts.behindText ? `  amber  : ${facts.behindText}` : null,
        `  asOf=${report.asOf}  reportedDate=${report.reportedDate || '—'}  source=${report.source || '—'}`,
        `  price  : $${report.price} (${report.priceLive ? 'live, as of ' + report.priceAsOf : 'STORED — "מחיר לא עדכני" ' + (report.priceAsOf || '')})  marketCap=${B(report.marketCap)}`,
        `  cash=${B(q0.cash)}  cash+STI=${B(q0.cashAndShortTermInvestments)}  LT investments=${B(q0.longTermInvestments)}`,
        `  totalDebt=${B(q0.totalDebt)}  financialDebt=${B(q0.financialDebt)}  leases=${B(q0.leaseLiabilities)}  netDebt=${B(a.netDebt)}${a.noFinancialDebt ? '  → "אין חוב פיננסי"' : ''}`,
        `  revenue=${B(a.revenue)}  YoY=${yoyRev}  (vs ${a._yoyIdx >= 0 ? m.rows[a._yoyIdx].date : 'none'})  score=${m.score && m.score.value}`,
        (m.sanity && m.sanity.length) ? `  not comparable: ${m.sanity.map(c => c.field + ':' + c.reason).join(', ')}` : null,
    ].filter(Boolean).join('\n'));
    return m;
}

(async () => {
    const syms = process.argv.slice(2).map(s => s.toUpperCase());
    if (!syms.length) syms.push('ANET', 'TER', 'NVDA');
    console.log(`site=${SITE} · stored rows ${SB_URL ? 'from Supabase' : 'unavailable (no SUPABASE_URL)'}\n`);
    for (const sym of syms) {
        const mkt = /\.TA$/.test(sym) ? 'il' : 'us';
        const [live, stored, feed, quotes] = await Promise.all([
            getJson(`${SITE}/api/technicals?mode=report&symbol=${encodeURIComponent(sym)}&market=${mkt}&rv=7`),
            storedReport(sym),
            getJson(`${SITE}/api/technicals?mode=earnings&symbols=${encodeURIComponent(sym)}`),
            getJson(`${SITE}/api/quote?symbols=${encodeURIComponent(sym)}`),
        ]);
        const feedDate = feed && feed.results && feed.results[sym] && feed.results[sym].reportedDate || null;
        const quote = quotes && quotes[sym] || null;
        const liveOk = live && Array.isArray(live.quarters) && live.quarters.length;
        let report = liveOk ? live : null;
        if (stored && stored.asOf && (!report || ym(stored.asOf) > ym(report.asOf))) report = stored;
        if (!report) { console.log(`── ${sym}: no report\n`); continue; }

        // What the OLD stored row would have shown (before the agent catches up) — the header bug case.
        if (stored && ym(stored.asOf) < ym(report.asOf)) {
            const old = JSON.parse(JSON.stringify(stored));
            applyLivePrice(old, quote);
            const f = S.headerFacts(old.asOf, [feedDate, old.reportedDate]);
            old.reportedDate = f.published || null;
            printModel(sym, old, f, `stored row as it is in the DB today (before the agent run) · feed date ${feedDate || '—'}`);
            console.log('');
        }
        applyLivePrice(report, quote);
        const facts = S.headerFacts(report.asOf, [feedDate, report.reportedDate]);
        report.reportedDate = facts.published || null;
        printModel(sym, report, facts, `what the detail page renders · feed date ${feedDate || '—'}`);
        console.log('');
    }
})();
