CREATE TYPE "public"."work_order_action" AS ENUM('reported', 'assigned', 'acknowledged', 'status_changed', 'confirmed', 'reopened', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."work_order_event_type" AS ENUM('WorkOrderCreated', 'WorkOrderAssigned', 'WorkOrderAcknowledged', 'WorkOrderStatusChanged', 'WorkOrderConfirmed', 'WorkOrderReopened', 'WorkOrderCancelled', 'WorkOrderOpened', 'WorkOrderClosed');--> statement-breakpoint
ALTER TABLE "work_order_events" ADD COLUMN "sequence" bigserial NOT NULL;--> statement-breakpoint
ALTER TABLE "work_order_events" ADD COLUMN "type" "work_order_event_type" DEFAULT 'WorkOrderCreated' NOT NULL;--> statement-breakpoint
ALTER TABLE "status_history" ADD COLUMN "sequence" bigserial NOT NULL;--> statement-breakpoint
ALTER TABLE "status_history" ADD COLUMN "action" "work_order_action" DEFAULT 'reported' NOT NULL;--> statement-breakpoint
ALTER TABLE "status_history" ADD COLUMN "assignee_id" text;--> statement-breakpoint
ALTER TABLE "status_history" ADD COLUMN "reason" text;--> statement-breakpoint
CREATE INDEX "work_orders_assignee_status_idx" ON "work_orders" USING btree ("assignee_id","status");--> statement-breakpoint
ALTER TABLE "work_order_events" ADD CONSTRAINT "work_order_events_sequence_unique" UNIQUE("sequence");