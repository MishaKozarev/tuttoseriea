import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { AiOperationRepository, AiStorageError } from "../ai-operations/repository";
import { checkReadiness, executeGeneration, prepareGeneration, type Service } from "../ai-service/generation";
import { AiServiceTransportError } from "../ai-service/transport";
import type { JobRunnerConfig } from "./config";
import type { JobRepository } from "./repository";

type Work = Extract<Awaited<ReturnType<AiOperationRepository["takeNext"]>>, { claim: unknown }>;
type Options = {
  scope: string;
  config: JobRunnerConfig;
  service: Service;
  jobs: JobRepository;
  operations: AiOperationRepository;
};

// AI completion already owns Jobs finalization. Never return a result to runJobOnce.
async function handle(work: Work, options: Options, shutdown: AbortSignal) {
  const { claim, operation } = work;
  const { config, jobs, operations, service } = options;
  const lease = { id: claim.id, runnerId: claim.claimedBy, claimVersion: claim.claimVersion };
  const id = operation.id;
  const request = prepareGeneration(operation, service);
  if (!request) {
    await operations.completeFailure(id, lease, "ai_version_unavailable");
    return "failed";
  }
  const lost = new AbortController();
  const done = new AbortController();
  const signal = AbortSignal.any([shutdown, lost.signal]);
  const heartbeat = async () => {
    while (!done.signal.aborted) {
      try {
        await sleep(Math.floor((config.leaseSeconds * 1000) / 3), undefined, { signal: done.signal });
        const renewed = await jobs.withTransaction((client) =>
          jobs.heartbeat(lease, config.leaseSeconds, client),
        );
        if (renewed) continue;
      } catch {
        if (done.signal.aborted) return;
      }
      lost.abort();
      break;
    }
  };
  const loop = heartbeat();
  try {
    try {
      await checkReadiness(service, signal);
    } catch (error) {
      if (lost.signal.aborted) return "lease_lost";
      const transient =
        error instanceof AiServiceTransportError &&
        (error.code === "TIMEOUT" || error.code === "NETWORK_ERROR" || (error.upstreamStatus ?? 0) >= 500);
      if (transient && claim.attemptCount < claim.maxAttempts) {
        await operations.retryBeforeDispatch(id, lease, claim.attemptCount, config);
        return "retry";
      }
      await operations.completeFailure(id, lease, "ai_generation_failed");
      return "failed";
    }
    if (signal.aborted) return "interrupted";
    const deadline = performance.now() + request.remainingMs;
    await operations.markDispatch(id, lease);
    // No retry beyond this point, even when the provider reports NOT_STARTED.
    request.remainingMs = Math.floor(deadline - performance.now());
    let response;
    try {
      if (!signal.aborted && request.remainingMs > 0) {
        response = await executeGeneration(service, request, signal);
      }
    } catch {
      // Untrusted or incomplete HTTP response. Do not copy upstream diagnostics.
    }
    if (lost.signal.aborted) return "lease_lost";
    if (response?.status === "succeeded" && performance.now() < deadline && !signal.aborted) {
      const { resultSchemaVersion, payload, usage } = response;
      await operations.completeSuccess(id, lease, { resultSchemaVersion, payload, usage });
      return "succeeded";
    }
    const code =
      response?.status === "not_started" && response.code === "VERSION_UNAVAILABLE"
        ? "ai_version_unavailable"
        : response?.status === "failed" || response?.status === "not_started"
          ? "ai_generation_failed"
          : "ai_outcome_unknown";
    await operations.completeFailure(id, lease, code);
    return code === "ai_outcome_unknown" ? code : "failed";
  } catch (error) {
    if (error instanceof AiStorageError && error.code === "ai_lease_lost") return "lease_lost";
    // A lost COMMIT acknowledgement must never cause a second completion or POST.
    const stored = await operations.get(id);
    if (stored?.operation.outcome) return stored.operation.outcome;
    throw error; // leave a live execution alone until fenced recovery
  } finally {
    done.abort();
    await loop;
  }
}

export async function consumeOne(options: Options, shutdown: AbortSignal) {
  if (
    shutdown.aborted ||
    !options.service.synthetic ||
    options.config.jobsSchema !== "jobs" ||
    !/^synthetic:[a-f0-9-]{36}$/.test(options.scope)
  )
    return "disabled";
  const work = await options.operations.takeNext(options.scope, randomUUID(), options.config);
  if (!work) return "idle";
  if (typeof work === "string") return work;
  return handle(work, options, shutdown);
}

export async function consume(options: Options, stop: AbortSignal) {
  const cancel = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const drain = () => {
    timer = setTimeout(() => cancel.abort(), 10000);
  };
  stop.addEventListener("abort", drain, { once: true });
  try {
    while (!stop.aborted) {
      let state;
      try {
        state = await consumeOne(options, cancel.signal);
        if (state === "disabled") return;
        if (state !== "idle") console.info("ai_consumer=" + state);
      } catch (error) {
        if (error instanceof AiStorageError && error.code === "ai_operation_state_conflict") throw error;
        console.error("ai_consumer=storage_unavailable");
      }
      if (!state || state === "idle") await sleep(1000, undefined, { signal: stop }).catch(() => undefined);
    }
  } finally {
    clearTimeout(timer);
    stop.removeEventListener("abort", drain);
  }
}
