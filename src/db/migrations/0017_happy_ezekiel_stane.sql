CREATE TABLE "x_account_link" (
	"id" text PRIMARY KEY NOT NULL,
	"pubkey" text NOT NULL,
	"x_user_id" text NOT NULL,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"unlinked_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "submission" ADD COLUMN "x_user_id" text;--> statement-breakpoint
CREATE INDEX "x_account_link_x_user_idx" ON "x_account_link" USING btree ("x_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "x_account_link_open_x_user_idx" ON "x_account_link" USING btree ("x_user_id") WHERE "x_account_link"."unlinked_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "x_account_link_open_pubkey_idx" ON "x_account_link" USING btree ("pubkey") WHERE "x_account_link"."unlinked_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "submission_campaign_x_user_idx" ON "submission" USING btree ("campaign_id","x_user_id") WHERE "submission"."withdrawn_at" is null and "submission"."x_user_id" is not null;--> statement-breakpoint
-- No binding has ever changed before this migration, so each one opens its history at its connected_at. Safe to re-run: a binding that already has an open history row gets none.
INSERT INTO "x_account_link" ("id", "pubkey", "x_user_id", "linked_at")
SELECT 'xln_' || md5("x_account"."pubkey" || ':' || "x_account"."x_user_id"), "x_account"."pubkey", "x_account"."x_user_id", "x_account"."connected_at" FROM "x_account"
WHERE NOT EXISTS (
  SELECT 1 FROM "x_account_link" WHERE "x_account_link"."pubkey" = "x_account"."pubkey" AND "x_account_link"."x_user_id" = "x_account"."x_user_id" AND "x_account_link"."unlinked_at" IS NULL
)
ON CONFLICT DO NOTHING;--> statement-breakpoint
-- A submission stored after its wallet connected X was checked against that binding, which is still the current one. Older rows stay null. Safe to re-run.
UPDATE "submission" SET "x_user_id" = "x_account"."x_user_id"
FROM "x_account"
WHERE "x_account"."pubkey" = "submission"."contributor_pubkey" AND "submission"."created_at" >= "x_account"."connected_at" AND "submission"."x_user_id" IS NULL;
