CREATE TYPE "public"."work_order_estimate_state" AS ENUM('pending', 'approved', 'rejected');--> statement-breakpoint
CREATE TYPE "public"."work_order_visit_state" AS ENUM('reserved', 'released', 'consumed');--> statement-breakpoint
ALTER TYPE "public"."work_order_event_type" ADD VALUE 'WorkOrderChargesFinalized';--> statement-breakpoint
ALTER TYPE "public"."work_order_event_type" ADD VALUE 'WorkOrderSiteUsageChanged';--> statement-breakpoint
CREATE TABLE "work_order_estimates" (
	"work_order_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"rates" jsonb NOT NULL,
	"quote" jsonb NOT NULL,
	"state" "work_order_estimate_state" DEFAULT 'pending' NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"reason" text,
	CONSTRAINT "work_order_estimates_work_order_id_revision_pk" PRIMARY KEY("work_order_id","revision"),
	CONSTRAINT "work_order_estimates_positive_revision" CHECK ("work_order_estimates"."revision" > 0),
	CONSTRAINT "work_order_estimates_decision_state" CHECK (("work_order_estimates"."state" = 'pending' and "work_order_estimates"."decided_by" is null and "work_order_estimates"."decided_at" is null)
        or ("work_order_estimates"."state" <> 'pending' and "work_order_estimates"."decided_by" is not null and "work_order_estimates"."decided_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "work_order_rates" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"hourly_rate_cents" integer DEFAULT 3000 NOT NULL,
	"extra_visit_cents" integer DEFAULT 1500 NOT NULL,
	CONSTRAINT "work_order_rates_singleton" CHECK ("work_order_rates"."id" = 1),
	CONSTRAINT "work_order_rates_nonnegative" CHECK ("work_order_rates"."hourly_rate_cents" >= 0 and "work_order_rates"."extra_visit_cents" >= 0)
);
--> statement-breakpoint
CREATE TABLE "work_order_site_usage" (
	"client_id" text NOT NULL,
	"site_ref" text NOT NULL,
	"revision" bigint DEFAULT 1 NOT NULL,
	CONSTRAINT "work_order_site_usage_client_id_site_ref_pk" PRIMARY KEY("client_id","site_ref")
);
--> statement-breakpoint
CREATE TABLE "work_order_visits" (
	"work_order_id" uuid PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"site_ref" text NOT NULL,
	"subscription_id" text NOT NULL,
	"year" integer NOT NULL,
	"included" boolean NOT NULL,
	"rates" jsonb NOT NULL,
	"state" "work_order_visit_state" DEFAULT 'reserved' NOT NULL,
	"reserved_at" timestamp with time zone NOT NULL,
	"closed_at" timestamp with time zone,
	"charges" jsonb,
	CONSTRAINT "work_order_visits_closed_state" CHECK (("work_order_visits"."closed_at" is null) = ("work_order_visits"."state" = 'reserved')),
	CONSTRAINT "work_order_visits_charge_state" CHECK ("work_order_visits"."charges" is null or "work_order_visits"."state" = 'consumed')
);
--> statement-breakpoint
ALTER TABLE "work_order_logs" ADD COLUMN "managed_charge" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "work_order_parts" ADD COLUMN "managed_charge" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "work_order_estimates" ADD CONSTRAINT "work_order_estimates_work_order_id_work_order_visits_work_order_id_fk" FOREIGN KEY ("work_order_id") REFERENCES "public"."work_order_visits"("work_order_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_order_visits" ADD CONSTRAINT "work_order_visits_work_order_id_work_orders_id_fk" FOREIGN KEY ("work_order_id") REFERENCES "public"."work_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "work_order_visits_site_year_idx" ON "work_order_visits" USING btree ("client_id","site_ref","year");--> statement-breakpoint
INSERT INTO "work_order_rates" ("id") VALUES (1);
