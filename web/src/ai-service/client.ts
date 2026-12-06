import "server-only";

import {
  API_ERROR_CODES,
  ApplicationError,
  normalizeRequestId,
  resolveRequestId,
} from "@/src/api/errors";
import { getAiServiceRuntimeConfig } from "@/src/config/runtime";
import type { paths } from "@/src/generated/ai-service-openapi";
import { logger } from "@/src/logging/logger";
import {
  AiServiceTransportError,
  decodeHealthResponse,
  requestAiServiceJson,
} from "./transport";

const DEFAULT_AI_SERVICE_TIMEOUT_MS = 5_000;
const DEFAULT_AI_SERVICE_MAX_RESPONSE_BYTES = 16 * 1024;

export type AiServiceInternalHealthResponse =
  paths["/internal/health"]["get"]["responses"][200]["content"]["application/json"];

export type AiServiceRequestContext = {
  headers?: Headers | Request;
  requestId?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
};

export function buildAiServiceUrl(pathname: string): URL {
  const { aiServiceUrl } = getAiServiceRuntimeConfig();

  return new URL(pathname, aiServiceUrl);
}

function getAiServiceRequestId(context: AiServiceRequestContext): string {
  return (
    normalizeRequestId(context.requestId) ??
    (context.headers ? resolveRequestId(context.headers) : resolveRequestId())
  );
}

function mappedAiService4xxStatus(status: number): number | undefined {
  if (status === 400 || status === 404 || status === 409 || status === 422) {
    return status;
  }

  return undefined;
}

function throwAiServiceTransportError(error: unknown, requestId: string): never {
  if (error instanceof AiServiceTransportError && error.code === "TIMEOUT") {
    logger.warn("AI service request timed out", {
      context: { event: "ai_service.timeout" },
      requestId,
    });
    throw new ApplicationError({
      code: API_ERROR_CODES.aiServiceTimeout,
      message: "AI service request timed out",
      requestId,
      status: 504,
    });
  }

  if (error instanceof AiServiceTransportError && error.code === "NETWORK_ERROR") {
    logger.warn("AI service network failure", {
      context: { event: "ai_service.network_error" },
      requestId,
    });
    throw new ApplicationError({
      code: API_ERROR_CODES.aiServiceNetworkError,
      message: "AI service is unavailable",
      requestId,
      status: 502,
    });
  }

  if (
    error instanceof AiServiceTransportError &&
    error.code === "UPSTREAM_APPLICATION_ERROR" &&
    typeof error.upstreamStatus === "number"
  ) {
    const mappedStatus = mappedAiService4xxStatus(error.upstreamStatus);

    if (mappedStatus) {
      throw new ApplicationError({
        code: API_ERROR_CODES.aiServiceRequestRejected,
        message: "AI service rejected the request",
        requestId,
        status: mappedStatus,
      });
    }

    if (error.upstreamStatus >= 500) {
      logger.warn("AI service returned a server error", {
        context: {
          event: "ai_service.upstream_5xx",
          upstreamStatus: error.upstreamStatus,
        },
        requestId,
      });
      throw new ApplicationError({
        code: API_ERROR_CODES.aiServiceUnavailable,
        message: "AI service is unavailable",
        requestId,
        status: 502,
      });
    }
  }

  logger.warn("AI service returned an invalid response", {
    context: {
      event: error instanceof AiServiceTransportError && error.code === "INVALID_JSON"
        ? "ai_service.invalid_json"
        : "ai_service.unexpected_response",
    },
    requestId,
  });
  throw new ApplicationError({
    code: API_ERROR_CODES.aiServiceBadResponse,
    message: "AI service returned an invalid response",
    requestId,
    status: 502,
  });
}

export async function getAiServiceInternalHealth(
  context: AiServiceRequestContext = {},
): Promise<AiServiceInternalHealthResponse> {
  const { aiServiceInternalApiKey } = getAiServiceRuntimeConfig();
  const url = buildAiServiceUrl("/internal/health");
  const requestId = getAiServiceRequestId(context);

  try {
    return await requestAiServiceJson<AiServiceInternalHealthResponse>({
      url,
      apiKey: aiServiceInternalApiKey,
      requestId,
      timeoutMs: context.timeoutMs ?? DEFAULT_AI_SERVICE_TIMEOUT_MS,
      maxResponseBytes: context.maxResponseBytes ?? DEFAULT_AI_SERVICE_MAX_RESPONSE_BYTES,
      decode: decodeHealthResponse,
    });
  } catch (error) {
    throwAiServiceTransportError(error, requestId);
  }
}
