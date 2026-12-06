import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { identityAccounts } from "./identity";
import { jobExecutions } from "./jobs";

export const editorialAiSchema = pgSchema("editorial_ai");

export const aiOperations = editorialAiSchema.table("ai_operations", {
  id: uuid("id").primaryKey(),
  executionId: text("execution_id").notNull().references(() => jobExecutions.id, { onDelete: "restrict" }),
  keyScope: text("key_scope").notNull(),
  requestKey: text("request_key").notNull(),
  actorAccountId: text("actor_account_id").references(() => identityAccounts.id, { onDelete: "restrict" }),
  sourceKind: text("source_kind").$type<"article_draft" | "news_item">().notNull(),
  sourceId: text("source_id").notNull(),
  sourceRevision: text("source_revision").notNull(),
  workflowKey: text("workflow_key").notNull(),
  workflowVersion: text("workflow_version").notNull(),
  promptVersion: text("prompt_version").notNull(),
  generationProfileVersion: text("generation_profile_version").notNull(),
  inputSchemaVersion: integer("input_schema_version").notNull(),
  inputSnapshot: jsonb("input_snapshot").$type<{ text: string }>().notNull(),
  requestFingerprint: text("request_fingerprint").notNull(),
  fingerprintVersion: integer("fingerprint_version").notNull().default(1),
  generationConfig: jsonb("generation_config").$type<{
    provider: "openai" | "fake";
    model: string;
    maxOutputTokens: number;
    maxOutputBytes: number;
    timeoutMs: number;
  }>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  dispatchStartedAt: timestamp("dispatch_started_at", { withTimezone: true }),
  dispatchClaimVersion: integer("dispatch_claim_version"),
  outcome: text("outcome").$type<"succeeded" | "failed" | "ai_outcome_unknown">(),
  errorCode: text("error_code"),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
}, (table) => [
  uniqueIndex("ai_operations_execution_unique").on(table.executionId),
  uniqueIndex("ai_operations_request_unique").on(table.keyScope, table.requestKey),
  index("ai_operations_source_history_idx").on(table.sourceKind, table.sourceId, table.createdAt, table.id),
  index("ai_operations_actor_idx").on(table.actorAccountId),
  check("ai_operations_source_kind_check", sql`${table.sourceKind} in ('article_draft', 'news_item')`),
  check("ai_operations_identity_check", sql`
    octet_length(${table.keyScope}) between 1 and 255
    and octet_length(${table.requestKey}) between 1 and 255
    and octet_length(${table.sourceId}) between 1 and 255
    and octet_length(${table.sourceRevision}) between 1 and 255
    and length(btrim(${table.workflowKey})) between 1 and 128
    and length(btrim(${table.workflowVersion})) between 1 and 128
    and length(btrim(${table.promptVersion})) between 1 and 128
    and length(btrim(${table.generationProfileVersion})) between 1 and 128
    and ${table.inputSchemaVersion} > 0
    and ${table.fingerprintVersion} > 0
    and ${table.requestFingerprint} ~ '^[0-9a-f]{64}$'
  `),
  check("ai_operations_input_check", sql`
    jsonb_typeof(${table.inputSnapshot}) = 'object'
    and ${table.inputSnapshot} - 'text' = '{}'::jsonb
    and jsonb_typeof(${table.inputSnapshot}->'text') is not distinct from 'string'
    and (${table.inputSnapshot}->>'text') ~ '[^[:space:]]'
    and octet_length(${table.inputSnapshot}->>'text') <= 65536
  `),
  check("ai_operations_config_check", sql`
    case when jsonb_typeof(${table.generationConfig}) = 'object'
      and jsonb_typeof(${table.generationConfig}->'provider') = 'string'
      and jsonb_typeof(${table.generationConfig}->'model') = 'string'
      and jsonb_typeof(${table.generationConfig}->'maxOutputTokens') = 'number'
      and jsonb_typeof(${table.generationConfig}->'maxOutputBytes') = 'number'
      and jsonb_typeof(${table.generationConfig}->'timeoutMs') = 'number'
    then
      ${table.generationConfig} - array['provider', 'model', 'maxOutputTokens', 'maxOutputBytes', 'timeoutMs'] = '{}'::jsonb
      and (${table.generationConfig}->>'provider') in ('openai', 'fake')
      and (${table.generationConfig}->>'model') ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
      and (${table.generationConfig}->>'maxOutputTokens')::numeric between 1 and 4096
      and (${table.generationConfig}->>'maxOutputBytes')::numeric between 1 and 65536
      and (${table.generationConfig}->>'timeoutMs')::numeric between 1 and 2147483647
      and mod((${table.generationConfig}->>'maxOutputTokens')::numeric, 1) = 0
      and mod((${table.generationConfig}->>'maxOutputBytes')::numeric, 1) = 0
      and mod((${table.generationConfig}->>'timeoutMs')::numeric, 1) = 0
    else false end
  `),
  check("ai_operations_dispatch_check", sql`
    (${table.dispatchStartedAt} is null and ${table.dispatchClaimVersion} is null)
    or (${table.dispatchStartedAt} is not null and coalesce(${table.dispatchClaimVersion}, 0) > 0)
  `),
  check("ai_operations_outcome_check", sql`
    case
      when ${table.outcome} is null then ${table.finishedAt} is null and ${table.errorCode} is null
      when ${table.outcome} = 'succeeded' then ${table.finishedAt} is not null and ${table.errorCode} is null and ${table.dispatchStartedAt} is not null
      when ${table.outcome} = 'failed' then ${table.finishedAt} is not null and coalesce(${table.errorCode}, '') in ('ai_generation_failed', 'ai_version_unavailable')
      when ${table.outcome} = 'ai_outcome_unknown' then ${table.finishedAt} is not null and ${table.errorCode} is not distinct from 'ai_outcome_unknown' and ${table.dispatchStartedAt} is not null
      else false
    end
  `),
]);

export const aiResults = editorialAiSchema.table("ai_results", {
  operationId: uuid("operation_id").primaryKey().references(() => aiOperations.id, { onDelete: "restrict" }),
  resultSchemaVersion: integer("result_schema_version").notNull(),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
  inputTokens: integer("input_tokens"),
  outputTokens: integer("output_tokens"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check("ai_results_payload_check", sql`${table.resultSchemaVersion} > 0 and jsonb_typeof(${table.payload}) = 'object'`),
  check("ai_results_usage_check", sql`
    (${table.inputTokens} is null and ${table.outputTokens} is null)
    or (coalesce(${table.inputTokens}, -1) >= 0 and coalesce(${table.outputTokens}, -1) >= 0)
  `),
]);
