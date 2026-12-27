import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { QaSourceCleanupError, withQaSourceGateway } from "./performance-source-gateway.js";
import {
  renderQaSourcePerformance,
  type QaSourcePerformanceReport,
  type QaSourceProbe,
} from "./performance-source-summary.js";
import { readQaSourceTransport, transportQaSourceCommand } from "./performance-source-transport.js";
import { normalizeQaProviderModeEnv } from "./providers/env.js";
import {
  runQaScenarioCommandLifecycle,
  type QaScenarioCommandExecution,
} from "./test-file-scenario-command-lifecycle.js";

const startupCases = [
  "default",
  "skipChannels",
  "preparedRuntimeCatalogStall",
  "preparedRuntimeScaleOne",
  "preparedRuntimeScaleMany",
  "oneInternalHook",
  "allInternalHooks",
  "fiftyPlugins",
  "fiftyStartupLazyPlugins",
];
const harnessRoot = fileURLToPath(new URL("../../../", import.meta.url));

function selectQaSourceStartupCases(help: string) {
  const advertised = new Set(Array.from(help.matchAll(/^ {2}([\w-]+) \(/gmu), (match) => match[1]));
  const selected = startupCases.filter((id) => advertised.has(id));
  if (!selected.includes("default")) {
    throw new Error("target startup benchmark did not advertise its required default case");
  }
  return selected;
}

export type QaSourcePerformanceOptions = {
  targetRoot: string;
  outputDir: string;
  repeat: number;
  model: string;
};

export async function runQaSourcePerformance(options: QaSourcePerformanceOptions) {
  if (!Number.isSafeInteger(options.repeat) || options.repeat < 1 || options.repeat > 100) {
    throw new Error("repeat must be an integer from 1 to 100");
  }
  const transport = readQaSourceTransport();
  const { targetRoot, outputDir, repeat } = options;
  await fs.mkdir(outputDir, { recursive: true });
  const rawDir = transport
    ? path.join(targetRoot, ".artifacts/qa-source-probes", randomUUID())
    : outputDir;
  const env = normalizeQaProviderModeEnv({ ...process.env }, "mock-openai");
  const run = async (
    id: string,
    command: string,
    args: string[],
    overrides: Partial<QaScenarioCommandExecution> = {},
    trusted = false,
  ) => {
    const execution = {
      command,
      args,
      cwd: targetRoot,
      env,
      timeoutMs: resolveTimeoutMs("plugin.qa-lab.source-command", 3_600_000),
      ...overrides,
    };
    const result = await runQaScenarioCommandLifecycle(
      transport && !trusted ? transportQaSourceCommand(transport, execution) : execution,
    );
    await fs.writeFile(path.join(outputDir, `${id}.log`), result.stdout + result.stderr);
    if (result.exitCode || result.failureMessage || result.stdoutTruncated) {
      throw new Error(
        `${id} failed (${result.exitCode}): ${result.failureMessage ?? result.stderr}`,
      );
    }
    return result.stdout;
  };
  const readRaw = async (artifact: string) => {
    if (!transport || artifact === "cli-startup.json") {
      return fs.readFile(path.join(outputDir, artifact), "utf8");
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    const result = await runQaScenarioCommandLifecycle(
      transportQaSourceCommand(transport, {
        command: process.execPath,
        args: [
          "-e",
          "process.stdout.write(require('node:fs').readFileSync(process.argv[1]))",
          path.join(rawDir, artifact),
        ],
        cwd: targetRoot,
        env,
        timeoutMs: resolveTimeoutMs("plugin.qa-lab.source-artifact-read", 30_000),
        onOutput: (stream, chunk) => {
          if (stream !== "stdout") {
            return;
          }
          bytes += chunk.length;
          // Named artifacts use the existing export cap, not the smaller command-log capture.
          if (bytes <= 50_000_000) {
            chunks.push(chunk);
          }
        },
      }),
    );
    if (result.exitCode || result.failureMessage || bytes > 50_000_000) {
      throw new Error(`source raw evidence unavailable: ${artifact}`);
    }
    const content = Buffer.concat(chunks).toString("utf8");
    const destination = path.join(outputDir, artifact);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, content);
    return content;
  };
  const sha = async (root: string) =>
    await runQaScenarioCommandLifecycle({
      command: "git",
      args: ["-c", `safe.directory=${root}`, "-C", root, "rev-parse", "HEAD"],
      cwd: harnessRoot,
      env,
      timeoutMs: resolveTimeoutMs("plugin.qa-lab.source-revision", 30_000),
    });
  const report: QaSourcePerformanceReport = {
    schemaVersion: "qa-source-performance.v1",
    targetSha: "",
    harnessSha: "",
    repeat,
    startedAt: new Date().toISOString(),
    finishedAt: "",
    status: "pass",
    probes: [],
    errors: [],
  };
  const probe = async (id: string, artifacts: string[], operation: () => Promise<void>) => {
    const record: QaSourceProbe = { id, status: "pass", artifacts };
    report.probes.push(record);
    try {
      await operation();
      record.results = await Promise.all(
        artifacts.map(async (artifact) => JSON.parse(await readRaw(artifact)) as unknown),
      );
    } catch (error) {
      record.status = "fail";
      record.reason = error instanceof Error ? error.message : String(error);
      if (error instanceof QaSourceCleanupError) {
        throw error;
      }
      report.errors.push(`${id}: ${record.reason}`);
    }
  };
  try {
    if (transport) {
      await run("prepare-raw", process.execPath, [
        "-e",
        "require('node:fs').mkdirSync(process.argv[1],{recursive:true})",
        rawDir,
      ]);
    }
    for (const [key, root] of [
      ["targetSha", targetRoot],
      ["harnessSha", harnessRoot],
    ] as const) {
      const result = await sha(root);
      if (result.exitCode || !/^[a-f0-9]{40}$/u.test(result.stdout.trim())) {
        throw new Error(`${key} is unavailable`);
      }
      report[key] = result.stdout.trim();
    }
    const manifest: unknown = JSON.parse(
      await fs.readFile(path.join(targetRoot, "package.json"), "utf8"),
    );
    const scripts = isRecord(manifest) && isRecord(manifest.scripts) ? manifest.scripts : {};
    const hasSourceScripts = [
      "test:gateway:cpu-scenarios",
      "test:extensions:memory",
      "openclaw",
    ].every((name) => {
      const command = scripts[name];
      return typeof command === "string" && command.length > 0;
    });
    const exists = async (relative: string) =>
      fs.access(path.join(targetRoot, relative)).then(
        () => true,
        () => false,
      );
    if (
      !hasSourceScripts ||
      !(await exists("openclaw.mjs")) ||
      !(
        (await exists("scripts/profile-extension-memory.mts")) ||
        (await exists("scripts/profile-extension-memory.mjs"))
      )
    ) {
      report.status = "unsupported";
      report.probes.push({
        id: "source-workload",
        status: "unsupported",
        artifacts: [],
        reason: "required source probe entrypoints are unavailable in this target",
      });
    } else {
      await probe(
        "gateway-cpu",
        ["gateway-cpu/gateway-startup-bench.json", "gateway-cpu/summary.json"],
        async () => {
          const help = await run("gateway-startup-help", process.execPath, [
            "--import",
            path.join(harnessRoot, "scripts/tsx.mjs"),
            "scripts/bench-gateway-startup.ts",
            "--help",
          ]);
          await run("gateway-cpu", "pnpm", [
            "test:gateway:cpu-scenarios",
            "--output-dir",
            path.join(rawDir, "gateway-cpu"),
            "--runs",
            String(repeat),
            "--warmup",
            "1",
            "--skip-qa",
            ...selectQaSourceStartupCases(help).flatMap((id) => ["--startup-case", id]),
          ]);
        },
      );
      await probe("extension-memory", ["extension-memory.json"], async () => {
        await run("extension-memory", "pnpm", [
          "test:extensions:memory",
          "--",
          "--json",
          path.join(rawDir, "extension-memory.json"),
        ]);
      });
      for (let index = 1; index <= repeat; index++) {
        const relative = `mock-hello/run-${String(index).padStart(3, "0")}`;
        await probe(`mock-hello-${index}`, [`${relative}/qa-suite-summary.json`], async () => {
          await run(`mock-hello-${index}`, "pnpm", [
            "openclaw",
            "qa",
            "suite",
            "--provider-mode",
            "mock-openai",
            "--model",
            `mock-openai/${options.model.replace(/^mock-openai\//u, "")}`,
            "--concurrency",
            "1",
            "--output-dir",
            path.relative(targetRoot, path.join(rawDir, relative)),
            "--scenario",
            "channel-chat-baseline",
          ]);
        });
      }
      await probe("cli-startup", ["cli-startup.json"], async () => {
        await withQaSourceGateway(targetRoot, outputDir, async (gateway) => {
          const runtimeEnv = { ...gateway.runtimeEnv };
          delete runtimeEnv.OPENCLAW_GATEWAY_HOST_LIFELINE;
          if (transport) {
            runtimeEnv.OPENCLAW_BENCH_TRANSPORT_JSON = JSON.stringify(transport);
          }
          await run(
            "cli-startup",
            process.execPath,
            [
              "--import",
              path.join(harnessRoot, "scripts/tsx.mjs"),
              path.join(harnessRoot, "scripts/bench-cli-startup.ts"),
              "--entry",
              path.join(targetRoot, "openclaw.mjs"),
              "--case",
              "gatewayHealthJsonWarmState",
              "--case",
              "gatewayHealthJsonFreshState",
              "--case",
              "configGetGatewayPort",
              "--runs",
              String(repeat),
              "--warmup",
              "1",
              "--output",
              path.join(outputDir, "cli-startup.json"),
            ],
            { env: runtimeEnv },
            true,
          );
        });
      });
      if (scripts["test:sqlite:perf:smoke"] && (await exists("scripts/bench-sqlite-state.ts"))) {
        await probe("sqlite-perf-smoke", ["sqlite-perf-smoke.json"], async () => {
          await run("sqlite-perf-smoke", "pnpm", ["test:sqlite:perf:smoke"]);
          if (transport) {
            await run("sqlite-collect", process.execPath, [
              "-e",
              "require('node:fs').copyFileSync(process.argv[1],process.argv[2])",
              path.join(targetRoot, ".artifacts/sqlite-perf/smoke.json"),
              path.join(rawDir, "sqlite-perf-smoke.json"),
            ]);
          } else {
            await fs.copyFile(
              path.join(targetRoot, ".artifacts/sqlite-perf/smoke.json"),
              path.join(outputDir, "sqlite-perf-smoke.json"),
            );
          }
        });
      } else {
        report.probes.push({
          id: "sqlite-perf-smoke",
          status: "unsupported",
          artifacts: [],
          reason: "optional SQLite smoke workload is unavailable in this target",
        });
      }
      const summary: QaSourceProbe = {
        id: "source-summary",
        status: "pass",
        artifacts: ["source-details.md"],
      };
      report.probes.push(summary);
      try {
        const args = [
          "--import",
          path.join(harnessRoot, "scripts/tsx.mjs"),
          path.join(harnessRoot, "scripts/openclaw-performance-source-summary.mts"),
          "--source-dir",
          outputDir,
          "--output",
          path.join(outputDir, "source-details.md"),
        ];
        if (process.env.SOURCE_PERF_BASELINE_DIR) {
          args.push("--baseline-source-dir", process.env.SOURCE_PERF_BASELINE_DIR);
        }
        await run("source-summary", process.execPath, args, { cwd: harnessRoot }, true);
      } catch (error) {
        summary.status = "fail";
        summary.reason = error instanceof Error ? error.message : String(error);
        report.errors.push(`source-summary: ${summary.reason}`);
      }
    }
  } catch (error) {
    report.errors.push(error instanceof Error ? error.message : String(error));
  }
  if (report.errors.length) {
    report.status = "fail";
  }
  report.finishedAt = new Date().toISOString();
  await fs.writeFile(
    path.join(outputDir, "qa-performance.json"),
    JSON.stringify(report, null, 2) + "\n",
  );
  const details = await fs
    .readFile(path.join(outputDir, "source-details.md"), "utf8")
    .catch(() => "");
  await fs.writeFile(
    path.join(outputDir, "qa-performance.md"),
    renderQaSourcePerformance(report) + details,
  );
  return report;
}
