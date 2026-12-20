# Finextium — Agent Scanner (24/7 Early-Alpha intelligence)

A long-running daemon that, on a fixed cadence, asks the core intelligence model (Gemini, with live
Google-Search grounding so signals are **real and current**) to surface the single highest-conviction
**Early-Alpha** sub-sector — cross-referencing the 4 layers (tech/science, supply chain, talent
migration, quiet VC) with the anti-FOMO filter — and writes the structured insight into the Supabase
table **`catalyst_cards`** for the Finextium UI to read.

The database table + read policy are already created in your Supabase project.

---

## 1. Secrets (already wired)

The write path needs **no service_role key** — the agent writes through a secure
`insert_catalyst_card()` RPC using the public **anon key + a shared secret** (the RPC validates the
secret; RLS blocks any direct insert). The local `.env` is already populated with `SUPABASE_URL`,
`SUPABASE_ANON_KEY`, `AGENT_WRITE_SECRET` and `GEMINI_API_KEY` and was verified end-to-end.

> Deploying to a fresh box? `.env` is git-ignored, so copy it to the server alongside the code (or
> recreate it from `.env.example` — the anon key is public; the `AGENT_WRITE_SECRET` must match the
> value baked into the `insert_catalyst_card` DB function).

## 2. Install + test once

```bash
npm install
node scanner.js --once      # runs a single scan, inserts one card, exits — verify it works
```

## 3. Run 24/7 with PM2 (recommended on a VPS)

```bash
npm install -g pm2
pm2 start ecosystem.config.js
pm2 logs finextium-agent-scanner
pm2 save && pm2 startup      # auto-start on VPS reboot (run the command PM2 prints)
```

That's it — the scanner self-schedules (default every 4h) and PM2 keeps it alive/restarts on crash.

### Alternative: systemd (instead of PM2)

`/etc/systemd/system/finextium-agent.service`:

```ini
[Unit]
Description=Finextium Agent Scanner
After=network-online.target

[Service]
WorkingDirectory=/opt/finextium/agent-scanner
ExecStart=/usr/bin/node scanner.js
Restart=always
RestartSec=10
EnvironmentFile=/opt/finextium/agent-scanner/.env

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now finextium-agent
journalctl -u finextium-agent -f
```

### Alternative: serverless cron (no VPS)

If you'd rather not run a VPS, the same `runCycle()` logic can be exposed as an HTTP endpoint and
triggered by a Vercel Cron (note: the Vercel project is currently at the Hobby 12-function cap, so a
slot must be freed first; Hobby cron cadence is limited). Ask and I'll wire it.

## Macro feed — `macro_data` refresh (macro-feed.js)

Besides the news/yield-curve/calendar/`il_macro` jobs, `macro-feed.js` keeps the two rows of
`public.macro_data` (`us`, `il`) fresh. The browser no longer writes that table; it only reads it.

- **Source:** `${SITE_URL}/api/macro` (the same aggregator the browser uses), plus, for `il`, the
  Israeli values this agent computes for `il_macro` (BOI PublicApi + CBS + FRED) on top. The rules
  the browser used before saving (skip null/NaN, drop series older than ~a year) come from
  `../lib/macro-hygiene.js`, **so that file must exist next to this folder on the server**
  (`/opt/finextium/lib/macro-hygiene.js`).
- **Write path:** RPC `upsert_macro_data(p_secret, p_country, p_indicators)` with the anon key +
  `AGENT_WRITE_SECRET`. The function reads the expected secret from Supabase Vault (secret name
  `agent_write_secret`), so store it there once (see `supabase/migrations/20261220_macro_data_rpc.sql`).
  The RPC merges into the stored row: a key missing from one run keeps its last good value.
- **When:** at startup, then every `MACRO_DATA_INTERVAL_MIN` minutes (default 60), and in `--once`.
  It writes only when a value changed or the row is older than 12 h.
- **Env:** `SITE_URL` is required for this job (without it the job logs why and stays off; the other
  jobs keep running). Optional: `MACRO_DATA_INTERVAL_MIN`.
- **Heartbeat:** `agent_status` row `macro-data` (via `upsert_agent_status`).
- **Log line per run**, e.g.
  `✓ macro-data · written: us (15 keys), il (13 keys) · skipped: — · failed: —` or
  `✓ macro-data · written: — · skipped: us (unchanged, row 0.9h old), il (unchanged, row 0.9h old) · failed: —`.
  Anything under `failed:` says why (e.g. `us (rpc: not authorized)` = secret not stored in Vault / wrong).

Check without touching the database (no reads, no writes; prints the payload per country):

```bash
node macro-feed.js --once --dry-run
```

## Notes
- **Real data:** grounding gives live web signals; each card stores the source URLs (`sources`).
- **No duplicates:** a sector seen in the last `DEDUP_DAYS` is skipped; recent sectors are also fed
  back to the model so it diversifies.
- **Cost:** one grounded Gemini call per cycle (6/day at the 4h default) — negligible.
