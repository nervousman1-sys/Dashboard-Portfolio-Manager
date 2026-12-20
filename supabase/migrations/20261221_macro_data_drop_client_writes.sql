-- ============================================================================
-- macro_data — remove every client write path (apply SECOND, and only later)
-- ----------------------------------------------------------------------------
-- APPLY ONLY AFTER the VPS macro-feed agent is writing successfully:
--   * pm2 logs finextium-macro-feed shows "✓ macro-data · written: us (…), il (…)", and
--   * select country, updated_at from public.macro_data;  shows a fresh updated_at.
--
-- Until then the master account's browser could still write; after this, the only writer is
-- public.upsert_macro_data (20261220_macro_data_rpc.sql). Reading stays open to everyone.
-- ============================================================================

alter table public.macro_data enable row level security;   -- already on; kept so the result never depends on it

drop policy if exists macro_data_master_insert on public.macro_data;
drop policy if exists macro_data_master_update on public.macro_data;
drop policy if exists macro_data_master_delete on public.macro_data;

-- The SELECT policy is untouched, so js/macro.js and js/trading-agent.js keep reading as before.
