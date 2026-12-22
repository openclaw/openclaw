import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import {
  readQaScenarioById,
  type QaSeedScenarioWithSource,
} from "../../../../extensions/qa-lab/test-api.js";
import { createQaScriptEvidenceWriter } from "./script-evidence.js";

const SOURCE_PATH = "test/e2e/qa-lab/runtime/live-suite.ts";
const MAX_LOG_BYTES = 8 * 1024 * 1024;

const liveSuiteConfigSchema = z
  .object({
    liveRunner: z.enum(["native", "media", "docker", "gateway", "runtime", "openshell"]),
    shard: z.string().min(1).optional(),
    script: z.string().min(1).optional(),
    packageScript: z.string().min(1).optional(),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).default({}),
    requiredCredentials: z.array(z.string().regex(/^[A-Z0-9_]+(,[A-Z0-9_]+)*$/u)).default([]),
    providerMode: z.enum(["live-frontier", "mock-openai"]).default("live-frontier"),
    frozenOmittable: z.boolean().optional(),
  })
  .strict();

export type LiveSuiteOptions = {
  args: string[];
  artifactBase: string;
  env: Record<string, string>;
  frozenOmittable: boolean;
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

export function resolveLiveSuiteOptions(
  scenario: QaSeedScenarioWithSource,
  env: NodeJS.ProcessEnv = process.env,
): Omit<LiveSuiteOptions, "artifactBase"> {
  const { execution } = scenario;
  if (execution.kind !== "script" || execution.path !== SOURCE_PATH) {
    throw new Error(`${scenario.id} is not a QA Lab live suite`);
  }
  const config = liveSuiteConfigSchema.parse(execution.config);
  const { packageScript, script } = config;
  if (packageScript && script) {
    throw new Error(`${scenario.id} sets both script and packageScript`);
  }
  const shard = packageScript || script ? config.shard : (config.shard ?? scenario.id);
  if (shard && (packageScript || script)) {
    throw new Error(`${scenario.id} sets shard with script or packageScript`);
  }
  return {
    args: config.args,
    env: config.env,
    frozenOmittable: config.frozenOmittable === true,
    packageScript,
    providerMode: config.providerMode,
    requiredCredentials: config.requiredCredentials.map((names) => names.split(",")),
    scenarioId: scenario.id,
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

export async function runLiveSuite(
  options: LiveSuiteOptions,
  scenario: Pick<QaSeedScenarioWithSource, "codeRefs" | "docsRefs" | "id" | "title">,
) {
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
        options.frozenOmittable &&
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
  const { OPENCLAW_QA_SCENARIO_ID: scenarioId, OPENCLAW_QA_SCENARIO_OUTPUT_DIR: outputDir } =
    process.env;
  if (!scenarioId || !outputDir) {
    throw new Error("QA Lab sets OPENCLAW_QA_SCENARIO_ID and OPENCLAW_QA_SCENARIO_OUTPUT_DIR");
  }
  const scenario = readQaScenarioById(scenarioId);
  process.exitCode = await runLiveSuite(
    { ...resolveLiveSuiteOptions(scenario), artifactBase: path.resolve(outputDir) },
    scenario,
  );
}
