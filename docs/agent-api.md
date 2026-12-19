# Finextium Agent API

Connect your own AI agent (Claude, Claude Duet, Claude Code, Claude Desktop or any MCP or REST client) to your Finextium account. The agent can read your account and write **suggestions**: position insights, stock ideas, options strategies and market updates. It cannot trade, send broker orders (IBKR included), or change holdings, cash or transactions. Everything it writes appears in **סוכן AI** tagged "AI Agent", and you approve, pin, dismiss or delete it.

| | URL |
|---|---|
| MCP server (Streamable HTTP) | `https://www.finextium.com/api/agent/mcp` |
| REST base | `https://www.finextium.com/api/agent/v1` |
| OAuth metadata | `https://www.finextium.com/.well-known/oauth-authorization-server` |
| Protected resource metadata | `https://www.finextium.com/.well-known/oauth-protected-resource/api/agent/mcp` |

## Connect Claude Duet, claude.ai or the Claude apps (OAuth, recommended)

Claude Duet uses the connectors on your Claude account, so you add Finextium once and it works in Duet, in the Claude mobile and desktop apps, and on claude.ai.

1. In Claude, open **Settings → Connectors** and click **Add custom connector**.
2. Name: `Finextium`. Remote MCP server URL: `https://www.finextium.com/api/agent/mcp`. Leave the advanced OAuth fields empty.
3. Click **Add**, then **Connect**. The Finextium consent screen opens. Sign in if asked, choose the permissions and click **אישור החיבור** (Approve).
4. In Duet or any chat, ask, for example: *"Go over my Finextium portfolios and write insights on the weakest positions."*

On Team and Enterprise plans an owner must allow custom connectors first. The connection appears in Finextium under **סוכן AI → חיבור הסוכן**, and you can change its permissions or disconnect it there at any time. Disconnecting takes effect on the agent's next request.

## Personal keys (Claude Code, Claude Desktop config, scripts)

Create a key in **סוכן AI → חיבור הסוכן → מפתח אישי**. It is shown once. Finextium stores only a SHA-256 hash, so a lost key cannot be recovered: rotate it instead. Each account can have up to 10 active keys.

Claude Code:

```bash
claude mcp add --transport http finextium https://www.finextium.com/api/agent/mcp --header "Authorization: Bearer fxk_…"
```

Claude Desktop (`claude_desktop_config.json`, requires Node.js):

```json
{
  "mcpServers": {
    "finextium": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://www.finextium.com/api/agent/mcp", "--header", "Authorization:${FINEXTIUM_AUTH}"],
      "env": { "FINEXTIUM_AUTH": "Bearer fxk_…" }
    }
  }
}
```

Other MCP clients that support remote servers with headers:

```json
{ "mcpServers": { "finextium": { "type": "http", "url": "https://www.finextium.com/api/agent/mcp", "headers": { "Authorization": "Bearer fxk_…" } } } }
```

REST accepts `Authorization: Bearer <token>` or `X-API-Key: <token>`.

## Permissions (scopes)

| Scope | Hebrew label | Allows |
|---|---|---|
| `read` | קריאה | Portfolios, holdings, sector exposure, risk model, paper options book, macro (including FedWatch), option chains |
| `write` | תובנות והמלצות | Position insights, stock ideas, options strategies |
| `news` | חדשות | Platform news and alerts; publishing to the updates feed |

`list_my_submissions` works with any scope. Tools outside a connection's scopes are not listed, and calling one returns an error.

## MCP tools

| Tool | Scope | What it does |
|---|---|---|
| `get_account_context` | read | Every portfolio with holdings and live prices, cash, sector exposure, open paper options, risk metrics, recent transactions, macro state. Call it first. |
| `get_portfolio` | read | One portfolio: holdings, sector exposure, last 50 transactions, options positions, saved insights. Args: `portfolio_id`. |
| `get_macro_state` | read | FOMC probabilities (FedWatch method from Fed funds futures) with the week-ago comparison, crisis indicator, US and Israeli yield curves, Israeli macro, economic calendar, macro headlines. Each block has `updated_at` and `stale`. |
| `get_options_chain` | read | Live chain for one expiration: bid, ask, mid, IV, delta, OI, volume, expirations, HV20 and HV60. Args: `symbol`, optional `expiry` (YYYY-MM-DD), `strikes_around`. |
| `add_position_insight` | write | An insight on a position you hold. Args: `symbol`, `title`, `body`, optional `portfolio_id`, `stance` (add, hold, trim, exit, watch), `confidence`, `horizon`, `sources`. |
| `submit_stock_idea` | write | Args: `symbol`, `thesis`, `horizon`, `key_risks[]`, `sources[]`, optional `direction`, `catalysts[]`, `target_price`, `entry_zone`, `conviction`, `title`. The platform records the price at submission. |
| `submit_options_strategy` | write | Args: `symbol`, `strategy_name`, `legs[]` ({type: call, put or stock; side: buy or sell; strike; expiry; quantity; premium}), `rationale`, optional `expiry`, `market_view`, `horizon`, `max_profit`, `max_loss`, `sources`. Strikes and expirations are checked against the live chain. Missing premiums are filled with the mid. Net debit or credit, max profit, max loss and breakevens are computed by the platform and returned. |
| `get_platform_news` | news | SEC press releases on your holdings, macro headlines, sector catalysts and what is already in your feed. |
| `publish_feed_update` | news | Args: `title`, `summary`, `url`, `published_at`, `relevance` (0-100), optional `source`, `tickers[]`, `category`. Items that touch your holdings are marked. A URL already posted in the last 30 days is ignored. |
| `list_my_submissions` | any | The inbox with status (new, approved, dismissed) and pinned. Optional `kind`, `status`, `limit`. |

## REST routes

| Method | Route | Same as |
|---|---|---|
| GET | `/v1/whoami` | connection info and scopes |
| GET | `/v1/context` | `get_account_context` |
| GET | `/v1/portfolios/{id}` | `get_portfolio` |
| GET | `/v1/macro` | `get_macro_state` |
| GET | `/v1/options/chain?symbol=&expiry=&strikes_around=` | `get_options_chain` |
| GET | `/v1/news?limit=` | `get_platform_news` |
| GET | `/v1/items?kind=&status=&limit=` | `list_my_submissions` |
| POST | `/v1/insights` | `add_position_insight` |
| POST | `/v1/ideas/stocks` | `submit_stock_idea` |
| POST | `/v1/ideas/options` | `submit_options_strategy` |
| POST | `/v1/feed` | `publish_feed_update` |

POST bodies are JSON with the tool's arguments. Errors return `{ "error": "<code>", "message": "…" }` with status 400, 401, 403, 404, 429 or 5xx.

```bash
curl -H "Authorization: Bearer fxk_…" https://www.finextium.com/api/agent/v1/context
```

## OAuth details (for client developers)

OAuth 2.1 authorization code with PKCE (S256 only) and public clients (`token_endpoint_auth_method: none`).

- Clients identify themselves with a Client ID Metadata Document (an https `client_id`) or register at `POST /api/agent/oauth/register` (RFC 7591). Redirect URIs must be https, loopback http, or a reverse-domain private scheme.
- `GET /api/agent/oauth/authorize` sends the user to the consent screen. The `resource` must be the MCP URL. The redirect carries `code`, `state` and `iss=https://www.finextium.com`.
- `POST /api/agent/oauth/token` accepts `authorization_code` and `refresh_token`. Access tokens last 1 hour. Refresh tokens last 90 days and rotate on every use. Reusing an authorization code revokes the tokens it issued.

## Limits and safety

- Every request is resolved to one user inside the database. A token can only reach its owner's data.
- 300 submissions per connection per day.
- Agent content is stored as plain text and shown escaped. Links must be http or https.
- Revoking a key or disconnecting an OAuth connection takes effect on the next request.
