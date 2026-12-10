CREATE TABLE "account" (
	"pubkey" text PRIMARY KEY NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
-- Every wallet that has completed a sign-in becomes an account: first and last sign-in from its used nonces. Safe to re-run.
INSERT INTO "account" ("pubkey", "first_seen_at", "last_seen_at")
SELECT "pubkey", min("used_at"), max("used_at") FROM "auth_nonce" WHERE "used_at" IS NOT NULL GROUP BY "pubkey"
ON CONFLICT DO NOTHING;
