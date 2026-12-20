ALTER TYPE "public"."work_order_event_type" ADD VALUE 'WorkOrderMessagePosted';--> statement-breakpoint
CREATE TABLE "work_order_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sequence" bigserial NOT NULL,
	"work_order_id" uuid NOT NULL,
	"author_id" text NOT NULL,
	"client_message_id" uuid NOT NULL,
	"text" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "work_order_messages_text_length" CHECK (char_length("work_order_messages"."text") between 1 and 2000)
);
--> statement-breakpoint
ALTER TABLE "work_order_messages" ADD CONSTRAINT "work_order_messages_work_order_id_work_orders_id_fk" FOREIGN KEY ("work_order_id") REFERENCES "public"."work_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "work_order_messages_thread_idx" ON "work_order_messages" USING btree ("work_order_id","sequence");--> statement-breakpoint
CREATE UNIQUE INDEX "work_order_messages_client_message_idx" ON "work_order_messages" USING btree ("work_order_id","author_id","client_message_id");