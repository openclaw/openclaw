import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { readQaScenarioById } from "../../../../extensions/qa-lab/test-api.js";
import { createQaScriptEvidenceWriter } from "./script-evidence.js";

const SOURCE_PATH = "test/e2e/qa-lab/runtime/live-shard.ts";
const MAX_LOG_BYTES = 8 * 1024 * 1024;

type LiveShardOptions = {
  artifactBase: string;
  env: Record<string, string>;
  scenarioId: string;
  shard: string;
  sourceRoot: string;
};

type VitestReport = {
  numFailedTests?: number;
  numPassedTests?: number;
  numPendingTests?: number;
  testResults?: Array<{
    assertionResults?: Array<{ fullName?: string; status?: string }>;
    name?: string;
  }>;
};

export function parseLiveShardOptions(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): LiveShardOptions {
  const { values } = parseArgs({
    args: argv,
    options: {
      "artifact-base": { type: "string" },
      env: { type: "string", multiple: true, default: [] },
      scenario: { type: "string" },
      shard: { type: "string" },
    },
  });
  const { "artifact-base": artifactBase, scenario: scenarioId, shard } = values;
  if (!artifactBase || !scenarioId || !shard) {
    throw new Error("--scenario, --shard and --artifact-base are required");
  }
  return {
    artifactBase: path.resolve(artifactBase),
    env: Object.fromEntries(
      values.env.map((entry) => {
        const separator = entry.indexOf("=");
        if (separator < 1) {
          throw new Error(`--env requires KEY=VALUE: ${entry}`);
        }
        return [entry.slice(0, separator), entry.slice(separator + 1)];
      }),
    ),
    scenarioId,
    shard,
    sourceRoot: path.resolve(env.OPENCLAW_QA_LIVE_SOURCE_ROOT || process.cwd()),
  };
}

export function summarizeLiveShardReport(report: VitestReport) {
  const failed = (report.testResults ?? []).flatMap((file) =>
    (file.assertionResults ?? [])
      .filter((test) => test.status === "failed")
      .map((test) => test.fullName ?? file.name ?? "unnamed test"),
  );
  const counts = `${report.numPassedTests ?? 0} passed, ${report.numFailedTests ?? 0} failed, ${report.numPendingTests ?? 0} skipped`;
  return failed.length > 0 ? `${counts}: ${failed.join("; ")}` : counts;
}

async function main(argv: string[]) {
  const options = parseLiveShardOptions(argv);
  const scenario = readQaScenarioById(options.scenarioId);
  const writer = createQaScriptEvidenceWriter({
    artifactBase: options.artifactBase,
    logFileName: "live-shard.log",
    maxLogBytes: MAX_LOG_BYTES,
    primaryModel: `live/${options.shard}`,
    providerMode: "live-frontier",
    repoRoot: process.cwd(),
    target: {
      codeRefs: scenario.codeRefs,
      docsRefs: scenario.docsRefs,
      id: scenario.id,
      sourcePath: SOURCE_PATH,
      title: scenario.title,
    },
  });
  const startedAt = Date.now();
  await fs.mkdir(options.artifactBase, { recursive: true });
  const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      const child = spawn(
        process.execPath,
        [path.resolve("scripts/test-live-shard.mjs"), options.shard],
        {
          cwd: options.sourceRoot,
          env: {
            ...process.env,
            ...options.env,
            OPENCLAW_LIVE_SHARD_REPORT_DIR: options.artifactBase,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      for (const [source, destination] of [
        [child.stdout, process.stdout],
        [child.stderr, process.stderr],
      ] as const) {
        source.setEncoding("utf8");
        source.on("data", (chunk: string) => {
          writer.appendLog(chunk);
          destination.write(chunk);
        });
      }
      child.on("error", reject);
      child.on("close", (code, signal) => resolve({ code, signal }));
    },
  );
  const reportPath = path.join(options.artifactBase, `${options.shard}.vitest.json`);
  const report = await fs.readFile(reportPath, "utf8").then(
    (text) => JSON.parse(text) as VitestReport,
    () => undefined,
  );
  const passed = outcome.code === 0 && !outcome.signal && report !== undefined;
  const ending = outcome.signal ? `terminated by ${outcome.signal}` : `exited ${outcome.code}`;
  await writer.write({
    ...(report ? { artifacts: [{ filePath: reportPath, kind: "vitest-report" }] } : {}),
    details: `${options.shard} ${ending}: ${report ? summarizeLiveShardReport(report) : "no test report"}`,
    durationMs: Math.max(1, Date.now() - startedAt),
    status: passed ? "pass" : "fail",
  });
  return passed ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
