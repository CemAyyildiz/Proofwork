-- The new values are not used anywhere in this migration: Postgres refuses a value added in the same transaction.
ALTER TYPE "public"."access_action" ADD VALUE IF NOT EXISTS 'block';--> statement-breakpoint
ALTER TYPE "public"."access_action" ADD VALUE IF NOT EXISTS 'unblock';--> statement-breakpoint
ALTER TABLE "access_log" ALTER COLUMN "role" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "account" ALTER COLUMN "first_seen_at" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "account" ALTER COLUMN "last_seen_at" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "access_log" ADD COLUMN "reason" text;--> statement-breakpoint
ALTER TABLE "account" ADD COLUMN "blocked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "account" ADD COLUMN "blocked_reason" text;--> statement-breakpoint
ALTER TABLE "account" ADD COLUMN "blocked_by" text;