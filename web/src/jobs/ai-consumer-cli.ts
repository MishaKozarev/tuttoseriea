import { AiOperationRepository } from "../ai-operations/repository";
import { consume } from "./ai-consumer";
import { getJobRunnerConfig } from "./config";
import { JobRepository } from "./repository";

async function run() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--check-runtime") {
    console.info("ai_consumer_runtime=ok");
    return;
  }
  const scope = process.env.AI_CONSUMER_TEST_SCOPE;
  const apiKey = process.env.AI_SERVICE_INTERNAL_API_KEY;
  if (
    args.length !== 1 ||
    args[0] !== "--run" ||
    process.env.AI_GENERATION_TEST_MODE !== "synthetic" ||
    !scope ||
    !/^synthetic:[a-f0-9-]{36}$/.test(scope) ||
    !apiKey?.trim()
  ) {
    throw new Error("disabled");
  }
  const config = getJobRunnerConfig();
  const url = new URL(process.env.AI_SERVICE_URL ?? "");
  const db = new URL(config.databaseUrl);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.username ||
    url.password ||
    config.jobsSchema !== "jobs" ||
    !["postgres:", "postgresql:"].includes(db.protocol) ||
    !["localhost", "127.0.0.1"].includes(db.hostname) ||
    db.search ||
    db.hash ||
    db.port !== "15432" ||
    db.pathname !== "/tuttoseriea_local"
  )
    throw new Error("invalid target");
  const jobs = new JobRepository(config, 5000);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await consume(
      {
        jobs,
        config,
        scope,
        operations: new AiOperationRepository(jobs),
        service: { url, apiKey, synthetic: true },
      },
      controller.signal,
    );
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await jobs.close();
  }
}

export function startAiConsumerCli() {
  run().catch(() => {
    console.error("ai_consumer=stopped");
    process.exitCode = 1;
  });
}
