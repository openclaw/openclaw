import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { getFreePort } from "../lib/gateway-bench-probes.ts";
import { BASE_GATEWAY_BENCH_CONFIG, createGatewayBenchEnv } from "../lib/gateway-bench-runtime.ts";
import { registerPerfOwnerReplacement } from "../lib/perf-owner-replacement.ts";

type Variant = "baseline" | "candidate";
type SkillEvent = { reason?: string };
type Sample = {
  revision: string;
  reloadEvents: SkillEvent[];
  reloadMs: number;
  startupEvents: SkillEvent[];
  startupMs: number;
  variant: Variant;
};

const { values } = parseArgs({
  options: {
    "baseline-dir": { type: "string" },
    "baseline-revision": { type: "string" },
    case: { type: "string" },
    "candidate-revision": { type: "string" },
    output: { type: "string" },
    samples: { type: "string", default: "5" },
    "state-dir": { type: "string" },
  },
});
assert(values["state-dir"], "--state-dir must name a new task-owned directory");

if (values.case) {
  assert(values.case === "baseline" || values.case === "candidate", "invalid --case");
  await runCase(values.case);
  process.exit(0);
} else {
  await runSeries();
}

async function runSeries() {
  assert(values["baseline-dir"], "--baseline-dir is required");
  assert(values["baseline-revision"], "--baseline-revision is required");
  assert(values["candidate-revision"], "--candidate-revision is required");
  const samples = Number(values.samples);
  assert(
    Number.isSafeInteger(samples) && samples >= 5,
    "--samples must be an integer of at least 5",
  );
  const root = path.resolve(values["state-dir"]!);
  mkdirSync(root);
  assertRevision(process.cwd(), values["candidate-revision"]!);
  assertRevision(values["baseline-dir"]!, values["baseline-revision"]!);
  const results: Sample[] = [];
  for (let index = 0; index < samples; index++) {
    for (const variant of ["baseline", "candidate"] as const) {
      results.push(await spawnCase(root, variant, index));
    }
  }
  const report = {
    workload: {
      agents: 140,
      auth: "token",
      bind: "loopback",
      reload: "agent-000 model fixture/first -> fixture/second",
      samples,
      watch: false,
    },
    revisions: {
      baseline: values["baseline-revision"],
      candidate: values["candidate-revision"],
    },
    order: results.map((result) => result.variant),
    results,
  };
  const encoded = `${JSON.stringify(report, null, 2)}\n`;
  if (values.output) {
    writeFileSync(path.resolve(values.output), encoded, { flag: "wx" });
  }
  process.stdout.write(encoded);
}

function assertRevision(directory: string, expected: string) {
  const actual = execFileSync("git", ["-C", directory, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  assert.equal(actual, expected, `${directory} is not at the pinned revision`);
}

async function spawnCase(root: string, variant: Variant, index: number): Promise<Sample> {
  const directory = path.join(root, `${String(index + 1).padStart(2, "0")}-${variant}`);
  const child = spawn(
    process.execPath,
    [
      "--import",
      fileURLToPath(new URL("../tsx.mjs", import.meta.url)),
      fileURLToPath(import.meta.url),
      "--case",
      variant,
      "--state-dir",
      directory,
      "--baseline-dir",
      values["baseline-dir"]!,
      "--baseline-revision",
      values["baseline-revision"]!,
      "--candidate-revision",
      values["candidate-revision"]!,
    ],
    { cwd: process.cwd(), env: process.env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => (stdout += chunk));
  child.stderr.on("data", (chunk: string) => (stderr += chunk));
  const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
    child.once("close", (exitCode, exitSignal) => resolve([exitCode, exitSignal]));
  });
  assert.equal(code, 0, `${variant} sample ${index + 1} failed (${signal ?? code}): ${stderr}`);
  const line = stdout
    .trim()
    .split("\n")
    .findLast((entry) => entry.startsWith("SKILLS_CHANGE_SAMPLE "));
  assert(line, `${variant} sample ${index + 1} did not emit a result: ${stdout}`);
  return JSON.parse(line.slice("SKILLS_CHANGE_SAMPLE ".length));
}

async function runCase(variant: Variant) {
  assert(values["baseline-dir"], "--baseline-dir is required");
  const revision =
    variant === "baseline" ? values["baseline-revision"] : values["candidate-revision"];
  assert(revision, `${variant} revision is required`);
  const replaced = registerPerfOwnerReplacement(
    new URL("../../src/skills/runtime/refresh.ts", import.meta.url).href,
    variant === "baseline"
      ? path.join(path.resolve(values["baseline-dir"]), "src/skills/runtime/refresh.ts")
      : undefined,
  );
  const directory = path.resolve(values["state-dir"]!);
  const home = path.join(directory, "home");
  const temporary = path.join(directory, "tmp");
  const workspaces = path.join(directory, "workspaces");
  for (const pathName of [directory, home, temporary, workspaces]) {
    mkdirSync(pathName, { recursive: true });
  }
  const entries: NonNullable<NonNullable<OpenClawConfig["agents"]>["entries"]> = {};
  for (let index = 0; index < 140; index++) {
    const id = `agent-${String(index).padStart(3, "0")}`;
    const workspace = path.join(workspaces, id);
    mkdirSync(workspace);
    entries[id] = { workspace };
  }
  const port = await getFreePort();
  const token = "synthetic-skills-change-proof-token";
  const configPath = path.join(directory, "openclaw.json");
  const config: OpenClawConfig = {
    ...BASE_GATEWAY_BENCH_CONFIG,
    logging: { file: path.join(directory, "gateway.log"), level: "warn" },
    gateway: {
      ...BASE_GATEWAY_BENCH_CONFIG.gateway,
      port,
      auth: { mode: "token", token },
      controlUi: { enabled: false, allowedOrigins: [`http://127.0.0.1:${port}`] },
    },
    plugins: { enabled: false },
    cron: { enabled: false },
    skills: { load: { watch: false } },
    agents: {
      ownership: "explicit",
      defaults: {
        skipBootstrap: true,
        skills: [],
        model: { primary: "fixture/first" },
      },
      entries,
    },
    models: {
      providers: {
        fixture: {
          baseUrl: "http://127.0.0.1:1/v1",
          api: "openai-completions",
          apiKey: "synthetic",
          models: ["first", "second"].map((id) => ({
            id,
            name: id,
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 32_768,
            maxTokens: 1_024,
          })),
        },
      },
    },
  };
  writeFileSync(configPath, JSON.stringify(config));
  process.env = createGatewayBenchEnv(home, configPath, {
    startupTrace: false,
    caseEnv: {
      OPENCLAW_SKIP_CANVAS_HOST: "1",
      OPENCLAW_SKIP_CHANNELS: "1",
      OPENCLAW_SKIP_CRON: "1",
      OPENCLAW_SKIP_PROVIDERS: "1",
      TMPDIR: temporary,
    },
  });
  const [
    { startGatewayServer },
    { GatewayClient },
    { requestGatewayRestartWithSignalAdmission },
    { withAgentDatabaseStartupAdmission },
  ] = await Promise.all([
    import("../../src/gateway/server.js"),
    import("../../src/gateway/client.js"),
    import("../../src/infra/restart.js"),
    import("../../src/state/agent-database-startup.js"),
  ]);
  const startupEvents: SkillEvent[] = [];
  const reloadEvents: SkillEvent[] = [];
  let phase: "startup" | "reload" | "done" = "startup";
  const connected = Promise.withResolvers<void>();
  const startupClosed = Promise.withResolvers<void>();
  const reloadClosed = Promise.withResolvers<void>();
  const client = new GatewayClient({
    url: `ws://127.0.0.1:${port}`,
    token,
    origin: `http://127.0.0.1:${port}`,
    clientName: "openclaw-control-ui",
    mode: "webchat",
    platform: "web",
    scopes: ["operator.admin"],
    requestTimeoutMs: 120_000,
    onHelloOk: () => connected.resolve(),
    onConnectError: (error) => connected.reject(error),
    onEvent: (event) => {
      if (event.event !== "skills.changed") {
        return;
      }
      const payload =
        typeof event.payload === "object" && event.payload !== null
          ? (event.payload as SkillEvent)
          : {};
      if (phase === "startup") {
        startupEvents.push(payload);
        if (payload.reason === "manual") {
          startupClosed.resolve();
        }
      } else if (phase === "reload") {
        reloadEvents.push(payload);
        if (payload.reason === "config-change") {
          reloadClosed.resolve();
        }
      }
    },
  });
  const startupStart = performance.now();
  const { server } = await withAgentDatabaseStartupAdmission(async (admission) => ({
    server: await startGatewayServer(port, {
      bind: "loopback",
      controlUiEnabled: false,
      hotReloadRecovery: requestGatewayRestartWithSignalAdmission,
    }),
    databaseStartup: admission,
  }));
  client.start();
  try {
    await connected.promise;
    await server.startupSettled;
    await Promise.race([
      startupClosed.promise,
      delay(120_000).then(() => {
        throw new Error(`missing startup closing event: ${JSON.stringify(startupEvents)}`);
      }),
    ]);
    await delay(100);
    const startupMs = performance.now() - startupStart;
    phase = "reload";
    const current = await client.request<{ hash: string }>("config.get", {});
    const reloadStart = performance.now();
    await client.request("config.patch", {
      baseHash: current.hash,
      raw: JSON.stringify({
        agents: { entries: { "agent-000": { model: { primary: "fixture/second" } } } },
      }),
    });
    await Promise.race([
      reloadClosed.promise,
      delay(120_000).then(() => {
        throw new Error(`missing reload closing event: ${JSON.stringify(reloadEvents)}`);
      }),
    ]);
    await delay(100);
    const reloadMs = performance.now() - reloadStart;
    phase = "done";
    const expected = variant === "baseline" ? 13 : 1;
    assert.equal(startupEvents.length, expected, `${variant} startup event count`);
    assert.equal(reloadEvents.length, expected, `${variant} reload event count`);
    assert.equal(
      startupEvents.filter((event) => event.reason === "watch").length,
      variant === "baseline" ? 12 : 0,
    );
    assert.equal(
      reloadEvents.filter((event) => event.reason === "watch").length,
      variant === "baseline" ? 12 : 0,
    );
    assert.equal(replaced(), variant === "baseline", "baseline owner replacement mismatch");
    const result: Sample = {
      revision,
      reloadEvents,
      reloadMs,
      startupEvents,
      startupMs,
      variant,
    };
    process.stdout.write(`SKILLS_CHANGE_SAMPLE ${JSON.stringify(result)}\n`);
  } finally {
    client.stop();
    await server.close({ reason: "Synthetic skills change proof complete" });
  }
}
