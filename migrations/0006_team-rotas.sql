ALTER TYPE "public"."work_order_event_type" ADD VALUE 'WorkOrderOffered';--> statement-breakpoint
ALTER TYPE "public"."work_order_event_type" ADD VALUE 'WorkOrderCoverageEscalated';--> statement-breakpoint
CREATE TABLE "client_team_projections" (
	"org_id" text PRIMARY KEY NOT NULL,
	"revision" bigint NOT NULL,
	"snapshot" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "schedule_absences" (
	"technician_id" text NOT NULL,
	"date" date NOT NULL,
	CONSTRAINT "schedule_absences_technician_id_date_pk" PRIMARY KEY("technician_id","date")
);
--> statement-breakpoint
CREATE TABLE "schedule_settings" (
	"org_id" text PRIMARY KEY NOT NULL,
	"notify_all_qualified" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "schedule_shifts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" text,
	"city_code" text NOT NULL,
	"weekday" integer NOT NULL,
	"start_minute" integer NOT NULL,
	"end_minute" integer NOT NULL,
	"technician_id" text NOT NULL,
	CONSTRAINT "schedule_shifts_weekday_check" CHECK ("schedule_shifts"."weekday" between 1 and 7),
	CONSTRAINT "schedule_shifts_window_check" CHECK ("schedule_shifts"."start_minute" >= 0 and "schedule_shifts"."start_minute" < "schedule_shifts"."end_minute" and "schedule_shifts"."end_minute" <= 1440)
);
--> statement-breakpoint
CREATE TABLE "schedule_substitutions" (
	"shift_id" uuid NOT NULL,
	"date" date NOT NULL,
	"technician_id" text NOT NULL,
	CONSTRAINT "schedule_substitutions_shift_id_date_pk" PRIMARY KEY("shift_id","date")
);
--> statement-breakpoint
CREATE TABLE "work_order_dispatch_queue" (
	"work_order_id" uuid PRIMARY KEY NOT NULL,
	"ready_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "technician_projections" ADD COLUMN "city_codes" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "technician_projections" ADD COLUMN "all_skills" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "technician_projections" ADD COLUMN "team_revision" bigint;--> statement-breakpoint
ALTER TABLE "schedule_absences" ADD CONSTRAINT "schedule_absences_technician_id_technician_projections_user_id_fk" FOREIGN KEY ("technician_id") REFERENCES "public"."technician_projections"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedule_shifts" ADD CONSTRAINT "schedule_shifts_technician_id_technician_projections_user_id_fk" FOREIGN KEY ("technician_id") REFERENCES "public"."technician_projections"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedule_substitutions" ADD CONSTRAINT "schedule_substitutions_shift_id_schedule_shifts_id_fk" FOREIGN KEY ("shift_id") REFERENCES "public"."schedule_shifts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedule_substitutions" ADD CONSTRAINT "schedule_substitutions_technician_id_technician_projections_user_id_fk" FOREIGN KEY ("technician_id") REFERENCES "public"."technician_projections"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_order_dispatch_queue" ADD CONSTRAINT "work_order_dispatch_queue_work_order_id_work_orders_id_fk" FOREIGN KEY ("work_order_id") REFERENCES "public"."work_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "schedule_shifts_team_day_idx" ON "schedule_shifts" USING btree ("org_id","weekday","city_code");--> statement-breakpoint
CREATE INDEX "schedule_shifts_technician_idx" ON "schedule_shifts" USING btree ("technician_id");--> statement-breakpoint
CREATE INDEX "work_order_dispatch_ready_idx" ON "work_order_dispatch_queue" USING btree ("ready_at");