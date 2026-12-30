import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs, resolveTimeoutSeconds } from "openclaw/plugin-sdk/time-runtime";
import { runQaGatewayCliCommand, type QaGatewayChildCommand } from "./gateway-child-command.js";
import { QaGatewayChildLifecycle } from "./gateway-child-lifecycle.js";
import { prepareQaGatewayChild, type QaGatewayChildParams } from "./gateway-child-setup.js";
import { createQaGatewayChild } from "./gateway-child.js";
import { redactQaGatewayDebugText } from "./gateway-log-redaction.js";
import { extractGatewayMessageText } from "./gateway-log-sentinel.js";
import { parseQaCliJsonOutput } from "./json.js";
import {
  assertQaPerformanceAnswer,
  QA_PERFORMANCE_EXPECTED_ANSWER as expectedAnswer,
} from "./performance-answer.js";
import { compressQaPerformanceTraces, qaPerformanceTraceArgs } from "./performance-artifacts.js";
import {
  QA_PERFORMANCE_METHOD,
  QA_PERFORMANCE_SCHEMA,
  evaluateQaPerformanceReport,
  renderQaPerformanceMarkdown,
  verifyQaPerformanceArtifacts,
  validateQaPerformanceSampleMeasurements,
  selectQaPerformanceCells,
  type QaPerformanceCell,
  type QaPerformanceLane,
  type QaPerformanceProfile,
  type QaPerformanceReport,
  type QaPerformanceSample,
} from "./performance-contract.js";
import {
  prepareQaPerformanceFixture,
  qaPerformanceFixtureIdentity,
} from "./performance-fixtures.js";
import type { QaPerformancePhase } from "./performance-resource-contract.js";
import { createQaPerformanceSampler } from "./performance-sampling.js";
import { createQaPerformanceTransport } from "./performance-transport.js";
import { getQaProvider } from "./providers/index.js";
import { startQaProviderServer } from "./providers/server-runtime.js";
import { resolveQaGatewayTimeoutWithGraceMs } from "./timer-timeouts.js";

const harnessRoot = fileURLToPath(new URL("../../../", import.meta.url));
type ProviderTiming = { startedAt: number; finishedAt: number; status: string };
type GatewayHandle = Awaited<ReturnType<ReturnType<typeof createQaGatewayChild>["start"]>>;
type PerformanceGateway = Pick<
  GatewayHandle,
  | "pid"
  | "baseUrl"
  | "token"
  | "tempRoot"
  | "configPath"
  | "runtimeEnv"
  | "cfg"
  | "runCli"
  | "call"
  | "logs"
  | "restartAfterStateMutation"
>;
type Options = {
  targetRoot: string;
  outputDir: string;
  profile: QaPerformanceProfile;
  lane: QaPerformanceLane;
  repeat: number;
  gate: boolean;
  model?: string;
};

async function probeQaPerformanceHealth(url: string, cfg?: GatewayHandle["cfg"]) {
  const { response, release } = await fetchWithSsrFGuard({
    url,
    init: {
      method: "GET",
      headers: { connection: "close" },
      signal: AbortSignal.timeout(resolveTimeoutMs("plugin.qa-lab.performance-health", 2_000, cfg)),
    },
    policy: { allowPrivateNetwork: true },
    auditContext: "qa-performance-gateway-health",
  });
  try {
    await response.arrayBuffer();
    return response.ok;
  } finally {
    await release();
  }
}

function normalizeQaPerformanceModel(lane: QaPerformanceLane, model?: string) {
  const live = lane === "live-openai-candidate";
  if (!model) {
    return getQaProvider(live ? "live-frontier" : "mock-openai").defaultModel();
  }
  if (live) {
    if (model.includes("/") && !model.startsWith("openai/")) {
      throw new Error("live OpenAI lane requires an OpenAI model");
    }
    return model.startsWith("openai/") ? model : `openai/${model}`;
  }
  const id = model.startsWith("openai/")
    ? model.slice("openai/".length)
    : model.startsWith("mock-openai/")
      ? model.slice("mock-openai/".length)
      : model;
  if (id.includes("/")) {
    throw new Error("mock performance lane requires an OpenAI-compatible mock model");
  }
  return `mock-openai/${id}`;
}

function sha(root: string) {
  return execFileSync("git", ["-c", `safe.directory=${root}`, "-C", root, "rev-parse", "HEAD"], {
    encoding: "utf8",
    timeout: resolveTimeoutMs("plugin.qa-lab.performance-revision", 10_000),
  }).trim();
}

async function targetCommand(root: string, profileDir?: string): Promise<QaGatewayChildCommand> {
  for (const entry of ["openclaw.mjs", "dist/index.mjs", "dist/index.js"]) {
    try {
      await fs.access(path.join(root, entry));
    } catch {
      continue;
    }
    return {
      executablePath: process.execPath,
      argsPrefix: [
        ...(profileDir ? qaPerformanceTraceArgs(profileDir) : []),
        path.join(root, entry),
      ],
      cwd: root,
      usePackagedPlugins: true,
    };
  }
  throw new Error("target has no built CLI entry: dist/index.js, dist/index.mjs or openclaw.mjs");
}

async function readProviderTimings(file: string, after: number): Promise<ProviderTiming[]> {
  const text = await fs.readFile(file, "utf8").catch((error: unknown) => {
    if (extractErrorCode(error) === "ENOENT") {
      return "";
    }
    throw error;
  });
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const value: unknown = JSON.parse(line);
      if (
        !isRecord(value) ||
        typeof value.startedAt !== "number" ||
        typeof value.finishedAt !== "number" ||
        typeof value.status !== "string"
      ) {
        throw new Error("invalid provider timing observation");
      }
      return { startedAt: value.startedAt, finishedAt: value.finishedAt, status: value.status };
    })
    .filter((row) => row.startedAt >= after);
}

async function listArtifacts(root: string, prefix = ""): Promise<string[]> {
  const entries = await fs.readdir(path.join(root, prefix), { withFileTypes: true });
  const files = await Promise.all(
    entries.map((entry) =>
      entry.isDirectory()
        ? listArtifacts(root, path.join(prefix, entry.name))
        : Promise.resolve([path.join(prefix, entry.name)]),
    ),
  );
  return files.flat();
}

async function runQaPerformanceCell(
  options: Options,
  cell: QaPerformanceCell,
  repeat: number,
  signal: AbortSignal,
): Promise<QaPerformanceSample> {
  const relativeDir = path.join("raw", `${cell.scenario}-${cell.fixture}`, String(repeat));
  const outputDir = path.join(options.outputDir, relativeDir);
  await fs.mkdir(path.dirname(outputDir), { recursive: true, mode: 0o700 });
  await fs.mkdir(outputDir, { mode: 0o700 });
  const profiled = options.lane === "mock-deep-profile";
  const profileDir = profiled ? path.join(outputDir, "profiling") : undefined;
  if (profileDir) {
    await fs.mkdir(profileDir, { mode: 0o700 });
  }
  const sample: QaPerformanceSample = {
    ...cell,
    repeat,
    fixtureSha256: qaPerformanceFixtureIdentity(cell.fixture),
    configSha256: "",
    instrumentation: profiled ? "cpu-heap-trace" : "none",
    status: "fail",
    cleanup: "unconfirmed",
    assertions: [],
    phases: [],
    artifacts: [],
    errors: [],
  };
  const live = options.lane === "live-openai-candidate";
  const providerMode = live ? "live-frontier" : "mock-openai";
  const model = normalizeQaPerformanceModel(options.lane, options.model);
  const timingsPath = path.join(outputDir, "provider-client-timings.jsonl");
  const runtimeSamplesPath = path.join(outputDir, "runtime-observations.jsonl");
  const serverTimings: Array<{
    startedAt: number;
    finishedAt: number;
    statusCode: number;
    route: string;
  }> = [];
  let provider: Awaited<ReturnType<typeof startQaProviderServer>> = null;
  let close: (() => Promise<void>) | undefined;
  let currentPid: number | null = null;
  let gatewayPid: number | null = null;
  let candidateTransport: Awaited<ReturnType<typeof createQaPerformanceTransport>>;
  let activeRole: QaPerformancePhase["role"] | undefined;
  let activePhase: string | undefined;
  let activeSampler: ReturnType<typeof createQaPerformanceSampler> | undefined;
  let stream: { sessionKey: string; startedAt: number; firstMs: number | null } | undefined;
  const assertion = (name: string, passed: boolean) => {
    sample.assertions.push({ name, passed });
    if (!passed) {
      throw new Error(name);
    }
  };
  const onAbort = () => {
    void close?.().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  const measure = async <T>(
    name: string,
    role: QaPerformancePhase["role"],
    operation: () => Promise<T>,
    metrics?: (value: T) => Record<string, number | null>,
  ) => {
    signal.throwIfAborted();
    activeRole = role;
    activePhase = name;
    currentPid = role === "gateway-tree" ? gatewayPid : null;
    const sampler = createQaPerformanceSampler({ name, role, rootPid: () => currentPid });
    activeSampler = sampler;
    let phase: QaPerformancePhase | undefined;
    try {
      const value = await operation();
      phase = sampler.stop(metrics?.(value));
      const endedAtEpochMs = sampler.startedAtEpochMs + phase.durationMs;
      if (role === "gateway-tree") {
        candidateTransport?.sync();
      }
      const phasePids = new Set(phase.resources.map((row) => row.rootPid));
      const runtimeText = await fs.readFile(runtimeSamplesPath, "utf8").catch((error: unknown) => {
        if (extractErrorCode(error) === "ENOENT") {
          return "";
        }
        throw error;
      });
      const runtimeRows: unknown[] = runtimeText
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as unknown);
      const eventLoop = runtimeRows
        .filter(isRecord)
        .filter(
          (row) =>
            typeof row.pid === "number" &&
            phasePids.has(row.pid) &&
            typeof row.atEpochMs === "number" &&
            row.atEpochMs >= sampler.startedAtEpochMs &&
            row.atEpochMs <= endedAtEpochMs,
        )
        .flatMap((row) => (typeof row.eventLoopMaxMs === "number" ? [row.eventLoopMaxMs] : []));
      phase.metrics.eventLoopMaxMs = eventLoop.length ? Math.max(...eventLoop) : null;
      sample.phases.push(phase);
      activeSampler = undefined;
      activeRole = undefined;
      activePhase = undefined;
      return value;
    } catch (error) {
      sample.phases.push(phase ?? sampler.stop());
      activeSampler = undefined;
      activeRole = undefined;
      activePhase = undefined;
      throw error;
    }
  };
  try {
    signal.throwIfAborted();
    if (live && process.env.OPENCLAW_PERFORMANCE_TRANSPORT_JSON) {
      throw new Error("cross-user performance transport accepts mock credentials only");
    }
    candidateTransport = await createQaPerformanceTransport({
      outputDir,
      imports: [
        fileURLToPath(new URL("./performance-observer.mjs", import.meta.url)),
        ...(profiled
          ? [fileURLToPath(new URL("./performance-profiler.mjs", import.meta.url))]
          : []),
      ],
      onProcessSpawn: (pid, kind) => {
        if (kind === "gateway") {
          gatewayPid = pid;
        }
        if (
          (kind === "gateway" && activeRole === "gateway-tree") ||
          (kind === "cli" && activeRole && activeRole !== "gateway-tree")
        ) {
          currentPid = pid;
          activeSampler?.take();
        }
      },
    });
    provider = await startQaProviderServer(providerMode, {
      onRequestTiming: (timing) => serverTimings.push(timing),
      modelRefs: [model],
    });
    const target = await targetCommand(options.targetRoot, profileDir);
    const command = candidateTransport?.wrapCommand(target) ?? target;
    const params: QaGatewayChildParams = {
      repoRoot: harnessRoot,
      command,
      providerMode,
      providerBaseUrl: provider ? `${provider.baseUrl}/v1` : undefined,
      mockSessionObserverUrl: provider?.sessionObserverUrl,
      primaryModel: model,
      alternateModel: model,
      transportBaseUrl: "http://127.0.0.1",
      controlUiEnabled: false,
      enabledPluginIds: ["openai"],
      thinkingDefault: "off",
      runtimePreloads: [
        pathToFileURL(fileURLToPath(new URL("./performance-observer.mjs", import.meta.url))).href,
        ...(profiled
          ? [
              pathToFileURL(fileURLToPath(new URL("./performance-profiler.mjs", import.meta.url)))
                .href,
            ]
          : []),
      ],
      runtimeEnvPatch: {
        OPENCLAW_QA_PERFORMANCE_PROVIDER_TIMINGS: timingsPath,
        OPENCLAW_QA_PERFORMANCE_RUNTIME_SAMPLES: runtimeSamplesPath,
        OPENCLAW_QA_PERFORMANCE_PROVIDER_ORIGIN: provider
          ? new URL(provider.baseUrl).origin
          : "https://api.openai.com",
        ...(profileDir ? { OPENCLAW_QA_PERFORMANCE_PROFILE_DIR: profileDir } : {}),
      },
      mutateConfig: (cfg) => {
        const entries = { ...cfg.plugins?.entries };
        delete entries["qa-lab"];
        return {
          ...cfg,
          plugins: {
            ...cfg.plugins,
            entries,
            allow: cfg.plugins?.allow?.filter((id) => id !== "qa-lab"),
          },
        };
      },
      prepareState: async (context) => {
        await prepareQaPerformanceFixture(cell.fixture, context);
        const config = await fs.readFile(context.configPath, "utf8");
        const normalize = (value: unknown, key = ""): unknown => {
          if (
            [
              "lastRunAt",
              "lastRunVersion",
              "lastRunCommit",
              "lastTouchedAt",
              "lastTouchedVersion",
            ].includes(key)
          ) {
            return "<run-metadata>";
          }
          if (key === "port" && value === Number(context.runtimeEnv.OPENCLAW_GATEWAY_PORT)) {
            return "<gateway-port>";
          }
          if (typeof value === "string") {
            return value
              .replaceAll(context.tempRoot, "<qa-temp>")
              .replaceAll(
                context.runtimeEnv.OPENCLAW_GATEWAY_TOKEN ?? "<no-token>",
                "<gateway-token>",
              );
          }
          if (Array.isArray(value)) {
            return value.map((item) => normalize(item));
          }
          if (isRecord(value)) {
            return Object.fromEntries(
              Object.keys(value)
                .toSorted()
                .map((property) => [property, normalize(value[property], property)]),
            );
          }
          return value;
        };
        sample.configSha256 = createHash("sha256")
          .update(JSON.stringify(normalize(JSON.parse(config) as unknown)))
          .digest("hex");
        if (activePhase === "cold-start") {
          activeSampler?.resetClock();
        }
      },
      onProcessSpawn: (process) => {
        if (candidateTransport) {
          return;
        }
        if (process.kind === "gateway") {
          gatewayPid = process.pid;
        }
        if (
          (activeRole === "gateway-tree" && process.kind === "gateway") ||
          (activeRole !== undefined && activeRole !== "gateway-tree" && process.kind === "cli")
        ) {
          currentPid = process.pid;
          activeSampler?.take();
        }
      },
      onGatewayEvent: (event) => {
        if (
          !stream ||
          stream.firstMs !== null ||
          event.event !== "chat" ||
          !isRecord(event.payload)
        ) {
          return;
        }
        const payload = event.payload;
        if (payload.state !== "delta" || payload.sessionKey !== stream.sessionKey) {
          return;
        }
        const text =
          typeof payload.deltaText === "string"
            ? payload.deltaText
            : isRecord(payload.message)
              ? extractGatewayMessageText(payload.message)
              : "";
        if (text.trim() && expectedAnswer.startsWith(text.trim())) {
          stream.firstMs = performance.now() - stream.startedAt;
        }
      },
    };
    if (cell.boundary === "local-cli") {
      const lifetime = new QaGatewayChildLifecycle();
      lifetime.repoRoot = harnessRoot;
      lifetime.onProcessSpawn = params.onProcessSpawn;
      close = async () => {
        const result = await lifetime.stop();
        if (result.errors.length || result.process === "unconfirmed") {
          throw new Error("local CLI lifecycle cleanup unconfirmed");
        }
      };
      const setup = await lifetime.run(() => prepareQaGatewayChild(params, lifetime));
      const launch = await setup.prepareAttempt();
      const cli = (args: readonly string[]) =>
        runQaGatewayCliCommand({
          lifetime,
          executablePath: setup.nodeExecPath,
          argsPrefix: setup.cliArgsPrefix,
          args,
          cwd: setup.gatewayCwd,
          env: launch.env,
        });
      const session = `qa-performance-${randomUUID()}`;
      for (const name of ["cold-agent-turn", "warm-agent-turn"]) {
        currentPid = null;
        const startedAt = Date.now();
        let endedAt = startedAt;
        await measure(
          name,
          "agent-cli-tree",
          async () => {
            const output = await cli([
              "agent",
              "--local",
              "--agent",
              "qa",
              "--session-id",
              session,
              "--message",
              `Reply exactly \`${expectedAnswer}\``,
              "--thinking",
              "off",
              "--timeout",
              String(
                resolveTimeoutSeconds("plugin.qa-lab.performance-agent-turn", 120, launch.cfg),
              ),
              "--json",
            ]);
            endedAt = Date.now();
            assertQaPerformanceAnswer(parseQaCliJsonOutput(output, ["agent"]));
            assertion(`${name}:final-answer`, true);
            const rows = await readProviderTimings(timingsPath, startedAt);
            assertion(
              `${name}:provider-request-observed`,
              rows.length > 0 && rows.every((row) => row.status === "complete"),
            );
            return rows;
          },
          (rows) => {
            const first = Math.min(...rows.map((row) => row.startedAt));
            const last = Math.max(...rows.map((row) => row.finishedAt));
            return {
              preProviderMs: Math.max(0, first - startedAt),
              providerMs: last - first,
              postProviderMs: Math.max(0, endedAt - last),
              providerRequestCount: rows.length,
            };
          },
        );
      }
      await measure("status", "command-tree", async () => {
        const output = await cli(["status", "--json"]);
        assertion("post-agent-status-json", isRecord(parseQaCliJsonOutput(output, ["status"])));
      });
    } else {
      const owner = createQaGatewayChild();
      close = async () => {
        const result = await owner.stop();
        if (result.process === "unconfirmed" || result.errors.length) {
          throw new Error(`Gateway cleanup unconfirmed: ${result.errors.map(String).join("; ")}`);
        }
      };
      const gateway: PerformanceGateway = await measure("cold-start", "gateway-tree", async () => {
        const ready = await owner.start({
          ...params,
        });
        if (!candidateTransport) {
          gatewayPid = ready.pid;
        }
        currentPid = gatewayPid;
        activeSampler?.take();
        return ready;
      });
      currentPid = gatewayPid;
      const stopGateway = close;
      close = async () => {
        try {
          await fs.writeFile(
            path.join(outputDir, "gateway.log"),
            redactQaGatewayDebugText(gateway.logs()),
            { mode: 0o600 },
          );
        } finally {
          await stopGateway();
        }
      };
      assertion(
        "real-gateway-ready",
        await probeQaPerformanceHealth(`${gateway.baseUrl}/readyz`, gateway.cfg),
      );
      if (cell.boundary === "gateway-session") {
        await measure(
          "settled",
          "gateway-tree",
          async () => {
            const started = performance.now();
            await sleep(120_000, undefined, { signal });
            return {
              elapsedMs: performance.now() - started,
              rss: (await import("./process-tree-cpu.js")).readProcessTreeRssBytes(gatewayPid),
            };
          },
          (value) => ({ rssBytes: value.rss, elapsedMs: value.elapsedMs }),
        );
        const key = `agent:qa:qa-performance:${randomUUID()}`;
        const created = await gateway.call("sessions.create", {
          agentId: "qa",
          key,
          label: "QA performance cold session",
        });
        if (!isRecord(created) || typeof created.key !== "string") {
          throw new Error("sessions.create returned no canonical key");
        }
        const subscription = await gateway.call("sessions.messages.subscribe", {
          key: created.key,
        });
        if (
          !isRecord(subscription) ||
          subscription.subscribed !== true ||
          typeof subscription.key !== "string"
        ) {
          throw new Error("session answer stream subscription unavailable");
        }
        stream = {
          sessionKey: subscription.key,
          startedAt: performance.now(),
          firstMs: null,
        };
        await measure(
          "cold-session-turn",
          "gateway-tree",
          async () => {
            const turnTimeoutMs = resolveTimeoutMs(
              "plugin.qa-lab.performance-agent-turn",
              120_000,
              gateway.cfg,
            );
            const sent = await gateway.call("sessions.send", {
              key: created.key,
              message: `Reply exactly \`${expectedAnswer}\``,
              thinking: "off",
              timeoutMs: turnTimeoutMs,
              idempotencyKey: randomUUID(),
            });
            if (!isRecord(sent) || typeof sent.runId !== "string") {
              throw new Error("sessions.send returned no run receipt");
            }
            const waited = await gateway.call(
              "agent.wait",
              { runId: sent.runId, timeoutMs: turnTimeoutMs },
              { timeoutMs: resolveQaGatewayTimeoutWithGraceMs(turnTimeoutMs, gateway.cfg) },
            );
            assertion("sessions-send-run-completed", isRecord(waited) && waited.status === "ok");
            const deadline =
              Date.now() +
              resolveTimeoutMs("plugin.qa-lab.performance-answer-history", 30_000, gateway.cfg);
            for (;;) {
              const history = await gateway.call(
                "chat.history",
                {
                  sessionKey: created.key,
                  limit: 12,
                },
                { deadlineMs: deadline, timeoutMs: Math.max(1, deadline - Date.now()) },
              );
              try {
                assertQaPerformanceAnswer(history);
                break;
              } catch (error) {
                if (Date.now() >= deadline) {
                  throw error;
                }
                await sleep(100, undefined, { signal });
              }
            }
            assertion("final-history-answer", true);
            assertion("first-stream-answer", typeof stream?.firstMs === "number");
          },
          () => ({ firstStreamMs: stream?.firstMs ?? null }),
        );
      } else {
        const commands: Array<[string, string[]]> = [
          ["status", ["status", "--json"]],
          ["plugins-list", ["plugins", "list", "--json"]],
          ["models-list", ["models", "list", "--json"]],
        ];
        if (cell.scenario === "fresh-install") {
          commands.push(["plugins-update", ["plugins", "update", "--all", "--dry-run"]]);
        }
        if (cell.scenario === "bundled-plugin-startup") {
          commands.push(["plugins-registry", ["plugins", "registry", "--json"]]);
        }
        for (const [name, args] of commands) {
          await measure(name, "command-tree", async () => {
            const output = await gateway.runCli(args);
            const parsed = name === "plugins-update" ? null : parseQaCliJsonOutput(output, args);
            assertion(
              `${name}:structured-output`,
              name === "plugins-update"
                ? Boolean(output.trim())
                : isRecord(parsed) || Array.isArray(parsed),
            );
            if (name === "plugins-registry") {
              assertion(
                "bundled-provider-registered",
                isRecord(parsed) &&
                  isRecord(parsed.current) &&
                  Array.isArray(parsed.current.plugins) &&
                  parsed.current.plugins.some(
                    (plugin) =>
                      isRecord(plugin) && plugin.pluginId === "openai" && plugin.enabled === true,
                  ),
              );
            }
            if (name === "plugins-list" && cell.fixture === "many-bundled-plugins") {
              const serialized = JSON.stringify(parsed);
              assertion(
                "all-pressure-plugins-discovered",
                Array.from({ length: 80 }, (_, index) => `qa-pressure-plugin-${index}`).every(
                  (id) => serialized.includes('"' + id + '"'),
                ),
              );
            }
            if (name === "plugins-list" && cell.fixture === "slow-filesystem") {
              const serialized = JSON.stringify(parsed);
              assertion(
                "all-filesystem-plugins-discovered",
                Array.from({ length: 250 }, (_, index) => `qa-filesystem-${index}`).every((id) =>
                  serialized.includes('"' + id + '"'),
                ),
              );
            }
            assertion(
              `${name}:gateway-still-ready`,
              await probeQaPerformanceHealth(`${gateway.baseUrl}/readyz`, gateway.cfg),
            );
          });
        }
        if (cell.scenario !== "fresh-install") {
          await measure("warm-start", "gateway-tree", async () => {
            await gateway.restartAfterStateMutation(async () => {});
            if (!candidateTransport) {
              gatewayPid = gateway.pid;
            }
            currentPid = gatewayPid;
          });
          assertion(
            "warm-restart-ready",
            await probeQaPerformanceHealth(`${gateway.baseUrl}/readyz`, gateway.cfg),
          );
        }
        await measure(
          "health-tail",
          "gateway-tree",
          async () => {
            const latencies: number[] = [];
            for (let index = 0; index < 20; index++) {
              const started = performance.now();
              assertion(
                `health-tail-${index}`,
                await probeQaPerformanceHealth(`${gateway.baseUrl}/healthz`, gateway.cfg),
              );
              latencies.push(performance.now() - started);
              await sleep(50, undefined, { signal });
            }
            return latencies.toSorted((a, b) => a - b);
          },
          (latencies) => ({
            healthP95Ms: latencies[Math.ceil(latencies.length * 0.95) - 1] ?? null,
            healthMaxMs: latencies.at(-1) ?? null,
          }),
        );
      }
      assertion(
        "no-missing-dependencies-or-plugin-failures",
        !/Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND|failed to load plugin|plugin[^\n]*load failed/iu.test(
          gateway.logs(),
        ),
      );
      if (profileDir && gatewayPid) {
        if (candidateTransport) {
          candidateTransport.signal(gatewayPid, "SIGUSR1");
        } else {
          process.kill(gatewayPid, "SIGUSR1");
        }
        const deadline =
          Date.now() +
          resolveTimeoutMs("plugin.qa-lab.performance-profile-collection", 60_000, gateway.cfg);
        const marker = `complete-${String(gatewayPid)}.json`;
        for (;;) {
          const completed = candidateTransport
            ? candidateTransport.exists(path.join(profileDir, marker))
            : (await fs.readdir(profileDir)).includes(marker);
          if (completed) {
            break;
          }
          if (Date.now() >= deadline) {
            throw new Error("Gateway diagnostic CPU/heap collection did not complete");
          }
          await sleep(250, undefined, { signal });
        }
      }
    }
    sample.status = "pass";
  } catch (error) {
    sample.errors.push(
      redactQaGatewayDebugText(error instanceof Error ? error.message : String(error)),
    );
  } finally {
    signal.removeEventListener("abort", onAbort);
    const cleanupErrors: unknown[] = [];
    await close?.().catch((error: unknown) => cleanupErrors.push(error));
    await provider?.stop().catch((error: unknown) => cleanupErrors.push(error));
    await candidateTransport
      ?.stop({ keepTemp: cleanupErrors.length > 0 })
      .catch((error: unknown) => cleanupErrors.push(error));
    sample.cleanup = cleanupErrors.length ? "unconfirmed" : "confirmed";
    if (cleanupErrors.length) {
      sample.status = "fail";
      sample.errors.push(
        ...cleanupErrors.map((error) =>
          redactQaGatewayDebugText(error instanceof Error ? error.message : String(error)),
        ),
      );
    }
    await fs.writeFile(
      path.join(outputDir, "provider-server-timings.json"),
      JSON.stringify(serverTimings, null, 2),
      { mode: 0o600 },
    );
    if (profileDir) {
      try {
        await compressQaPerformanceTraces(profileDir);
      } catch (error) {
        sample.status = "fail";
        sample.errors.push(
          redactQaGatewayDebugText(error instanceof Error ? error.message : String(error)),
        );
      }
    }
    sample.artifacts = (await listArtifacts(outputDir)).map((file) => path.join(relativeDir, file));
    const artifactErrors = [
      ...(await verifyQaPerformanceArtifacts(sample, options.outputDir)),
      ...validateQaPerformanceSampleMeasurements(sample, cell),
    ];
    if (artifactErrors.length) {
      sample.errors.push(...artifactErrors);
      sample.status = "fail";
    }
    await fs.writeFile(path.join(outputDir, "sample.json"), JSON.stringify(sample, null, 2), {
      mode: 0o600,
    });
  }
  return sample;
}

export async function runQaPerformance(options: Options): Promise<QaPerformanceReport> {
  await fs.mkdir(options.outputDir, { recursive: true, mode: 0o700 });
  const controller = new AbortController();
  const abort = () => controller.abort(new Error("QA performance cancelled"));
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  const report: QaPerformanceReport = {
    schemaVersion: QA_PERFORMANCE_SCHEMA,
    methodology: QA_PERFORMANCE_METHOD,
    targetSha: "",
    harnessSha: "",
    targetRoot: options.targetRoot,
    startedAt: new Date().toISOString(),
    finishedAt: "",
    profile: options.profile,
    lane: options.lane,
    repeat: options.repeat,
    model: normalizeQaPerformanceModel(options.lane, options.model),
    host: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      cpuModel: os.cpus()[0]?.model ?? "unknown",
      cpuCount: os.cpus().length,
      totalMemoryBytes: os.totalmem(),
      loadAverage: os.loadavg(),
    },
    coverage: { expected: [], observed: [], missing: [] },
    samples: [],
    correctness: { status: "fail", reasons: [] },
    regression: { status: "not-evaluated", reasons: [] },
    status: "fail",
    gate: options.gate,
    errors: [],
  };
  try {
    report.targetSha = sha(options.targetRoot);
    report.harnessSha = sha(harnessRoot);
    for (const cell of selectQaPerformanceCells(options.profile, options.lane)) {
      for (let repeat = 1; repeat <= options.repeat; repeat++) {
        controller.signal.throwIfAborted();
        report.samples.push(await runQaPerformanceCell(options, cell, repeat, controller.signal));
        await fs.writeFile(
          path.join(options.outputDir, "qa-performance.json"),
          JSON.stringify(report, null, 2),
          { mode: 0o600 },
        );
        if (report.samples.at(-1)?.cleanup !== "confirmed") {
          throw new Error("Stopped performance pack after unconfirmed cleanup");
        }
      }
    }
  } catch (error) {
    report.errors.push(
      redactQaGatewayDebugText(error instanceof Error ? error.message : String(error)),
    );
  } finally {
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
    report.finishedAt = new Date().toISOString();
    evaluateQaPerformanceReport(report);
    await fs.writeFile(
      path.join(options.outputDir, "qa-performance.json"),
      JSON.stringify(report, null, 2),
      { mode: 0o600 },
    );
    await fs.writeFile(
      path.join(options.outputDir, "qa-performance.md"),
      renderQaPerformanceMarkdown(report),
    );
  }
  return report;
}
