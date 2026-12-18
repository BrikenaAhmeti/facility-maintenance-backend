CREATE TYPE "public"."maintenance_mode" AS ENUM('self', 'managed');--> statement-breakpoint
CREATE TYPE "public"."technician_role" AS ENUM('our_technician', 'client_technician');--> statement-breakpoint
CREATE TABLE "client_mode_projections" (
	"org_id" text PRIMARY KEY NOT NULL,
	"maintenance_mode" "maintenance_mode" NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"event_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "item_projections" (
	"item_id" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"node_id" text NOT NULL,
	"category" text,
	"covered" boolean NOT NULL,
	"unit_id" text,
	"location_path" jsonb NOT NULL,
	"archived" boolean NOT NULL,
	"category_occurred_at" timestamp with time zone,
	"category_event_id" text,
	"occurred_at" timestamp with time zone NOT NULL,
	"event_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "technician_projections" (
	"user_id" text PRIMARY KEY NOT NULL,
	"org_id" text,
	"role" "technician_role" NOT NULL,
	"skills" text[] NOT NULL,
	"active" boolean NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"event_id" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX "item_projections_client_node_idx" ON "item_projections" USING btree ("client_id","node_id");--> statement-breakpoint
CREATE INDEX "technician_projections_org_idx" ON "technician_projections" USING btree ("org_id");