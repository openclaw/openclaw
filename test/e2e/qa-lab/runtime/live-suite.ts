import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { readQaScenarioById } from "../../../../extensions/qa-lab/test-api.js";
import { createQaScriptEvidenceWriter } from "./script-evidence.js";

const SOURCE_PATH = "test/e2e/qa-lab/runtime/live-suite.ts";
const MAX_LOG_BYTES = 8 * 1024 * 1024;

type LiveSuiteOptions = {
  args: string[];
  artifactBase: string;
  env: Record<string, string>;
  packageScript?: string;
  providerMode: "live-frontier" | "mock-openai";
  requiredCredentials: string[][];
  scenarioId: string;
  script?: string;
  shard?: string;
  sourceRoot: string;
};

type VitestReport = {
  testResults?: Array<{
    assertionResults?: Array<{ fullName?: string; status?: string }>;
    name?: string;
  }>;
};

export function parseLiveSuiteOptions(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): LiveSuiteOptions {
  const { values } = parseArgs({
    args: argv,
    options: {
      arg: { type: "string", multiple: true, default: [] },
      "artifact-base": { type: "string" },
      env: { type: "string", multiple: true, default: [] },
      "package-script": { type: "string" },
      "provider-mode": { type: "string", default: "live-frontier" },
      "require-any": { type: "string", multiple: true, default: [] },
      scenario: { type: "string" },
      script: { type: "string" },
      shard: { type: "string" },
    },
  });
  const {
    "artifact-base": artifactBase,
    "package-script": packageScript,
    scenario: scenarioId,
    script,
    shard,
  } = values;
  if (!artifactBase || !scenarioId || [packageScript, script, shard].filter(Boolean).length !== 1) {
    throw new Error(
      "--scenario, --artifact-base and one of --shard, --script or --package-script are required",
    );
  }
  const providerMode = values["provider-mode"];
  if (providerMode !== "live-frontier" && providerMode !== "mock-openai") {
    throw new Error(`unsupported --provider-mode: ${providerMode}`);
  }
  return {
    args: values.arg,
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
    requiredCredentials: values["require-any"].map((names) => names.split(",")),
    packageScript,
    providerMode,
    scenarioId,
    script,
    shard,
    sourceRoot: path.resolve(env.OPENCLAW_QA_LIVE_SOURCE_ROOT || process.cwd()),
  };
}

export function summarizeLiveReport(report: VitestReport) {
  const named = (matches: (status: string | undefined) => boolean) =>
    (report.testResults ?? []).flatMap((file) =>
      (file.assertionResults ?? [])
        .filter((test) => matches(test.status))
        .map((test) => test.fullName ?? file.name ?? "unnamed test"),
    );
  const passed = named((status) => status === "passed");
  const failed = named((status) => status === "failed");
  const skipped = named((status) => status !== "passed" && status !== "failed");
  return [
    `${passed.length} passed, ${failed.length} failed, ${skipped.length} skipped`,
    ...(failed.length > 0 ? [`failed: ${failed.join("; ")}`] : []),
    ...(skipped.length > 0 ? [`skipped: ${skipped.join("; ")}`] : []),
  ].join("\n");
}

async function main(argv: string[]) {
  const options = parseLiveSuiteOptions(argv);
  const scenario = readQaScenarioById(options.scenarioId);
  const writer = createQaScriptEvidenceWriter({
    artifactBase: options.artifactBase,
    logFileName: "live-suite.log",
    maxLogBytes: MAX_LOG_BYTES,
    primaryModel: `${options.providerMode === "live-frontier" ? "live" : options.providerMode}/${options.scenarioId}`,
    providerMode: options.providerMode,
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
  const missing = options.requiredCredentials.filter(
    (names) => !names.some((name) => process.env[name]),
  );
  if (missing.length > 0) {
    const details = missing
      .map(
        (names) =>
          `${scenario.title} needs ${names.length > 1 ? "one of: " : ""}${names.join(", ")}`,
      )
      .join("; ");
    process.stderr.write(`${details}\n`);
    await writer.write({ details, durationMs: 1, status: "fail" });
    return 1;
  }
  if (options.packageScript) {
    const manifest = JSON.parse(
      await fs.readFile(path.join(options.sourceRoot, "package.json"), "utf8"),
    ) as { scripts?: Record<string, unknown> };
    if (typeof manifest.scripts?.[options.packageScript] !== "string") {
      const omitted =
        scenario.execution.config?.frozenOmittable === true &&
        process.env.OPENCLAW_ALLOW_FROZEN_TARGET_SCENARIO_OMISSIONS === "1";
      const details = `The selected target does not provide ${options.packageScript}${omitted ? " (report-only)" : ""}`;
      process.stderr.write(`${details}\n`);
      await writer.write({ details, durationMs: 1, status: omitted ? "skipped" : "fail" });
      return omitted ? 0 : 1;
    }
  }
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => writer.appendLog(`received ${signal}; waiting for cleanup\n`));
  }
  await fs.mkdir(options.artifactBase, { recursive: true });
  const [command, args] = options.packageScript
    ? ["pnpm", [options.packageScript, ...options.args]]
    : options.script
      ? ["bash", [path.resolve(options.script), ...options.args]]
      : [process.execPath, [path.resolve("scripts/test-live-shard.mjs"), options.shard ?? ""]];
  const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      const child = spawn(command, args, {
        cwd: options.sourceRoot,
        env: {
          ...process.env,
          ...options.env,
          OPENCLAW_LIVE_DOCKER_REPO_ROOT: options.sourceRoot,
          OPENCLAW_LIVE_SHARD_REPORT_DIR: options.artifactBase,
          OPENCLAW_LIVE_SUITE_ID: options.scenarioId,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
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
  const report = options.shard
    ? await fs.readFile(reportPath, "utf8").then(
        (text) => JSON.parse(text) as VitestReport,
        () => undefined,
      )
    : undefined;
  const passed =
    outcome.code === 0 && !outcome.signal && (options.shard === undefined || report !== undefined);
  const ending = outcome.signal ? `terminated by ${outcome.signal}` : `exited ${outcome.code}`;
  const tests = report ? summarizeLiveReport(report) : options.shard ? "no test report" : "";
  const details = [`${options.scenarioId} ${ending}`, tests].filter(Boolean).join(": ");
  writer.appendLog(`${details}\n`);
  process.stdout.write(`${details}\n`);
  await writer.write({
    ...(report ? { artifacts: [{ filePath: reportPath, kind: "vitest-report" }] } : {}),
    details,
    durationMs: Math.max(1, Date.now() - startedAt),
    status: passed ? "pass" : "fail",
  });
  return passed ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
