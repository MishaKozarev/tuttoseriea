import { getAiServiceInternalHealth } from "../src/ai-service/client";
import { API_ERROR_CODES, ApplicationError, normalizeRequestId } from "../src/api/errors";

const knownErrorCodes = new Set<string>(Object.values(API_ERROR_CODES));

async function main() {
  const response = await getAiServiceInternalHealth();

  if (response.status !== "ok") {
    throw new Error("Unexpected AI service health status");
  }
}

main()
  .then(() => {
    console.log("ai_service_live_check=passed");
  })
  .catch((error: unknown) => {
    const applicationError = error instanceof ApplicationError ? error : undefined;
    console.error(JSON.stringify({
      event: "ai_service_live_check.failed",
      code: applicationError && knownErrorCodes.has(applicationError.code)
        ? applicationError.code
        : API_ERROR_CODES.internalServerError,
      status: applicationError && Number.isInteger(applicationError.status) &&
          applicationError.status >= 400 && applicationError.status <= 599
        ? applicationError.status
        : 500,
      requestId: normalizeRequestId(applicationError?.requestId) ?? null,
    }));
    process.exitCode = 1;
  });
