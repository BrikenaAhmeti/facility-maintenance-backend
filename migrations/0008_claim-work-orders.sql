ALTER TYPE "public"."work_order_event_type" ADD VALUE 'WorkOrderUrgentOfferEscalated';--> statement-breakpoint
ALTER TYPE "public"."work_order_status" ADD VALUE 'en_route' BEFORE 'in_progress';--> statement-breakpoint
ALTER TABLE "work_order_dispatch_queue" ADD COLUMN "offered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "work_order_dispatch_queue" ADD COLUMN "urgent_check_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "work_order_dispatch_queue" ADD COLUMN "urgent_escalated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "status_history" ADD COLUMN "eta_min_minutes" integer;--> statement-breakpoint
ALTER TABLE "status_history" ADD COLUMN "eta_max_minutes" integer;--> statement-breakpoint
ALTER TABLE "status_history" ADD COLUMN "note" text;--> statement-breakpoint
ALTER TABLE "status_history" ADD COLUMN "work_summary" text;--> statement-breakpoint
CREATE INDEX "work_order_dispatch_urgent_idx" ON "work_order_dispatch_queue" USING btree ("urgent_check_at") WHERE "work_order_dispatch_queue"."urgent_check_at" is not null;--> statement-breakpoint
UPDATE "work_order_dispatch_queue" AS queue
SET "offered_at" = now(), "urgent_check_at" = now() + interval '10 minutes'
FROM "work_orders" AS orders
WHERE queue."work_order_id" = orders."id"
  AND queue."outcome" = 'offered'
  AND orders."priority" = 'urgent'
  AND orders."status" IN ('reported', 'reopened')
  AND orders."assignee_id" IS NULL
  AND orders."acknowledged_at" IS NULL;
