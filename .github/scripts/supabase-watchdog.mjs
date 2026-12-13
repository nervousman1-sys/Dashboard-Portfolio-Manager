// Supabase watchdog — detects a hung database and restarts it, so a freeze can't lock users out for hours.
//
// Why: on the free tier the whole Supabase instance occasionally freezes (Dec 2026: every request 522 /
// timeout for 5+ hours while the project still reported ACTIVE_HEALTHY). A logged-in browser keeps working
// from its stored session, but SIGNING IN needs Auth → Postgres, so anyone who logged out was locked out
// until someone restarted the project by hand. This turns that into a ~10-minute self-healing blip.
//
// What it does (every 5 min from .github/workflows/supabase-watchdog.yml):
//   1. Probe: Auth health + one tiny REST query (a real Postgres round-trip). Healthy → exit in ~1s.
//   2. Unhealthy → re-probe twice, 60s apart. Only ~3 minutes of continuous failure counts as an outage.
//   3. Outage + SUPABASE_ACCESS_TOKEN present → check the project's status (never touch a project that is
//      paused / restoring / already restarting), respect a 45-minute cooldown, then POST /restart and wait
//      for recovery. Without the token it only reports (the failed run e-mails the repo owner).
// Never prints secrets. Exit 0 = healthy or recovered; exit 1 = outage that needs a human.
import fs from 'node:fs';
import path from 'node:path';

const REF = process.env.SUPABASE_REF;
const BASE = process.env.WATCHDOG_BASE_URL || `https://${REF}.supabase.co`;     // override = local tests only
const MGMT = process.env.WATCHDOG_MGMT_URL || 'https://api.supabase.com';
const ANON = process.env.SUPABASE_ANON_KEY;        // public anon key (also shipped in the website)
const PAT = process.env.SUPABASE_ACCESS_TOKEN || ''; // Management API token — GitHub secret, optional
const STATE = process.env.WATCHDOG_STATE_FILE || '.watchdog/state.json';
const T = Number(process.env.WATCHDOG_TIME_SCALE || 1);   // <1 only in local tests
const PROBES = 3, PROBE_GAP_MS = 60_000 * T, PROBE_TIMEOUT_MS = 20_000;
const COOLDOWN_MS = 45 * 60_000;                    // at most one automatic restart per 45 minutes
const RECOVERY_WAIT_MS = 9 * 60_000 * T, RECOVERY_POLL_MS = 30_000 * T;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const summary = [];
const note = (line) => { console.log(line); summary.push(line); };
function writeSummary() {
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary.map((l) => `- ${l}`).join('\n') + '\n');
}

async function timed(url, init = {}) {
    const t0 = Date.now();
    try {
        const r = await fetch(url, { ...init, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
        await r.arrayBuffer().catch(() => null);
        return { ok: r.ok, status: r.status, ms: Date.now() - t0 };
    } catch (e) {
        return { ok: false, status: e.name === 'TimeoutError' ? 'timeout' : 'network', ms: Date.now() - t0 };
    }
}

async function probe() {
    const h = { apikey: ANON, Authorization: `Bearer ${ANON}` };
    const [auth, db] = await Promise.all([
        timed(`${BASE}/auth/v1/health`, { headers: h }),
        // Any table read goes through PostgREST → Postgres (RLS may return []); that round-trip is the point.
        timed(`${BASE}/rest/v1/agent_status?select=agent&limit=1`, { headers: h }),
    ]);
    return { healthy: auth.ok && db.ok, auth, db };
}
const fmt = (p) => `auth ${p.auth.status} (${p.auth.ms}ms) · db ${p.db.status} (${p.db.ms}ms)`;

async function mgmt(path, method = 'GET') {
    const r = await fetch(`${MGMT}/v1/projects/${REF}${path}`, {
        method, headers: { Authorization: `Bearer ${PAT}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(30_000),
    });
    let body = null; try { body = await r.json(); } catch (e) { /* empty */ }
    return { status: r.status, ok: r.ok, body };
}

function readState() { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (e) { return {}; } }
function writeState(s) { fs.mkdirSync(path.dirname(STATE), { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(s)); }

async function main() {
    if (!REF || !ANON) { note('::error::SUPABASE_REF / SUPABASE_ANON_KEY missing'); return 1; }

    // 1–2. Probe, confirming an outage over ~3 minutes before acting.
    for (let i = 1; i <= PROBES; i++) {
        const p = await probe();
        console.log(`probe ${i}/${PROBES}: ${p.healthy ? 'healthy' : 'UNHEALTHY'} — ${fmt(p)}`);
        if (p.healthy) { if (i > 1) note(`Recovered on its own after ${i - 1} failed probe(s) — ${fmt(p)}`); return 0; }
        if (i < PROBES) await sleep(PROBE_GAP_MS);
    }
    note('**Supabase outage confirmed** — Auth and/or the database failed 3 probes over ~3 minutes.');

    // 3. Act.
    if (!PAT) {
        note('::error::No SUPABASE_ACCESS_TOKEN secret — cannot auto-restart. Restart the project in the Supabase dashboard (Settings → General → Restart project).');
        return 1;
    }
    const proj = await mgmt('');
    const st = proj.body && proj.body.status;
    if (!proj.ok) { note(`::error::Management API refused the status check (HTTP ${proj.status}) — check the token.`); return 1; }
    if (st !== 'ACTIVE_HEALTHY' && st !== 'ACTIVE_UNHEALTHY') {
        note(`Project status is ${st} (paused / restoring / restarting) — not touching it.`);
        return 1;
    }
    const state = readState();
    if (state.lastRestart && Date.now() - state.lastRestart < COOLDOWN_MS) {
        note(`::error::Still down ${Math.round((Date.now() - state.lastRestart) / 60000)} min after the last automatic restart — cooldown active, needs a human.`);
        return 1;
    }
    const rs = await mgmt('/restart', 'POST');
    if (!rs.ok) { note(`::error::Restart request failed (HTTP ${rs.status}).`); return 1; }
    writeState({ lastRestart: Date.now() });
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'restarted=true\n');
    note(`::warning::Supabase project restarted automatically at ${new Date().toISOString()}.`);

    // Wait for it to come back.
    const until = Date.now() + RECOVERY_WAIT_MS;
    await sleep(60_000 * T);
    while (Date.now() < until) {
        const p = await probe();
        console.log(`post-restart probe: ${p.healthy ? 'healthy' : 'down'} — ${fmt(p)}`);
        if (p.healthy) { note(`Recovered after the restart — ${fmt(p)}`); return 0; }
        await sleep(RECOVERY_POLL_MS);
    }
    note('::error::Not healthy 9 minutes after the restart — needs a human.');
    return 1;
}

// exitCode (not process.exit) — lets in-flight sockets close cleanly.
main().then((code) => { writeSummary(); process.exitCode = code; })
    .catch((e) => { note(`::error::watchdog crashed: ${e && e.message}`); writeSummary(); process.exitCode = 1; });
