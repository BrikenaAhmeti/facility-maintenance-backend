ALTER TYPE "public"."work_order_event_type" ADD VALUE 'AuditRecorded';--> statement-breakpoint
CREATE TABLE "preventive_schedule_occurrences" (
	"schedule_id" uuid NOT NULL,
	"scheduled_for" timestamp with time zone NOT NULL,
	"work_order_id" uuid NOT NULL,
	CONSTRAINT "preventive_schedule_occurrences_schedule_id_scheduled_for_pk" PRIMARY KEY("schedule_id","scheduled_for"),
	CONSTRAINT "preventive_schedule_occurrences_work_order_id_unique" UNIQUE("work_order_id")
);
--> statement-breakpoint
CREATE TABLE "preventive_schedules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"client_id" text NOT NULL,
	"created_by" text NOT NULL,
	"report" jsonb NOT NULL,
	"interval_days" integer NOT NULL,
	"next_run_at" timestamp with time zone NOT NULL,
	"paused" boolean DEFAULT false NOT NULL,
	"retry_at" timestamp with time zone,
	"blocked_reason" text,
	CONSTRAINT "preventive_schedule_interval_check" CHECK ("preventive_schedules"."interval_days" between 1 and 3650),
	CONSTRAINT "preventive_schedule_target_check" CHECK (("preventive_schedules"."report" ? 'itemId') <> ("preventive_schedules"."report" ? 'nodeId'))
);
--> statement-breakpoint
ALTER TABLE "preventive_schedule_occurrences" ADD CONSTRAINT "preventive_schedule_occurrences_schedule_id_preventive_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."preventive_schedules"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "preventive_schedule_occurrences" ADD CONSTRAINT "preventive_schedule_occurrences_work_order_id_work_orders_id_fk" FOREIGN KEY ("work_order_id") REFERENCES "public"."work_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "preventive_schedule_client_idx" ON "preventive_schedules" USING btree ("client_id","next_run_at");--> statement-breakpoint
CREATE INDEX "preventive_schedule_due_idx" ON "preventive_schedules" USING btree ("next_run_at") WHERE not "preventive_schedules"."paused";