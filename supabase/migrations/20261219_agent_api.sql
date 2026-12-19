-- ═══════════════════════════════════════════════════════════════════════════════════════════════
--  Finextium Agent API — lets each user connect their own AI agent (Claude / Claude Duet via a
--  custom MCP connector, or any MCP/REST client) to THEIR account only.
--
--  • agent_tokens         personal API keys (fxk_…) and OAuth connections (fxa_…/fxr_…). Only the
--                         SHA-256 of a token is stored; the plaintext is shown to the user once.
--  • agent_oauth_clients  OAuth clients (Dynamic Client Registration + Client ID Metadata Documents).
--  • agent_oauth_requests pending consent requests + their one-time authorization codes (PKCE S256).
--  • agent_items          everything an agent submits (position insights, stock ideas, options
--                         strategies, web updates) + the user's own position notes (author='user').
--
--  Isolation: every agent_* function takes the raw token, resolves it to ONE user_id inside Postgres
--  (_agent_auth) and filters every query by that id. Token-taking functions are executable by
--  service_role only (the agent-api Edge Function); the user-session functions use auth.uid().
--  Agents can only READ account data and WRITE suggestions — no trading, no portfolio changes.
-- ═══════════════════════════════════════════════════════════════════════════════════════════════

-- ── helpers ─────────────────────────────────────────────────────────────────────────────────────
create or replace function public._agent_sha256(t text) returns text
language sql immutable set search_path = '' as
$$ select encode(extensions.digest(convert_to(t, 'UTF8'), 'sha256'), 'hex') $$;

create or replace function public._agent_b64url(b bytea) returns text
language sql immutable set search_path = '' as
$$ select translate(encode(b, 'base64'), E'+/=\n', '-_') $$;

create or replace function public._agent_random(n int) returns text
language sql volatile set search_path = '' as
$$ select public._agent_b64url(extensions.gen_random_bytes(n)) $$;

-- ── tables ──────────────────────────────────────────────────────────────────────────────────────
create table if not exists public.agent_tokens (
    id                  uuid primary key default gen_random_uuid(),
    user_id             uuid not null references auth.users(id) on delete cascade,
    kind                text not null default 'personal' check (kind in ('personal', 'oauth')),
    name                text not null check (char_length(name) between 1 and 60),
    token_prefix        text not null,
    token_hash          text not null unique,
    scopes              text[] not null check (cardinality(scopes) > 0 and scopes <@ array['read', 'write', 'news']::text[]),
    client_id           text,
    client_name         text,
    oauth_request_id    text,
    refresh_hash        text unique,
    refresh_expires_at  timestamptz,
    expires_at          timestamptz,
    created_at          timestamptz not null default now(),
    rotated_at          timestamptz,
    last_used_at        timestamptz,
    revoked_at          timestamptz,
    writes_day          date,
    writes_count        integer not null default 0
);
create index if not exists agent_tokens_user_idx on public.agent_tokens (user_id, created_at desc);
alter table public.agent_tokens enable row level security;     -- no policies: functions only
revoke all on public.agent_tokens from anon, authenticated;

create table if not exists public.agent_oauth_clients (
    client_id      text primary key,
    kind           text not null check (kind in ('dcr', 'cimd')),
    client_name    text check (client_name is null or char_length(client_name) <= 120),
    client_uri     text,
    redirect_uris  text[] not null check (cardinality(redirect_uris) between 1 and 10),
    created_at     timestamptz not null default now(),
    refreshed_at   timestamptz not null default now()
);
alter table public.agent_oauth_clients enable row level security;
revoke all on public.agent_oauth_clients from anon, authenticated;

create table if not exists public.agent_oauth_requests (
    id               text primary key,
    client_id        text not null,
    redirect_uri     text not null,
    code_challenge   text not null,
    scopes           text[] not null,
    state            text,
    resource         text,
    created_at       timestamptz not null default now(),
    expires_at       timestamptz not null default now() + interval '15 minutes',
    user_id          uuid references auth.users(id) on delete cascade,
    approved_scopes  text[],
    code_hash        text unique,
    code_expires_at  timestamptz,
    used_at          timestamptz,
    denied_at        timestamptz
);
alter table public.agent_oauth_requests enable row level security;
revoke all on public.agent_oauth_requests from anon, authenticated;

create table if not exists public.agent_items (
    id            bigint generated always as identity primary key,
    user_id       uuid not null default auth.uid() references auth.users(id) on delete cascade,
    token_id      uuid references public.agent_tokens(id) on delete set null,
    author        text not null default 'agent' check (author in ('agent', 'user')),
    agent_name    text,
    kind          text not null check (kind in ('position_insight', 'stock_idea', 'options_strategy', 'news')),
    portfolio_id  bigint references public.portfolios(id) on delete cascade,
    symbol        text check (symbol is null or symbol ~ '^[A-Z0-9][A-Z0-9.^=-]{0,14}$'),
    title         text not null check (char_length(title) between 1 and 200),
    body          text check (body is null or char_length(body) <= 8000),
    data          jsonb not null default '{}'::jsonb check (jsonb_typeof(data) = 'object' and pg_column_size(data) <= 32768),
    url           text check (url is null or (url ~* '^https?://[^[:space:]]+$' and char_length(url) <= 1000)),
    relevance     smallint check (relevance is null or relevance between 0 and 100),
    related_held  boolean not null default false,
    status        text not null default 'new' check (status in ('new', 'approved', 'dismissed')),
    pinned        boolean not null default false,
    created_at    timestamptz not null default now(),
    updated_at    timestamptz not null default now()
);
create index if not exists agent_items_user_idx on public.agent_items (user_id, created_at desc);
create index if not exists agent_items_user_symbol_idx on public.agent_items (user_id, symbol);
create index if not exists agent_items_news_url_idx on public.agent_items (user_id, url) where kind = 'news';
alter table public.agent_items enable row level security;

drop policy if exists agent_items_select_own on public.agent_items;
create policy agent_items_select_own on public.agent_items for select to authenticated
    using ((select auth.uid()) = user_id);
drop policy if exists agent_items_update_own on public.agent_items;
create policy agent_items_update_own on public.agent_items for update to authenticated
    using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
drop policy if exists agent_items_delete_own on public.agent_items;
create policy agent_items_delete_own on public.agent_items for delete to authenticated
    using ((select auth.uid()) = user_id);
-- The user's OWN position notes (shown as "אני", never as agent content).
drop policy if exists agent_items_insert_note on public.agent_items;
create policy agent_items_insert_note on public.agent_items for insert to authenticated
    with check ((select auth.uid()) = user_id and author = 'user' and token_id is null and kind = 'position_insight'
        and (portfolio_id is null or exists (select 1 from public.portfolios p where p.id = portfolio_id and p.user_id = (select auth.uid()))));

-- Column-level privileges: the owner may triage (status / pinned) but not rewrite agent content.
revoke all on public.agent_items from anon, authenticated;
grant select, delete on public.agent_items to authenticated;
grant update (status, pinned, updated_at) on public.agent_items to authenticated;
grant insert (user_id, author, kind, portfolio_id, symbol, title, body, data) on public.agent_items to authenticated;

do $$ begin
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'agent_items') then
        alter publication supabase_realtime add table public.agent_items;
    end if;
end $$;

-- ── token resolution (the single gate every agent call goes through) ───────────────────────────
-- PTxxx SQLSTATEs map to HTTP xxx in PostgREST.
create or replace function public._agent_auth(p_token text, p_scope text default null)
returns public.agent_tokens
language plpgsql security definer set search_path = public as $$
declare t public.agent_tokens;
begin
    if p_token is null or char_length(p_token) < 20 or char_length(p_token) > 200 then
        raise exception 'invalid_token' using errcode = 'PT401';
    end if;
    select * into t from public.agent_tokens where token_hash = public._agent_sha256(p_token);
    if not found or t.revoked_at is not null or (t.expires_at is not null and t.expires_at <= now()) then
        raise exception 'invalid_token' using errcode = 'PT401';
    end if;
    if p_scope is not null and not (p_scope = any (t.scopes)) then
        raise exception 'insufficient_scope:%', p_scope using errcode = 'PT403';
    end if;
    -- At most one write per 10 minutes per token (no steady write churn on the shared pool).
    if t.last_used_at is null or t.last_used_at < now() - interval '10 minutes' then
        update public.agent_tokens set last_used_at = now() where id = t.id;
    end if;
    return t;
end $$;

-- ── user-session token management (Settings → "סוכן AI" → חיבור) ──────────────────────────────
create or replace function public._agent_clean_scopes(p_scopes text[]) returns text[]
language sql immutable set search_path = '' as
$$ select coalesce(array(select distinct s from unnest(p_scopes) s where s in ('read', 'write', 'news') order by 1), '{}'::text[]) $$;

create or replace function public.agent_token_create(p_name text, p_scopes text[], p_expires_days int default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); sc text[]; tok text; rid uuid;
begin
    if uid is null then raise exception 'not_authenticated' using errcode = 'PT401'; end if;
    sc := public._agent_clean_scopes(p_scopes);
    if cardinality(sc) = 0 then raise exception 'invalid_scopes' using errcode = 'PT400'; end if;
    if p_name is null or char_length(btrim(p_name)) not between 1 and 60 then raise exception 'invalid_name' using errcode = 'PT400'; end if;
    if p_expires_days is not null and (p_expires_days < 1 or p_expires_days > 366) then raise exception 'invalid_expiry' using errcode = 'PT400'; end if;
    if (select count(*) from public.agent_tokens where user_id = uid and kind = 'personal' and revoked_at is null) >= 10 then
        raise exception 'too_many_tokens' using errcode = 'PT400';
    end if;
    tok := 'fxk_' || public._agent_random(32);
    insert into public.agent_tokens (user_id, kind, name, token_prefix, token_hash, scopes, expires_at)
    values (uid, 'personal', btrim(p_name), left(tok, 12), public._agent_sha256(tok), sc,
            case when p_expires_days is null then null else now() + make_interval(days => p_expires_days) end)
    returning id into rid;
    return jsonb_build_object('id', rid, 'token', tok, 'prefix', left(tok, 12), 'scopes', sc);
end $$;

create or replace function public.agent_token_list()
returns table (id uuid, kind text, name text, token_prefix text, scopes text[], client_name text,
               created_at timestamptz, rotated_at timestamptz, last_used_at timestamptz,
               expires_at timestamptz, refresh_expires_at timestamptz, revoked_at timestamptz)
language sql stable security definer set search_path = public as $$
    select t.id, t.kind, t.name, t.token_prefix, t.scopes, t.client_name, t.created_at, t.rotated_at,
           t.last_used_at, t.expires_at, t.refresh_expires_at, t.revoked_at
    from public.agent_tokens t
    where t.user_id = auth.uid()
      and (t.revoked_at is null or t.revoked_at > now() - interval '30 days')
    order by (t.revoked_at is not null), t.created_at desc
    limit 60
$$;

create or replace function public.agent_token_revoke(p_id uuid)
returns boolean language plpgsql security definer set search_path = public as $$
begin
    if auth.uid() is null then raise exception 'not_authenticated' using errcode = 'PT401'; end if;
    update public.agent_tokens set revoked_at = now(), refresh_hash = null
    where id = p_id and user_id = auth.uid() and revoked_at is null;
    return found;
end $$;

create or replace function public.agent_token_rotate(p_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare tok text; t public.agent_tokens;
begin
    if auth.uid() is null then raise exception 'not_authenticated' using errcode = 'PT401'; end if;
    tok := 'fxk_' || public._agent_random(32);
    update public.agent_tokens set token_hash = public._agent_sha256(tok), token_prefix = left(tok, 12), rotated_at = now()
    where id = p_id and user_id = auth.uid() and kind = 'personal' and revoked_at is null
    returning * into t;
    if not found then raise exception 'not_found' using errcode = 'PT404'; end if;
    return jsonb_build_object('id', t.id, 'token', tok, 'prefix', t.token_prefix, 'scopes', t.scopes);
end $$;

create or replace function public.agent_token_set_scopes(p_id uuid, p_scopes text[])
returns text[] language plpgsql security definer set search_path = public as $$
declare sc text[] := public._agent_clean_scopes(p_scopes);
begin
    if auth.uid() is null then raise exception 'not_authenticated' using errcode = 'PT401'; end if;
    if cardinality(sc) = 0 then raise exception 'invalid_scopes' using errcode = 'PT400'; end if;
    update public.agent_tokens set scopes = sc where id = p_id and user_id = auth.uid() and revoked_at is null;
    if not found then raise exception 'not_found' using errcode = 'PT404'; end if;
    return sc;
end $$;

-- ── read model builders (internal) ─────────────────────────────────────────────────────────────
create or replace function public._agent_portfolio_json(p_pid bigint, p_detail boolean)
returns jsonb language sql stable security definer set search_path = public as $$
    select jsonb_build_object(
        'id', pf.id, 'name', pf.name, 'risk_profile', coalesce(pf.risk_label, pf.risk),
        'portfolio_value', pf.portfolio_value, 'initial_investment', pf.initial_investment,
        'cash', jsonb_build_object('usd', pf.cash_usd, 'ils', pf.cash_ils),
        'target_mix', jsonb_build_object('stock_pct', pf.stock_pct, 'bond_pct', pf.bond_pct),
        'created_at', pf.created_at, 'updated_at', pf.updated_at,
        'holdings', coalesce((
            select jsonb_agg(jsonb_build_object(
                'ticker', h.ticker, 'name', h.name, 'type', h.type, 'asset_class', h.asset_class, 'sector', h.sector,
                'shares', h.shares, 'cost_basis', h.cost_basis, 'last_price', h.price, 'previous_close', h.previous_close,
                'market_value', h.value, 'currency', h.currency, 'allocation_pct', h.allocation_pct,
                'buy_date', h.buy_date, 'bond_type', h.bond_type) order by h.value desc nulls last)
            from public.holdings h where h.portfolio_id = pf.id), '[]'::jsonb),
        'sector_exposure', coalesce((
            select jsonb_agg(jsonb_build_object('sector', s.sector, 'market_value', round(s.v::numeric, 2),
                   'pct', case when s.tot > 0 then round((100 * s.v / s.tot)::numeric, 2) end) order by s.v desc)
            from (select coalesce(nullif(h.sector, ''), 'Other') as sector, sum(coalesce(h.value, 0)) as v,
                         sum(sum(coalesce(h.value, 0))) over () as tot
                  from public.holdings h where h.portfolio_id = pf.id group by 1) s), '[]'::jsonb),
        'options_positions', coalesce((
            select jsonb_agg(jsonb_build_object('id', o.id, 'symbol', o.symbol, 'strategy', o.strategy, 'legs', o.legs,
                   'quantity', o.quantity, 'open_value', o.open_value, 'underlying_at_open', o.underlying_open,
                   'expiry', o.expiry, 'status', o.status, 'opened_at', o.opened_at, 'closed_at', o.closed_at,
                   'realized_pnl', o.realized_pnl) order by o.opened_at desc)
            from public.options_positions o
            where o.portfolio_id = pf.id and (o.status = 'open' or (p_detail and o.closed_at > now() - interval '180 days'))), '[]'::jsonb)
    ) || case when p_detail then jsonb_build_object(
        'transactions', coalesce((
            select jsonb_agg(x.j order by x.created_at desc) from (
                select tr.created_at, jsonb_build_object('date', tr.created_at, 'type', tr.type, 'ticker', tr.ticker, 'name', tr.name,
                       'asset_type', tr.asset_type, 'shares', tr.shares, 'price', tr.price, 'total', tr.total,
                       'currency', tr.currency, 'realized_pnl', tr.realized_pnl, 'description', tr.description) as j
                from public.transactions tr where tr.portfolio_id = pf.id order by tr.created_at desc limit 50) x), '[]'::jsonb),
        'position_insights', coalesce((
            select jsonb_agg(x.j order by x.created_at desc) from (
                select i.created_at, jsonb_build_object('id', i.id, 'author', i.author, 'agent_name', i.agent_name, 'symbol', i.symbol,
                       'title', i.title, 'body', i.body, 'data', i.data, 'status', i.status, 'pinned', i.pinned, 'created_at', i.created_at) as j
                from public.agent_items i
                where i.user_id = pf.user_id and i.kind = 'position_insight'
                  and (i.portfolio_id = pf.id or (i.portfolio_id is null and exists (
                        select 1 from public.holdings h where h.portfolio_id = pf.id and upper(h.ticker) = i.symbol)))
                order by i.created_at desc limit 40) x), '[]'::jsonb)
    ) else '{}'::jsonb end
    from public.portfolios pf where pf.id = p_pid
$$;

create or replace function public._agent_risk_json(p_uid uuid)
returns jsonb language sql stable security definer set search_path = public as $$
    select case when m is null then null else jsonb_build_object(
        'note', 'Computed by the platform from ~1y of daily closes; refreshed when the user opens the app (see as_of).',
        'as_of', m->>'asOf', 'risk_free_rate', m->'rf', 'market_expected_return', m->'rm',
        'market', jsonb_build_object('symbol', m->>'marketSymbol', 'label', m->>'marketLabel', 'volatility', m->'marketVol', 'sharpe', m->'marketSharpe'),
        'portfolios', case when jsonb_typeof(m->'portfolios') = 'array' then (
            select jsonb_agg(jsonb_build_object('portfolio_id', p->'id', 'name', p->>'name', 'beta', p->'beta', 'volatility', p->'vol',
                   'sharpe', p->'sharpe', 'alpha', p->'alpha', 'expected_return', p->'expReturn', 'risk_score', p->'riskScore',
                   'risk_label', p->>'riskLabel', 'hhi_concentration', p->'hhi', 'top_weight', p->'topWeight',
                   'avg_correlation', p->'avgCorr', 'diversification_score', p->'divScore', 'risky_pct', p->'riskyPct',
                   'total_value', p->'totalValue', 'model_score', p->'modelScore'))
            from jsonb_array_elements(m->'portfolios') p) end,
        'assets', case when jsonb_typeof(m->'assets') = 'object' then (
            select jsonb_agg(jsonb_build_object('ticker', a->>'ticker', 'sector', a->>'sector', 'beta', a->'beta', 'volatility', a->'vol',
                   'sharpe', a->'sharpe', 'expected_return', a->'expReturn', 'required_return', a->'requiredReturn',
                   'corr_to_market', a->'corrToMarket', 'recommendation', a->>'recommendation'))
            from jsonb_each(m->'assets') e(k, a)) end
    ) end
    from (select (select uc.value->'model' from public.user_cache uc where uc.user_id = p_uid and uc.key = 'risk_model') as m) s
$$;

-- ── agent read endpoints ────────────────────────────────────────────────────────────────────────
create or replace function public.agent_whoami(p_token text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare t public.agent_tokens;
begin
    t := public._agent_auth(p_token, null);
    return jsonb_build_object(
        'connection', jsonb_build_object('name', t.name, 'kind', t.kind, 'client', t.client_name, 'scopes', t.scopes, 'created_at', t.created_at),
        'account', (select jsonb_build_object('display_name', coalesce(nullif(p.full_name, ''), p.username)) from public.profiles p where p.id = t.user_id),
        'portfolios', (select count(*) from public.portfolios where user_id = t.user_id));
end $$;

create or replace function public.agent_context(p_token text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare t public.agent_tokens;
begin
    t := public._agent_auth(p_token, 'read');
    return jsonb_build_object(
        'as_of', now(),
        'account', (select jsonb_build_object('display_name', coalesce(nullif(p.full_name, ''), p.username)) from public.profiles p where p.id = t.user_id),
        'portfolios', coalesce((select jsonb_agg(public._agent_portfolio_json(pf.id, false) order by pf.id) from public.portfolios pf where pf.user_id = t.user_id), '[]'::jsonb),
        'unassigned_options_positions', coalesce((
            select jsonb_agg(jsonb_build_object('id', o.id, 'symbol', o.symbol, 'strategy', o.strategy, 'legs', o.legs, 'quantity', o.quantity,
                   'open_value', o.open_value, 'expiry', o.expiry, 'opened_at', o.opened_at))
            from public.options_positions o where o.user_id = t.user_id and o.portfolio_id is null and o.status = 'open'), '[]'::jsonb),
        'risk_model', public._agent_risk_json(t.user_id),
        'recent_transactions', coalesce((
            select jsonb_agg(x.j order by x.created_at desc) from (
                select tr.created_at, jsonb_build_object('date', tr.created_at, 'portfolio_id', tr.portfolio_id, 'type', tr.type, 'ticker', tr.ticker,
                       'shares', tr.shares, 'price', tr.price, 'total', tr.total, 'currency', tr.currency, 'realized_pnl', tr.realized_pnl) as j
                from public.transactions tr join public.portfolios pf on pf.id = tr.portfolio_id
                where pf.user_id = t.user_id order by tr.created_at desc limit 15) x), '[]'::jsonb),
        'agent_submissions', (select jsonb_build_object('new', count(*) filter (where status = 'new'),
                   'approved', count(*) filter (where status = 'approved'), 'dismissed', count(*) filter (where status = 'dismissed'))
            from public.agent_items where user_id = t.user_id and author = 'agent'));
end $$;

create or replace function public.agent_portfolio(p_token text, p_portfolio_id bigint)
returns jsonb language plpgsql security definer set search_path = public as $$
declare t public.agent_tokens;
begin
    t := public._agent_auth(p_token, 'read');
    if not exists (select 1 from public.portfolios where id = p_portfolio_id and user_id = t.user_id) then
        raise exception 'portfolio_not_found' using errcode = 'PT404';
    end if;
    return public._agent_portfolio_json(p_portfolio_id, true);
end $$;

create or replace function public.agent_macro(p_token text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare t public.agent_tokens;
begin
    t := public._agent_auth(p_token, 'read');
    return jsonb_build_object(
        'crisis_indicator', (select jsonb_build_object('score', c.score, 'label', c.label, 'assessment_he', c.assessment_he,
                'components', c.parts, 'updated_at', c.created_at) from public.crisis_indicator c order by c.created_at desc limit 1),
        'yield_curves', (select jsonb_build_object('data', y.data, 'updated_at', y.updated_at) from public.yield_curve y order by y.updated_at desc limit 1),
        'israel_macro', (select jsonb_build_object('data', i.data, 'updated_at', i.updated_at) from public.il_macro i order by i.updated_at desc limit 1),
        'economic_calendar', (select jsonb_agg(jsonb_build_object('key', e.key, 'payload', e.payload, 'updated_at', e.updated_at)) from public.econ_calendar e),
        'macro_headlines', coalesce((select jsonb_agg(x.j order by x.created_at desc) from (
                select m.created_at, jsonb_build_object('headline_he', m.headline_he, 'headline_en', m.headline_en, 'tag', m.tag,
                       'source', m.source, 'url', m.url, 'published_at', m.published_at) as j
                from public.macro_updates m order by m.created_at desc limit 15) x), '[]'::jsonb));
end $$;

create or replace function public.agent_news(p_token text, p_limit int default 20)
returns jsonb language plpgsql security definer set search_path = public as $$
declare t public.agent_tokens; n int := least(greatest(coalesce(p_limit, 20), 1), 50);
begin
    t := public._agent_auth(p_token, 'news');
    return jsonb_build_object(
        'portfolio_alerts', coalesce((select jsonb_agg(x.j order by x.ts desc) from (
                select coalesce(a.published_at, a.created_at) as ts, jsonb_build_object('portfolio_id', a.portfolio_id, 'ticker', a.ticker,
                       'company', a.company, 'category', a.category, 'sentiment', a.sentiment, 'material', a.materiality,
                       'summary_he', a.summary_he, 'headline_en', a.headline_en, 'source', a.source, 'url', a.source_url,
                       'published_at', a.published_at) as j
                from public.portfolio_alerts a where a.user_id = t.user_id
                order by coalesce(a.published_at, a.created_at) desc limit n) x), '[]'::jsonb),
        'macro_headlines', coalesce((select jsonb_agg(x.j order by x.created_at desc) from (
                select m.created_at, jsonb_build_object('headline_he', m.headline_he, 'headline_en', m.headline_en, 'tag', m.tag,
                       'source', m.source, 'url', m.url, 'published_at', m.published_at) as j
                from public.macro_updates m order by m.created_at desc limit n) x), '[]'::jsonb),
        'sector_catalysts', coalesce((select jsonb_agg(x.j order by x.created_at desc) from (
                select c.created_at, jsonb_build_object('sector', c.sector_name, 'thesis', c.thesis, 'stage', c.stage_score,
                       'media_saturation', c.media_saturation, 'created_at', c.created_at) as j
                from public.catalyst_cards c order by c.created_at desc limit 5) x), '[]'::jsonb),
        'already_in_feed', coalesce((select jsonb_agg(x.j order by x.created_at desc) from (
                select i.created_at, jsonb_build_object('title', i.title, 'url', i.url, 'created_at', i.created_at) as j
                from public.agent_items i where i.user_id = t.user_id and i.kind = 'news'
                order by i.created_at desc limit 30) x), '[]'::jsonb));
end $$;

create or replace function public.agent_items_list(p_token text, p_kind text default null, p_status text default null, p_limit int default 30)
returns jsonb language plpgsql security definer set search_path = public as $$
declare t public.agent_tokens; n int := least(greatest(coalesce(p_limit, 30), 1), 100);
begin
    t := public._agent_auth(p_token, null);
    return coalesce((select jsonb_agg(x.j order by x.created_at desc) from (
        select i.created_at, jsonb_build_object('id', i.id, 'kind', i.kind, 'author', i.author, 'agent_name', i.agent_name,
               'portfolio_id', i.portfolio_id, 'symbol', i.symbol, 'title', i.title, 'status', i.status, 'pinned', i.pinned,
               'related_to_holdings', i.related_held, 'url', i.url, 'created_at', i.created_at) as j
        from public.agent_items i
        where i.user_id = t.user_id and (p_kind is null or i.kind = p_kind) and (p_status is null or i.status = p_status)
        order by i.created_at desc limit n) x), '[]'::jsonb);
end $$;

-- ── agent write endpoint (suggestions only) ─────────────────────────────────────────────────────
create or replace function public.agent_item_add(p_token text, p_kind text, p_item jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
    t public.agent_tokens; v_sym text; v_pid bigint; v_title text; v_body text; v_url text; v_rel int;
    v_tickers text[]; v_held_list text[]; v_held boolean; v_existing bigint; v_n int; v_id bigint;
begin
    if p_kind is null or p_kind not in ('position_insight', 'stock_idea', 'options_strategy', 'news') then
        raise exception 'invalid_kind' using errcode = 'PT400';
    end if;
    t := public._agent_auth(p_token, case when p_kind = 'news' then 'news' else 'write' end);
    if p_item is null or jsonb_typeof(p_item) <> 'object' then raise exception 'invalid_item' using errcode = 'PT400'; end if;

    v_title := btrim(p_item->>'title');
    if v_title is null or char_length(v_title) not between 1 and 200 then raise exception 'invalid_title: 1-200 characters' using errcode = 'PT400'; end if;
    v_body := nullif(btrim(p_item->>'body'), '');
    if v_body is not null and char_length(v_body) > 8000 then raise exception 'body_too_long: max 8000 characters' using errcode = 'PT400'; end if;

    v_sym := nullif(upper(btrim(p_item->>'symbol')), '');
    if v_sym is not null and v_sym !~ '^[A-Z0-9][A-Z0-9.^=-]{0,14}$' then raise exception 'invalid_symbol' using errcode = 'PT400'; end if;
    if p_kind <> 'news' and v_sym is null then raise exception 'symbol_required' using errcode = 'PT400'; end if;

    if jsonb_typeof(p_item->'portfolio_id') = 'number' then
        v_pid := (p_item->>'portfolio_id')::bigint;
        if not exists (select 1 from public.portfolios where id = v_pid and user_id = t.user_id) then
            raise exception 'portfolio_not_found' using errcode = 'PT404';
        end if;
    end if;

    v_url := nullif(btrim(p_item->>'url'), '');
    if v_url is not null and (v_url !~* '^https?://[^[:space:]]+$' or char_length(v_url) > 1000) then
        raise exception 'invalid_url: http(s) only' using errcode = 'PT400';
    end if;
    if p_kind = 'news' and v_url is null then raise exception 'url_required' using errcode = 'PT400'; end if;
    if jsonb_typeof(p_item->'relevance') = 'number' then
        v_rel := least(greatest(round((p_item->>'relevance')::numeric)::int, 0), 100);
    end if;

    select coalesce(array_agg(distinct upper(btrim(x))), '{}') into v_tickers
    from jsonb_array_elements_text(case when jsonb_typeof(p_item->'tickers') = 'array' then p_item->'tickers' else '[]'::jsonb end) x
    where upper(btrim(x)) ~ '^[A-Z0-9][A-Z0-9.^=-]{0,14}$';
    if v_sym is not null then v_tickers := array_append(v_tickers, v_sym); end if;

    -- Which of those tickers the user actually holds (stocks in a portfolio or an open options position).
    select coalesce(array_agg(distinct tk), '{}') into v_held_list from (
        select tk from unnest(v_tickers) tk
        where exists (select 1 from public.holdings h join public.portfolios pf on pf.id = h.portfolio_id
                      where pf.user_id = t.user_id and (v_pid is null or pf.id = v_pid)
                        and (upper(h.ticker) = tk or regexp_replace(upper(h.ticker), '\.TA$', '') = tk))
           or exists (select 1 from public.options_positions o
                      where o.user_id = t.user_id and o.status = 'open' and (v_pid is null or o.portfolio_id = v_pid) and upper(o.symbol) = tk)
    ) s;
    v_held := cardinality(v_held_list) > 0;

    if p_kind = 'position_insight' and not (v_sym = any (v_held_list)) then
        raise exception 'symbol_not_held: % is not a position in %', v_sym,
            case when v_pid is null then 'any of the user''s portfolios' else 'portfolio ' || v_pid end using errcode = 'PT400';
    end if;

    if p_kind = 'news' then
        select id into v_existing from public.agent_items
        where user_id = t.user_id and kind = 'news' and url = v_url and created_at > now() - interval '30 days' limit 1;
        if v_existing is not null then
            return jsonb_build_object('id', v_existing, 'duplicate', true, 'related_to_holdings', v_held, 'held_tickers', to_jsonb(v_held_list));
        end if;
    end if;

    update public.agent_tokens
       set writes_count = case when writes_day = current_date then writes_count + 1 else 1 end, writes_day = current_date
     where id = t.id returning writes_count into v_n;
    if v_n > 300 then raise exception 'rate_limited: 300 submissions per connection per day' using errcode = 'PT429'; end if;

    insert into public.agent_items (user_id, token_id, author, agent_name, kind, portfolio_id, symbol, title, body, data, url, relevance, related_held)
    values (t.user_id, t.id, 'agent', left(coalesce(t.client_name, t.name), 60), p_kind, v_pid, v_sym, v_title, v_body,
            case when jsonb_typeof(p_item->'data') = 'object' then p_item->'data' else '{}'::jsonb end, v_url, v_rel, v_held)
    returning id into v_id;
    return jsonb_build_object('id', v_id, 'duplicate', false, 'related_to_holdings', v_held, 'held_tickers', to_jsonb(v_held_list));
end $$;

-- ── OAuth 2.1 authorization server (for Claude custom connectors / Claude Duet) ────────────────
create or replace function public.agent_oauth_client_upsert(p_client_id text, p_kind text, p_name text, p_uri text, p_redirects text[])
returns void language sql security definer set search_path = public as $$
    insert into public.agent_oauth_clients (client_id, kind, client_name, client_uri, redirect_uris)
    values (p_client_id, p_kind, left(p_name, 120), left(p_uri, 500), p_redirects)
    on conflict (client_id) do update
        set client_name = excluded.client_name, client_uri = excluded.client_uri,
            redirect_uris = excluded.redirect_uris, refreshed_at = now()
        where public.agent_oauth_clients.kind = excluded.kind
$$;

create or replace function public.agent_oauth_client_get(p_client_id text)
returns jsonb language sql stable security definer set search_path = public as $$
    select to_jsonb(c) from public.agent_oauth_clients c where c.client_id = p_client_id
$$;

create or replace function public.agent_oauth_request_create(p_client_id text, p_redirect_uri text, p_code_challenge text,
                                                             p_scopes text[], p_state text, p_resource text)
returns text language plpgsql security definer set search_path = public as $$
declare rid text; sc text[] := public._agent_clean_scopes(p_scopes);
begin
    if not exists (select 1 from public.agent_oauth_clients where client_id = p_client_id and p_redirect_uri = any (redirect_uris)) then
        raise exception 'invalid_client' using errcode = 'PT400';
    end if;
    if p_code_challenge is null or p_code_challenge !~ '^[A-Za-z0-9_-]{43}$' then raise exception 'invalid_code_challenge' using errcode = 'PT400'; end if;
    if cardinality(sc) = 0 then sc := array['news', 'read', 'write']; end if;
    delete from public.agent_oauth_requests where created_at < now() - interval '1 day';
    rid := public._agent_random(24);
    insert into public.agent_oauth_requests (id, client_id, redirect_uri, code_challenge, scopes, state, resource)
    values (rid, p_client_id, p_redirect_uri, p_code_challenge, sc, left(p_state, 1000), left(p_resource, 500));
    return rid;
end $$;

-- Consent screen (logged-in user, agent-connect.html)
create or replace function public.agent_oauth_request_get(p_id text)
returns jsonb language sql stable security definer set search_path = public as $$
    select jsonb_build_object(
        'client_name', coalesce(c.client_name, r.client_id), 'client_kind', c.kind, 'client_uri', c.client_uri,
        'redirect_host', substring(r.redirect_uri from '^[A-Za-z][A-Za-z0-9+.-]*://([^/:?#]+)'),
        'scopes', r.scopes, 'expired', r.expires_at < now(),
        'status', case when r.code_hash is not null then 'used' when r.denied_at is not null then 'denied' else 'pending' end)
    from public.agent_oauth_requests r left join public.agent_oauth_clients c on c.client_id = r.client_id
    where r.id = p_id and auth.uid() is not null
$$;

create or replace function public.agent_oauth_request_approve(p_id text, p_scopes text[])
returns jsonb language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); r public.agent_oauth_requests; sc text[]; code text;
begin
    if uid is null then raise exception 'not_authenticated' using errcode = 'PT401'; end if;
    select * into r from public.agent_oauth_requests where id = p_id for update;
    if not found or r.expires_at < now() or r.code_hash is not null or r.denied_at is not null then
        raise exception 'request_expired' using errcode = 'PT400';
    end if;
    sc := array(select s from unnest(public._agent_clean_scopes(p_scopes)) s where s = any (r.scopes) order by 1);
    if cardinality(sc) = 0 then raise exception 'no_scopes' using errcode = 'PT400'; end if;
    code := public._agent_random(32);
    update public.agent_oauth_requests
       set user_id = uid, approved_scopes = sc, code_hash = public._agent_sha256(code), code_expires_at = now() + interval '10 minutes'
     where id = p_id;
    return jsonb_build_object('redirect_uri', r.redirect_uri, 'code', code, 'state', r.state);
end $$;

create or replace function public.agent_oauth_request_deny(p_id text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r public.agent_oauth_requests;
begin
    if auth.uid() is null then raise exception 'not_authenticated' using errcode = 'PT401'; end if;
    update public.agent_oauth_requests set denied_at = now()
     where id = p_id and code_hash is null and denied_at is null returning * into r;
    if not found then raise exception 'request_expired' using errcode = 'PT400'; end if;
    return jsonb_build_object('redirect_uri', r.redirect_uri, 'state', r.state);
end $$;

-- Token endpoint (Edge Function). Returns {error} instead of raising so a replayed code can revoke
-- the tokens it already produced (RFC 6749 §10.5) without that revocation being rolled back.
create or replace function public.agent_oauth_exchange(p_code text, p_verifier text, p_client_id text, p_redirect_uri text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r public.agent_oauth_requests; cname text; acc text; ref text;
begin
    if p_code is null or char_length(p_code) > 200 then return jsonb_build_object('error', 'invalid_grant'); end if;
    select * into r from public.agent_oauth_requests where code_hash = public._agent_sha256(p_code) for update;
    if not found then return jsonb_build_object('error', 'invalid_grant'); end if;
    if r.used_at is not null then
        update public.agent_tokens set revoked_at = now(), refresh_hash = null where oauth_request_id = r.id and revoked_at is null;
        return jsonb_build_object('error', 'invalid_grant', 'error_description', 'authorization code already used');
    end if;
    if r.code_expires_at < now() or r.client_id <> coalesce(p_client_id, '')
       or (p_redirect_uri is not null and p_redirect_uri <> r.redirect_uri) then
        return jsonb_build_object('error', 'invalid_grant');
    end if;
    if p_verifier is null or char_length(p_verifier) not between 43 and 128
       or public._agent_b64url(extensions.digest(convert_to(p_verifier, 'UTF8'), 'sha256')) <> r.code_challenge then
        return jsonb_build_object('error', 'invalid_grant', 'error_description', 'PKCE verification failed');
    end if;
    update public.agent_oauth_requests set used_at = now() where id = r.id;
    select client_name into cname from public.agent_oauth_clients where client_id = r.client_id;
    acc := 'fxa_' || public._agent_random(32);
    ref := 'fxr_' || public._agent_random(32);
    insert into public.agent_tokens (user_id, kind, name, token_prefix, token_hash, scopes, client_id, client_name,
                                     oauth_request_id, refresh_hash, refresh_expires_at, expires_at)
    values (r.user_id, 'oauth', left(coalesce(nullif(cname, ''), 'Claude'), 60), left(acc, 12), public._agent_sha256(acc),
            r.approved_scopes, r.client_id, left(coalesce(nullif(cname, ''), 'Claude'), 60), r.id,
            public._agent_sha256(ref), now() + interval '90 days', now() + interval '1 hour');
    return jsonb_build_object('access_token', acc, 'token_type', 'Bearer', 'expires_in', 3600,
                              'refresh_token', ref, 'scope', array_to_string(r.approved_scopes, ' '));
end $$;

create or replace function public.agent_oauth_refresh(p_refresh text, p_client_id text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare t public.agent_tokens; acc text; ref text;
begin
    if p_refresh is null or char_length(p_refresh) > 200 then return jsonb_build_object('error', 'invalid_grant'); end if;
    select * into t from public.agent_tokens where refresh_hash = public._agent_sha256(p_refresh) for update;
    if not found or t.revoked_at is not null or t.refresh_expires_at < now()
       or (p_client_id is not null and t.client_id is distinct from p_client_id) then
        return jsonb_build_object('error', 'invalid_grant');
    end if;
    acc := 'fxa_' || public._agent_random(32);
    ref := 'fxr_' || public._agent_random(32);
    update public.agent_tokens
       set token_hash = public._agent_sha256(acc), token_prefix = left(acc, 12), refresh_hash = public._agent_sha256(ref),
           refresh_expires_at = now() + interval '90 days', expires_at = now() + interval '1 hour', rotated_at = now()
     where id = t.id;
    return jsonb_build_object('access_token', acc, 'token_type', 'Bearer', 'expires_in', 3600,
                              'refresh_token', ref, 'scope', array_to_string(t.scopes, ' '));
end $$;

-- ── privileges ──────────────────────────────────────────────────────────────────────────────────
do $$
declare f text;
begin
    -- internal helpers + token-taking agent functions: Edge Function (service_role) only
    foreach f in array array[
        'public._agent_sha256(text)', 'public._agent_b64url(bytea)', 'public._agent_random(integer)',
        'public._agent_clean_scopes(text[])', 'public._agent_auth(text, text)',
        'public._agent_portfolio_json(bigint, boolean)', 'public._agent_risk_json(uuid)',
        'public.agent_whoami(text)', 'public.agent_context(text)', 'public.agent_portfolio(text, bigint)',
        'public.agent_macro(text)', 'public.agent_news(text, integer)', 'public.agent_items_list(text, text, text, integer)',
        'public.agent_item_add(text, text, jsonb)',
        'public.agent_oauth_client_upsert(text, text, text, text, text[])', 'public.agent_oauth_client_get(text)',
        'public.agent_oauth_request_create(text, text, text, text[], text, text)',
        'public.agent_oauth_exchange(text, text, text, text)', 'public.agent_oauth_refresh(text, text)']
    loop
        execute format('revoke all on function %s from public, anon, authenticated', f);
        execute format('grant execute on function %s to service_role', f);
    end loop;
    -- user-session functions (logged-in user, auth.uid())
    foreach f in array array[
        'public.agent_token_create(text, text[], integer)', 'public.agent_token_list()',
        'public.agent_token_revoke(uuid)', 'public.agent_token_rotate(uuid)', 'public.agent_token_set_scopes(uuid, text[])',
        'public.agent_oauth_request_get(text)', 'public.agent_oauth_request_approve(text, text[])',
        'public.agent_oauth_request_deny(text)']
    loop
        execute format('revoke all on function %s from public, anon', f);
        execute format('grant execute on function %s to authenticated', f);
    end loop;
end $$;
