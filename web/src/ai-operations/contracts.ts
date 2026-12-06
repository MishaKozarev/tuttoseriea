import { createHash } from "node:crypto";
import type { JsonObject } from "../jobs/types";

const MAX_INPUT_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_OUTPUT_TOKENS = 4096;
const MAX_INTEGER = 2_147_483_647;
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/;
const secretField = /^(authorization|cookie|setcookie|apikey|openaiapikey|internalapikey|aiserviceinternalapikey|accesstoken|refreshtoken|authtoken|sessiontoken|bearertoken|password|secret|clientsecret|credentials|privatekey)$/i;

export type AiStorageErrorCode =
  | "ai_storage_invalid_request"
  | "ai_storage_invalid_result"
  | "ai_operation_key_conflict"
  | "ai_operation_state_conflict"
  | "ai_lease_lost"
  | "ai_storage_failure";

export class AiStorageError extends Error {
  constructor(readonly code: AiStorageErrorCode) {
    super(code);
    this.name = "AiStorageError";
  }
}

export type AiFailureCode = "ai_outcome_unknown" | "ai_generation_failed" | "ai_version_unavailable";

export type AiSource = {
  kind: "article_draft" | "news_item";
  id: string;
  revision: string;
};

export type AiGenerationConfig = {
  provider: "openai" | "fake";
  model: string;
  maxOutputTokens: number;
  maxOutputBytes: number;
  timeoutMs: number;
};

type WorkflowVersions = {
  workflowVersion: string;
  promptVersion: string;
  generationProfileVersion: string;
  inputSchemaVersion: number;
};

export type ResolvedAiExecution = WorkflowVersions & { generationConfig: AiGenerationConfig };

type ExplicitOptions = Partial<WorkflowVersions & AiGenerationConfig>;

export type AiOperationRequest = {
  keyScope: string;
  requestKey: string;
  actorAccountId?: string | null;
  source: AiSource;
  workflowKey: string;
  inputSnapshot: { text: string };
  explicit: ExplicitOptions;
};

export type AiResultInput = {
  resultSchemaVersion: number;
  payload: JsonObject;
  usage?: { inputTokens: number; outputTokens: number } | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function hasOnlyKeys(value: unknown, keys: readonly string[]): boolean {
  return isRecord(value) && Reflect.ownKeys(value).every((key) =>
    typeof key === "string" && keys.includes(key) && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, "value"),
  );
}

function isIdentifier(value: unknown, max = 128): value is string {
  return typeof value === "string" && value.length <= max && identifier.test(value);
}

function isInteger(value: unknown, min: number, max = MAX_INTEGER): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

const optionChecks = {
  workflowVersion: isIdentifier,
  promptVersion: isIdentifier,
  generationProfileVersion: isIdentifier,
  inputSchemaVersion: (value: unknown) => isInteger(value, 1),
  provider: (value: unknown) => value === "openai" || value === "fake",
  model: isIdentifier,
  maxOutputTokens: (value: unknown) => isInteger(value, 1, MAX_OUTPUT_TOKENS),
  maxOutputBytes: (value: unknown) => isInteger(value, 1, MAX_OUTPUT_BYTES),
  timeoutMs: (value: unknown) => isInteger(value, 1),
};
const optionKeys = Object.keys(optionChecks) as (keyof ExplicitOptions)[];
const versionKeys = ["workflowVersion", "promptVersion", "generationProfileVersion", "inputSchemaVersion"];
const configKeys = optionKeys.filter((key) => !versionKeys.includes(key));

export function normalizeRequest(input: AiOperationRequest): AiOperationRequest {
  if (!hasOnlyKeys(input, [
    "keyScope", "requestKey", "actorAccountId", "source", "workflowKey", "inputSnapshot", "explicit",
  ]) ||
    !isIdentifier(input.keyScope) || !isIdentifier(input.requestKey) ||
    (input.actorAccountId != null && !isIdentifier(input.actorAccountId)) ||
    !hasOnlyKeys(input.source, ["kind", "id", "revision"]) ||
    !["article_draft", "news_item"].includes(input.source.kind) ||
    !isIdentifier(input.source.id) || !isIdentifier(input.source.revision) ||
    (input.source.kind === "article_draft" &&
      (!/^(0|[1-9][0-9]*)$/.test(input.source.revision) ||
        !isInteger(Number(input.source.revision), 0))) ||
    !isIdentifier(input.workflowKey) || !hasOnlyKeys(input.inputSnapshot, ["text"]) ||
    typeof input.inputSnapshot.text !== "string" || !input.inputSnapshot.text.trim() ||
    !input.inputSnapshot.text.isWellFormed() || input.inputSnapshot.text.includes("\0") ||
    Buffer.byteLength(input.inputSnapshot.text, "utf8") > MAX_INPUT_BYTES ||
    !hasOnlyKeys(input.explicit, optionKeys)) {
    throw new AiStorageError("ai_storage_invalid_request");
  }

  // Fixed property order and explicit options only. An absent option and an
  // explicitly chosen value have different request identities.
  const explicit = Object.fromEntries(optionKeys.flatMap((key) => {
    if (!Object.hasOwn(input.explicit, key)) return [];
    const value = input.explicit[key];
    if (!optionChecks[key](value)) throw new AiStorageError("ai_storage_invalid_request");
    return [[key, value]];
  }));
  return {
    keyScope: input.keyScope,
    requestKey: input.requestKey,
    actorAccountId: input.actorAccountId ?? null,
    source: { kind: input.source.kind, id: input.source.id, revision: input.source.revision },
    workflowKey: input.workflowKey,
    inputSnapshot: { text: input.inputSnapshot.text },
    explicit,
  };
}

export const AI_REQUEST_FINGERPRINT_VERSION = 1;

export function requestFingerprint(request: AiOperationRequest): string {
  return createHash("sha256").update(JSON.stringify([
    AI_REQUEST_FINGERPRINT_VERSION, request.actorAccountId, request.source, request.workflowKey,
    request.inputSnapshot, request.explicit,
  ])).digest("hex");
}

export function resolveExecution(defaults: ResolvedAiExecution, explicit: ExplicitOptions): ResolvedAiExecution {
  if (!hasOnlyKeys(defaults, [...versionKeys, "generationConfig"]) ||
    !hasOnlyKeys(defaults.generationConfig, configKeys)) {
    throw new AiStorageError("ai_storage_invalid_request");
  }
  const selected = { ...defaults.generationConfig, ...defaults, ...explicit };
  if (!optionKeys.every((key) => optionChecks[key](selected[key]))) {
    throw new AiStorageError("ai_storage_invalid_request");
  }
  return {
    workflowVersion: selected.workflowVersion,
    promptVersion: selected.promptVersion,
    generationProfileVersion: selected.generationProfileVersion,
    inputSchemaVersion: selected.inputSchemaVersion,
    generationConfig: {
      provider: selected.provider,
      model: selected.model,
      maxOutputTokens: selected.maxOutputTokens,
      maxOutputBytes: selected.maxOutputBytes,
      timeoutMs: selected.timeoutMs,
    },
  };
}

function cleanJson(value: unknown, depth: number, budget: { remaining: number }): unknown {
  if (depth > 32 || --budget.remaining < 0) throw new AiStorageError("ai_storage_invalid_result");
  if (value === null || typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    (typeof value === "string" && value.isWellFormed() && !value.includes("\0"))) return value;
  if (Array.isArray(value) && value.length < budget.remaining &&
    Reflect.ownKeys(value).length === value.length + 1) {
    const items: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      const element = Object.getOwnPropertyDescriptor(value, i);
      if (!element || !Object.hasOwn(element, "value")) throw new AiStorageError("ai_storage_invalid_result");
      items.push(cleanJson(element.value, depth + 1, budget));
    }
    return items;
  }
  if (!isRecord(value)) throw new AiStorageError("ai_storage_invalid_result");
  const result: JsonObject = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, key)!;
    if (typeof key !== "string" || !key.isWellFormed() || key.includes("\0") || !field.enumerable ||
      !Object.hasOwn(field, "value") || secretField.test(key.replace(/[-_]/g, ""))) {
      throw new AiStorageError("ai_storage_invalid_result");
    }
    result[key] = cleanJson(field.value, depth + 1, budget);
  }
  return result;
}

export function validateResult(input: AiResultInput, config: AiGenerationConfig): string {
  if (!hasOnlyKeys(input, ["resultSchemaVersion", "payload", "usage"]) ||
    !isInteger(input.resultSchemaVersion, 1) || !isRecord(input.payload) ||
    (input.usage != null &&
      (!hasOnlyKeys(input.usage, ["inputTokens", "outputTokens"]) ||
        !isInteger(input.usage.inputTokens, 0) ||
        !isInteger(input.usage.outputTokens, 0, config.maxOutputTokens)))) {
    throw new AiStorageError("ai_storage_invalid_result");
  }
  const payload = JSON.stringify(cleanJson(input.payload, 0, { remaining: config.maxOutputBytes }));
  if (Buffer.byteLength(payload, "utf8") > config.maxOutputBytes) {
    throw new AiStorageError("ai_storage_invalid_result");
  }
  return payload;
}
