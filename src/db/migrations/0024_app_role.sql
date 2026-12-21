-- A role for the running app that does not own the tables. Until now the app connected
-- as the owner, which row level security does not restrict and which may alter or drop
-- anything: a leaked DATABASE_URL was the whole database. `proofwork_app` can read and
-- write rows and nothing else: no DDL, no TRUNCATE, no role changes, and on the tables
-- that are a record (decision, access_log, review_time) no UPDATE or DELETE either.
-- The role is created NOLOGIN and without a password: the operator gives it one outside
-- the repository (ALTER ROLE proofwork_app LOGIN PASSWORD ...) and points the app's
-- DATABASE_URL at it. Migrations keep running as the owner. Until that switch this
-- migration changes nothing for the app. Idempotent.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'proofwork_app') THEN
    CREATE ROLE proofwork_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END $$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO proofwork_app;
--> statement-breakpoint
-- Per table: the writes the code makes and no more. DELETE only where a service deletes
-- (a decided intent, a pruned nonce, a revoked grant, an unbound X account). UPDATE also
-- covers SELECT ... FOR UPDATE / FOR SHARE and ON CONFLICT DO UPDATE.
-- Row level security stays on with one policy per table, for this role only, so the API
-- roles still match no policy. Only tables the migrating role owns, as in 0020.
DO $$
DECLARE
  t record;
  record_tables constant text[] := ARRAY['decision', 'access_log', 'review_time'];
  delete_tables constant text[] := ARRAY['decision_intent', 'auth_nonce', 'role_grant', 'x_account'];
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tableowner = current_user LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM proofwork_app', t.tablename);
    IF t.tablename = ANY (record_tables) THEN
      EXECUTE format('GRANT SELECT, INSERT ON TABLE public.%I TO proofwork_app', t.tablename);
    ELSIF t.tablename = ANY (delete_tables) THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO proofwork_app', t.tablename);
    ELSE
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.%I TO proofwork_app', t.tablename);
    END IF;
    EXECUTE format('DROP POLICY IF EXISTS proofwork_app_rows ON public.%I', t.tablename);
    EXECUTE format('CREATE POLICY proofwork_app_rows ON public.%I FOR ALL TO proofwork_app USING (true) WITH CHECK (true)', t.tablename);
  END LOOP;
END $$;
--> statement-breakpoint
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO proofwork_app;
--> statement-breakpoint
-- /api/health reads the newest applied migration from drizzle's own table.
DO $$
BEGIN
  IF to_regclass('drizzle.__drizzle_migrations') IS NOT NULL THEN
    GRANT USAGE ON SCHEMA drizzle TO proofwork_app;
    GRANT SELECT ON TABLE drizzle.__drizzle_migrations TO proofwork_app;
  END IF;
END $$;
--> statement-breakpoint
-- The same bounds 0023 gave the owner, for the role the app will use.
ALTER ROLE proofwork_app SET statement_timeout = '30s';
--> statement-breakpoint
ALTER ROLE proofwork_app SET idle_in_transaction_session_timeout = '5min';
--> statement-breakpoint
-- 0020 left Supabase's service_role its grants: it bypasses row level security, so the
-- project's service key alone read and wrote every table over the Data API. Nothing here
-- uses that key. Revoked like the other API roles, only where the role exists.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM service_role;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM service_role;
    REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM service_role;
  END IF;
END $$;
