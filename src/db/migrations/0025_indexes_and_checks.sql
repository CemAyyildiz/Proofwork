CREATE INDEX "access_log_pubkey_idx" ON "access_log" USING btree ("pubkey");--> statement-breakpoint
CREATE INDEX "campaign_funder_idx" ON "campaign" USING btree ("funder_pubkey");--> statement-breakpoint
CREATE INDEX "decision_reviewer_idx" ON "decision" USING btree ("reviewer_pubkey");--> statement-breakpoint
CREATE INDEX "submission_contributor_idx" ON "submission" USING btree ("contributor_pubkey");--> statement-breakpoint
ALTER TABLE "campaign" ADD CONSTRAINT "campaign_budget_positive" CHECK ("campaign"."budget" > 0);--> statement-breakpoint
ALTER TABLE "campaign" ADD CONSTRAINT "campaign_reward_positive" CHECK ("campaign"."reward_amount" > 0);--> statement-breakpoint
ALTER TABLE "payout" ADD CONSTRAINT "payout_amount_positive" CHECK ("payout"."amount" > 0);--> statement-breakpoint
ALTER TABLE "payout" ADD CONSTRAINT "payout_place_positive" CHECK ("payout"."place" is null or "payout"."place" >= 1);--> statement-breakpoint
ALTER TABLE "payout" ADD CONSTRAINT "payout_milestone_index_valid" CHECK ("payout"."milestone_index" is null or "payout"."milestone_index" >= 0);