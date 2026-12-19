import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { config as loadEnv } from "dotenv";
import { Pool } from "pg";

import { articleTestTargets } from "./articles-test-target";
import { AiOperationRepository, type AiOperationRequest } from "../src/ai-operations/repository";
import { JobRepository } from "../src/jobs/repository";
import { consume, consumeOne } from "../src/jobs/ai-consumer";
import { getJobRunnerConfig } from "../src/jobs/config";

loadEnv({ path: ".env.local", quiet: true });
loadEnv({ path: ".env", quiet: true });
let phase = "target";
const apiKey = randomUUID();
const canary = "consumer-private-input";

async function main() {
  const { runtime, migration } = articleTestTargets(process.env);
  assert.notEqual(runtime.username, migration.username);
  const scope = "synthetic:" + randomUUID();
  const config = {
    ...getJobRunnerConfig(),
    jobsSchema: "jobs",
    leaseSeconds: 2,
    retryDelaySeconds: 1,
    retryDelayCapSeconds: 2,
  };
  const jobs = new JobRepository(config);
  const peer = new JobRepository(config);
  const operations = new AiOperationRepository(jobs);
  const owner = new Pool({ connectionString: migration.href, max: 3, statement_timeout: 10000 });
  const sourceId = randomUUID();
  const requests = new Map<string, AiOperationRequest>();
  const admit = async (explicit: AiOperationRequest["explicit"] = {}, text = canary) => {
    const input: AiOperationRequest = {
      keyScope: scope,
      requestKey: randomUUID(),
      source: { kind: "article_draft", id: sourceId, revision: "1" },
      workflowKey: "synthetic.structured.v1",
      inputSnapshot: { text },
      explicit,
    };
    const { operation } = await operations.admit(input, () => ({
      workflowVersion: "v1",
      promptVersion: "v1",
      inputSchemaVersion: 1,
      generationProfileVersion: "fake.v1",
      generationConfig: {
        provider: "fake",
        model: "synthetic",
        timeoutMs: 10000,
        maxOutputTokens: 4096,
        maxOutputBytes: 65536,
      },
    }));
    requests.set(operation.executionId, input);
    return operation;
  };
  const expire = (id: string) =>
    owner.query(
      "update jobs.executions set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1 and status='running'",
      [id],
    );
  const due = (id: string) =>
    owner.query(
      "update jobs.executions set available_at=clock_timestamp() where id=$1 and status='pending'",
      [id],
    );
  const claim = async (id: string) => {
    const current = await jobs.claimExecution(id, randomUUID(), 30);
    assert(current);
    return { id, runnerId: current.claimedBy, claimVersion: current.claimVersion };
  };

  phase = "loopback FastAPI";
  const python = resolve(
    "../ai-service/.venv",
    process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
  );
  const child = spawn(python, ["tests/local_consumer_server.py"], {
    cwd: resolve("../ai-service"),
    windowsHide: true,
    env: {
      NODE_ENV: "test",
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      AI_SERVICE_INTERNAL_API_KEY: apiKey,
      AI_GENERATION_TEST_MODE: "synthetic",
    },
  });
  const exit = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let diagnostics = "";
  child.stderr.on("data", (chunk) => {
    diagnostics += chunk;
  });
  let posts = 0;
  let mode = "temporary";
  let notify = () => {};
  const fixture = createServer(async (req, res) => {
    const headers = {
      "Content-Type": "application/json",
      "X-Request-ID": req.headers["x-request-id"] as string,
    };
    if (req.url === "/internal/health") {
      if (mode === "offline") {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, headers).end('{"status":"ok"}');
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const { operationId } = JSON.parse(body);
    posts++;
    notify();
    if (mode === "disconnect") {
      req.socket.destroy();
      return;
    }
    if (mode === "hang" || mode === "timeout") return;
    if (mode === "slow") await delay(2600);
    const label = "\u0001".repeat(10918) + "xxxx";
    const success = {
      operationId,
      status: "succeeded",
      resultSchemaVersion: 1,
      usage: null,
      payload: { items: [{ label }] },
    };
    if (mode === "malformed") Object.assign(success.payload.items[0], { extra: "private-upstream" });
    res
      .writeHead(200, headers)
      .end(
        JSON.stringify(
          mode === "temporary"
            ? { operationId, status: "not_started", code: "TEMPORARY_NOT_STARTED" }
            : success,
        ),
      );
  });
  const watchdog = setTimeout(() => child.kill(), 90000);
  try {
    const port = Number((await lines.next()).value);
    assert(port > 0 && port <= 65535);
    const service = { url: new URL("http://127.0.0.1:" + port), apiKey, synthetic: true };
    const options = { scope, config, service, jobs, operations };
    const other = { ...options, jobs: peer, operations: new AiOperationRepository(peer) };
    const run = (opts = options, signal = new AbortController().signal) => consumeOne(opts, signal);
    phase = "live health";
    const live = await promisify(execFile)(
      process.execPath,
      ["--conditions", "react-server", "--import", "tsx", "scripts/check-ai-service-live.ts"],
      {
        env: { ...process.env, AI_SERVICE_URL: service.url.href, AI_SERVICE_INTERNAL_API_KEY: apiKey },
      },
    );
    assert(live.stdout.includes("ai_service_live_check=passed"));
    phase = "concurrent real FastAPI fake";
    const maxText = "\u0001".repeat(65536 - Buffer.byteLength("Return synthetic items."));
    const first = await admit({}, maxText);
    assert.equal(await run({ ...options, service: { ...service, synthetic: false } }), "disabled");
    assert.deepEqual((await Promise.all([run(), run(other)])).sort(), ["idle", "succeeded"]);
    const stored = await operations.get(first.id);
    assert.deepEqual(stored?.result?.payload, { items: [{ label: "synthetic" }] });
    assert.equal(stored?.result?.inputTokens, null);
    assert.equal((await jobs.getExecution(first.executionId))?.attemptCount, 1);
    phase = "version/profile denial";
    for (const override of [
      { provider: "openai" as const },
      { model: "other" },
      { workflowVersion: "v2" },
      { promptVersion: "v2" },
      { generationProfileVersion: "v2" },
      { inputSchemaVersion: 2 },
    ]) {
      const invalid = await admit(override);
      assert.equal(await run(), "failed");
      assert.equal((await operations.get(invalid.id))?.operation.dispatchStartedAt, null);
    }
    phase = "crash before dispatch";
    const before = await admit();
    await claim(before.executionId);
    await expire(before.executionId);
    assert.equal(await run(other), "retry");
    assert.equal(await run(), "idle");
    await due(before.executionId);
    assert.equal(await run(), "succeeded");

    phase = "crash after marker and terminal recovery";
    for (const last of [false, true]) {
      const op = await admit();
      if (last)
        await owner.query("update jobs.executions set attempt_count=max_attempts-1 where id=$1", [
          op.executionId,
        ]);
      const lease = await claim(op.executionId);
      await operations.markDispatch(op.id, lease);
      await expire(lease.id);
      if (last)
        await jobs.recoverExpiredExecution(lease.id, {
          type: "ai.editorial-operation",
          idempotencyKey: "ai:" + op.id,
        });
      const original = await jobs.getExecution(lease.id);
      assert.equal(await run(other), "reconciled");
      assert.equal((await operations.get(op.id))?.operation.outcome, "ai_outcome_unknown");
      if (last) assert.deepEqual(await jobs.getExecution(lease.id), original);
      await assert.rejects(operations.markDispatch(op.id, lease));
    }
    phase = "heartbeat lock wait";
    const blocked = await admit();
    const lease = await claim(blocked.executionId);
    const lock = await owner.connect();
    try {
      await lock.query("begin");
      await lock.query(
        "update jobs.executions set lease_expires_at=clock_timestamp()+interval '700 milliseconds' where id=$1",
        [lease.id],
      );
      const renewal = jobs.withTransaction((c) => jobs.heartbeat(lease, 30, c));
      await delay(1100);
      assert(
        (await lock.query("select 1 from pg_stat_activity where pg_backend_pid()=any(pg_blocking_pids(pid))"))
          .rowCount,
      );
      await lock.query("commit");
      assert.equal(await renewal, null);
    } finally {
      await lock.query("rollback");
      lock.release();
    }
    assert.equal(await run(), "retry");
    await due(lease.id);
    const newer = await claim(lease.id);
    assert.equal(await jobs.withTransaction((c) => jobs.heartbeat(lease, 30, c)), null);
    await operations.completeFailure(blocked.id, newer, "ai_generation_failed");

    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    const address = fixture.address();
    assert(address && typeof address === "object");
    const local = { ...options, service: { ...service, url: new URL("http://127.0.0.1:" + address.port) } };
    phase = "backoff exhaustion";
    mode = "offline";
    const exhausted = await admit();
    for (let i = 1; i <= 3; i++) {
      assert.equal(await run(local), i === 3 ? "failed" : "retry");
      const job = await jobs.getExecution(exhausted.executionId);
      assert.equal(job?.attemptCount, i);
      if (i !== 3) {
        assert(Math.abs(job.availableAt.getTime() - job.updatedAt.getTime() - 1000 * i) < 50);
        assert.equal(await run(local), "idle");
        await due(job.id);
      }
    }
    assert.equal(posts, 0);
    for (const test of ["temporary", "malformed", "disconnect", "slow", "hang", "lost", "timeout"]) {
      phase = "post dispatch " + test;
      mode = test === "lost" ? "hang" : test;
      const op = await admit(test === "timeout" ? { timeoutMs: 1000 } : {});
      const controller = new AbortController();
      const sent = new Promise<void>((resolve) => {
        notify = resolve;
      });
      const previous: number = posts;
      const pending = run(local, controller.signal);
      await Promise.race([sent, pending]);
      if (test === "hang") controller.abort();
      if (test === "lost") await expire(op.executionId);
      assert.equal(
        await pending,
        test === "slow"
          ? "succeeded"
          : test === "temporary"
            ? "failed"
            : test === "lost"
              ? "lease_lost"
              : "ai_outcome_unknown",
      );
      if (test === "lost") assert.equal(await run(other), "reconciled");
      const record = await operations.get(op.id);
      if (test === "slow") {
        assert.equal(Buffer.byteLength(JSON.stringify(record?.result?.payload)), 65536);
      }
      assert.equal(posts, previous + 1);
      assert.equal(await run(local), "idle");
      assert.equal((await jobs.getExecution(op.executionId))?.attemptCount, 1);
    }
    phase = "graceful drain";
    mode = "slow";
    const active = await admit();
    const stopping = new AbortController();
    const started = new Promise<void>((resolve) => {
      notify = resolve;
    });
    const loop = consume(local, stopping.signal);
    await Promise.race([started, loop]);
    stopping.abort();
    const waiting = await admit();
    await loop;
    assert.equal((await operations.get(active.id))?.operation.outcome, "succeeded");
    assert.equal((await jobs.getExecution(waiting.executionId))?.attemptCount, 0);
    mode = "temporary";
    assert.equal(await run(local), "failed");
    phase = "commit rollback and ambiguous acknowledgement";
    mode = "success";
    for (const rollback of [true, false]) {
      const op = await admit();
      const beforePosts: number = posts;
      class CommitFixture extends AiOperationRepository {
        override async completeSuccess(
          ...args: Parameters<AiOperationRepository["completeSuccess"]>
        ): Promise<never> {
          await super.completeSuccess(...args);
          throw new Error("simulated lost acknowledgement");
        }
      }
      const original = jobs.finalizeSuccess.bind(jobs);
      try {
        if (rollback)
          jobs.finalizeSuccess = async (...args) => {
            assert.equal((await original(...args))?.status, "succeeded");
            return null;
          };
        const status = await run({ ...local, operations: new CommitFixture(jobs) });
        assert.equal(status, rollback ? "lease_lost" : "succeeded");
        if (rollback) {
          assert.equal((await operations.get(op.id))?.operation.outcome, null);
          assert.equal(
            (await owner.query("select 1 from editorial_ai.ai_results where operation_id=$1", [op.id]))
              .rowCount,
            0,
          );
          await expire(op.executionId);
          assert.equal(await run(other), "reconciled");
        }
        assert.equal(posts, beforePosts + 1);
      } finally {
        jobs.finalizeSuccess = original;
      }
    }
    phase = "terminal replay";
    for (const [id, input] of requests) {
      const record = await operations.admit(input, () => assert.fail("unexpected resolution"));
      assert.equal(record.operation.executionId, id);
      assert(record.operation.outcome);
      assert.equal(!!record.result, record.operation.outcome === "succeeded");
      const job = await jobs.getExecution(id);
      assert.equal(job?.status, record.result ? "succeeded" : "failed");
      assert(!JSON.stringify(job).includes(canary));
    }
    assert.equal(await run(other), "idle");
    phase = "fake attempts and diagnostics";
    child.stdin.end("\n");
    assert.equal(Number((await lines.next()).value), 2);
    assert.equal((await exit)[0], 0);
    assert(
      !diagnostics.includes(apiKey) && !diagnostics.includes(canary) && !diagnostics.includes('"items"'),
    );
  } finally {
    clearTimeout(watchdog);
    if (child.exitCode === null) child.kill();
    fixture.closeAllConnections();
    fixture.close();
    try {
      await owner.query(
        "delete from editorial_ai.ai_results where operation_id in (select id from editorial_ai.ai_operations where key_scope=$1 and source_id=$2)",
        [scope, sourceId],
      );
      await owner.query("delete from editorial_ai.ai_operations where key_scope=$1 and source_id=$2", [
        scope,
        sourceId,
      ]);
      await owner.query(
        "delete from jobs.executions where type='ai.editorial-operation' and id=any($1::text[])",
        [[...requests.keys()]],
      );
    } finally {
      await Promise.all([jobs.close(), peer.close(), owner.end()]);
    }
  }
  console.info("ai_consumer_postgres_fastapi_check=passed live_health=passed fake_attempts=2");
}
main().catch((error) => {
  console.error({
    phase,
    code: error instanceof assert.AssertionError ? "assertion_failed" : "check_failed",
    line: String(error?.stack).match(/check-ai-consumer\.ts:\d+/)?.[0],
  });
  process.exitCode = 1;
});
