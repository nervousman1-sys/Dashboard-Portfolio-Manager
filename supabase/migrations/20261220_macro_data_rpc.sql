-- ============================================================================
-- macro_data — server-side write path (2026-12-20)
-- ----------------------------------------------------------------------------
-- public.upsert_macro_data(p_secret, p_country, p_indicators) is how the VPS macro-feed agent
-- (agent-scanner/macro-feed.js) writes the 'us' / 'il' headline-indicator rows. Same pattern as
-- upsert_il_macro: public anon key + the shared agent secret, SECURITY DEFINER.
-- After 20261221_macro_data_drop_client_writes.sql it is the ONLY write path for macro_data.
--
-- NO SECRET IN THIS FILE (the repo is public). The function reads the expected value at run time:
--   1) Supabase Vault, secret named 'agent_write_secret' (preferred). Store it once with:
--        select vault.create_secret('<AGENT_WRITE_SECRET value>', 'agent_write_secret',
--                                   'Agent RPC secret (macro-feed)');
--   2) Fallback if Vault can't be read: private.agent_config (schema not exposed by the API,
--      no grants to anon/authenticated):
--        insert into private.agent_config (name, value) values ('agent_write_secret', '<value>')
--        on conflict (name) do update set value = excluded.value, updated_at = now();
-- Neither stored → every call is rejected (fails closed).
-- ============================================================================

create schema if not exists private;
revoke all on schema private from public;
revoke all on schema private from anon, authenticated;

create table if not exists private.agent_config (
    name       text primary key,
    value      text not null,
    updated_at timestamptz not null default now()
);
revoke all on table private.agent_config from public;
revoke all on table private.agent_config from anon, authenticated;

create or replace function public.upsert_macro_data(p_secret text, p_country text, p_indicators jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
    v_expected text;
    v_got      bytea;
    v_want     bytea;
    v_diff     integer := 0;
    v_clean    jsonb;
begin
    -- 1) Secret. Vault first; any error there (extension missing, no access) → try the fallback.
    begin
        select ds.decrypted_secret into v_expected
          from vault.decrypted_secrets ds
         where ds.name = 'agent_write_secret'
         limit 1;
    exception when others then
        v_expected := null;
    end;
    if coalesce(v_expected, '') = '' then
        select c.value into v_expected from private.agent_config c where c.name = 'agent_write_secret';
    end if;
    if coalesce(v_expected, '') = '' or p_secret is null then
        raise exception 'not authorized' using errcode = '42501';
    end if;
    -- Compare SHA-256 digests byte by byte without an early exit (same length, constant work).
    v_got  := sha256(convert_to(p_secret, 'UTF8'));
    v_want := sha256(convert_to(v_expected, 'UTF8'));
    for i in 0 .. 31 loop
        v_diff := v_diff | (get_byte(v_got, i) # get_byte(v_want, i));
    end loop;
    if v_diff <> 0 then
        raise exception 'not authorized' using errcode = '42501';
    end if;

    -- 2) Input checks.
    if p_country is null or p_country not in ('us', 'il') then
        raise exception 'invalid country (allowed: us, il)' using errcode = '22023';
    end if;
    if p_indicators is null or jsonb_typeof(p_indicators) <> 'object' or p_indicators = '{}'::jsonb then
        raise exception 'p_indicators must be a non-empty JSON object' using errcode = '22023';
    end if;
    if octet_length(p_indicators::text) > 65536 then
        raise exception 'p_indicators is too large (max 64 KB)' using errcode = '54000';
    end if;

    -- 3) Drop entries that are null / not an object, or whose "value" is missing, null or not a number.
    select coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb)
      into v_clean
      from jsonb_each(p_indicators) e
     where jsonb_typeof(e.value) = 'object'
       and jsonb_typeof(e.value -> 'value') = 'number';
    if v_clean = '{}'::jsonb then
        raise exception 'p_indicators has no entry with a numeric value' using errcode = '22023';
    end if;

    -- 4) Merge, don't replace: keys not sent in this call keep their last stored value.
    insert into public.macro_data as m (country, indicators, updated_at)
    values (p_country, v_clean, now())
    on conflict (country) do update
       set indicators = (case when jsonb_typeof(m.indicators) = 'object' then m.indicators else '{}'::jsonb end)
                        || excluded.indicators,
           updated_at = now();
end;
$$;

revoke all on function public.upsert_macro_data(text, text, jsonb) from public;
grant execute on function public.upsert_macro_data(text, text, jsonb) to anon, authenticated;

comment on function public.upsert_macro_data(text, text, jsonb) is
    'Agent write path for macro_data (VPS macro-feed). Secret from Vault (agent_write_secret) or private.agent_config; merges indicators; country us|il.';
