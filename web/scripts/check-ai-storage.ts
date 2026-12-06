import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { config as loadEnv } from "dotenv";
import { Pool, type PoolClient } from "pg";

import {
  AI_OPERATION_JOB_TYPE,
  AiOperationRepository,
} from "../src/ai-operations/repository";
import { JobRepository } from "../src/jobs/repository";
import { articleTestTargets } from "./articles-test-target";

loadEnv({ path: ".env.local", quiet: true });
loadEnv({ path: ".env", quiet: true });

type Admission = Parameters<AiOperationRepository["admit"]>[0];
type Resolution = ReturnType<Parameters<AiOperationRepository["admit"]>[1]>;
type Lease = Parameters<AiOperationRepository["completeSuccess"]>[1];
type Result = Parameters<AiOperationRepository["completeSuccess"]>[2];
type Claim = NonNullable<Awaited<ReturnType<JobRepository["claimExecution"]>>>;

const ops = "editorial_ai.ai_operations";
const results = "editorial_ai.ai_results";
const executions = "jobs.executions";
const resultFixture: Result = {
  resultSchemaVersion: 1,
  payload: { analysis: ["synthetic"] },
  usage: { inputTokens: 10, outputTokens: 5 },
};
let phase = "target validation";

const resolution: Resolution = {
  workflowVersion: "v1",
  promptVersion: "v1",
  generationProfileVersion: "v1",
  inputSchemaVersion: 1,
  generationConfig: {
    provider: "openai",
    model: "fixture-model",
    maxOutputTokens: 96,
    maxOutputBytes: 1024,
    timeoutMs: 1800,
  },
};

function assertCode(code: string | readonly string[]) {
  return (error: unknown) => {
    const allowed = typeof code === "string" ? [code] : code;
    assert(
      typeof error === "object" && error !== null && "code" in error &&
        typeof error.code === "string" && allowed.includes(error.code),
      "Unexpected rejection code",
    );
    return true;
  };
}

class FixtureJobs extends JobRepository {
  rollbackAdmission = false;
  refuseSuccess = false;
  private readonly fixtureExecutionIds: Set<string>;

  constructor(databaseUrl: string, executionIds: Set<string>) {
    super({ databaseUrl, jobsSchema: "jobs" });
    this.fixtureExecutionIds = executionIds;
  }

  override async withTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    return super.withTransaction(async (client) => {
      await client.query("set local statement_timeout = '10s'");
      await client.query("set local lock_timeout = '5s'");
      const value = await work(client);
      if (this.rollbackAdmission) throw new Error("synthetic rollback before commit");
      return value;
    });
  }

  override async createOrGetActiveExecution(
    ...args: Parameters<JobRepository["createOrGetActiveExecution"]>
  ): ReturnType<JobRepository["createOrGetActiveExecution"]> {
    assert(args[1], "Admission must pass the caller transaction client");
    const result = await super.createOrGetActiveExecution(...args);
    this.fixtureExecutionIds.add(result.id);
    return result;
  }

  override async finalizeSuccess(
    ...args: Parameters<JobRepository["finalizeSuccess"]>
  ): ReturnType<JobRepository["finalizeSuccess"]> {
    assert(args[1], "Completion must pass the caller transaction client");
    const completed = await super.finalizeSuccess(...args);
    if (this.refuseSuccess) {
      assert.equal(completed?.status, "succeeded", "Injected failure must follow the actual UPDATE");
      return null;
    }
    return completed;
  }
}

function leaseFor(claim: Claim): Lease {
  return { id: claim.id, runnerId: claim.claimedBy, claimVersion: claim.claimVersion };
}

async function claim(jobs: JobRepository, executionId: string): Promise<Claim> {
  const claimed = await jobs.claimExecution(executionId, randomUUID(), 60);
  assert(claimed, "Fixture execution must be claimable");
  return claimed;
}

async function count(client: Pool | PoolClient, sql: string, params: unknown[]): Promise<number> {
  const query = await client.query<{ count: number }>(sql, params);
  return query.rows[0].count;
}

async function verifyRuntimePrivileges(owner: Pool, role: string) {
  const tuples = [
    [ops, ["SELECT", "INSERT"]],
    [results, ["SELECT", "INSERT"]],
  ] as const;
  for (const [table, expected] of tuples) {
    const query = await owner.query<{ privilege: string }>(
      `select privilege from unnest($3::text[]) as privilege
       where has_table_privilege($1,$2,privilege) order by privilege`,
      [role, table, ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER", "MAINTAIN"]],
    );
    const actual = query.rows.map((row) => row.privilege);
    assert.deepEqual(actual, [...expected].sort(), "Unexpected table-level runtime grants");
  }
  const { rows } = await owner.query<{ name: string }>(
    `select attname as name from pg_attribute where attrelid=$1::regclass
       and attnum>0 and not attisdropped and has_column_privilege($2,attrelid,attnum,'UPDATE')
       order by attname`, [ops, role],
  );
  assert.deepEqual(rows.map(({ name }) => name), [
    "dispatch_claim_version", "dispatch_started_at", "error_code", "finished_at", "outcome",
  ]);
  assert.equal(await count(owner, `select count(*)::int from pg_attribute where attrelid=$1::regclass
    and attnum>0 and not attisdropped and has_column_privilege($2,attrelid,attnum,'UPDATE')`,
  [results, role]), 0);
  assert.equal(await count(owner,
    "select count(*)::int where has_schema_privilege($1,'editorial_ai','CREATE')", [role]), 0);
  assert.equal(await count(owner,
    "select count(*)::int from pg_roles where rolname=$1 and not rolsuper", [role]), 1);
}

async function verifyExpiredFenceAfterLock(
  owner: Pool,
  jobs: FixtureJobs,
  repository: AiOperationRepository,
  operationId: string,
  lease: Lease,
) {
  // Hold the real job row lock until after its lease expires. Observe the
  // actual blocked DB connection before releasing the lock.
  await owner.query(
    `update ${executions} set lease_expires_at=clock_timestamp()+interval '2 seconds' where id=$1`,
    [lease.id],
  );
  const blocker = await owner.connect();
  let completion: Promise<void> | undefined;
  try {
    await blocker.query("begin");
    await blocker.query(`select id from ${executions} where id=$1 for update`, [lease.id]);
    const backend = (await blocker.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0].pid;
    completion = assert.rejects(() => repository.completeSuccess(operationId, lease, resultFixture),
      assertCode("ai_lease_lost"));
    // Keep an early rejection handled until the lock has been released.
    void completion.catch(() => undefined);
    const waitUntil = performance.now() + 3000;
    let sawBlockedWorker = false;
    do {
      sawBlockedWorker = await count(blocker,
        "select count(*)::int from pg_stat_activity where $1=any(pg_blocking_pids(pid))", [backend],
      ) > 0;
      if (!sawBlockedWorker) await delay(15);
    } while (!sawBlockedWorker && performance.now() < waitUntil);
    assert(sawBlockedWorker, "The fixture observed no worker waiting on the execution lock");
    await blocker.query(
      `select pg_sleep(greatest(0,extract(epoch from lease_expires_at-clock_timestamp()))+0.01)
       from ${executions} where id=$1`,
      [lease.id],
    );
  } finally {
    try { await blocker.query("rollback"); }
    finally { blocker.release(); }
    if (completion) await completion;
  }
  assert.equal((await jobs.getExecution(lease.id))?.status, "running");
  assert.equal((await repository.get(operationId))?.result, null);
}

async function main() {
  const { runtime, migration } = articleTestTargets(process.env);
  const runtimeRole = decodeURIComponent(runtime.username);
  assert.notEqual(runtimeRole, decodeURIComponent(migration.username), "Runtime and owner roles must differ");

  const owner = new Pool({ connectionString: migration.href, max: 2, connectionTimeoutMillis: 5000,
    statement_timeout: 10000, lock_timeout: 5000 });
  const runtimePool = new Pool({ connectionString: runtime.href, max: 1, connectionTimeoutMillis: 5000,
    statement_timeout: 10000, lock_timeout: 5000 });
  const ids = new Set<string>();
  const fixture = new FixtureJobs(runtime.href, ids);
  const secondConnection = new FixtureJobs(runtime.href, ids);
  const repository = new AiOperationRepository(fixture);
  const concurrentRepository = new AiOperationRepository(secondConnection);
  const sourceId = randomUUID();
  const keyScope = `system:${randomUUID()}`;
  const newAdmission = (): Admission => ({
    keyScope, requestKey: randomUUID(), source: { kind: "article_draft", id: sourceId, revision: "17" },
    workflowKey: "articles.analyze", inputSnapshot: { text: "synthetic input" }, explicit: {},
  });
  let resolutionCount = 0;
  const defaults = () => { resolutionCount += 1; return resolution; };
  const failIfRecomputed = () => assert.fail("Persisted operation must win over current configuration");

  try {
    phase = "runtime privileges";
    await verifyRuntimePrivileges(owner, runtimeRole);

    phase = "concurrent permanent admission";
    const request = newAdmission();
    const settled = await Promise.allSettled(Array.from({ length: 8 }, (_, position) =>
      (position % 2 === 0 ? repository : concurrentRepository).admit(request, defaults)));
    const submissions = settled.map((entry) => {
      if (entry.status === "rejected") throw entry.reason;
      return entry.value;
    });
    const { operation } = submissions[0];
    assert.equal(resolutionCount, 1, "Only the winning request may resolve defaults");
    assert(submissions.every((item) => item.operation.id === operation.id &&
      item.operation.executionId === operation.executionId && item.result === null));
    const execution = await fixture.getExecution(operation.executionId);
    assert.equal(execution?.type, AI_OPERATION_JOB_TYPE);
    assert.equal(execution?.idempotencyKey, `ai:${operation.id}`);
    assert.deepEqual(execution?.payload, { operationId: operation.id });
    assert.equal(await count(owner, `select count(*)::int from ${ops} where key_scope=$1`, [keyScope]), 1);
    assert.equal(ids.size, 1);

    phase = "same-source distinct identity and replay conflict";
    for (const changed of [
      { ...request, inputSnapshot: { text: "changed fixture" } },
      { ...request, explicit: { maxOutputTokens: 32 } },
      { ...request, source: { ...request.source, revision: "18" } },
    ]) {
      await assert.rejects(() => repository.admit(changed, failIfRecomputed), assertCode("ai_operation_key_conflict"));
    }
    const separateRequest = newAdmission();
    const second = (await repository.admit(separateRequest, defaults)).operation;
    assert.notEqual(second.id, operation.id);
    assert.notEqual(second.executionId, operation.executionId);
    assert.equal(second.outcome, null);
    assert.equal(second.dispatchClaimVersion, null);
    assert.deepEqual((await repository.admit(request, failIfRecomputed)).operation.generationConfig,
      resolution.generationConfig);
    const explicitRequest = { ...newAdmission(), explicit: { maxOutputTokens: 32, promptVersion: "v2" } };
    const chosen = (await repository.admit(explicitRequest, defaults)).operation;
    assert.equal(chosen.promptVersion, "v2");
    assert.deepEqual(chosen.generationConfig, { ...resolution.generationConfig, maxOutputTokens: 32 });
    assert.deepEqual((await repository.admit({
      ...explicitRequest, explicit: { promptVersion: "v2", maxOutputTokens: 32 },
    }, failIfRecomputed)).operation, chosen);

    phase = "admission rollback across both tables";
    const aborted = newAdmission();
    fixture.rollbackAdmission = true;
    const before = new Set(ids);
    try {
      await assert.rejects(() => repository.admit(aborted, defaults), (error: unknown) => {
        assertCode("ai_storage_failure")(error);
        assert(error instanceof Error);
        assert.equal(error.message, "ai_storage_failure");
        assert.equal(error.cause, undefined);
        return true;
      });
    } finally { fixture.rollbackAdmission = false; }
    const rolledBack = [...ids].filter((id) => !before.has(id));
    assert.equal(rolledBack.length, 1);
    assert.equal(await fixture.getExecution(rolledBack[0]), null);
    assert.equal(await count(owner, `select count(*)::int from ${ops} where key_scope=$1 and request_key=$2`,
      [keyScope, aborted.requestKey]), 0);

    phase = "invalid configuration cannot create an operation";
    await assert.rejects(() => repository.admit({
      ...newAdmission(), explicit: { apiKey: "fixture-secret-marker" } as unknown as Admission["explicit"],
    }, defaults), assertCode("ai_storage_invalid_request"));
    await assert.rejects(() => repository.admit(newAdmission(), () => ({
      ...resolution, generationConfig: { ...resolution.generationConfig, credentials: "fixture-secret-marker" },
    })), assertCode("ai_storage_invalid_request"));

    phase = "immutable input and configuration under runtime role";
    for (const statement of [
      `update ${ops} set input_snapshot='{"text":"changed"}' where id=$1`,
      `update ${ops} set generation_config='{"provider":"other"}' where id=$1`,
      `update ${ops} set prompt_version='v2', source_revision='18' where id=$1`,
      `delete from ${ops} where id=$1`,
    ]) {
      await assert.rejects(() => runtimePool.query(statement, [operation.id]), assertCode(["42501", "23514"]));
    }
    await assert.rejects(() => owner.query(`update ${ops} set input_snapshot='{"text":"changed"}' where id=$1`,
      [operation.id]), assertCode("23514"));
    assert.deepEqual((await repository.get(operation.id))?.operation, operation);

    phase = "fenced marker, result, and all-or-nothing completion";
    const lease = leaseFor(await claim(fixture, operation.executionId));
    const wrongToken = { ...lease, claimVersion: lease.claimVersion + 1 };
    await assert.rejects(() => repository.markDispatch(operation.id, wrongToken), assertCode("ai_lease_lost"));
    await repository.markDispatch(operation.id, lease);
    assert.equal((await concurrentRepository.get(operation.id))?.operation.dispatchClaimVersion, lease.claimVersion);
    await assert.rejects(() => repository.markDispatch(operation.id, lease), assertCode("ai_operation_state_conflict"));
    await assert.rejects(() => runtimePool.query(
      `update ${ops} set dispatch_started_at=null, dispatch_claim_version=null where id=$1`, [operation.id]),
    assertCode("23514"));
    await assert.rejects(() => repository.completeSuccess(operation.id, wrongToken, resultFixture),
      assertCode("ai_lease_lost"));
    await assert.rejects(() => repository.completeSuccess(operation.id, lease, {
      ...resultFixture, payload: { nested: { authorization: "fixture-secret-marker" } },
    }), (error: unknown) => {
      assertCode("ai_storage_invalid_result")(error);
      assert(error instanceof Error);
      assert.equal(error.message, "ai_storage_invalid_result");
      assert.equal(error.cause, undefined);
      return true;
    });
    fixture.refuseSuccess = true;
    try {
      await assert.rejects(() => repository.completeSuccess(operation.id, lease, resultFixture),
        assertCode("ai_lease_lost"));
    } finally { fixture.refuseSuccess = false; }
    assert.equal((await concurrentRepository.get(operation.id))?.result, null);
    assert.equal((await concurrentRepository.get(operation.id))?.operation.outcome, null);
    assert.equal((await fixture.getExecution(lease.id))?.status, "running");

    phase = "successful completion and terminal replay";
    const complete = await repository.completeSuccess(operation.id, lease, resultFixture);
    assert.equal(complete.operation.outcome, "succeeded");
    assert.deepEqual(complete.result?.payload, resultFixture.payload);
    assert.equal(complete.result?.inputTokens, 10);
    assert.equal(complete.result?.outputTokens, 5);
    assert.equal((await fixture.getExecution(lease.id))?.status, "succeeded");
    assert.deepEqual(await concurrentRepository.get(operation.id), complete);
    assert.deepEqual(await concurrentRepository.admit(request, failIfRecomputed), complete);
    await assert.rejects(() => repository.completeSuccess(operation.id, lease, resultFixture),
      assertCode("ai_lease_lost"));
    assert.equal(await count(owner, `select count(*)::int from ${results} where operation_id=$1`, [operation.id]), 1);
    await assert.rejects(() => runtimePool.query(
      `update ${results} set payload='{"analysis":"changed"}' where operation_id=$1`, [operation.id]),
    assertCode("42501"));
    await assert.rejects(() => runtimePool.query(`delete from ${results} where operation_id=$1`, [operation.id]),
      assertCode("42501"));
    await assert.rejects(() => runtimePool.query(
      `insert into ${results}(operation_id,result_schema_version,payload) values($1,1,'{}')`, [operation.id]),
    assertCode("23505"));
    await assert.rejects(() => runtimePool.query(
      `insert into ${results}(operation_id,result_schema_version,payload) values($1,1,'{}')`, [randomUUID()]),
    assertCode("23503"));
    await assert.rejects(() => runtimePool.query(
      `update ${ops} set outcome=null, finished_at=null where id=$1`, [operation.id]),
    assertCode("23514"));

    phase = "lease expiry during lock wait and reclaim";
    const stale = leaseFor(await claim(fixture, second.executionId));
    await repository.markDispatch(second.id, stale);
    await verifyExpiredFenceAfterLock(owner, fixture, repository, second.id, stale);
    const scope = { type: AI_OPERATION_JOB_TYPE, idempotencyKey: `ai:${second.id}` };
    await fixture.recoverExpiredExecution(stale.id, scope);
    const reclaimed = leaseFor(await claim(fixture, stale.id));
    assert(reclaimed.claimVersion > stale.claimVersion);
    await assert.rejects(() => repository.completeFailure(second.id, stale, "ai_outcome_unknown"),
      assertCode("ai_lease_lost"));
    await assert.rejects(() => repository.markDispatch(second.id, reclaimed), assertCode("ai_operation_state_conflict"));
    await assert.rejects(() => repository.completeSuccess(second.id, reclaimed, resultFixture),
      assertCode("ai_operation_state_conflict"));
    const recovering = await concurrentRepository.admit(separateRequest, failIfRecomputed);
    assert.equal(recovering.operation.executionId, stale.id);
    assert.equal(recovering.operation.dispatchClaimVersion, stale.claimVersion);
    assert.equal(recovering.result, null);

    phase = "record unknown outcome on the sending claim";
    const unknownRequest = newAdmission();
    const uncertain = (await repository.admit(unknownRequest, defaults)).operation;
    const uncertainLease = leaseFor(await claim(fixture, uncertain.executionId));
    await assert.rejects(() => repository.completeFailure(uncertain.id, uncertainLease, "ai_outcome_unknown"),
      assertCode("ai_operation_state_conflict"));
    await repository.markDispatch(uncertain.id, uncertainLease);
    const unknown = await repository.completeFailure(uncertain.id, uncertainLease, "ai_outcome_unknown");
    assert.equal(unknown.operation.errorCode, "ai_outcome_unknown");
    assert.equal(unknown.result, null);
    assert.equal((await fixture.getExecution(uncertainLease.id))?.lastErrorCode, "ai_outcome_unknown");
    assert.deepEqual(await concurrentRepository.admit(unknownRequest, failIfRecomputed), unknown);

    phase = "record unavailable pinned version without dispatch";
    const unavailable = await repository.completeFailure(chosen.id, leaseFor(await claim(fixture, chosen.executionId)),
      "ai_version_unavailable");
    assert.equal(unavailable.operation.promptVersion, chosen.promptVersion);
    assert.equal(unavailable.operation.dispatchClaimVersion, null);
    assert.equal(unavailable.operation.errorCode, "ai_version_unavailable");
    assert.equal(unavailable.result, null);
    assert.equal((await fixture.getExecution(chosen.executionId))?.status, "failed");

    phase = "expired final attempt prepares reconciliation without reopening Jobs";
    const lastRequest = newAdmission();
    const last = (await repository.admit(lastRequest, defaults)).operation;
    const lastScope = { type: AI_OPERATION_JOB_TYPE, idempotencyKey: `ai:${last.id}` };
    const lastJob = await fixture.getExecution(last.executionId);
    assert(lastJob && lastJob.maxAttempts > 0);
    let finalClaim: Claim | undefined;
    for (let attempt = 1; attempt <= lastJob.maxAttempts; attempt += 1) {
      finalClaim = await claim(fixture, last.executionId);
      if (attempt === lastJob.maxAttempts) await repository.markDispatch(last.id, leaseFor(finalClaim));
      await owner.query(`update ${executions} set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1`,
        [finalClaim.id]);
      await fixture.recoverExpiredExecution(finalClaim.id, lastScope);
    }
    assert(finalClaim);
    const expired = await fixture.getExecution(last.executionId);
    assert.equal(expired?.status, "failed");
    assert.equal(expired?.lastErrorCode, "lease_expired");
    assert.equal(expired?.attemptCount, lastJob.maxAttempts);
    const prepared = await repository.admit(lastRequest, failIfRecomputed);
    assert.equal(prepared.operation.executionId, last.executionId);
    assert.equal(prepared.operation.dispatchClaimVersion, finalClaim.claimVersion);
    assert.equal(prepared.operation.outcome, null);
    assert.equal(prepared.result, null);
    assert.equal(await fixture.claimExecution(last.executionId, randomUUID(), 60), null);
    await assert.rejects(() => repository.completeFailure(last.id, leaseFor(finalClaim), "ai_outcome_unknown"),
      assertCode("ai_lease_lost"));
    assert.deepEqual(await fixture.getExecution(last.executionId), expired);
  } finally {
    const previousPhase = phase;
    phase = "cleanup synthetic rows";
    let cleanup: PoolClient | undefined;
    let cleanupStarted = false;
    try {
      cleanup = await owner.connect();
      await cleanup.query("begin");
      cleanupStarted = true;
      await cleanup.query(
        `delete from ${results} r using ${ops} o where r.operation_id=o.id and o.key_scope=$1 and o.source_id=$2`,
        [keyScope, sourceId],
      );
      await cleanup.query(`delete from ${ops} where key_scope=$1 and source_id=$2`, [keyScope, sourceId]);
      await cleanup.query(`delete from ${executions} where type=$1 and id=any($2::text[])`,
        [AI_OPERATION_JOB_TYPE, [...ids]]);
      await cleanup.query("commit");
      cleanupStarted = false;
      assert.equal(await count(owner, `select count(*)::int from ${ops} where key_scope=$1`, [keyScope]), 0);
      assert.equal(await count(owner, `select count(*)::int from ${executions} where id=any($1::text[])`, [[...ids]]), 0);
      phase = previousPhase;
    } finally {
      if (cleanup) {
        try { if (cleanupStarted) await cleanup.query("rollback"); }
        finally { cleanup.release(); }
      }
      await Promise.all([fixture.close(), secondConnection.close(), runtimePool.end(), owner.end()]);
    }
  }
  console.log("ai_storage_postgres_check=passed");
}

main().catch((error: unknown) => {
  const failure = error as { code?: unknown };
  const code = typeof failure?.code === "string" && /^[A-Za-z0-9_]{1,48}$/.test(failure.code)
    ? failure.code : "CHECK_FAILED";
  console.error(JSON.stringify({ check: "ai-storage-postgres", phase, code }));
  process.exitCode = 1;
});
