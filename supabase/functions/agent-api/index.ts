// ═══════════════════════════════════════════════════════════════════════════════════════════════
//  Finextium Agent API — Supabase Edge Function "agent-api"
//
//  One public surface for a user's own AI agent (Claude / Claude Duet custom connector, Claude Code,
//  Claude Desktop, or any MCP / REST client):
//
//    POST /mcp                       MCP server (Streamable HTTP, stateless JSON responses)
//    GET|POST /v1/*                  REST mirror of the same tools
//    /.well-known/oauth-*            OAuth 2.1 discovery (RFC 9728 protected resource + RFC 8414 AS)
//    POST /oauth/register            Dynamic Client Registration (RFC 7591)
//    GET  /oauth/authorize           → consent page on finextium.com (agent-connect.html), PKCE S256
//    POST /oauth/token               authorization_code / refresh_token grants
//
//  Served at https://www.finextium.com/api/agent/* through a vercel.json rewrite (the Vercel project
//  is at its 12-function cap, so this lives on Supabase). Auth = a personal key (fxk_…) or an OAuth
//  access token (fxa_…). EVERY data call is resolved to one user inside Postgres (public._agent_auth)
//  — this function never decides whose data it reads. Agents read account data and write
//  SUGGESTIONS only; there is no tool that trades, places orders or edits holdings.
// ═══════════════════════════════════════════════════════════════════════════════════════════════

const SB_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SB_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const BASE = (Deno.env.get('FX_PUBLIC_BASE') ?? 'https://www.finextium.com').replace(/\/+$/, '');
const MCP_URL = `${BASE}/api/agent/mcp`;
const PRM_URL = `${BASE}/.well-known/oauth-protected-resource/api/agent/mcp`;
const DOCS_URL = `${BASE}/docs/agent-api.md`;
const VERSION = '1.0.0';
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SCOPES = ['read', 'write', 'news'] as const;
type Scope = typeof SCOPES[number];

// deno-lint-ignore no-explicit-any
type Json = any;

class ApiError extends Error {
    constructor(public status: number, public code: string, message?: string) { super(message ?? code); }
}

const CORS: Record<string, string> = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID, X-API-Key',
    'Access-Control-Expose-Headers': 'WWW-Authenticate, Mcp-Session-Id',
    'Access-Control-Max-Age': '86400',
};

function json(body: Json, status = 200, extra: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra },
    });
}

// ── Postgres RPC (service role; the token itself is checked inside every agent_* function) ──────
const FRIENDLY: Record<string, string> = {
    invalid_token: 'The token is invalid, expired or revoked.',
    portfolio_not_found: 'No portfolio with that id in this account.',
    symbol_required: 'symbol is required.',
    invalid_symbol: 'symbol must be a plain ticker such as AAPL, BRK.B or TEVA.TA.',
    url_required: 'url is required.',
    rate_limited: 'Daily limit reached (300 submissions per connection per day).',
};
async function rpc(fn: string, args: Record<string, unknown>): Promise<Json> {
    let r: Response;
    try {
        r = await fetch(`${SB_URL}/rest/v1/rpc/${fn}`, {
            method: 'POST',
            headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(args),
            signal: AbortSignal.timeout(15000),
        });
    } catch (_e) {
        throw new ApiError(503, 'unavailable', 'The Finextium database did not respond — try again in a minute.');
    }
    const text = await r.text();
    let body: Json = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    if (!r.ok) {
        const raw = String(body?.message ?? '');
        const code = raw.split(':')[0] || 'database_error';
        if ([400, 401, 403, 404, 429].includes(r.status)) {
            let msg = FRIENDLY[code] ?? raw;
            if (code === 'insufficient_scope') {
                const s = raw.split(':')[1] ?? '';
                msg = `This connection does not have the "${s}" permission. The user can enable it in Finextium → סוכן AI → חיבור.`;
            }
            throw new ApiError(r.status, code, msg);
        }
        console.error('agent-api rpc', fn, r.status, raw.slice(0, 160));
        throw new ApiError(502, 'database_error', 'Temporary database error — try again shortly.');
    }
    return body;
}

async function fetchJson(url: string, ms: number): Promise<Json> {
    const r = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'finextium-agent-api' }, signal: AbortSignal.timeout(ms) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
}

// ── small utils ─────────────────────────────────────────────────────────────────────────────────
function b64url(bytes: Uint8Array): string {
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function randomId(n: number): string { const a = new Uint8Array(n); crypto.getRandomValues(a); return b64url(a); }
const round = (v: number, d = 2) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);
const TICKER_RE = /^[A-Z0-9][A-Z0-9.^=-]{0,14}$/;

function bearer(req: Request): string | null {
    const h = req.headers.get('authorization') ?? '';
    const m = /^Bearer\s+(.+)$/i.exec(h.trim());
    const t = (m ? m[1] : req.headers.get('x-api-key') ?? '').trim();
    return t ? t : null;
}

function unauthorized(hadToken: boolean): Response {
    const www = `Bearer resource_metadata="${PRM_URL}"` +
        (hadToken ? ', error="invalid_token", error_description="The access token is invalid, expired or revoked"' : '');
    return json({
        error: hadToken ? 'invalid_token' : 'unauthorized',
        message: hadToken
            ? 'Invalid, expired or revoked token.'
            : 'Missing bearer token. Connect through OAuth, or create a personal key in Finextium → סוכן AI → חיבור.',
    }, 401, { 'WWW-Authenticate': www });
}

// ── token → connection. Checked on EVERY request (no cache) so a revoke/rotate takes effect at once.
async function connection(token: string): Promise<{ scopes: Scope[]; who: Json }> {
    const who = await rpc('agent_whoami', { p_token: token });
    return { scopes: who.connection.scopes, who };
}

// ═════ input validation ═════
const bad = (msg: string) => new ApiError(400, 'invalid_argument', msg);
type O = Record<string, unknown>;
const V = {
    obj(v: unknown): O { if (v == null) return {}; if (typeof v !== 'object' || Array.isArray(v)) throw bad('arguments must be an object'); return v as O; },
    str(o: O, k: string, opt: { req?: boolean; max?: number; min?: number } = {}): string | undefined {
        const v = o[k];
        if (v == null || (typeof v === 'string' && v.trim() === '')) { if (opt.req) throw bad(`${k} is required`); return undefined; }
        if (typeof v !== 'string') throw bad(`${k} must be a string`);
        const s = v.trim();
        if (s.length < (opt.min ?? 1)) throw bad(`${k} is too short`);
        if (s.length > (opt.max ?? 200)) throw bad(`${k} must be at most ${opt.max ?? 200} characters`);
        return s;
    },
    num(o: O, k: string, opt: { req?: boolean; min?: number; max?: number } = {}): number | undefined {
        const v = o[k];
        if (v == null || v === '') { if (opt.req) throw bad(`${k} is required`); return undefined; }
        const n = typeof v === 'string' ? Number(v) : v;
        if (typeof n !== 'number' || !Number.isFinite(n)) throw bad(`${k} must be a number`);
        if (opt.min != null && n < opt.min) throw bad(`${k} must be ≥ ${opt.min}`);
        if (opt.max != null && n > opt.max) throw bad(`${k} must be ≤ ${opt.max}`);
        return n;
    },
    int(o: O, k: string, opt: { req?: boolean; min?: number; max?: number } = {}): number | undefined {
        const n = V.num(o, k, opt);
        if (n != null && !Number.isInteger(n)) throw bad(`${k} must be an integer`);
        return n;
    },
    en<T extends string>(o: O, k: string, values: readonly T[], opt: { req?: boolean; def?: T } = {}): T | undefined {
        const v = o[k];
        if (v == null || v === '') { if (opt.req) throw bad(`${k} is required (${values.join(' | ')})`); return opt.def; }
        if (typeof v !== 'string' || !values.includes(v as T)) throw bad(`${k} must be one of: ${values.join(', ')}`);
        return v as T;
    },
    sym(o: O, k: string, req = true): string | undefined {
        const s = V.str(o, k, { req, max: 15 });
        if (s == null) return undefined;
        const u = s.toUpperCase();
        if (!TICKER_RE.test(u)) throw bad(`${k} must be a plain ticker such as AAPL, BRK.B or TEVA.TA`);
        return u;
    },
    strList(o: O, k: string, opt: { req?: boolean; max?: number; itemMax?: number; min?: number } = {}): string[] | undefined {
        const v = o[k];
        if (v == null) { if (opt.req) throw bad(`${k} is required`); return undefined; }
        if (!Array.isArray(v)) throw bad(`${k} must be an array of strings`);
        const out = v.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean);
        if (out.length < (opt.min ?? 0)) throw bad(`${k} needs at least ${opt.min} item(s)`);
        if (out.length > (opt.max ?? 10)) throw bad(`${k} accepts at most ${opt.max ?? 10} items`);
        for (const s of out) if (s.length > (opt.itemMax ?? 400)) throw bad(`each ${k} item must be at most ${opt.itemMax ?? 400} characters`);
        return out;
    },
    url(s: string | undefined, k: string): string | undefined {
        if (s == null) return undefined;
        let u: URL;
        try { u = new URL(s); } catch { throw bad(`${k} must be a full http(s) URL`); }
        if (u.protocol !== 'https:' && u.protocol !== 'http:') throw bad(`${k} must use http or https`);
        if (s.length > 1000) throw bad(`${k} is too long`);
        return u.toString();
    },
    sources(o: O, k: string, opt: { req?: boolean } = {}): { title: string; url?: string }[] | undefined {
        const v = o[k];
        if (v == null) { if (opt.req) throw bad(`${k} is required — list where the information comes from`); return undefined; }
        if (!Array.isArray(v)) throw bad(`${k} must be an array of {title, url}`);
        if (v.length > 10) throw bad(`${k} accepts at most 10 items`);
        const out = v.map((x, i) => {
            if (typeof x === 'string') return { title: x.trim().slice(0, 200), url: /^https?:\/\//i.test(x.trim()) ? V.url(x.trim(), `${k}[${i}]`) : undefined };
            const e = V.obj(x);
            const title = V.str(e, 'title', { max: 200 }) ?? V.str(e, 'name', { max: 200 });
            const url = V.url(V.str(e, 'url', { max: 1000 }), `${k}[${i}].url`);
            if (!title && !url) throw bad(`${k}[${i}] needs a title or url`);
            return { title: title ?? new URL(url!).hostname, url };
        });
        if (opt.req && !out.length) throw bad(`${k} needs at least one source`);
        return out;
    },
    date(o: O, k: string, opt: { req?: boolean } = {}): string | undefined {
        const s = V.str(o, k, { req: opt.req, max: 40 });
        if (s == null) return undefined;
        const t = Date.parse(s);
        if (!Number.isFinite(t)) throw bad(`${k} must be an ISO date (YYYY-MM-DD) or date-time`);
        return new Date(t).toISOString();
    },
    day(o: O, k: string, req = false): string | undefined {
        const s = V.str(o, k, { req, max: 10 });
        if (s == null) return undefined;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !Number.isFinite(Date.parse(s))) throw bad(`${k} must be YYYY-MM-DD`);
        return s;
    },
};

// ═════ market data via the platform's own endpoints ═════
async function liveQuotes(tickers: string[]): Promise<Record<string, Json>> {
    const syms = [...new Set(tickers.filter((t) => /^[A-Z][A-Z0-9.^=-]{0,11}$/.test(t)))].slice(0, 90);
    const out: Record<string, Json> = {};
    const batches: string[][] = [];
    for (let i = 0; i < syms.length; i += 30) batches.push(syms.slice(i, i + 30));
    await Promise.all(batches.map(async (b) => {
        try { Object.assign(out, await fetchJson(`${BASE}/api/quote?symbols=${encodeURIComponent(b.join(','))}`, 7000)); } catch { /* quotes are best-effort */ }
    }));
    return out;
}
function attachQuotes(holdings: Json[], q: Record<string, Json>) {
    for (const h of holdings ?? []) {
        const x = q[String(h.ticker ?? '').toUpperCase()];
        if (!x || !(x.price > 0)) continue;
        h.live_price = x.price;
        h.live_change_pct = x.prevClose > 0 ? round((x.price / x.prevClose - 1) * 100) : null;
        h.quote_currency = x.currency;
        if (h.shares && String(x.currency ?? '').toUpperCase() === String(h.currency ?? '').toUpperCase()) {
            h.live_market_value = round(x.price * h.shares);
        }
    }
}

async function chainFetch(symbol: string, epoch?: number): Promise<Json> {
    const d = await fetchJson(`${BASE}/api/technicals?mode=options&symbol=${encodeURIComponent(symbol)}${epoch ? `&date=${epoch}` : ''}`, 14000)
        .catch(() => { throw new ApiError(502, 'chain_unavailable', `Could not load the ${symbol} option chain right now.`); });
    if (d?.error) throw new ApiError(400, 'chain_unavailable', String(d.error));
    if (d?.noOptions) throw new ApiError(400, 'no_options', `${symbol} has no listed options.`);
    return d;
}
async function chainFor(symbol: string, expiry?: string): Promise<Json> {
    const first = await chainFetch(symbol);
    if (!expiry || first.expiry === expiry) return first;
    const e = (first.expirations ?? []).find((x: Json) => x.date === expiry);
    if (!e) {
        const list = (first.expirations ?? []).slice(0, 14).map((x: Json) => x.date).join(', ');
        throw bad(`${symbol} has no ${expiry} expiration. Listed: ${list}${(first.expirations ?? []).length > 14 ? ', …' : ''}`);
    }
    return await chainFetch(symbol, e.epoch);
}

function fedwatchSummary(fw: Json): Json {
    if (!fw || !Array.isArray(fw.meetings)) return { unavailable: true };
    const pm = (m: Json) => m && m.pMove ? { p_cut: m.pMove.cut, p_hold: m.pMove.hold, p_hike: m.pMove.hike } : null;
    return {
        source: 'CME FedWatch method — FOMC probabilities implied by 30-Day Fed Funds futures (ZQ)',
        as_of: fw.asOf, effective_fed_funds_rate: fw.effr, target_range: fw.target,
        meetings: fw.meetings.slice(0, 6).map((m: Json) => {
            const top = (m.probs ?? []).slice().sort((a: Json, b: Json) => b.p - a.p)[0];
            return {
                date: m.date, implied_rate: m.impliedRate, expected_change_bp: m.expectedChangeBp,
                cumulative_change_bp: m.impliedCumulativeBp, ...pm(m),
                most_likely_range: top ? `${top.lower}-${top.upper}% (${Math.round(top.p * 100)}%)` : null,
                one_week_ago: pm(m.prevWeek),
            };
        }),
        regime: fw.regime ?? null,
    };
}
async function macroState(token: string): Promise<Json> {
    const [db, fw] = await Promise.all([
        rpc('agent_macro', { p_token: token }),
        fetchJson(`${BASE}/api/fred?fedwatch=1`, 10000).catch(() => null),
    ]);
    const stale = (iso?: string) => !!iso && Date.now() - Date.parse(iso) > 7 * 86400000;
    for (const k of ['crisis_indicator', 'yield_curves', 'israel_macro']) if (db?.[k]) db[k].stale = stale(db[k].updated_at);
    return { fedwatch: fedwatchSummary(fw), ...db };
}

// ═════ options strategy analysis (payoff at expiry, verified against the live chain) ═════
type Leg = { type: 'call' | 'put' | 'stock'; side: 'buy' | 'sell'; strike?: number; expiry?: string; quantity: number; premium?: number };
function payoffStats(legs: (Leg & { premium_used: number })[]) {
    const sign = (l: Leg) => (l.side === 'buy' ? 1 : -1);
    const mult = (l: Leg) => (l.type === 'stock' ? 1 : 100);
    const value = (l: Leg, S: number) => (l.type === 'stock' ? S : l.type === 'call' ? Math.max(0, S - l.strike!) : Math.max(0, l.strike! - S));
    const netCost = legs.reduce((a, l) => a + sign(l) * l.quantity * mult(l) * l.premium_used, 0);   // + = debit
    const P = (S: number) => legs.reduce((a, l) => a + sign(l) * l.quantity * mult(l) * value(l, S), 0) - netCost;
    const strikes = [...new Set(legs.filter((l) => l.type !== 'stock').map((l) => l.strike!))].sort((a, b) => a - b);
    const hi = Math.max(...strikes, ...legs.filter((l) => l.type === 'stock').map((l) => l.premium_used), 1);
    const xs = [0, ...strikes, hi * 3];
    const ys = xs.map(P);
    const slopeInf = legs.reduce((a, l) => a + (l.type === 'call' || l.type === 'stock' ? sign(l) * l.quantity * mult(l) : 0), 0);
    const be: number[] = [];
    for (let i = 0; i < xs.length - 1; i++) {
        const [x0, x1, y0, y1] = [xs[i], xs[i + 1], ys[i], ys[i + 1]];
        if (y0 === 0) be.push(x0);
        else if ((y0 < 0 && y1 > 0) || (y0 > 0 && y1 < 0)) be.push(x0 + (x1 - x0) * (-y0 / (y1 - y0)));
    }
    const finite = ys.slice(0, -1);   // the far point only matters through the slope
    const lastY = P(xs[xs.length - 2] ?? 0);
    const maxP = slopeInf > 1e-9 ? Infinity : Math.max(...finite, lastY);
    const minP = slopeInf < -1e-9 ? -Infinity : Math.min(...finite, lastY);
    return {
        net_premium: round(Math.abs(netCost)), premium_type: netCost >= 0 ? 'debit' : 'credit',
        max_profit: Number.isFinite(maxP) ? round(maxP) : 'unlimited',
        max_loss: Number.isFinite(minP) ? round(Math.abs(Math.min(minP, 0))) : 'unlimited',
        breakevens: [...new Set(be.map((b) => round(b)))],
        currency: 'USD', basis: 'P/L at expiration for the whole position (option multiplier 100).',
    };
}
function detectTemplate(legs: Leg[]): string | null {
    const opt = legs.filter((l) => l.type !== 'stock'), stock = legs.filter((l) => l.type === 'stock');
    if (!opt.length || stock.length > 1) return null;
    const q = opt[0].quantity;
    if (opt.some((l) => l.quantity !== q)) return null;
    const C = (l: Leg) => l.type === 'call', Pt = (l: Leg) => l.type === 'put', B = (l: Leg) => l.side === 'buy', S = (l: Leg) => l.side === 'sell';
    if (stock.length) {
        const st = stock[0], o = opt[0];
        if (opt.length !== 1 || st.side !== 'buy' || st.quantity !== 100 * q) return null;
        return C(o) && S(o) ? 'covered_call' : Pt(o) && B(o) ? 'protective_put' : null;
    }
    if (opt.length === 1) { const o = opt[0]; return B(o) ? (C(o) ? 'long_call' : 'long_put') : Pt(o) ? 'cash_secured_put' : null; }
    if (opt.length === 2) {
        const [a, b] = opt;
        if (a.type === b.type && a.side !== b.side && a.strike !== b.strike) {
            const buy = B(a) ? a : b, sell = B(a) ? b : a;
            if (C(a)) return buy.strike! < sell.strike! ? 'bull_call_spread' : 'bear_call_spread';
            return buy.strike! > sell.strike! ? 'bear_put_spread' : 'bull_put_spread';
        }
        return a.type !== b.type && B(a) && B(b) && a.strike === b.strike ? 'long_straddle' : null;
    }
    if (opt.length === 4) {
        const [lp, sp, sc, lc] = opt.slice().sort((x, y) => x.strike! - y.strike!);
        return Pt(lp) && B(lp) && Pt(sp) && S(sp) && C(sc) && S(sc) && C(lc) && B(lc) && sp.strike! < sc.strike! ? 'iron_condor' : null;
    }
    return null;
}

// ═════ tools ═════
type Tool = {
    name: string; title: string; description: string; scope: Scope | null;
    inputSchema: Json; annotations: Json;
    run: (token: string, a: O) => Promise<Json>;
};
const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WR = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const SRC_SCHEMA = {
    type: 'array', maxItems: 10, description: 'Where the information comes from.',
    items: { type: 'object', properties: { title: { type: 'string', maxLength: 200 }, url: { type: 'string', format: 'uri', maxLength: 1000 } }, required: ['title'] },
};

const TOOLS: Tool[] = [
    {
        name: 'get_account_context', title: 'Read the full account context', scope: 'read', annotations: RO,
        description: 'Full snapshot of the user\'s Finextium account: every portfolio with its holdings (ticker, sector, shares, cost basis, stored and live price, market value, currency), cash, sector exposure, open paper options positions, the platform risk model (beta, volatility, Sharpe, alpha, concentration, diversification per portfolio and per asset), recent transactions, and the current macro state (FOMC rate probabilities from Fed funds futures, crisis indicator, yield curves, Israeli macro, latest macro headlines). Call this first.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        run: async (token) => {
            const [ctx, macro] = await Promise.all([rpc('agent_context', { p_token: token }), macroState(token).catch(() => ({ unavailable: true }))]);
            const all = (ctx.portfolios ?? []).flatMap((p: Json) => p.holdings ?? []);
            attachQuotes(all, await liveQuotes(all.map((h: Json) => String(h.ticker ?? '').toUpperCase())));
            return {
                ...ctx, macro,
                notes: [
                    'market_value / cost_basis are in each holding\'s own currency; Tel-Aviv quotes (ILA) are in agorot.',
                    'Options positions are a paper book — they are not included in portfolio_value or cash.',
                    'Submit suggestions with add_position_insight, submit_stock_idea, submit_options_strategy, publish_feed_update. Nothing you do trades or edits holdings.',
                ],
            };
        },
    },
    {
        name: 'get_portfolio', title: 'Read one portfolio in detail', scope: 'read', annotations: RO,
        description: 'One portfolio in detail: holdings with live prices, sector exposure, the last 50 transactions, open and recently closed paper options positions, and the insights already saved on its positions (by the user and by agents).',
        inputSchema: { type: 'object', properties: { portfolio_id: { type: 'integer', description: 'id from get_account_context' } }, required: ['portfolio_id'], additionalProperties: false },
        run: async (token, a) => {
            const pid = V.int(a, 'portfolio_id', { req: true, min: 1 })!;
            const p = await rpc('agent_portfolio', { p_token: token, p_portfolio_id: pid });
            attachQuotes(p.holdings ?? [], await liveQuotes((p.holdings ?? []).map((h: Json) => String(h.ticker ?? '').toUpperCase())));
            return p;
        },
    },
    {
        name: 'get_macro_state', title: 'Read the macro state', scope: 'read', annotations: RO,
        description: 'Current macro picture: FOMC decision probabilities for the next meetings (CME FedWatch method from Fed funds futures, with the week-ago comparison), the platform crisis indicator, US and Israeli yield curves, Israeli macro indicators, the economic calendar and the latest curated macro headlines. Each block carries updated_at and a stale flag.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        run: async (token) => await macroState(token),
    },
    {
        name: 'get_options_chain', title: 'Read an option chain', scope: 'read', annotations: { ...RO, openWorldHint: true },
        description: 'Live option chain for one underlying and expiration (bid, ask, mid, implied volatility re-solved from the mid, delta, open interest, volume), the list of expirations, historical volatility and valuation. Use it before submit_options_strategy so strikes and expirations are real.',
        inputSchema: {
            type: 'object', additionalProperties: false, required: ['symbol'],
            properties: {
                symbol: { type: 'string', description: 'US-listed ticker, e.g. AAPL' },
                expiry: { type: 'string', description: 'YYYY-MM-DD; omit for the expiration nearest ~35 days' },
                strikes_around: { type: 'integer', minimum: 4, maximum: 40, default: 12, description: 'strikes on each side of the spot price' },
            },
        },
        run: async (_token, a) => {
            const sym = V.sym(a, 'symbol')!;
            const n = V.int(a, 'strikes_around', { min: 4, max: 40 }) ?? 12;
            const ch = await chainFor(sym, V.day(a, 'expiry'));
            const near = (arr: Json[]) => {
                const s = (arr ?? []).slice().sort((x, y) => x.k - y.k);
                const i = s.findIndex((c) => c.k >= ch.price);
                const mid = i < 0 ? s.length : i;
                return s.slice(Math.max(0, mid - n), mid + n).map((c) => ({ strike: c.k, bid: c.bid, ask: c.ask, mid: c.mid, iv: c.iv, delta: c.delta, open_interest: c.oi, volume: c.vol, contract: c.cs }));
            };
            return {
                symbol: sym, underlying_price: ch.price, expiry: ch.expiry, days_to_expiry: ch.dte,
                expirations: (ch.expirations ?? []).map((e: Json) => e.date), hv20: ch.hv20, hv60: ch.hv60, valuation: ch.val,
                calls: near(ch.calls), puts: near(ch.puts),
                note: 'Prices are per share; one contract = 100 shares.',
            };
        },
    },
    {
        name: 'add_position_insight', title: 'Save an insight on a position', scope: 'write', annotations: WR,
        description: 'Save an analysis, note or conclusion on a position the user already holds. It appears on that holding in the portfolio and in the AI Agent inbox, tagged as agent content, for the user to approve, pin or dismiss. The symbol must be held (in portfolio_id if given).',
        inputSchema: {
            type: 'object', additionalProperties: false, required: ['symbol', 'title', 'body'],
            properties: {
                symbol: { type: 'string' },
                portfolio_id: { type: 'integer', description: 'optional — attach to one portfolio only' },
                title: { type: 'string', maxLength: 200 },
                body: { type: 'string', maxLength: 8000, description: 'the analysis (plain text, line breaks allowed)' },
                stance: { type: 'string', enum: ['add', 'hold', 'trim', 'exit', 'watch'] },
                confidence: { type: 'integer', minimum: 0, maximum: 100 },
                horizon: { type: 'string', maxLength: 60 },
                sources: SRC_SCHEMA,
            },
        },
        run: async (token, a) => {
            const item = {
                symbol: V.sym(a, 'symbol'), portfolio_id: V.int(a, 'portfolio_id', { min: 1 }),
                title: V.str(a, 'title', { req: true, max: 200 }), body: V.str(a, 'body', { req: true, max: 8000 }),
                data: {
                    stance: V.en(a, 'stance', ['add', 'hold', 'trim', 'exit', 'watch'] as const),
                    confidence: V.int(a, 'confidence', { min: 0, max: 100 }),
                    horizon: V.str(a, 'horizon', { max: 60 }), sources: V.sources(a, 'sources'),
                },
            };
            const r = await rpc('agent_item_add', { p_token: token, p_kind: 'position_insight', p_item: item });
            return { ok: true, id: r.id, message: 'Saved. The user sees it on the position and in the AI Agent inbox.' };
        },
    },
    {
        name: 'submit_stock_idea', title: 'Submit a stock idea', scope: 'write', annotations: WR,
        description: 'Submit an investment idea for the coming period: symbol, thesis, direction, time horizon, key risks, catalysts and sources. The platform records the price at submission so the idea can be tracked. Shown to the user as an AI Agent suggestion.',
        inputSchema: {
            type: 'object', additionalProperties: false, required: ['symbol', 'thesis', 'horizon', 'key_risks', 'sources'],
            properties: {
                symbol: { type: 'string' },
                title: { type: 'string', maxLength: 200, description: 'short headline (defaults to symbol + direction)' },
                thesis: { type: 'string', maxLength: 8000 },
                direction: { type: 'string', enum: ['long', 'short'], default: 'long' },
                horizon: { type: 'string', maxLength: 60, description: 'e.g. "1-3 months"' },
                key_risks: { type: 'array', items: { type: 'string', maxLength: 400 }, minItems: 1, maxItems: 10 },
                catalysts: { type: 'array', items: { type: 'string', maxLength: 400 }, maxItems: 10 },
                target_price: { type: 'number', exclusiveMinimum: 0 },
                entry_zone: { type: 'string', maxLength: 80 },
                conviction: { type: 'integer', minimum: 0, maximum: 100 },
                sources: { ...SRC_SCHEMA, minItems: 1 },
            },
        },
        run: async (token, a) => {
            const sym = V.sym(a, 'symbol')!;
            const direction = V.en(a, 'direction', ['long', 'short'] as const, { def: 'long' })!;
            const horizon = V.str(a, 'horizon', { req: true, max: 60 })!;
            const q = (await liveQuotes([sym]))[sym];
            const item = {
                symbol: sym,
                title: V.str(a, 'title', { max: 200 }) ?? `${sym} — ${direction === 'long' ? 'Long' : 'Short'} · ${horizon}`,
                body: V.str(a, 'thesis', { req: true, max: 8000 }),
                data: {
                    direction, horizon,
                    key_risks: V.strList(a, 'key_risks', { req: true, min: 1, max: 10 }),
                    catalysts: V.strList(a, 'catalysts', { max: 10 }),
                    target_price: V.num(a, 'target_price', { min: 0.0001 }),
                    entry_zone: V.str(a, 'entry_zone', { max: 80 }),
                    conviction: V.int(a, 'conviction', { min: 0, max: 100 }),
                    sources: V.sources(a, 'sources', { req: true }),
                    price_at_submission: q?.price ?? null, quote_currency: q?.currency ?? null,
                },
            };
            const r = await rpc('agent_item_add', { p_token: token, p_kind: 'stock_idea', p_item: item });
            return { ok: true, id: r.id, already_held: r.related_to_holdings, price_at_submission: q?.price ?? null };
        },
    },
    {
        name: 'submit_options_strategy', title: 'Submit an options strategy', scope: 'write', annotations: { ...WR, openWorldHint: true },
        description: 'Submit an options strategy idea suited to the period and market regime: name, legs (calls/puts/stock, buy/sell, strike, expiry, quantity), rationale. The platform verifies every strike and expiry against the live chain, fills missing premiums with the current mid, and computes net debit/credit, max profit, max loss and breakevens itself (returned to you). The user can open it in the platform\'s strategy builder; nothing is executed.',
        inputSchema: {
            type: 'object', additionalProperties: false, required: ['symbol', 'strategy_name', 'legs', 'rationale'],
            properties: {
                symbol: { type: 'string' },
                strategy_name: { type: 'string', maxLength: 80, description: 'e.g. "Bull Call Spread"' },
                legs: {
                    type: 'array', minItems: 1, maxItems: 6,
                    items: {
                        type: 'object', required: ['type', 'side', 'quantity'],
                        properties: {
                            type: { type: 'string', enum: ['call', 'put', 'stock'] },
                            side: { type: 'string', enum: ['buy', 'sell'] },
                            strike: { type: 'number', description: 'required for calls/puts' },
                            expiry: { type: 'string', description: 'YYYY-MM-DD (required for calls/puts unless top-level expiry is set)' },
                            quantity: { type: 'integer', minimum: 1, description: 'contracts for options, shares for stock' },
                            premium: { type: 'number', minimum: 0, description: 'per share; omit to use the live mid' },
                        },
                    },
                },
                expiry: { type: 'string', description: 'YYYY-MM-DD default expiry for option legs' },
                rationale: { type: 'string', maxLength: 8000 },
                market_view: { type: 'string', maxLength: 200, description: 'e.g. "moderately bullish, IV rich"' },
                horizon: { type: 'string', maxLength: 60 },
                max_profit: { type: 'number', description: 'your own estimate (the platform also computes it)' },
                max_loss: { type: 'number', description: 'your own estimate (the platform also computes it)' },
                sources: SRC_SCHEMA,
            },
        },
        run: async (token, a) => {
            const sym = V.sym(a, 'symbol')!;
            const defExp = V.day(a, 'expiry');
            if (!Array.isArray(a.legs) || !a.legs.length || a.legs.length > 6) throw bad('legs must be an array of 1-6 legs');
            const legs: Leg[] = (a.legs as unknown[]).map((x, i) => {
                const l = V.obj(x);
                const type = V.en(l, 'type', ['call', 'put', 'stock'] as const, { req: true })!;
                const leg: Leg = {
                    type, side: V.en(l, 'side', ['buy', 'sell'] as const, { req: true })!,
                    quantity: V.int(l, 'quantity', { req: true, min: 1, max: type === 'stock' ? 100000 : 500 })!,
                    premium: V.num(l, 'premium', { min: 0, max: 100000 }),
                };
                if (type !== 'stock') {
                    leg.strike = V.num(l, 'strike', { req: true, min: 0.01 });
                    leg.expiry = V.day(l, 'expiry') ?? defExp;
                    if (!leg.expiry) throw bad(`legs[${i}].expiry is required (or set a top-level expiry)`);
                }
                return leg;
            });
            const exps = [...new Set(legs.filter((l) => l.type !== 'stock').map((l) => l.expiry!))];
            if (exps.length > 3) throw bad('at most 3 different expirations');
            // Verify against the live chain.
            const chains: Record<string, Json> = {};
            let chainNote: string | null = null;
            try { for (const e of exps) chains[e] = await chainFor(sym, e); }
            catch (e) { if (e instanceof ApiError && (e.code === 'invalid_argument' || e.code === 'no_options')) throw e; chainNote = (e as Error).message; }
            const any = Object.values(chains)[0];
            const spot: number | null = any?.price ?? (await liveQuotes([sym]))[sym]?.price ?? null;
            let allVerified = exps.length === 0 || Object.keys(chains).length === exps.length;
            const priced = legs.map((l) => {
                if (l.type === 'stock') return { ...l, premium_used: l.premium ?? spot ?? 0, verified: spot != null };
                const ch = chains[l.expiry!];
                const c = ch ? (l.type === 'call' ? ch.calls : ch.puts).find((x: Json) => Math.abs(x.k - l.strike!) < 1e-6) : null;
                if (ch && !c) throw bad(`${sym} ${l.expiry} has no ${l.strike} ${l.type}. Call get_options_chain to see the listed strikes.`);
                if (!c) allVerified = false;
                const prem = l.premium ?? (c ? c.mid : null);
                return {
                    ...l, premium_used: prem ?? 0, verified: !!c,
                    bid: c?.bid ?? null, ask: c?.ask ?? null, mid: c?.mid ?? null, iv: c?.iv ?? null, delta: c?.delta ?? null, contract: c?.cs ?? null,
                    premium_missing: prem == null,
                };
            });
            const missing = priced.some((l: Json) => l.premium_missing);
            const computed = exps.length <= 1 && !missing ? payoffStats(priced as (Leg & { premium_used: number })[]) : null;
            const agentMax = V.num(a, 'max_profit'), agentLoss = V.num(a, 'max_loss');
            const data = {
                strategy_name: V.str(a, 'strategy_name', { req: true, max: 80 }),
                platform_template: detectTemplate(legs),
                expiry: exps.length === 1 ? exps[0] : exps.sort()[0] ?? null,
                expirations: exps, underlying_price: spot,
                legs: priced.map((l: Json) => ({ type: l.type, side: l.side, strike: l.strike ?? null, expiry: l.expiry ?? null, quantity: l.quantity,
                    premium: round(l.premium_used, 3), bid: l.bid ?? null, ask: l.ask ?? null, iv: l.iv ?? null, delta: l.delta ?? null,
                    verified: l.verified, contract: l.contract ?? null })),
                computed, chain_verified: allVerified && !chainNote,
                chain_note: chainNote ?? (exps.length > 1 ? 'Multiple expirations — P/L at expiry is not defined; open it in the builder for a full model.' : missing ? 'Some premiums were unavailable — P/L not computed.' : null),
                agent_stated: (agentMax != null || agentLoss != null) ? { max_profit: agentMax ?? null, max_loss: agentLoss ?? null } : null,
                market_view: V.str(a, 'market_view', { max: 200 }), horizon: V.str(a, 'horizon', { max: 60 }),
                sources: V.sources(a, 'sources'),
            };
            const item = { symbol: sym, title: `${sym} — ${data.strategy_name}`, body: V.str(a, 'rationale', { req: true, max: 8000 }), data };
            const r = await rpc('agent_item_add', { p_token: token, p_kind: 'options_strategy', p_item: item });
            return { ok: true, id: r.id, platform_analysis: computed, chain_verified: data.chain_verified, note: data.chain_note, legs: data.legs };
        },
    },
    {
        name: 'get_platform_news', title: 'Read the platform news & alerts', scope: 'news', annotations: RO,
        description: 'What the platform already collected for this user: material press releases / SEC filings on their holdings, curated macro headlines, sector catalyst cards, and what is already in the user\'s updates feed (to avoid duplicates).',
        inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 } }, additionalProperties: false },
        run: async (token, a) => await rpc('agent_news', { p_token: token, p_limit: V.int(a, 'limit', { min: 1, max: 50 }) ?? 20 }),
    },
    {
        name: 'publish_feed_update', title: 'Publish a market update to the feed', scope: 'news', annotations: WR,
        description: 'Publish a relevant economic / market news item you found on the web to the user\'s updates feed: title, short summary, source link, publication date and a 0-100 relevance score for the user\'s positions. The platform marks items that touch tickers the user holds. Duplicate URLs (30 days) are ignored.',
        inputSchema: {
            type: 'object', additionalProperties: false, required: ['title', 'summary', 'url', 'published_at', 'relevance'],
            properties: {
                title: { type: 'string', maxLength: 200 },
                summary: { type: 'string', maxLength: 4000 },
                url: { type: 'string', format: 'uri' },
                source: { type: 'string', maxLength: 80, description: 'publisher name' },
                published_at: { type: 'string', description: 'ISO date or date-time' },
                relevance: { type: 'integer', minimum: 0, maximum: 100 },
                tickers: { type: 'array', items: { type: 'string' }, maxItems: 10 },
                category: { type: 'string', enum: ['macro', 'company', 'sector', 'market', 'policy', 'earnings'] },
            },
        },
        run: async (token, a) => {
            const url = V.url(V.str(a, 'url', { req: true, max: 1000 }), 'url')!;
            const pub = V.date(a, 'published_at', { req: true })!;
            if (Date.parse(pub) > Date.now() + 36 * 3600000) throw bad('published_at is in the future');
            const tickers = (V.strList(a, 'tickers', { max: 10, itemMax: 15 }) ?? []).map((t) => t.toUpperCase()).filter((t) => TICKER_RE.test(t));
            const item = {
                title: V.str(a, 'title', { req: true, max: 200 }), body: V.str(a, 'summary', { req: true, max: 4000 }), url,
                relevance: V.int(a, 'relevance', { req: true, min: 0, max: 100 }), tickers,
                data: { source: V.str(a, 'source', { max: 80 }) ?? new URL(url).hostname.replace(/^www\./, ''), published_at: pub,
                    category: V.en(a, 'category', ['macro', 'company', 'sector', 'market', 'policy', 'earnings'] as const), tickers },
            };
            const r = await rpc('agent_item_add', { p_token: token, p_kind: 'news', p_item: item });
            return { ok: true, id: r.id, duplicate: r.duplicate, related_to_holdings: r.related_to_holdings, held_tickers: r.held_tickers };
        },
    },
    {
        name: 'list_my_submissions', title: 'List my submissions and their status', scope: null, annotations: RO,
        description: 'Everything in the user\'s AI Agent inbox (newest first) with its status — new, approved or dismissed — and whether it is pinned. Use it to avoid duplicates and to learn what the user found useful.',
        inputSchema: {
            type: 'object', additionalProperties: false,
            properties: {
                kind: { type: 'string', enum: ['position_insight', 'stock_idea', 'options_strategy', 'news'] },
                status: { type: 'string', enum: ['new', 'approved', 'dismissed'] },
                limit: { type: 'integer', minimum: 1, maximum: 100, default: 30 },
            },
        },
        run: async (token, a) => await rpc('agent_items_list', {
            p_token: token,
            p_kind: V.en(a, 'kind', ['position_insight', 'stock_idea', 'options_strategy', 'news'] as const) ?? null,
            p_status: V.en(a, 'status', ['new', 'approved', 'dismissed'] as const) ?? null,
            p_limit: V.int(a, 'limit', { min: 1, max: 100 }) ?? 30,
        }),
    },
];
const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

const INSTRUCTIONS = [
    'Finextium is the user\'s personal portfolio and market-analysis platform (Hebrew, right-to-left UI).',
    'Start with get_account_context. Focus on fundamentals, macro, risk, options and market news — not technical analysis.',
    'Everything you submit (position insights, stock ideas, options strategies, feed updates) is shown to the user as a suggestion tagged "AI Agent" for them to approve, pin or dismiss. No tool trades, places orders or changes holdings, and none ever will without the user acting in the app.',
    'Write titles and text in Hebrew unless the user asks otherwise. Ground claims in sources and include links. Check list_my_submissions to avoid duplicates.',
].join(' ');

// ═════ MCP (JSON-RPC 2.0 over Streamable HTTP, stateless, JSON responses) ═════
async function handleMcp(req: Request): Promise<Response> {
    const token = bearer(req);
    if (!token) return unauthorized(false);
    let conn: { scopes: Scope[]; who: Json };
    try { conn = await connection(token); }
    catch (e) { if (e instanceof ApiError && e.status === 401) return unauthorized(true); throw e; }

    let msg: Json;
    try { msg = await req.json(); }
    catch { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }
    const batch = Array.isArray(msg) ? msg : [msg];
    if (!batch.length) return json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }, 400);
    const out: Json[] = [];
    for (const m of batch) {
        const r = await handleRpc(m, token, conn);
        if (r instanceof Response) return r;          // auth failure mid-call → HTTP 401 so the client refreshes
        if (r) out.push(r);
    }
    if (!out.length) return new Response(null, { status: 202, headers: CORS });
    return json(Array.isArray(msg) ? out : out[0]);
}

async function handleRpc(m: Json, token: string, conn: { scopes: Scope[]; who: Json }): Promise<Json | Response | null> {
    if (!m || typeof m !== 'object' || m.jsonrpc !== '2.0' || typeof m.method !== 'string') {
        return { jsonrpc: '2.0', id: m?.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const id = m.id;
    if (id === undefined || id === null) return null;   // notification (e.g. notifications/initialized)
    const ok = (result: Json) => ({ jsonrpc: '2.0', id, result });
    const err = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
    switch (m.method) {
        case 'initialize': {
            const asked = m.params?.protocolVersion;
            return ok({
                protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
                capabilities: { tools: { listChanged: false } },
                serverInfo: { name: 'finextium', title: 'Finextium', version: VERSION, websiteUrl: BASE },
                instructions: INSTRUCTIONS,
            });
        }
        case 'ping': return ok({});
        case 'tools/list':
            return ok({
                tools: TOOLS.filter((t) => !t.scope || conn.scopes.includes(t.scope)).map((t) => ({
                    name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: { title: t.title, ...t.annotations },
                })),
            });
        case 'resources/list': return ok({ resources: [] });
        case 'resources/templates/list': return ok({ resourceTemplates: [] });
        case 'prompts/list': return ok({ prompts: [] });
        case 'tools/call': {
            const name = m.params?.name;
            const tool = typeof name === 'string' ? TOOL_BY_NAME.get(name) : undefined;
            if (!tool) return err(-32602, `Unknown tool: ${String(name)}`);
            const text = (s: string, isError = false) => ok({ content: [{ type: 'text', text: s }], isError });
            if (tool.scope && !conn.scopes.includes(tool.scope)) {
                return text(`This connection does not have the "${tool.scope}" permission. Ask the user to enable it in Finextium → סוכן AI → חיבור.`, true);
            }
            try {
                const res = await tool.run(token, V.obj(m.params?.arguments));
                return text(JSON.stringify(res));
            } catch (e) {
                if (e instanceof ApiError) {
                    if (e.status === 401) return unauthorized(true);
                    return text(`Error (${e.code}): ${e.message}`, true);
                }
                console.error('agent-api tool', name, (e as Error)?.message);
                return text('Unexpected server error — try again.', true);
            }
        }
        default: return err(-32601, `Method not found: ${m.method}`);
    }
}

// ═════ REST mirror ═════
async function handleRest(req: Request, path: string, url: URL): Promise<Response> {
    const token = bearer(req);
    if (!token) return unauthorized(false);
    const q = Object.fromEntries(url.searchParams.entries());
    const body = async (): Promise<O> => { try { return V.obj(await req.json()); } catch (e) { if (e instanceof ApiError) throw e; throw bad('request body must be JSON'); } };
    const run = async (name: string, a: O) => {
        const t = TOOL_BY_NAME.get(name)!;
        return json(await t.run(token, a));
    };
    try {
        const G = req.method === 'GET', P = req.method === 'POST';
        if (G && path === '/v1/whoami') return json(await rpc('agent_whoami', { p_token: token }));
        if (G && path === '/v1/context') return await run('get_account_context', {});
        const pm = /^\/v1\/portfolios\/(\d+)$/.exec(path);
        if (G && pm) return await run('get_portfolio', { portfolio_id: Number(pm[1]) });
        if (G && path === '/v1/macro') return await run('get_macro_state', {});
        if (G && path === '/v1/options/chain') return await run('get_options_chain', { symbol: q.symbol, expiry: q.expiry, strikes_around: q.strikes_around });
        if (G && path === '/v1/news') return await run('get_platform_news', { limit: q.limit });
        if (G && path === '/v1/items') return await run('list_my_submissions', { kind: q.kind, status: q.status, limit: q.limit });
        if (P && path === '/v1/insights') return await run('add_position_insight', await body());
        if (P && path === '/v1/ideas/stocks') return await run('submit_stock_idea', await body());
        if (P && path === '/v1/ideas/options') return await run('submit_options_strategy', await body());
        if (P && path === '/v1/feed') return await run('publish_feed_update', await body());
        return json({ error: 'not_found', message: `No route ${req.method} ${path}. See ${DOCS_URL}` }, 404);
    } catch (e) {
        if (e instanceof ApiError) {
            if (e.status === 401) return unauthorized(true);
            return json({ error: e.code, message: e.message }, e.status);
        }
        throw e;
    }
}

// ═════ OAuth 2.1 authorization server ═════
const protectedResourceMetadata = () => ({
    resource: MCP_URL,
    authorization_servers: [BASE],
    scopes_supported: SCOPES,
    bearer_methods_supported: ['header'],
    resource_name: 'Finextium',
    resource_documentation: DOCS_URL,
});
const authServerMetadata = () => ({
    issuer: BASE,
    authorization_endpoint: `${BASE}/api/agent/oauth/authorize`,
    token_endpoint: `${BASE}/api/agent/oauth/token`,
    registration_endpoint: `${BASE}/api/agent/oauth/register`,
    scopes_supported: SCOPES,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    service_documentation: DOCS_URL,
});

function oauthError(status: number, error: string, description?: string): Response {
    return json({ error, ...(description ? { error_description: description } : {}) }, status, { Pragma: 'no-cache' });
}

function validRedirect(u: unknown): u is string {
    if (typeof u !== 'string' || u.length > 500) return false;
    let x: URL;
    try { x = new URL(u); } catch { return false; }
    if (x.hash) return false;
    if (x.protocol === 'https:') return true;
    if (x.protocol === 'http:') return ['localhost', '127.0.0.1', '[::1]'].includes(x.hostname);
    // RFC 8252 private-use schemes for native apps (reverse-domain, e.g. com.example.app:/cb)
    const scheme = x.protocol.slice(0, -1);
    return /^[a-z][a-z0-9+-]*(\.[a-z0-9+-]+)+$/.test(scheme);
}

function isPublicHost(h: string): boolean {
    if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return false;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':') || h.startsWith('[')) return false;   // no IP literals
    return h.includes('.');
}

// Client ID Metadata Document: the client_id IS an https URL serving the client's metadata.
async function fetchClientMetadata(clientId: string): Promise<Json | null> {
    let u: URL;
    try { u = new URL(clientId); } catch { return null; }
    if (u.protocol !== 'https:' || (u.port && u.port !== '443') || !isPublicHost(u.hostname) || u.username || u.password || u.hash) return null;
    try {
        const r = await fetch(u.toString(), { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(5000) });
        if (!r.ok) return null;
        const text = await r.text();
        if (text.length > 20000) return null;
        const doc = JSON.parse(text);
        if (!doc || doc.client_id !== clientId) return null;
        const uris = Array.isArray(doc.redirect_uris) ? doc.redirect_uris.filter(validRedirect) : [];
        if (!uris.length || uris.length > 10) return null;
        return { client_id: clientId, kind: 'cimd', client_name: typeof doc.client_name === 'string' ? doc.client_name.slice(0, 120) : u.hostname,
            client_uri: typeof doc.client_uri === 'string' ? doc.client_uri.slice(0, 500) : null, redirect_uris: uris };
    } catch { return null; }
}

async function resolveClient(clientId: string): Promise<Json | null> {
    if (/^https:\/\//i.test(clientId)) {
        const cached = await rpc('agent_oauth_client_get', { p_client_id: clientId });
        if (cached && Date.now() - Date.parse(cached.refreshed_at) < 6 * 3600000) return cached;
        const doc = await fetchClientMetadata(clientId);
        if (!doc) return cached ?? null;
        await rpc('agent_oauth_client_upsert', { p_client_id: clientId, p_kind: 'cimd', p_name: doc.client_name, p_uri: doc.client_uri, p_redirects: doc.redirect_uris });
        return doc;
    }
    if (!/^fxc_[A-Za-z0-9_-]{16,40}$/.test(clientId)) return null;
    return await rpc('agent_oauth_client_get', { p_client_id: clientId });
}

async function oauthRegister(req: Request): Promise<Response> {
    let b: Json;
    try { b = await req.json(); } catch { return oauthError(400, 'invalid_client_metadata', 'JSON body required'); }
    const uris = Array.isArray(b?.redirect_uris) ? b.redirect_uris : [];
    if (!uris.length || uris.length > 10 || !uris.every(validRedirect)) {
        return oauthError(400, 'invalid_redirect_uri', 'redirect_uris must be https URLs, loopback http URLs or private-use schemes (max 10)');
    }
    const grants = Array.isArray(b.grant_types) ? b.grant_types : ['authorization_code'];
    if (!grants.includes('authorization_code')) return oauthError(400, 'invalid_client_metadata', 'authorization_code grant required');
    const name = typeof b.client_name === 'string' && b.client_name.trim() ? b.client_name.trim().slice(0, 120) : 'MCP client';
    const clientUri = typeof b.client_uri === 'string' && /^https:\/\//.test(b.client_uri) ? b.client_uri.slice(0, 500) : null;
    const id = 'fxc_' + randomId(18);
    await rpc('agent_oauth_client_upsert', { p_client_id: id, p_kind: 'dcr', p_name: name, p_uri: clientUri, p_redirects: uris });
    return json({
        client_id: id, client_id_issued_at: Math.floor(Date.now() / 1000), client_name: name, client_uri: clientUri ?? undefined,
        redirect_uris: uris, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
        token_endpoint_auth_method: 'none', scope: SCOPES.join(' '),
    }, 201);
}

function htmlPage(title: string, text: string, status = 400): Response {
    const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
    const html = `<!DOCTYPE html><html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Finextium — ${esc(title)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0f1420;color:#e6ebf5;font-family:Heebo,Assistant,system-ui,sans-serif}main{max-width:420px;padding:32px;text-align:center}h1{font-size:20px;margin:0 0 10px}p{color:#a7b2c6;line-height:1.7;margin:0}a{color:#5ad1ff}</style></head>
<body><main><h1>${esc(title)}</h1><p>${esc(text)}</p><p style="margin-top:18px"><a href="${BASE}/">חזרה ל-Finextium</a></p></main></body></html>`;
    return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'", 'X-Frame-Options': 'DENY' } });
}

function resourceOk(r: string): boolean {
    try {
        const u = new URL(r);
        const host = u.hostname.replace(/^www\./, '');
        const base = new URL(BASE).hostname.replace(/^www\./, '');
        return u.protocol === 'https:' && host === base && /^\/api\/agent(\/mcp)?\/?$/.test(u.pathname);
    } catch { return false; }
}

async function oauthAuthorize(url: URL): Promise<Response> {
    const p = url.searchParams;
    const clientId = p.get('client_id');
    if (!clientId) return htmlPage('בקשת חיבור לא תקינה', 'חסר מזהה לקוח (client_id) בבקשה. הוסף את המחבר מחדש ב-Claude.');
    const client = await resolveClient(clientId).catch(() => null);
    if (!client) return htmlPage('הלקוח לא מוכר', 'האפליקציה שביקשה את החיבור לא רשומה. הסר את המחבר והוסף אותו מחדש.');
    const ru = p.get('redirect_uri') ?? (client.redirect_uris.length === 1 ? client.redirect_uris[0] : null);
    if (!ru || !client.redirect_uris.includes(ru)) return htmlPage('כתובת חזרה לא תואמת', 'כתובת החזרה שבבקשה לא תואמת את רישום האפליקציה, לכן החיבור נעצר.');
    const state = p.get('state');
    const back = (params: Record<string, string>) => {
        const t = new URL(ru);
        for (const [k, v] of Object.entries(params)) t.searchParams.set(k, v);
        if (state != null) t.searchParams.set('state', state);
        t.searchParams.set('iss', BASE);
        return new Response(null, { status: 302, headers: { Location: t.toString(), 'Cache-Control': 'no-store' } });
    };
    if (p.get('response_type') !== 'code') return back({ error: 'unsupported_response_type' });
    const cc = p.get('code_challenge') ?? '';
    if (p.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(cc)) {
        return back({ error: 'invalid_request', error_description: 'PKCE with S256 is required' });
    }
    const resource = p.get('resource');
    if (resource && !resourceOk(resource)) return back({ error: 'invalid_target', error_description: 'unknown resource' });
    const scopes = (p.get('scope') ?? '').split(/[\s+]+/).filter((s) => (SCOPES as readonly string[]).includes(s));
    let reqId: string;
    try {
        reqId = await rpc('agent_oauth_request_create', {
            p_client_id: clientId, p_redirect_uri: ru, p_code_challenge: cc, p_scopes: scopes,
            p_state: state, p_resource: resource ?? MCP_URL,
        });
    } catch (_e) {
        return back({ error: 'server_error', error_description: 'could not start the authorization' });
    }
    return new Response(null, { status: 302, headers: { Location: `${BASE}/agent-connect.html?req=${encodeURIComponent(reqId)}`, 'Cache-Control': 'no-store' } });
}

async function oauthToken(req: Request): Promise<Response> {
    const ct = req.headers.get('content-type') ?? '';
    let params: URLSearchParams;
    try {
        if (ct.includes('application/json')) {
            const b = await req.json();
            params = new URLSearchParams(Object.entries(b ?? {}).map(([k, v]) => [k, String(v)]));
        } else params = new URLSearchParams(await req.text());
    } catch { return oauthError(400, 'invalid_request', 'unreadable body'); }
    let clientId = params.get('client_id');
    const auth = req.headers.get('authorization') ?? '';
    if (!clientId && /^Basic\s+/i.test(auth)) {
        try { clientId = decodeURIComponent(atob(auth.replace(/^Basic\s+/i, '')).split(':')[0]); } catch { /* ignore */ }
    }
    const grant = params.get('grant_type');
    let r: Json;
    if (grant === 'authorization_code') {
        r = await rpc('agent_oauth_exchange', { p_code: params.get('code'), p_verifier: params.get('code_verifier'), p_client_id: clientId, p_redirect_uri: params.get('redirect_uri') });
    } else if (grant === 'refresh_token') {
        r = await rpc('agent_oauth_refresh', { p_refresh: params.get('refresh_token'), p_client_id: clientId });
    } else {
        return oauthError(400, 'unsupported_grant_type');
    }
    if (r?.error) return json(r, 400, { Pragma: 'no-cache' });
    return json(r, 200, { Pragma: 'no-cache' });
}

// ═════ router ═════
Deno.serve(async (req: Request) => {
    const url = new URL(req.url);
    const path = (url.pathname.replace(/^\/functions\/v1/, '').replace(/^\/agent-api/, '') || '/').replace(/\/{2,}/g, '/');
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    try {
        if (path.startsWith('/.well-known/oauth-protected-resource')) return json(protectedResourceMetadata(), 200, { 'Cache-Control': 'public, max-age=3600' });
        if (path.startsWith('/.well-known/oauth-authorization-server')) return json(authServerMetadata(), 200, { 'Cache-Control': 'public, max-age=3600' });
        if (path === '/oauth/register') return req.method === 'POST' ? await oauthRegister(req) : oauthError(405, 'invalid_request', 'POST only');
        if (path === '/oauth/authorize') return req.method === 'GET' ? await oauthAuthorize(url) : oauthError(405, 'invalid_request', 'GET only');
        if (path === '/oauth/token') return req.method === 'POST' ? await oauthToken(req) : oauthError(405, 'invalid_request', 'POST only');
        if (path === '/mcp' || path === '/mcp/') {
            if (req.method === 'POST') return await handleMcp(req);
            return new Response(null, { status: 405, headers: { ...CORS, Allow: 'POST, OPTIONS' } });   // no SSE stream: JSON responses only
        }
        if (path.startsWith('/v1/')) return await handleRest(req, path, url);
        if (path === '/' || path === '/health') {
            return json({ name: 'Finextium Agent API', version: VERSION, mcp: MCP_URL, rest: `${BASE}/api/agent/v1`, docs: DOCS_URL });
        }
        return json({ error: 'not_found' }, 404);
    } catch (e) {
        if (e instanceof ApiError) return json({ error: e.code, message: e.message }, e.status);
        console.error('agent-api', (e as Error)?.message);
        return json({ error: 'server_error', message: 'Unexpected error — try again.' }, 500);
    }
});
