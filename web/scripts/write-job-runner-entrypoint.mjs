import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runnerDirectory = path.join(appDirectory, "dist", "job-runner");

await mkdir(runnerDirectory, { recursive: true });
await writeFile(
  path.join(runnerDirectory, "ai-consumer.js"),
  'require("./jobs/ai-consumer-cli.js").startAiConsumerCli();\n',
  "utf8",
);
await writeFile(
  path.join(runnerDirectory, "cli.js"),
  'require("./jobs/cli.js");\n',
  "utf8",
);
await writeFile(
  path.join(runnerDirectory, "dispatcher.js"),
  'require("./jobs/dispatcher-cli.js");\n',
  "utf8",
);
await writeFile(
  path.join(runnerDirectory, "match-data-backfill.js"),
  'require("./jobs/match-data-backfill-cli.js").startMatchDataBackfillCli();\n',
  "utf8",
);
await writeFile(
  path.join(runnerDirectory, "admin-consumer.js"),
  'require("./jobs/admin-consumer-cli.js").startAdminConsumerCli();\n',
  "utf8",
);
