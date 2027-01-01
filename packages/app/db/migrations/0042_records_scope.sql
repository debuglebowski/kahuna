CREATE TABLE "integration_pick" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"binding_id" uuid NOT NULL,
	"org_id" text NOT NULL,
	"external_id" text NOT NULL,
	"included" boolean NOT NULL,
	"label" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "integration_binding" ADD COLUMN "scope_mode" text DEFAULT 'all' NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_pick" ADD CONSTRAINT "integration_pick_binding_id_integration_binding_id_fk" FOREIGN KEY ("binding_id") REFERENCES "public"."integration_binding"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "integration_pick_uq" ON "integration_pick" USING btree ("binding_id","external_id");