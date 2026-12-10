CREATE TABLE "job_run" (
	"name" text PRIMARY KEY NOT NULL,
	"finished_at" timestamp with time zone NOT NULL,
	"summary" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
-- Same lockdown as 0020 for the new table: row level security with no policy, and
-- nothing for the Data API roles, revoked only where the role exists.
ALTER TABLE "job_run" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Starts the sweep's clock at deploy, so /api/health does not report it down before its first run.
INSERT INTO "job_run" ("name", "finished_at", "summary") VALUES ('post-sweep', now(), '{}'::jsonb) ON CONFLICT DO NOTHING;
--> statement-breakpoint
DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'anonymous', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.job_run FROM %I', r);
    END IF;
  END LOOP;
END $$;
