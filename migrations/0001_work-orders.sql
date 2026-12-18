CREATE TYPE "public"."work_order_priority" AS ENUM('low', 'normal', 'high', 'urgent');--> statement-breakpoint
CREATE TYPE "public"."work_order_source" AS ENUM('manual', 'preventive');--> statement-breakpoint
CREATE TYPE "public"."work_order_status" AS ENUM('reported', 'assigned', 'in_progress', 'waiting_parts', 'done', 'confirmed', 'reopened', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."work_order_team" AS ENUM('client', 'platform');--> statement-breakpoint
CREATE TABLE "sla_rules" (
	"priority" "work_order_priority" PRIMARY KEY NOT NULL,
	"hours" integer NOT NULL,
	CONSTRAINT "sla_rules_hours_positive" CHECK ("sla_rules"."hours" > 0)
);
--> statement-breakpoint
CREATE TABLE "work_order_counters" (
	"year" integer PRIMARY KEY NOT NULL,
	"last_number" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "work_order_events" (
	"event_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"data" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "work_order_receipts" (
	"key" text PRIMARY KEY NOT NULL,
	"response" jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "status_history" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"work_order_id" uuid NOT NULL,
	"from_status" "work_order_status",
	"to_status" "work_order_status" NOT NULL,
	"actor_id" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "work_orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"number" text NOT NULL,
	"client_id" text NOT NULL,
	"node_id" text NOT NULL,
	"item_id" text NOT NULL,
	"location_path" jsonb NOT NULL,
	"category" text NOT NULL,
	"title" text NOT NULL,
	"description" text NOT NULL,
	"priority" "work_order_priority" NOT NULL,
	"status" "work_order_status" DEFAULT 'reported' NOT NULL,
	"reporter_id" text NOT NULL,
	"assignee_id" text,
	"team" "work_order_team" NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"acknowledged_at" timestamp with time zone,
	"source" "work_order_source" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "work_orders_number_unique" UNIQUE("number")
);
--> statement-breakpoint
ALTER TABLE "status_history" ADD CONSTRAINT "status_history_work_order_id_work_orders_id_fk" FOREIGN KEY ("work_order_id") REFERENCES "public"."work_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "work_order_receipts_expires_idx" ON "work_order_receipts" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "status_history_work_order_idx" ON "status_history" USING btree ("work_order_id","occurred_at");--> statement-breakpoint
CREATE INDEX "work_orders_client_status_idx" ON "work_orders" USING btree ("client_id","status");