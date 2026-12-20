CREATE TABLE "client_access_projections" (
	"org_id" text PRIMARY KEY NOT NULL,
	"revision" bigint NOT NULL,
	"snapshot" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "client_plan_projections" (
	"org_id" text PRIMARY KEY NOT NULL,
	"revision" bigint NOT NULL,
	"snapshot" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "node_projections" (
	"node_id" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"root_id" text NOT NULL,
	"site_ref" text,
	"city" text,
	"unit_id" text,
	"location_path" jsonb NOT NULL,
	"covered" boolean NOT NULL,
	"active" boolean NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"event_id" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "work_orders" ALTER COLUMN "item_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "item_projections" ADD COLUMN "item_type_id" text;--> statement-breakpoint
ALTER TABLE "item_projections" ADD COLUMN "site_ref" text;--> statement-breakpoint
ALTER TABLE "item_projections" ADD COLUMN "city" text;--> statement-breakpoint
ALTER TABLE "work_orders" ADD COLUMN "site_ref" text;--> statement-breakpoint
ALTER TABLE "work_orders" ADD COLUMN "unit_id" text;