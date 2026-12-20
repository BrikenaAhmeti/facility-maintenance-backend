DROP INDEX "work_order_dispatch_ready_idx";--> statement-breakpoint
ALTER TABLE "work_order_dispatch_queue" ADD COLUMN "outcome" text;--> statement-breakpoint
ALTER TABLE "work_order_dispatch_queue" ADD COLUMN "recipient_ids" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
CREATE INDEX "work_order_dispatch_ready_idx" ON "work_order_dispatch_queue" USING btree ("ready_at") WHERE "work_order_dispatch_queue"."outcome" is null;