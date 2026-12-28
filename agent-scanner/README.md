# Finextium — data agents (24/7)

Long-running Node daemons that keep the Supabase tables fresh. They run on a VPS under PM2, not on Vercel.

| Agent | Writes |
|---|---|
| `reports-agent.js` | `company_reports` |
| `macro-feed.js` | `macro_updates` and macro data |
| `crisis-agent.js` | `crisis_indicator` |
| `lhe-agent.js` | `lhe_signals` |
| `press-agent.js` | `portfolio_alerts` |
| `strategy-agent.js` | automated strategies (see its header) |

The agents write through secret-validated RPCs using the public anon key and a shared secret from `.env`
(git-ignored; copy it to the server alongside the code).

```bash
npm install
pm2 start ecosystem.config.js
pm2 save && pm2 startup
```

The Early-Alpha sector scanner (`scanner.js` → `catalyst_cards`) was removed in December 2026.
