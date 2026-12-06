CREATE SCHEMA "editorial_ai";
--> statement-breakpoint
CREATE TABLE "editorial_ai"."ai_operations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"execution_id" text NOT NULL,
	"key_scope" text NOT NULL,
	"request_key" text NOT NULL,
	"actor_account_id" text,
	"source_kind" text NOT NULL,
	"source_id" text NOT NULL,
	"source_revision" text NOT NULL,
	"workflow_key" text NOT NULL,
	"workflow_version" text NOT NULL,
	"prompt_version" text NOT NULL,
	"generation_profile_version" text NOT NULL,
	"input_schema_version" integer NOT NULL,
	"input_snapshot" jsonb NOT NULL,
	"request_fingerprint" text NOT NULL,
	"fingerprint_version" integer DEFAULT 1 NOT NULL,
	"generation_config" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"dispatch_started_at" timestamp with time zone,
	"dispatch_claim_version" integer,
	"outcome" text,
	"error_code" text,
	"finished_at" timestamp with time zone,
	CONSTRAINT "ai_operations_source_kind_check" CHECK ("editorial_ai"."ai_operations"."source_kind" in ('article_draft', 'news_item')),
	CONSTRAINT "ai_operations_identity_check" CHECK (
    octet_length("editorial_ai"."ai_operations"."key_scope") between 1 and 255
    and octet_length("editorial_ai"."ai_operations"."request_key") between 1 and 255
    and octet_length("editorial_ai"."ai_operations"."source_id") between 1 and 255
    and octet_length("editorial_ai"."ai_operations"."source_revision") between 1 and 255
    and length(btrim("editorial_ai"."ai_operations"."workflow_key")) between 1 and 128
    and length(btrim("editorial_ai"."ai_operations"."workflow_version")) between 1 and 128
    and length(btrim("editorial_ai"."ai_operations"."prompt_version")) between 1 and 128
    and length(btrim("editorial_ai"."ai_operations"."generation_profile_version")) between 1 and 128
    and "editorial_ai"."ai_operations"."input_schema_version" > 0
    and "editorial_ai"."ai_operations"."fingerprint_version" > 0
    and "editorial_ai"."ai_operations"."request_fingerprint" ~ '^[0-9a-f]{64}$'
  ),
	CONSTRAINT "ai_operations_input_check" CHECK (
    jsonb_typeof("editorial_ai"."ai_operations"."input_snapshot") = 'object'
    and "editorial_ai"."ai_operations"."input_snapshot" - 'text' = '{}'::jsonb
    and jsonb_typeof("editorial_ai"."ai_operations"."input_snapshot"->'text') is not distinct from 'string'
    and ("editorial_ai"."ai_operations"."input_snapshot"->>'text') ~ '[^[:space:]]'
    and octet_length("editorial_ai"."ai_operations"."input_snapshot"->>'text') <= 65536
  ),
	CONSTRAINT "ai_operations_config_check" CHECK (
    case when jsonb_typeof("editorial_ai"."ai_operations"."generation_config") = 'object'
      and jsonb_typeof("editorial_ai"."ai_operations"."generation_config"->'provider') = 'string'
      and jsonb_typeof("editorial_ai"."ai_operations"."generation_config"->'model') = 'string'
      and jsonb_typeof("editorial_ai"."ai_operations"."generation_config"->'maxOutputTokens') = 'number'
      and jsonb_typeof("editorial_ai"."ai_operations"."generation_config"->'maxOutputBytes') = 'number'
      and jsonb_typeof("editorial_ai"."ai_operations"."generation_config"->'timeoutMs') = 'number'
    then
      "editorial_ai"."ai_operations"."generation_config" - array['provider', 'model', 'maxOutputTokens', 'maxOutputBytes', 'timeoutMs'] = '{}'::jsonb
      and ("editorial_ai"."ai_operations"."generation_config"->>'provider') in ('openai', 'fake')
      and ("editorial_ai"."ai_operations"."generation_config"->>'model') ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
      and ("editorial_ai"."ai_operations"."generation_config"->>'maxOutputTokens')::numeric between 1 and 4096
      and ("editorial_ai"."ai_operations"."generation_config"->>'maxOutputBytes')::numeric between 1 and 65536
      and ("editorial_ai"."ai_operations"."generation_config"->>'timeoutMs')::numeric between 1 and 2147483647
      and mod(("editorial_ai"."ai_operations"."generation_config"->>'maxOutputTokens')::numeric, 1) = 0
      and mod(("editorial_ai"."ai_operations"."generation_config"->>'maxOutputBytes')::numeric, 1) = 0
      and mod(("editorial_ai"."ai_operations"."generation_config"->>'timeoutMs')::numeric, 1) = 0
    else false end
  ),
	CONSTRAINT "ai_operations_dispatch_check" CHECK (
    ("editorial_ai"."ai_operations"."dispatch_started_at" is null and "editorial_ai"."ai_operations"."dispatch_claim_version" is null)
    or ("editorial_ai"."ai_operations"."dispatch_started_at" is not null and coalesce("editorial_ai"."ai_operations"."dispatch_claim_version", 0) > 0)
  ),
	CONSTRAINT "ai_operations_outcome_check" CHECK (
    case
      when "editorial_ai"."ai_operations"."outcome" is null then "editorial_ai"."ai_operations"."finished_at" is null and "editorial_ai"."ai_operations"."error_code" is null
      when "editorial_ai"."ai_operations"."outcome" = 'succeeded' then "editorial_ai"."ai_operations"."finished_at" is not null and "editorial_ai"."ai_operations"."error_code" is null and "editorial_ai"."ai_operations"."dispatch_started_at" is not null
      when "editorial_ai"."ai_operations"."outcome" = 'failed' then "editorial_ai"."ai_operations"."finished_at" is not null and coalesce("editorial_ai"."ai_operations"."error_code", '') in ('ai_generation_failed', 'ai_version_unavailable')
      when "editorial_ai"."ai_operations"."outcome" = 'ai_outcome_unknown' then "editorial_ai"."ai_operations"."finished_at" is not null and "editorial_ai"."ai_operations"."error_code" is not distinct from 'ai_outcome_unknown' and "editorial_ai"."ai_operations"."dispatch_started_at" is not null
      else false
    end
  )
);
--> statement-breakpoint
CREATE TABLE "editorial_ai"."ai_results" (
	"operation_id" uuid PRIMARY KEY NOT NULL,
	"result_schema_version" integer NOT NULL,
	"payload" jsonb NOT NULL,
	"input_tokens" integer,
	"output_tokens" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_results_payload_check" CHECK ("editorial_ai"."ai_results"."result_schema_version" > 0 and jsonb_typeof("editorial_ai"."ai_results"."payload") = 'object'),
	CONSTRAINT "ai_results_usage_check" CHECK (
    ("editorial_ai"."ai_results"."input_tokens" is null and "editorial_ai"."ai_results"."output_tokens" is null)
    or (coalesce("editorial_ai"."ai_results"."input_tokens", -1) >= 0 and coalesce("editorial_ai"."ai_results"."output_tokens", -1) >= 0)
  )
);
--> statement-breakpoint
ALTER TABLE "editorial_ai"."ai_operations" ADD CONSTRAINT "ai_operations_execution_id_executions_id_fk" FOREIGN KEY ("execution_id") REFERENCES "jobs"."executions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "editorial_ai"."ai_operations" ADD CONSTRAINT "ai_operations_actor_account_id_accounts_id_fk" FOREIGN KEY ("actor_account_id") REFERENCES "identity"."accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "editorial_ai"."ai_results" ADD CONSTRAINT "ai_results_operation_id_ai_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "editorial_ai"."ai_operations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ai_operations_execution_unique" ON "editorial_ai"."ai_operations" USING btree ("execution_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_operations_request_unique" ON "editorial_ai"."ai_operations" USING btree ("key_scope","request_key");--> statement-breakpoint
CREATE INDEX "ai_operations_source_history_idx" ON "editorial_ai"."ai_operations" USING btree ("source_kind","source_id","created_at","id");--> statement-breakpoint
CREATE INDEX "ai_operations_actor_idx" ON "editorial_ai"."ai_operations" USING btree ("actor_account_id");
--> statement-breakpoint
CREATE FUNCTION editorial_ai.guard_operation_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.dispatch_started_at IS NOT NULL OR NEW.outcome IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ai_operations_initial_state',
        MESSAGE = 'New AI operations must be undispatched and unfinished';
    END IF;
    RETURN NEW;
  END IF;

  IF ROW(NEW.id, NEW.execution_id, NEW.key_scope, NEW.request_key, NEW.actor_account_id,
         NEW.source_kind, NEW.source_id, NEW.source_revision, NEW.workflow_key,
         NEW.workflow_version, NEW.prompt_version, NEW.generation_profile_version,
         NEW.input_schema_version, NEW.input_snapshot, NEW.request_fingerprint,
         NEW.fingerprint_version, NEW.generation_config, NEW.created_at)
     IS DISTINCT FROM
     ROW(OLD.id, OLD.execution_id, OLD.key_scope, OLD.request_key, OLD.actor_account_id,
         OLD.source_kind, OLD.source_id, OLD.source_revision, OLD.workflow_key,
         OLD.workflow_version, OLD.prompt_version, OLD.generation_profile_version,
         OLD.input_schema_version, OLD.input_snapshot, OLD.request_fingerprint,
         OLD.fingerprint_version, OLD.generation_config, OLD.created_at) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ai_operations_snapshot_immutable',
      MESSAGE = 'AI operation snapshot is immutable';
  END IF;

  IF OLD.outcome IS NOT NULL AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ai_operations_terminal_immutable',
      MESSAGE = 'Terminal AI operation cannot change';
  END IF;

  IF OLD.dispatch_started_at IS NOT NULL
     AND ROW(NEW.dispatch_started_at, NEW.dispatch_claim_version)
         IS DISTINCT FROM ROW(OLD.dispatch_started_at, OLD.dispatch_claim_version) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ai_operations_dispatch_immutable',
      MESSAGE = 'AI operation dispatch marker is write-once';
  END IF;

  IF OLD.dispatch_started_at IS NULL AND NEW.dispatch_started_at IS NOT NULL
     AND NEW.outcome IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ai_operations_dispatch_transition',
      MESSAGE = 'AI operation dispatch and completion are separate transitions';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION editorial_ai.guard_operation_mutation() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER ai_operations_mutation_guard BEFORE INSERT OR UPDATE ON editorial_ai.ai_operations
FOR EACH ROW EXECUTE FUNCTION editorial_ai.guard_operation_mutation();
