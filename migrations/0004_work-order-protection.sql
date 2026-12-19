ALTER TYPE "public"."work_order_event_type" ADD VALUE 'WorkOrderProtectionChanged';--> statement-breakpoint
ALTER TABLE "work_orders" ADD COLUMN "protection_revision" bigint DEFAULT 1 NOT NULL;--> statement-breakpoint
UPDATE "work_orders"
SET "protection_revision" = history.revision
FROM (
  SELECT "work_order_id", count(*) AS revision
  FROM "status_history"
  GROUP BY "work_order_id"
  HAVING count(*) > 1
) AS history
WHERE "work_orders"."id" = history."work_order_id";
