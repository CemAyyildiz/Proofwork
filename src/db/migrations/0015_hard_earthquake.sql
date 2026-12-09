DROP INDEX "submission_campaign_contributor_idx";--> statement-breakpoint
ALTER TABLE "submission" ADD COLUMN "post_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "submission" ADD COLUMN "post_missing_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "submission" ADD COLUMN "post_removed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "submission" ADD COLUMN "withdrawn_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "submission_campaign_contributor_idx" ON "submission" USING btree ("campaign_id","contributor_pubkey") WHERE "submission"."withdrawn_at" is null;