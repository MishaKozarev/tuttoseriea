import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { components } from "../generated/ai-service-openapi";

type TransportCode =
  | "TIMEOUT" | "NETWORK_ERROR" | "RESPONSE_TOO_LARGE" | "UNSUPPORTED_CONTENT_TYPE"
  | "INVALID_JSON" | "INVALID_SCHEMA" | "CORRELATION_MISMATCH" | "UNEXPECTED_RESPONSE"
  | "UPSTREAM_APPLICATION_ERROR";

export class AiServiceTransportError extends Error {
  readonly code: TransportCode;
  readonly upstreamStatus?: number;
  readonly upstreamCode?: string;

  constructor(code: TransportCode, upstreamStatus?: number, upstreamCode?: string) {
    super(code);
    this.name = "AiServiceTransportError";
    this.code = code;
    this.upstreamStatus = upstreamStatus;
    this.upstreamCode = upstreamCode;
  }
}

type JsonRequest<T> = {
  url: URL;
  apiKey: string;
  requestId: string;
  method?: "GET" | "POST";
  body?: string;
  signal?: AbortSignal;
  timeoutMs: number;
  maxResponseBytes: number;
  decode: (body: unknown) => T;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function decodeHealthResponse(value: unknown): components["schemas"]["HealthResponse"] {
  if (!isObject(value) || Object.keys(value).length !== 1 || value.status !== "ok") {
    throw new AiServiceTransportError("INVALID_SCHEMA");
  }
  return { status: "ok" };
}

// Mirrors security.py, validation/unexpected exception handlers and _http_error_code.
function knownError(status: number, code: string): boolean {
  switch (status) {
    case 401: return code === "UNAUTHORIZED" || code === "INTERNAL_API_KEY_MISSING";
    case 403: return code === "FORBIDDEN" || code === "INTERNAL_API_KEY_INVALID";
    case 404: return code === "NOT_FOUND";
    case 405: return code === "METHOD_NOT_ALLOWED";
    default: return code === `HTTP_${status}` ||
      (status === 422 && code === "VALIDATION_ERROR") ||
      (status === 500 && code === "INTERNAL_SERVER_ERROR");
  }
}

function upstreamError(body: unknown, status: number, requestId: string): AiServiceTransportError {
  if (!isObject(body) || Object.keys(body).length !== 1 || !isObject(body.error)) {
    return new AiServiceTransportError("INVALID_SCHEMA");
  }
  const detail = body.error;
  if (Object.keys(detail).length !== 3 || typeof detail.code !== "string" ||
      typeof detail.message !== "string" || typeof detail.requestId !== "string") {
    return new AiServiceTransportError("INVALID_SCHEMA");
  }
  if (detail.requestId !== requestId) return new AiServiceTransportError("CORRELATION_MISMATCH");
  if (!knownError(status, detail.code)) return new AiServiceTransportError("UNEXPECTED_RESPONSE");
  return new AiServiceTransportError("UPSTREAM_APPLICATION_ERROR", status, detail.code);
}

function decoderFor(encoding: string | undefined) {
  switch (encoding?.trim().toLowerCase()) {
    case undefined: case "identity": return undefined;
    case "gzip": return createGunzip();
    case "br": return createBrotliDecompress();
    case "deflate": return createInflate();
    default: throw new AiServiceTransportError("UNEXPECTED_RESPONSE");
  }
}

async function readJson(response: IncomingMessage, limit: number, signal: AbortSignal): Promise<unknown> {
  const decoder = decoderFor(response.headers["content-encoding"]);
  const chunks: Buffer[] = [];
  let bytes = 0;
  const collect = new Writable({
    write(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > limit) return done(new AiServiceTransportError("RESPONSE_TOO_LARGE"));
      chunks.push(chunk);
      done();
    },
  });
  if (decoder) {
    let wireBytes = 0;
    const wireLimit = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        wireBytes += chunk.length;
        if (wireBytes > limit) return done(new AiServiceTransportError("RESPONSE_TOO_LARGE"));
        done(null, chunk);
      },
    });
    await pipeline(response, wireLimit, decoder, collect, { signal });
  } else {
    await pipeline(response, collect, { signal });
  }
  if (!response.complete) throw new AiServiceTransportError("NETWORK_ERROR");
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes));
    return JSON.parse(text);
  } catch {
    throw new AiServiceTransportError("INVALID_JSON");
  }
}

export async function requestAiServiceJson<T>(options: JsonRequest<T>): Promise<T> {
  const { url, apiKey, requestId, timeoutMs, maxResponseBytes, decode } = options;
  for (const limit of [timeoutMs, maxResponseBytes]) {
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 0x7fffffff) {
      throw new RangeError("Invalid AI service transport limit");
    }
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
    throw new TypeError("Invalid AI service transport URL");
  }
  if (!requestId || requestId.length > 128 || /[^A-Za-z0-9._:-]/u.test(requestId)) {
    throw new TypeError("Invalid AI service request ID");
  }
  const deadline = performance.now() + timeoutMs;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  options.signal?.addEventListener("abort", cancel, { once: true });
  if (options.signal?.aborted) cancel();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const checkDeadline = () => {
    if (controller.signal.aborted || performance.now() >= deadline) {
      throw new AiServiceTransportError("TIMEOUT");
    }
  };
  let response: IncomingMessage | undefined;
  try {
    checkDeadline();
    // A single native request also avoids fetch's automatic 421 replay.
    const request = url.protocol === "https:" ? httpsRequest : httpRequest;
    response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request(url, {
        method: options.method ?? "GET",
        agent: false,
        signal: controller.signal,
        headers: {
          Accept: "application/json",
          "Accept-Encoding": "identity",
          "Cache-Control": "no-store",
          "X-Internal-API-Key": apiKey,
          "X-Request-ID": requestId,
          ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
        },
      }, resolve);
      req.once("error", reject);
      req.end(options.body);
    });
    checkDeadline();
    const status = response.statusCode ?? 0;
    if (status !== 200 && (status < 400 || status > 599)) {
      throw new AiServiceTransportError("UNEXPECTED_RESPONSE");
    }
    if (response.headers["x-request-id"] !== requestId) {
      throw new AiServiceTransportError("CORRELATION_MISMATCH");
    }
    if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(response.headers["content-type"] ?? "")) {
      throw new AiServiceTransportError("UNSUPPORTED_CONTENT_TYPE");
    }
    const value = await readJson(response, maxResponseBytes, controller.signal);
    checkDeadline();
    if (status !== 200) throw upstreamError(value, status, requestId);
    let result: T;
    try {
      result = decode(value);
    } catch {
      throw new AiServiceTransportError("INVALID_SCHEMA");
    }
    checkDeadline();
    return result;
  } catch (error) {
    checkDeadline();
    if (error instanceof AiServiceTransportError) throw error;
    throw new AiServiceTransportError("NETWORK_ERROR");
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", cancel);
    response?.destroy();
    controller.abort();
  }
}
