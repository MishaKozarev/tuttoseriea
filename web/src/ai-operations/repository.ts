import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { JobRepository, type LeaseIdentity } from "../jobs/repository";
import { normalizeRetryDelaySeconds, type JobRunnerConfig } from "../jobs/config";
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

export type AiOperation = ResolvedAiExecution & {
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

type Policy = Pick<JobRunnerConfig, "retryDelaySeconds" | "retryDelayCapSeconds" | "leaseSeconds">;

function backoff(attempt: number, policy: Policy) {
  return normalizeRetryDelaySeconds(policy.retryDelaySeconds * 2 ** Math.max(0, attempt - 1), policy);
}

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

  async retryBeforeDispatch(operationId: string, lease: LeaseIdentity, attempt: number, policy: Policy) {
    await this.inTransaction(async (client) => {
      const op = await this.lockOperation(client, operationId, lease);
      if (op.dispatchClaimVersion !== null) throw new AiStorageError("ai_operation_state_conflict");
      const pending = await this.jobs.finalizeRetry({
        ...lease, delaySeconds: backoff(attempt, policy),
        code: "ai_preflight_unavailable", message: "AI preflight temporarily unavailable.",
      }, client);
      if (!pending) throw new AiStorageError("ai_lease_lost");
    });
  }

  // One short transaction per poll. The 0030 FK targets jobs.executions.
  // Scope isolates synthetic runs from one another and from future workflows.
  async takeNext(scope: string, runnerId: string, policy: Policy) {
    return this.inTransaction(async (client) => {
      const candidate = (await client.query<{
        id: string; operation_id: string; status: string; attempt_count: number;
        max_attempts: number; valid: boolean;
      }>(`
        select e.id, o.id as operation_id, e.status, e.attempt_count, e.max_attempts,
          (e.idempotency_key = 'ai:' || o.id::text
           and e.payload = jsonb_build_object('operationId',o.id)
           and not exists (select 1 from jobs.admin_requests a where a.execution_id=e.id)) as valid
        from jobs.executions e join ${operationsTable} o on o.execution_id=e.id
        where e.type=$1 and o.key_scope=$2 and o.outcome is null
          and ((e.status='pending' and e.available_at <= clock_timestamp())
            or (e.status='running' and e.lease_expires_at <= clock_timestamp())
            or e.status in ('failed','succeeded'))
        order by e.available_at, e.id limit 1 for update of e skip locked
      `, [AI_OPERATION_JOB_TYPE, scope])).rows[0];
      if (!candidate) return null;
      const { id, operation_id: operationId, status, attempt_count: attempts, max_attempts: max } = candidate;
      const op = (await client.query<OperationRow>(
        `select ${operationColumns} from ${operationsTable} where id=$1 and execution_id=$2 for update`,
        [operationId, id],
      )).rows[0];
      if (!op || !candidate.valid || op.outcome || status === "succeeded" ||
          (await client.query(`select 1 from ${resultsTable} where operation_id=$1`, [operationId])).rowCount) {
        throw new AiStorageError("ai_operation_state_conflict");
      }
      if (status === "running" && !(await client.query(
        "select 1 from jobs.executions where id=$1 and lease_expires_at <= clock_timestamp()", [id],
      )).rowCount) return null;

      const dispatched = op.dispatchClaimVersion !== null;
      if (status === "failed" || dispatched || attempts >= max) {
        const code = dispatched ? "ai_outcome_unknown" : "ai_generation_failed";
        if (status !== "failed") {
          await client.query(`update jobs.executions set status='failed', claimed_by=null,
            lease_expires_at=null, finished_at=clock_timestamp(), updated_at=clock_timestamp(),
            last_error_code=$2, last_error_message=$3 where id=$1`,
          [id, code, failureMessages[code]]);
        }
        await client.query(`update ${operationsTable} set outcome=$2, error_code=$3,
          finished_at=clock_timestamp() where id=$1`,
        [operationId, dispatched ? code : "failed", code]);
        return "reconciled" as const;
      }
      if (status === "running") {
        await client.query(`update jobs.executions set status='pending', claimed_by=null,
          lease_expires_at=null, available_at=clock_timestamp()+($2::int * interval '1 second'),
          updated_at=clock_timestamp(), last_error_code='lease_expired',
          last_error_message='Lease expired before dispatch.' where id=$1`,
        [id, backoff(attempts, policy)]);
        return "retry" as const;
      }
      const claim = await this.jobs.claimExecution(id, runnerId, policy.leaseSeconds, {
        type: AI_OPERATION_JOB_TYPE, idempotencyKey: `ai:${operationId}`,
      }, undefined, client);
      return claim ? { claim, operation: mapOperation(op) } : null;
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
