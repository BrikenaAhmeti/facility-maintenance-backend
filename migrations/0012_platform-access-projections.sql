CREATE TABLE "platform_access_projections" (
	"user_id" text PRIMARY KEY NOT NULL,
	"role" text NOT NULL,
	"active" boolean NOT NULL,
	"revision" bigint NOT NULL
);
