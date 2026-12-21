-- Bounds on every new connection of the app's role, so one stuck query or one
-- transaction left open by a frozen or killed function cannot hold a pooled
-- connection, or a lock, until someone restarts the database. Role defaults,
-- not connection options: a transaction-mode pooler (Supabase, Neon) may drop
-- startup parameters, but a backend it opens always takes the role's settings.
-- 30 s is far above any query the app makes. 5 min matches the longest a money
-- route may run (maxDuration 300), so a live sign-and-submit under an advisory
-- lock is never cut, only an abandoned one.
DO $$
BEGIN
  EXECUTE format('ALTER ROLE %I SET statement_timeout = %L', current_user, '30s');
  EXECUTE format('ALTER ROLE %I SET idle_in_transaction_session_timeout = %L', current_user, '5min');
END $$;
