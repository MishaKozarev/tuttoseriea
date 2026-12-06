import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  API_ERROR_CODES,
  ApplicationError,
  REQUEST_ID_HEADER,
  normalizeRequestId,
  serializeApiError,
} from "../src/api/errors";
import { buildAiServiceUrl, getAiServiceInternalHealth } from "../src/ai-service/client";

const INTERNAL_API_KEY = "local-contract-test-key";
const UNTRUSTED_DETAIL = "Traceback secret-upstream UNTRUSTED-UPSTREAM-DETAIL";
let phase = "startup";

type CapturedLog = {
  context?: Record<string, unknown>;
  level: string;
  message: string;
  requestId: string | null;
  service: string;
  timestamp: string;
};

type ReplyHandler = (request: IncomingMessage, response: ServerResponse) => void;
type ExpectedFailure = {
  code: string;
  status: number;
  event?: string;
};

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function requestIdOf(request: IncomingMessage): string {
  const requestId = request.headers["x-request-id"];
  assert(typeof requestId === "string", "Missing request ID header");
  assert(normalizeRequestId(requestId) === requestId, "Invalid request ID header");
  return requestId;
}

function reply(
  request: IncomingMessage,
  response: ServerResponse,
  status: number,
  body: unknown,
  options: { raw?: boolean; contentType?: string; requestId?: string } = {},
): void {
  response.writeHead(status, {
    "Content-Type": options.contentType ?? "application/json",
    [REQUEST_ID_HEADER]: options.requestId ?? requestIdOf(request),
  });
  response.end(options.raw ? body as string : JSON.stringify(body));
}

function errorBody(code: string, requestId: string) {
  return { error: { code, message: UNTRUSTED_DETAIL, requestId } };
}

async function captureStderrLogs(operation: () => Promise<void>): Promise<CapturedLog[]> {
  const originalWrite = process.stderr.write;
  let output = "";
  process.stderr.write = ((chunk: string | Uint8Array, ...args: unknown[]) => {
    output += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    const callback = args.find((entry): entry is () => void => typeof entry === "function");
    callback?.();
    return true;
  }) as typeof process.stderr.write;
  try {
    await operation();
  } finally {
    process.stderr.write = originalWrite;
  }
  return output.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as CapturedLog);
}

function assertNoUpstreamDetails(value: unknown): void {
  const serialized = JSON.stringify(value);
  for (const forbidden of ["secret", "Traceback", "UNTRUSTED-UPSTREAM-DETAIL", INTERNAL_API_KEY]) {
    assert(!serialized.includes(forbidden), "Upstream details escaped the safe boundary");
  }
}

async function assertFailure(
  expected: ExpectedFailure,
  context: { timeoutMs?: number; maxResponseBytes?: number } = {},
): Promise<void> {
  const requestId = "wrapper-failure-request";
  let captured: ApplicationError | undefined;
  const logs = await captureStderrLogs(async () => {
    try {
      await getAiServiceInternalHealth({ ...context, requestId });
    } catch (error) {
      assert(error instanceof ApplicationError, "Expected an ApplicationError");
      captured = error;
    }
  });
  assert(captured, "Expected a failed AI request");
  assert(captured.code === expected.code, "Unexpected Web error code");
  assert(captured.status === expected.status, "Unexpected Web error status");
  assert(captured.requestId === requestId, "Web error lost its request ID");
  const serialized = serializeApiError(captured);
  assert(serialized.body.error.requestId === requestId, "Serialized error lost its request ID");
  assertNoUpstreamDetails(serialized);
  assertNoUpstreamDetails(logs);
  if (expected.event) {
    assert(logs.length === 1, "Expected one safe warning");
    assert(logs[0].level === "warn" && logs[0].service === "web", "Unexpected warning identity");
    assert(logs[0].requestId === requestId, "Warning lost its request ID");
    assert(logs[0].context?.event === expected.event, "Unexpected warning event");
  } else {
    assert(logs.length === 0, "A known request rejection should not emit a warning");
  }
}

async function main() {
  const originalUrl = process.env.AI_SERVICE_URL;
  const originalKey = process.env.AI_SERVICE_INTERNAL_API_KEY;
  let activeReply: ReplyHandler = (_request, response) => response.end();
  let handlerFailed = false;
  let requestCount = 0;
  const server = createServer((request, response) => {
    requestCount += 1;
    try {
      assert(request.method === "GET", "Health request must use GET");
      assert(request.url === "/internal/health", "Unexpected health request path");
      assert(request.headers["x-internal-api-key"] === INTERNAL_API_KEY, "Missing internal authentication");
      assert(request.headers["cache-control"] === "no-store", "AI request must disable caching");
      requestIdOf(request);
      activeReply(request, response);
    } catch {
      handlerFailed = true;
      response.destroy();
    }
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    assert(address && typeof address !== "string", "Missing loopback server address");
    const baseUrl = "http://127.0.0.1:" + address.port;
    process.env.AI_SERVICE_URL = baseUrl;
    process.env.AI_SERVICE_INTERNAL_API_KEY = INTERNAL_API_KEY;

    phase = "authenticated-health";
    assert(buildAiServiceUrl("/internal/health").toString() === baseUrl + "/internal/health", "Unexpected service URL");
    const observedRequestIds: string[] = [];
    activeReply = (request, response) => {
      observedRequestIds.push(requestIdOf(request));
      reply(request, response, 200, { status: "ok" });
    };
    const inherited = await getAiServiceInternalHealth({
      headers: new Headers({ [REQUEST_ID_HEADER]: "incoming-web-request" }),
    });
    const explicit = await getAiServiceInternalHealth({
      requestId: "explicit-web-request",
      headers: new Headers({ [REQUEST_ID_HEADER]: "ignored-header-request" }),
    });
    const fallback = await getAiServiceInternalHealth({
      requestId: "invalid request ID",
      headers: new Headers({ [REQUEST_ID_HEADER]: "fallback-header-request" }),
    });
    const generated = await getAiServiceInternalHealth();
    assert([inherited, explicit, fallback, generated].every((value) => value.status === "ok"), "Unexpected health response");
    assert(observedRequestIds[0] === "incoming-web-request", "Incoming request ID was not propagated");
    assert(observedRequestIds[1] === "explicit-web-request", "Explicit request ID lost precedence");
    assert(observedRequestIds[2] === "fallback-header-request", "Invalid explicit ID did not fall back");
    assert(normalizeRequestId(observedRequestIds[3]) === observedRequestIds[3], "No generated request ID");

    const knownFailures = [
      { upstreamStatus: 400, upstreamCode: "HTTP_400", status: 400, code: API_ERROR_CODES.aiServiceRequestRejected },
      { upstreamStatus: 401, upstreamCode: "INTERNAL_API_KEY_MISSING", status: 502, code: API_ERROR_CODES.aiServiceBadResponse, event: "ai_service.unexpected_response" },
      { upstreamStatus: 403, upstreamCode: "INTERNAL_API_KEY_INVALID", status: 502, code: API_ERROR_CODES.aiServiceBadResponse, event: "ai_service.unexpected_response" },
      { upstreamStatus: 404, upstreamCode: "NOT_FOUND", status: 404, code: API_ERROR_CODES.aiServiceRequestRejected },
      { upstreamStatus: 405, upstreamCode: "METHOD_NOT_ALLOWED", status: 502, code: API_ERROR_CODES.aiServiceBadResponse, event: "ai_service.unexpected_response" },
      { upstreamStatus: 409, upstreamCode: "HTTP_409", status: 409, code: API_ERROR_CODES.aiServiceRequestRejected },
      { upstreamStatus: 422, upstreamCode: "VALIDATION_ERROR", status: 422, code: API_ERROR_CODES.aiServiceRequestRejected },
      { upstreamStatus: 422, upstreamCode: "HTTP_422", status: 422, code: API_ERROR_CODES.aiServiceRequestRejected },
      { upstreamStatus: 429, upstreamCode: "HTTP_429", status: 502, code: API_ERROR_CODES.aiServiceBadResponse, event: "ai_service.unexpected_response" },
      { upstreamStatus: 500, upstreamCode: "INTERNAL_SERVER_ERROR", status: 502, code: API_ERROR_CODES.aiServiceUnavailable, event: "ai_service.upstream_5xx" },
      { upstreamStatus: 500, upstreamCode: "HTTP_500", status: 502, code: API_ERROR_CODES.aiServiceUnavailable, event: "ai_service.upstream_5xx" },
      { upstreamStatus: 503, upstreamCode: "HTTP_503", status: 502, code: API_ERROR_CODES.aiServiceUnavailable, event: "ai_service.upstream_5xx" },
    ];
    for (const fixture of knownFailures) {
      phase = "known-" + fixture.upstreamStatus + "-" + fixture.upstreamCode;
      activeReply = (request, response) => {
        reply(request, response, fixture.upstreamStatus, errorBody(fixture.upstreamCode, requestIdOf(request)));
      };
      const before = requestCount;
      await assertFailure(fixture);
      assert(requestCount === before + 1, "A rejected request was retried");
    }

    const invalidFailures = [
      { name: "unknown-code", status: 422, body: (id: string) => errorBody(UNTRUSTED_DETAIL, id) },
      { name: "wrong-known-pair", status: 401, body: (id: string) => errorBody("INTERNAL_API_KEY_INVALID", id) },
      { name: "wrong-fallback-pair", status: 403, body: (id: string) => errorBody("HTTP_403", id) },
      { name: "test-only-conflict", status: 409, body: (id: string) => errorBody("CONFLICT", id) },
      { name: "missing-envelope", status: 422, body: () => ({ detail: UNTRUSTED_DETAIL }) },
      { name: "invalid-server-envelope", status: 500, body: () => ({ detail: UNTRUSTED_DETAIL }) },
      { name: "body-correlation", status: 422, body: () => errorBody("VALIDATION_ERROR", "other-request") },
      { name: "extra-field", status: 422, body: (id: string) => ({ ...errorBody("VALIDATION_ERROR", id), extra: UNTRUSTED_DETAIL }) },
    ];
    for (const fixture of invalidFailures) {
      phase = fixture.name;
      activeReply = (request, response) => reply(request, response, fixture.status, fixture.body(requestIdOf(request)));
      await assertFailure({ code: API_ERROR_CODES.aiServiceBadResponse, status: 502, event: "ai_service.unexpected_response" });
    }

    phase = "invalid-health-string";
    activeReply = (request, response) => reply(request, response, 200, { status: UNTRUSTED_DETAIL });
    await assertFailure({ code: API_ERROR_CODES.aiServiceBadResponse, status: 502, event: "ai_service.unexpected_response" });

    phase = "invalid-json";
    activeReply = (request, response) => reply(request, response, 200, UNTRUSTED_DETAIL, { raw: true });
    await assertFailure({ code: API_ERROR_CODES.aiServiceBadResponse, status: 502, event: "ai_service.invalid_json" });

    phase = "default-and-custom-byte-limit";
    activeReply = (request, response) => reply(request, response, 200, " ".repeat(16 * 1024) + '{"status":"ok"}', { raw: true });
    await assertFailure({ code: API_ERROR_CODES.aiServiceBadResponse, status: 502, event: "ai_service.unexpected_response" });
    const largeAllowed = await getAiServiceInternalHealth({ maxResponseBytes: 32 * 1024 });
    assert(largeAllowed.status === "ok", "Explicit byte limit was not applied");

    phase = "timeout-mapping";
    activeReply = () => { /* Keep this owned connection pending until the client deadline. */ };
    await assertFailure({ code: API_ERROR_CODES.aiServiceTimeout, status: 504, event: "ai_service.timeout" }, { timeoutMs: 25 });

    phase = "network-mapping";
    activeReply = (request) => request.socket.destroy();
    await assertFailure({ code: API_ERROR_CODES.aiServiceNetworkError, status: 502, event: "ai_service.network_error" });
    assert(!handlerFailed, "The loopback fixture rejected an outgoing request");
  } finally {
    if (originalUrl === undefined) delete process.env.AI_SERVICE_URL;
    else process.env.AI_SERVICE_URL = originalUrl;
    if (originalKey === undefined) delete process.env.AI_SERVICE_INTERNAL_API_KEY;
    else process.env.AI_SERVICE_INTERNAL_API_KEY = originalKey;
    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  }
}

main()
  .then(() => {
    console.log("ai_service_client_check=passed");
  })
  .catch(() => {
    console.error(JSON.stringify({ event: "ai_service_client_check.failed", phase }));
    process.exitCode = 1;
  });