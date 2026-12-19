import { randomUUID } from "node:crypto";
import type { AiOperation } from "../ai-operations/repository";
import { validateResult } from "../ai-operations/contracts";
import type { components } from "../generated/ai-service-openapi";
import { AiServiceTransportError, decodeHealthResponse, requestAiServiceJson } from "./transport";

type Request = components["schemas"]["ExecutionRequest"];
type Outcome = components["schemas"]["Outcome"];
export type Service = { url: URL; apiKey: string; synthetic: boolean };

export function prepareGeneration(op: AiOperation, service: Service): Request | null {
  const {
    workflowKey,
    workflowVersion,
    promptVersion,
    inputSchemaVersion,
    generationProfileVersion,
    inputSnapshot,
    generationConfig: config,
  } = op;
  if (
    !service.synthetic ||
    workflowKey !== "synthetic.structured.v1" ||
    workflowVersion !== "v1" ||
    promptVersion !== "v1" ||
    inputSchemaVersion !== 1 ||
    generationProfileVersion !== "fake.v1" ||
    config.provider !== "fake" ||
    config.model !== "synthetic" ||
    config.timeoutMs > 60000 ||
    !inputSnapshot.text.trim() ||
    Buffer.byteLength(inputSnapshot.text) + Buffer.byteLength("Return synthetic items.") > 65536
  )
    return null;
  const request: Request = {
    operationId: op.id,
    workflowKey,
    workflowVersion,
    promptVersion,
    inputSchemaVersion,
    generationProfileVersion,
    inputSnapshot,
    remainingMs: config.timeoutMs,
    generationConfig: { ...config, provider: config.provider, model: config.model },
  };
  return Buffer.byteLength(JSON.stringify(request)) <= 512 * 1024 ? request : null;
}

function exact(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

export function decodeOutcome(raw: unknown, request: Request): Outcome {
  const bad = () => new AiServiceTransportError("INVALID_SCHEMA");
  if (!raw || typeof raw !== "object") throw bad();
  const value = raw as Record<string, unknown>;
  if (value.operationId !== request.operationId) throw bad();
  switch (value.status) {
    case "succeeded": {
      if (
        !exact(value, "operationId", "status", "resultSchemaVersion", "payload", "usage") ||
        value.resultSchemaVersion !== 1 ||
        !exact(value.payload, "items") ||
        !Array.isArray(value.payload.items) ||
        !value.payload.items.every((item) => exact(item, "label") && typeof item.label === "string")
      )
        throw bad();
      validateResult(
        {
          resultSchemaVersion: 1,
          payload: value.payload,
          usage: value.usage as components["schemas"]["Usage"] | null,
        },
        request.generationConfig,
      );
      break;
    }
    case "not_started":
      if (
        !exact(value, "operationId", "status", "code") ||
        typeof value.code !== "string" ||
        ![
          "VERSION_UNAVAILABLE",
          "INVALID_REQUEST",
          "INVALID_CONFIGURATION",
          "UNSUPPORTED_SCHEMA",
          "DEADLINE_EXPIRED",
          "TEMPORARY_NOT_STARTED",
        ].includes(value.code)
      )
        throw bad();
      break;
    case "failed":
      if (
        !exact(value, "operationId", "status", "code") ||
        typeof value.code !== "string" ||
        !["REFUSAL", "INCOMPLETE_OUTPUT", "INVALID_OUTPUT", "OUTPUT_LIMIT_EXCEEDED"].includes(value.code)
      )
        throw bad();
      break;
    case "outcome_unknown":
      if (!exact(value, "operationId", "status")) throw bad();
      break;
    default:
      throw bad();
  }
  return value as Outcome;
}

export function executeGeneration(service: Service, request: Request, signal: AbortSignal) {
  return requestAiServiceJson({
    url: new URL("/internal/generation/execute", service.url),
    requestId: randomUUID(),
    method: "POST",
    apiKey: service.apiKey,
    signal,
    body: JSON.stringify(request),
    timeoutMs: request.remainingMs,
    maxResponseBytes: 128 * 1024,
    decode: (value) => decodeOutcome(value, request),
  });
}

export function checkReadiness(service: Service, signal: AbortSignal) {
  return requestAiServiceJson({
    url: new URL("/internal/health", service.url),
    requestId: randomUUID(),
    apiKey: service.apiKey,
    signal,
    timeoutMs: 5000,
    maxResponseBytes: 16384,
    decode: decodeHealthResponse,
  });
}
