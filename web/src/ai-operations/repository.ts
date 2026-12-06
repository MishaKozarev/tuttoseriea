import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { JobRepository, type LeaseIdentity } from "../jobs/repository";
import type { JsonObject } from "../jobs/types";
import {
  AI_REQUEST_FINGERPRINT_VERSION,
  AiStorageError,
  type AiFailureCode,
  type AiOperationRequest,
  type AiResultInput,
  type AiSource,
  type ResolvedAiExecution,
  normalizeRequest,
  requestFingerprint,
  resolveExecution,
  validateResult,
} from "./contracts";

export { AiStorageError } from "./contracts";
export type { AiOperationRequest, AiResultInput, ResolvedAiExecution } from "./contracts";

export const AI_OPERATION_JOB_TYPE = "ai.editorial-operation";
const AI_OPERATION_MAX_ATTEMPTS = 3;
const ADMISSION_LOCK_NAMESPACE = 910230213;
const operationsTable = "editorial_ai.ai_operations";
const resultsTable = "editorial_ai.ai_results";

type AiOperation = ResolvedAiExecution & {
  id: string;
  executionId: string;
  actorAccountId: string | null;
  keyScope: string;
  requestKey: string;
  source: AiSource;
  workflowKey: string;
  inputSnapshot: AiOperationRequest["inputSnapshot"];
  dispatchClaimVersion: number | null;
  dispatchStartedAt: Date | null;
  outcome: "succeeded" | "failed" | "ai_outcome_unknown" | null;
  errorCode: AiFailureCode | null;
  finishedAt: Date | null;
  createdAt: Date;
};

type AiResult = {
  operationId: string;
  resultSchemaVersion: number;
  payload: JsonObject;
  inputTokens: number | null;
  outputTokens: number | null;
  createdAt: Date;
};

type AiStoredOperation = { operation: AiOperation; result: AiResult | null };
type OperationRow = Omit<AiOperation, "source"> & {
  sourceKind: AiSource["kind"];
  sourceId: string;
  sourceRevision: string;
};

type AdmissionRow = OperationRow & { requestFingerprint: string; fingerprintVersion: number };

const operationColumns = `
  id, execution_id as "executionId", actor_account_id as "actorAccountId",
  key_scope as "keyScope", request_key as "requestKey",
  source_kind as "sourceKind", source_id as "sourceId", source_revision as "sourceRevision",
  workflow_key as "workflowKey", workflow_version as "workflowVersion", prompt_version as "promptVersion",
  generation_profile_version as "generationProfileVersion", input_schema_version as "inputSchemaVersion",
  input_snapshot as "inputSnapshot", generation_config as "generationConfig",
  dispatch_claim_version as "dispatchClaimVersion", dispatch_started_at as "dispatchStartedAt",
  outcome, error_code as "errorCode", finished_at as "finishedAt", created_at as "createdAt"
`;
const resultColumns = `
  operation_id as "operationId", result_schema_version as "resultSchemaVersion",
  payload, input_tokens as "inputTokens", output_tokens as "outputTokens", created_at as "createdAt"
`;
const failureMessages: Record<AiFailureCode, string> = {
  ai_outcome_unknown: "The AI generation outcome could not be determined.",
  ai_generation_failed: "AI generation failed.",
  ai_version_unavailable: "The pinned AI workflow or generation configuration is unavailable.",
};

function mapOperation(row: OperationRow): AiOperation {
  const { sourceKind, sourceId, sourceRevision, ...operation } = row;
  return { ...operation, source: { kind: sourceKind, id: sourceId, revision: sourceRevision } };
}

async function readRecord(client: PoolClient, row: OperationRow): Promise<AiStoredOperation> {
  const operation = mapOperation(row);
  if (operation.outcome !== "succeeded") return { operation, result: null };
  // Success and its result become visible together. A missing result in a
  // successful operation is a storage error and must never trigger generation.
  const result = (await client.query<AiResult>(
    `select ${resultColumns} from ${resultsTable} where operation_id = $1`, [operation.id],
  )).rows[0];
  if (!result) throw new AiStorageError("ai_storage_failure");
  return { operation, result };
}

export class AiOperationRepository {
  constructor(private readonly jobs: JobRepository) {}

  private async inTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    try {
      return await this.jobs.withTransaction(work);
    } catch (error) {
      if (error instanceof AiStorageError) throw error;
    }
    // Driver errors and database constraints can include input or result data.
    throw new AiStorageError("ai_storage_failure");
  }

  async admit(
    input: AiOperationRequest,
    resolveDefaults: (request: AiOperationRequest) => ResolvedAiExecution,
  ): Promise<AiStoredOperation> {
    const request = normalizeRequest(input);
    const fingerprint = requestFingerprint(request);
    return this.inTransaction(async (client) => {
      await client.query("select pg_advisory_xact_lock($1::int, hashtext($2))", [
        ADMISSION_LOCK_NAMESPACE, JSON.stringify([request.keyScope, request.requestKey]),
      ]);
      const existing = (await client.query<AdmissionRow>(
        `select ${operationColumns}, request_fingerprint as "requestFingerprint", fingerprint_version as "fingerprintVersion"
        from ${operationsTable} where key_scope=$1 and request_key=$2`,
        [request.keyScope, request.requestKey],
      )).rows[0];
      if (existing) {
        const { requestFingerprint: storedFingerprint, fingerprintVersion, ...operation } = existing;
        if (fingerprintVersion !== AI_REQUEST_FINGERPRINT_VERSION) {
          throw new AiStorageError("ai_storage_failure");
        }
        if (storedFingerprint !== fingerprint) throw new AiStorageError("ai_operation_key_conflict");
        return readRecord(client, operation);
      }

      const resolved = resolveExecution(resolveDefaults(structuredClone(request)), request.explicit);
      const id = randomUUID();
      const execution = await this.jobs.createOrGetActiveExecution({
        type: AI_OPERATION_JOB_TYPE,
        idempotencyKey: `ai:${id}`,
        payload: { operationId: id },
        maxAttempts: AI_OPERATION_MAX_ATTEMPTS,
        recoverExpired: false,
      }, client);
      const row = (await client.query<OperationRow>(
        `insert into ${operationsTable} (
          id, execution_id, actor_account_id, key_scope, request_key,
          source_kind, source_id, source_revision, workflow_key, workflow_version,
          prompt_version, generation_profile_version, input_schema_version,
          input_snapshot, generation_config, request_fingerprint, fingerprint_version
        ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15::jsonb,$16,$17)
        returning ${operationColumns}`,
        [
          id, execution.id, request.actorAccountId, request.keyScope, request.requestKey,
          request.source.kind, request.source.id, request.source.revision, request.workflowKey,
          resolved.workflowVersion, resolved.promptVersion, resolved.generationProfileVersion,
          resolved.inputSchemaVersion, JSON.stringify(request.inputSnapshot),
          JSON.stringify(resolved.generationConfig), fingerprint, AI_REQUEST_FINGERPRINT_VERSION,
        ],
      )).rows[0];
      if (!row) throw new AiStorageError("ai_storage_failure");
      return { operation: mapOperation(row), result: null };
    });
  }

  async get(id: string): Promise<AiStoredOperation | null> {
    return this.inTransaction(async (client) => {
      const row = (await client.query<OperationRow>(
        `select ${operationColumns} from ${operationsTable} where id=$1`, [id],
      )).rows[0];
      return row ? readRecord(client, row) : null;
    });
  }

  private async lockOperation(client: PoolClient, operationId: string, lease: LeaseIdentity): Promise<OperationRow> {
    if (!await this.jobs.lockLiveExecution(lease, client)) throw new AiStorageError("ai_lease_lost");
    const operation = (await client.query<OperationRow>(
      `select ${operationColumns} from ${operationsTable} where id=$1 and execution_id=$2 for update`,
      [operationId, lease.id],
    )).rows[0];
    if (!operation || operation.outcome !== null) throw new AiStorageError("ai_operation_state_conflict");
    return operation;
  }

  async markDispatch(operationId: string, lease: LeaseIdentity): Promise<void> {
    return this.inTransaction(async (client) => {
      const operation = await this.lockOperation(client, operationId, lease);
      if (operation.dispatchClaimVersion !== null) throw new AiStorageError("ai_operation_state_conflict");
      const updated = await client.query(
        `update ${operationsTable} set dispatch_started_at=clock_timestamp(), dispatch_claim_version=$2 where id=$1`,
        [operationId, lease.claimVersion],
      );
      if (updated.rowCount !== 1) throw new AiStorageError("ai_storage_failure");
      if (!await this.jobs.lockLiveExecution(lease, client)) throw new AiStorageError("ai_lease_lost");
    });
  }

  async completeSuccess(operationId: string, lease: LeaseIdentity, input: AiResultInput): Promise<AiStoredOperation> {
    return this.inTransaction(async (client) => {
      const operation = await this.lockOperation(client, operationId, lease);
      if (operation.dispatchClaimVersion !== lease.claimVersion) throw new AiStorageError("ai_operation_state_conflict");
      const payload = validateResult(input, operation.generationConfig);
      const result = (await client.query<AiResult>(
        `insert into ${resultsTable} (operation_id, result_schema_version, payload, input_tokens, output_tokens)
        values ($1,$2,$3::jsonb,$4,$5) returning ${resultColumns}`,
        [operationId, input.resultSchemaVersion, payload, input.usage?.inputTokens ?? null, input.usage?.outputTokens ?? null],
      )).rows[0];
      if (!result) throw new AiStorageError("ai_storage_failure");
      const finished = (await client.query<OperationRow>(
        `update ${operationsTable} set outcome='succeeded', finished_at=clock_timestamp()
        where id=$1 returning ${operationColumns}`, [operationId],
      )).rows[0];
      if (!finished) throw new AiStorageError("ai_storage_failure");
      if (!await this.jobs.finalizeSuccess(lease, client)) throw new AiStorageError("ai_lease_lost");
      return { operation: mapOperation(finished), result };
    });
  }

  async completeFailure(operationId: string, lease: LeaseIdentity, code: AiFailureCode): Promise<AiStoredOperation> {
    if (!Object.hasOwn(failureMessages, code)) throw new AiStorageError("ai_storage_invalid_request");
    return this.inTransaction(async (client) => {
      const operation = await this.lockOperation(client, operationId, lease);
      if ((operation.dispatchClaimVersion !== null && operation.dispatchClaimVersion !== lease.claimVersion) ||
        (code === "ai_outcome_unknown" && operation.dispatchClaimVersion === null)) {
        throw new AiStorageError("ai_operation_state_conflict");
      }
      const outcome = code === "ai_outcome_unknown" ? code : "failed";
      const finished = (await client.query<OperationRow>(
        `update ${operationsTable} set outcome=$2, error_code=$3, finished_at=clock_timestamp()
        where id=$1 returning ${operationColumns}`, [operationId, outcome, code],
      )).rows[0];
      if (!finished) throw new AiStorageError("ai_storage_failure");
      if (!await this.jobs.finalizeFailure({ ...lease, code, message: failureMessages[code] }, client)) {
        throw new AiStorageError("ai_lease_lost");
      }
      return { operation: mapOperation(finished), result: null };
    });
  }
}
