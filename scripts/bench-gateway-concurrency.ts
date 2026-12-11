import {
  execFileSync,
  spawn,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
// Measure Gateway probes during mock or explicitly selected live streaming turns.
// Ten-minute workspace stress (TMPDIR must be an existing isolated fixture directory):
// node --import ./scripts/tsx.mjs scripts/bench-gateway-concurrency.ts --entry dist/entry.js
//   --duration-ms 600000 --timeout-ms 1800000 --session-count 10000 --concurrency 36
//   --plugin-count 40 --workspace-fanout --tool-events --subscribers 58 --history-clients 4
//   --history-burst 1 --cadence-ms 500 --stream-chunk-delay-ms 20 --output /absolute/report.json
// This keeps 64 protocol clients, repeats read/grep tool turns in 36 managed Git worktrees,
// and rotates list/search/sidebar reads. It seeds archived inventory, mostly subagents.
// The duration is the admission window; admitted turns drain before measurement ends.
// For paired starts, add --start-barrier /shared/fresh-release --runs 1 --warmup 0.
// Create that release file only after both distinct <output>.ready files appear;
// all three files must be absent before launch. Waiting uses the setup deadline.
// Compare matched base/candidate runs. Untraced loadDiagnostics contains GC/loop tails;
// CPU uses threadCpuUsage, memory uses status, and filesystem counters bracket CPU samples.
// Fixed-duration profiles sample only the main isolate. Run --heap-prof-dir separately
// for allocation including collected objects; its timing is profiling context, not
// acceptance evidence. No real accounts or external model calls.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as abortableDelay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { GATEWAY_SERVICE_STOP_TIMEOUT_MS } from "../gateway-shutdown-budget.mjs";
import type { ModelsListResult } from "../packages/gateway-protocol/src/schema/agents-models-skills.js";
import { asFiniteNumber } from "../packages/normalization-core/src/number-coercion.ts";
import { isRecord } from "../packages/normalization-core/src/record-coerce.ts";
import { sliceUtf16Safe } from "../packages/normalization-core/src/utf16-slice.ts";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";
import type { prepareExactAgentTurnWait } from "../src/gateway/agent-turn/agent-wait.js";
import type { SessionsListResult } from "../src/gateway/session-utils.types.js";
import { createDeferredCore } from "../src/shared/deferred.ts";
import { applyMockOpenAiModelConfig } from "./e2e/lib/fixtures/mock-openai-config.mjs";
import {
  summarizeMockInferenceRequest,
  type MockInferenceFacts,
} from "./e2e/lib/mock-inference-facts.ts";
import { createActivitySummaryDiagnostics } from "./lib/gateway-bench-activity-summary.ts";
import {
  startGatewayBrowserProbe,
  type BrowserSessionClick,
  type BrowserSessionTarget,
} from "./lib/gateway-bench-browser.ts";
import { delay, stopChild, stopGatewayGracefully } from "./lib/gateway-bench-child.ts";
import { runControlUiLoad, type ControlUiLoadOptions } from "./lib/gateway-bench-control-ui.ts";
import {
  configureLiveGatewayBenchmark,
  createLiveGatewayEvidence,
  LIVE_GATEWAY_MODEL_ID,
  redactLiveBenchmarkText,
  type LiveGatewayEvidence,
} from "./lib/gateway-bench-live.ts";
import {
  createGatewayLoadResources,
  gatewayAffinityMatches,
} from "./lib/gateway-bench-load-resources.ts";
import {
  type GatewayMemorySample,
  type GatewayRpc,
  getFreePort,
  readGatewayMemory,
  readProcessRssMb,
} from "./lib/gateway-bench-probes.ts";
import {
  controlGatewayProfile,
  measureGatewayCpuUsage,
  readGatewayCpuProfile,
  readGatewayCpuUsage,
  readGatewayHeapProfile,
  startGatewayDiagnostics,
  type GatewayHeapProfile,
  type GatewayCpuProfile,
  type GatewayCpuUsage,
} from "./lib/gateway-bench-profile.ts";
import {
  BASE_GATEWAY_BENCH_CONFIG,
  buildGatewayBenchChildArgs,
  buildGatewayBenchCommand,
  CliArgumentError,
  createGatewayBenchEnv,
  hasHelpFlag,
  parseNonNegativeInt,
  parsePositiveInt,
  resolveEntry,
  resolveOutputPath,
  parseCliArgs,
  parseGatewayBenchRuntimeOptions,
  type GatewayBenchRuntimeOptions,
  waitForInitialProbe,
  writeGatewayBenchConfig,
  writePluginFixtures,
} from "./lib/gateway-bench-runtime.ts";
import { createGatewayWsClient } from "./lib/gateway-ws-client.ts";
import { inspectManagedProcessGroup } from "./lib/managed-child-process.mts";

type MetricSummary = {
  count: number;
  max: number;
  p50: number;
  p95: number;
  p99: number;
};

type TimedProbe = {
  atMs: number;
  error: string | null;
  latencyMs: number;
  ok: boolean;
};

type DiagnosticsTimelineSpan = {
  durationMs?: number;
  name?: string;
};

type ReadyProbe = TimedProbe & {
  cpuCoreRatio: number | null;
  degraded: boolean | null;
  degradedSinceMs: number | null;
  delayP99Ms: number | null;
  delayMaxMs: number | null;
  status: number;
  utilization: number | null;
};

type ControlUiProbe = TimedProbe & {
  status: number;
};

type GatewaySample = {
  controlUi: ControlUiProbe;
  readyz: ReadyProbe;
  sessionsList: TimedProbe;
};

type FreshConnectionProbe = {
  error: string | null;
  latencyMs: number;
  ok: boolean;
};

type GatewayChildExit = {
  atMonotonicMicros: number;
  exitCode: number | null;
  signal: string | null;
};

type MainProfileArtifacts = {
  scope: "main-isolate";
  workersManifestPath?: string;
};

type BenchmarkRun = {
  activitySummaryDiagnostics?: ReturnType<
    ReturnType<typeof createActivitySummaryDiagnostics>["finish"]
  >;
  agentCoverage?: {
    configuredAgentIds: string[];
    activeTurnAgentIds: string[];
    beforeLoad: Array<{
      agentId: string;
      models: ModelsListResult;
      sessions: SessionsListResult[];
    }>;
    completedTurns: Array<{ agentId: string; count: number }>;
  };
  browser?: {
    newPageReadyMs: number;
    initialSessionReadyMs: number | null;
    historyMessagesPerTarget: number;
    inventory: {
      seededLoadSessions: number;
      seededClickSessions: number;
      unarchivedSessions: number;
      retainedSessions: number;
    };
    clicks: BrowserSessionClick[];
  };
  heapProfile?: GatewayHeapProfile & MainProfileArtifacts;
  loadCpuProfile?: GatewayCpuProfile & MainProfileArtifacts;
  diagnosticsTimelinePath?: string;
  loadDiagnostics?: Awaited<ReturnType<Awaited<ReturnType<typeof startGatewayDiagnostics>>>>;
  controlPlane: Array<TimedProbe & { method: string }>;
  controlUi: ControlUiProbe[];
  cpuUsage: GatewayCpuUsage;
  durationMs: number;
  freshConnection: FreshConnectionProbe;
  gatewayExit?: Awaited<ReturnType<typeof stopChild>>;
  gatewayProcess?: {
    pid: number | undefined;
    exitCode: number | null | undefined;
    signalCode: string | null | undefined;
    exitEvent: GatewayChildExit | undefined;
    closeEvent: GatewayChildExit | undefined;
  };
  processPlacement?: {
    driver: { pid: number; affinity?: string };
    mockProvider: { pid: number; affinity?: string };
  };
  loadWindow?: { startMonotonicMicros: number; endMonotonicMicros: number };
  history: Array<TimedProbe & { sessionKey?: string }>;
  memory: { after: GatewayMemorySample; before: GatewayMemorySample; peakRssMb: number };
  messageSubscriptions: TimedProbe[];
  messageSubscriptionsDuringLoad: TimedProbe[];
  mockRequests?: ReturnType<typeof summarizeMockRequests>;
  liveProof?: ReturnType<LiveGatewayEvidence["finish"]>;
  turnEvidence: ReturnType<ReturnType<typeof createTurnEvidence>["finish"]>;
  providerRequests?: ReturnType<typeof summarizeProviderRequests>;
  turnAccounting: { launched: number; terminalOk: number; verified: number };
  agentWarmup: {
    durationMs: number;
    launched: number;
    terminalOk: number;
    verified: number;
    beforeOrdinal?: number;
    afterOrdinal?: number;
    turnEvidence: ReturnType<ReturnType<typeof createTurnEvidence>["finish"]>;
  };
  probeWarmup: {
    durationMs: number;
    samples: GatewaySample[];
  };
  pluginMetadataScans: ReturnType<typeof summarizePluginMetadataScans>;
  readyz: ReadyProbe[];
  sessionSeedDurationMs: number;
  sessionsList: TimedProbe[];
  sessionUpdates: TimedProbe[];
  setupDurationMs: number;
  turnCount: number;
  turnsDurationMs: number;
};

type BenchmarkFailurePhase = "workload" | "diagnostics" | "cleanup";

type BenchmarkPartialRun = Partial<
  Omit<
    BenchmarkRun,
    | "memory"
    | "freshConnection"
    | "cpuUsage"
    | "probeWarmup"
    | "loadWindow"
    | "agentWarmup"
    | "liveProof"
  >
> & {
  controlUiResources?: unknown;
  memory: {
    before: GatewayMemorySample | null;
    after: GatewayMemorySample | null;
    peakRssMb: number | null;
  };
  freshConnection: FreshConnectionProbe | null;
  cpuUsage: GatewayCpuUsage | null;
  probeWarmup: { durationMs: number | null; samples: GatewaySample[] };
  liveProof?: BenchmarkRun["liveProof"] | ReturnType<LiveGatewayEvidence["snapshot"]>;
  loadWindow?: { startMonotonicMicros: number; endMonotonicMicros: number | null };
  agentWarmup?: Omit<BenchmarkRun["agentWarmup"], "turnEvidence"> & {
    turnEvidence: BenchmarkRun["turnEvidence"] | null;
  };
};

type BenchmarkAttempt =
  | { status: "success"; run: BenchmarkRun }
  | {
      status: "failure";
      errors: Array<{ phase: BenchmarkFailurePhase; error: string }>;
      partialRun: BenchmarkPartialRun;
      cleanup: { rootRemoved: boolean | null };
      mockProviderExit?: Awaited<ReturnType<typeof stopChild>>;
      mockProviderProcess?: BenchmarkRun["gatewayProcess"];
    };

type FailedBenchmarkAttempt = Extract<BenchmarkAttempt, { status: "failure" }> & {
  phase: "warmup" | "measured";
  index: number;
};

type CliOptions = GatewayBenchRuntimeOptions & {
  controlUiLoad?: ControlUiLoadOptions & {
    cgroupParent: string;
    transpilerCache: string;
    memoryLimitBytes?: number;
  };
  durationMs?: number;
  provider: "mock" | "openai";
  startBarrier?: string;
  agentCount: number;
  agentWarmupTurns: number;
  browserHistoryMessages: number;
  browserSessionClicks: number;
  cadenceMs: number;
  concurrency: number;
  controlPlane: boolean;
  cpuProfDir?: string;
  loadCpuProfDir?: string;
  heapProfDir?: string;
  diagnosticsTimeline: boolean;
  activitySummaryDiagnostics: boolean;
  entry: string;
  historyBurst: number;
  historyClients: number;
  historyMessages: number;
  historyMessageChars: number;
  json: boolean;
  maxControlMs?: number;
  maxHandshakeMs?: number;
  output?: string;
  pluginCount: number;
  probeRounds?: number;
  runs: number;
  sessionCount: number;
  sessionUpdateClients: number;
  sessionUpdates: number;
  streamChunkDelayMs: number;
  subscribers: number;
  timeoutMs: number;
  toolEvents: boolean;
  turnsPerSession: number;
  visibleObserver: boolean;
  warmup: number;
  workspaceFanout: boolean;
  postgres: boolean;
};

const DEFAULT_CADENCE_MS = 100;
const DEFAULT_CONCURRENCY = 8;
const DEFAULT_ENTRY = "dist/entry.js";
const DEFAULT_RUNS = 1;
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_WARMUP = 0;
const POSTGRES_CONNECTION_ENV = "OPENCLAW_BENCH_POSTGRES_CONNECTION";
const MOCK_RESPONSE_CHUNK_DELAY_MS = 1_000;
const STREAM_SUCCESS_MARKER = "OpenClaw gateway concurrency benchmark streaming response.";
const TOOL_SUCCESS_MARKER = "OPENCLAW_E2E_DRAFTPROOF";
const MAX_AGENT_COUNT = 128;
const MAX_CONCURRENCY = 64;
const MAX_TURNS_PER_SESSION = 100;
const MAX_PLUGIN_COUNT = 100;
const MAX_SESSION_COUNT = 10_000;
const MAX_SESSION_UPDATES = 100_000;
const MAX_SESSION_SEED_CONCURRENCY = 16;
const MAX_RUNS = 20;
const MAX_WARMUP = 10;
const MAX_SAMPLES_PER_RUN = 2_048;
const MAX_HTTP_BODY_BYTES = 1_048_576;
const HTTP_TIMEOUT_MS = 20_000;
const PROBE_WARMUP_TIMEOUT_MS = 60_000;
const PROBE_WARMUP_TARGET_MS = 1_000;
const PROBE_WARMUP_RETRY_DELAY_MS = 100;
const GATEWAY_STDERR_TAIL_LINES = 20;
const AGENT_WAIT_RPC_GRACE_MS = 5_000;
const UTILITY_MODEL_ID = "gateway-bench-utility";
const OBSERVER_ASSESSMENT = "Synthetic benchmark observation is valid.";
const MOCK_INGRESS_KEYS = ["responses", "chatCompletions", "embeddings", "other"] as const;
const MOCK_SELECTION_KEYS = ["model", "global", "automaticTool", "automaticText"] as const;
type MockRequestSnapshot = {
  id: string;
  ingress: Record<(typeof MOCK_INGRESS_KEYS)[number], number>;
  selections: Record<(typeof MOCK_SELECTION_KEYS)[number], number>;
  beforeMs: number;
  afterMs: number;
};
const BOOLEAN_FLAGS = new Set([
  "--help",
  "-h",
  "--json",
  "--postgres",
  "--control-plane",
  "--no-diagnostics-timeline",
  "--activity-summary-diagnostics",
  "--tool-events",
  "--visible-observer",
  "--workspace-fanout",
]);
const VALUE_FLAGS = new Set([
  "--control-ui-clients",
  "--active-clients",
  "--drivers",
  "--duration-ms",
  "--start-barrier",
  "--resource-cgroup",
  "--gateway-memory-gib",
  "--transpiler-cache",
  "--provider",
  "--agent-count",
  "--agent-warmup-turns",
  "--gateway-cpus",
  "--gateway-runtime",
  "--browser-history-messages",
  "--browser-session-clicks",
  "--cadence-ms",
  "--concurrency",
  "--cpu-prof-dir",
  "--load-cpu-prof-dir",
  "--heap-prof-dir",
  "--entry",
  "--history-burst",
  "--history-clients",
  "--history-messages",
  "--history-message-chars",
  "--max-control-ms",
  "--max-handshake-ms",
  "--output",
  "--plugin-count",
  "--probe-rounds",
  "--runs",
  "--session-count",
  "--session-update-clients",
  "--session-updates",
  "--stream-chunk-delay-ms",
  "--subscribers",
  "--timeout-ms",
  "--turns-per-session",
  "--warmup",
]);

function parseOptions(argv: string[] = process.argv.slice(2)): CliOptions {
  const flags = parseCliArgs(argv, { booleanFlags: BOOLEAN_FLAGS, valueFlags: VALUE_FLAGS });
  const provider = flags.get("--provider")?.[0] ?? "mock";
  if (provider !== "mock" && provider !== "openai") {
    throw new CliArgumentError("--provider must be mock or openai");
  }
  const boundedInt = (flag: string, fallback: number, max: number, allowZero = false) => {
    const parse = allowZero ? parseNonNegativeInt : parsePositiveInt;
    const value = parse(flags.get(flag)?.[0], fallback, flag);
    if (value > max) {
      throw new CliArgumentError(`${flag} must be at most ${max}`);
    }
    return value;
  };
  const options: CliOptions = {
    ...parseGatewayBenchRuntimeOptions(flags),
    provider,
    postgres: flags.has("--postgres"),
    agentCount: boundedInt("--agent-count", 1, MAX_AGENT_COUNT),
    browserHistoryMessages: boundedInt("--browser-history-messages", 80, 500),
    browserSessionClicks: boundedInt("--browser-session-clicks", 0, 20, true),
    cadenceMs: boundedInt("--cadence-ms", DEFAULT_CADENCE_MS, 5_000),
    concurrency: boundedInt("--concurrency", DEFAULT_CONCURRENCY, MAX_CONCURRENCY),
    controlPlane: flags.has("--control-plane"),
    cpuProfDir: resolveOutputPath(flags.get("--cpu-prof-dir")?.[0]),
    loadCpuProfDir: resolveOutputPath(flags.get("--load-cpu-prof-dir")?.[0]),
    heapProfDir: resolveOutputPath(flags.get("--heap-prof-dir")?.[0]),
    diagnosticsTimeline: !flags.has("--no-diagnostics-timeline"),
    activitySummaryDiagnostics: flags.has("--activity-summary-diagnostics"),
    entry: resolveEntry(flags.get("--entry")?.[0], DEFAULT_ENTRY),
    historyBurst: boundedInt("--history-burst", 5, 32),
    historyClients: boundedInt("--history-clients", 0, MAX_CONCURRENCY, true),
    historyMessages: boundedInt("--history-messages", 0, 500, true),
    historyMessageChars: boundedInt("--history-message-chars", 1_024, 65_536),
    json: flags.has("--json"),
    maxControlMs: flags.get("--max-control-ms")?.[0]
      ? boundedInt("--max-control-ms", 2_000, 30_000)
      : undefined,
    maxHandshakeMs: flags.get("--max-handshake-ms")?.[0]
      ? boundedInt("--max-handshake-ms", 2_000, 30_000)
      : undefined,
    output: resolveOutputPath(flags.get("--output")?.[0]),
    startBarrier: resolveOutputPath(flags.get("--start-barrier")?.[0]),
    pluginCount: boundedInt("--plugin-count", 0, MAX_PLUGIN_COUNT, true),
    probeRounds:
      flags.get("--probe-rounds")?.[0] === undefined
        ? undefined
        : boundedInt("--probe-rounds", 1, MAX_SAMPLES_PER_RUN),
    runs: boundedInt("--runs", DEFAULT_RUNS, MAX_RUNS),
    sessionCount: boundedInt("--session-count", 0, MAX_SESSION_COUNT, true),
    sessionUpdateClients: boundedInt("--session-update-clients", 4, MAX_CONCURRENCY),
    sessionUpdates: boundedInt("--session-updates", 0, MAX_SESSION_UPDATES, true),
    streamChunkDelayMs: boundedInt("--stream-chunk-delay-ms", MOCK_RESPONSE_CHUNK_DELAY_MS, 30_000),
    subscribers: boundedInt("--subscribers", 0, MAX_CONCURRENCY, true),
    timeoutMs: boundedInt("--timeout-ms", DEFAULT_TIMEOUT_MS, 60 * 60_000),
    agentWarmupTurns: boundedInt("--agent-warmup-turns", 0, MAX_WARMUP, true),
    toolEvents: flags.has("--tool-events"),
    turnsPerSession: boundedInt("--turns-per-session", 1, MAX_TURNS_PER_SESSION),
    visibleObserver: flags.has("--visible-observer"),
    warmup: boundedInt("--warmup", DEFAULT_WARMUP, MAX_WARMUP, true),
    workspaceFanout: flags.has("--workspace-fanout"),
  };
  if (flags.has("--control-ui-clients")) {
    const totalClients = boundedInt("--control-ui-clients", 50, 200);
    const activeClients = boundedInt("--active-clients", Math.min(25, totalClients), totalClients);
    const cgroupParent = flags.get("--resource-cgroup")?.[0];
    const transpilerCache = flags.get("--transpiler-cache")?.[0];
    if (!cgroupParent || !transpilerCache || process.platform !== "linux") {
      throw new CliArgumentError(
        "Control UI load requires Linux, --resource-cgroup and --transpiler-cache",
      );
    }
    const allowed = new Set([
      "--control-ui-clients",
      "--active-clients",
      "--drivers",
      "--duration-ms",
      "--resource-cgroup",
      "--gateway-memory-gib",
      "--transpiler-cache",
      "--gateway-runtime",
      "--gateway-cpus",
      "--entry",
      "--timeout-ms",
      "--stream-chunk-delay-ms",
      "--output",
      "--json",
      "--runs",
      "--warmup",
      "--no-diagnostics-timeline",
    ]);
    for (const flag of flags.keys()) {
      if (!allowed.has(flag)) {
        throw new CliArgumentError(`${flag} is not part of the Control UI workload`);
      }
    }
    if (options.runs !== 1 || options.warmup !== 0) {
      throw new CliArgumentError(
        "Control UI load requires --runs 1 --warmup 0; interleave independent invocations",
      );
    }
    const memoryGiB = flags.get("--gateway-memory-gib")?.[0];
    if (memoryGiB !== undefined && memoryGiB !== "2" && memoryGiB !== "4") {
      throw new CliArgumentError("--gateway-memory-gib must be 2 or 4");
    }
    options.concurrency = activeClients;
    options.controlUiLoad = {
      totalClients,
      activeClients,
      drivers: boundedInt("--drivers", Math.min(4, totalClients), totalClients),
      durationMs: boundedInt("--duration-ms", 60_000, 600_000),
      timeoutMs: options.timeoutMs,
      cgroupParent: path.resolve(cgroupParent),
      memoryLimitBytes: memoryGiB === undefined ? undefined : Number(memoryGiB) * 1024 ** 3,
      transpilerCache: path.resolve(transpilerCache),
    };
  } else if (
    [
      "--active-clients",
      "--drivers",
      "--resource-cgroup",
      "--gateway-memory-gib",
      "--transpiler-cache",
    ].some((flag) => flags.has(flag))
  ) {
    throw new CliArgumentError("Control UI load options require --control-ui-clients");
  }
  if (!options.controlUiLoad && flags.has("--duration-ms")) {
    options.durationMs = boundedInt("--duration-ms", 600_000, 3_600_000);
    if (
      provider !== "mock" ||
      options.timeoutMs <= options.durationMs ||
      options.runs !== 1 ||
      options.warmup !== 0
    ) {
      throw new CliArgumentError(
        "Fixed-duration turns require mock inference, --runs 1 --warmup 0, and a longer --timeout-ms for draining",
      );
    }
  }
  if (options.startBarrier && (!options.durationMs || !options.output)) {
    throw new CliArgumentError(
      "--start-barrier requires normal mock fixed-duration mode, --output, --runs 1 --warmup 0",
    );
  }
  if (options.activitySummaryDiagnostics && provider !== "mock") {
    throw new CliArgumentError("--activity-summary-diagnostics requires the mock provider");
  }
  if (
    provider === "openai" &&
    (options.runs !== 1 ||
      options.warmup !== 0 ||
      options.agentWarmupTurns !== 0 ||
      options.agentCount !== options.concurrency ||
      options.concurrency > 32 ||
      options.turnsPerSession > 3 ||
      options.toolEvents ||
      options.visibleObserver ||
      options.pluginCount !== 0 ||
      options.workspaceFanout ||
      options.browserSessionClicks !== 0 ||
      options.heapProfDir ||
      flags.get("--stream-chunk-delay-ms")?.[0] !== undefined)
  ) {
    throw new CliArgumentError(
      "OpenAI requires one run, no warmups, one active session per agent (at most 32), at most three turns, and no mock tools, observer, plugins, browser, heap sampling, workspace fanout, or stream pacing",
    );
  }
  if (options.loadCpuProfDir && options.heapProfDir) {
    throw new CliArgumentError(
      "--load-cpu-prof-dir and --heap-prof-dir require separate benchmark runs",
    );
  }
  if (options.agentCount > Math.max(options.sessionCount, options.concurrency)) {
    throw new CliArgumentError("--agent-count must not exceed the total session count");
  }
  const historyMessageCount =
    Math.max(options.sessionCount, options.concurrency) * options.historyMessages +
    (options.browserSessionClicks > 0
      ? (options.browserSessionClicks + 1) * options.browserHistoryMessages
      : 0);
  if (
    options.probeRounds !== undefined &&
    options.probeRounds * options.historyClients * options.historyBurst > MAX_SAMPLES_PER_RUN
  ) {
    throw new CliArgumentError("fixed history workload must not exceed 2048 requests per run");
  }
  if (
    historyMessageCount > 100_000 ||
    historyMessageCount * options.historyMessageChars > 256 * 1024 * 1024
  ) {
    throw new CliArgumentError("synthetic history must not exceed 100000 messages or 256 MiB");
  }
  return options;
}

function printUsage(): void {
  console.log(`OpenClaw Gateway concurrency benchmark

Usage:
  pnpm test:gateway:concurrency -- [options]
  node scripts/bench-gateway-concurrency.ts [options]

Options:
  --control-ui-clients <n> Fixed-duration Control UI protocol workload (Linux, 1–200 connections)
  --active-clients <n> Closed-loop senders; remaining clients select their own idle sessions (default: 25)
  --drivers <n> Coordinated Node driver processes (default: 4)
  --duration-ms <ms> Fixed admission window; normal mode repeats turns, then drains (mock only)
  --start-barrier <path> Wait for a fresh shared release file after writing <output>.ready (normal fixed-duration mode only)
  --resource-cgroup <path> Writable delegated cgroup-v2 parent; benchmark owns a unique child
  --gateway-memory-gib <2|4> Cap just the Gateway and its descendants; requires delegated memory accounting
  --transpiler-cache <path> Explicit Gateway Bun transpiler-cache directory (prime separately)
  --provider <name> mock (default) or openai (live ${LIVE_GATEWAY_MODEL_ID}; requires OPENAI_API_KEY)
  --postgres        Use PostgreSQL from ${POSTGRES_CONNECTION_ENV} (default: SQLite; disposable fixture only)
  --agent-count <n> Configured agents sharing the fixed session inventory (default: 1, max: ${MAX_AGENT_COUNT})
  --browser-history-messages <n> Messages per browser click target, independent of inventory history (default: 80, max: 500)
  --browser-session-clicks <n> Click n existing sessions and revisit one during load (default: 0, max: 20; requires built UI and Chromium)
  --concurrency <n>  Concurrent synthetic sessions (default: ${DEFAULT_CONCURRENCY})
  --gateway-cpus <list> Linux Gateway-only CPU affinity (comma-separated CPU numbers)
  --gateway-runtime <path> Gateway executable (default: the benchmark runtime)
  --agent-warmup-turns <n> Verified turns per active session in the same Gateway before load (default: 0, max: ${MAX_WARMUP})
  --turns-per-session <n> Serial turns per session (default: 1, max: ${MAX_TURNS_PER_SESSION})
  --control-plane   Also probe cron.list and cron.status during load
  --history-messages <n> Inject up to 500 synthetic messages per seeded session
  --history-message-chars <n> Synthetic message size (default: 1024, max: 65536)
  --cpu-prof-dir <p> Write Gateway V8 CPU profiles to this directory
  --load-cpu-prof-dir <p> Capture load-phase main/Worker CPU over private IPC, including on Windows
  --heap-prof-dir <p> Sample load-phase main/Worker allocations, including GC-collected objects
  --runs <n>         Measured gateway runs (default: ${DEFAULT_RUNS})
  --warmup <n>       Warmup gateway runs (default: ${DEFAULT_WARMUP})
  --cadence-ms <ms>  Probe cadence (default: ${DEFAULT_CADENCE_MS})
  --probe-rounds <n> Run exactly n sampler rounds and n bursts per history client
  --timeout-ms <ms>  Per-run cap, excluding probe warmup (default: ${DEFAULT_TIMEOUT_MS})
  --entry <path>     Gateway CLI entry file (default: ${DEFAULT_ENTRY})
  --session-count <n> Seed up to ${MAX_SESSION_COUNT} distinct sessions before load
  --session-updates <n> Bounded public sessions.patch mutations during load
  --session-update-clients <n> Concurrent session mutation clients (default: 4)
  --history-clients <n> Concurrent dedicated history-prefetch WebSocket clients
  --history-burst <n> Parallel history requests per prefetch client (default: 5)
  --subscribers <n> Dedicated session-message subscription clients
  --stream-chunk-delay-ms <n> Mock-provider delay between stream chunks (default: ${MOCK_RESPONSE_CHUNK_DELAY_MS})
  --activity-summary-diagnostics Retain bounded passive recap states/errors (mock only; changes logging, not performance proof)
  --visible-observer Mark subscribed clients visible to exercise session observation
  --no-diagnostics-timeline Disable diagnostics timeline file writes
  --plugin-count <n> Configure synthetic plugins through plugins.load.paths (default: 0)
  --tool-events      Make every synthetic turn execute a tool before replying
  --workspace-fanout Bind each session to a distinct workspace
  --max-control-ms   Fail when any load-phase health/control probe exceeds this bound
  --max-handshake-ms Fail when a fresh authenticated connection exceeds this bound
  --output <path>    Write JSON, including partial evidence when an attempt fails
  --json             Emit machine-readable JSON
  --help, -h         Show this text
`);
}

function percentile(sorted: readonly number[], percentileValue: number): number {
  const index = Math.max(
    0,
    Math.min(sorted.length - 1, Math.ceil((percentileValue / 100) * sorted.length) - 1),
  );
  return sorted[index] ?? 0;
}

function summarizeNumbers(values: readonly number[]): MetricSummary | null {
  const sorted = values.filter(Number.isFinite).toSorted((a, b) => a - b);
  if (sorted.length === 0) {
    return null;
  }
  return {
    count: sorted.length,
    max: sorted.at(-1) ?? 0,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
  };
}

function summarizePluginMetadataScans(events: readonly DiagnosticsTimelineSpan[]) {
  const durations = events.flatMap((event) =>
    event.name === "plugins.metadata.scan" &&
    typeof event.durationMs === "number" &&
    Number.isFinite(event.durationMs)
      ? [event.durationMs]
      : [],
  );
  return {
    count: durations.length,
    durationMs: summarizeNumbers(durations),
    totalDurationMs: durations.reduce((sum, durationMs) => sum + durationMs, 0),
  };
}

function readDiagnosticsTimelineSpans(
  timelinePath: string,
  window?: { from: number; through: number },
): DiagnosticsTimelineSpan[] {
  const contents = readFileSync(timelinePath, "utf8");
  if (!contents.trim() || !contents.endsWith("\n")) {
    throw new Error("diagnostics timeline is empty or incomplete");
  }
  return contents
    .split(/\r?\n/u)
    .filter(Boolean)
    .flatMap((line) => {
      const event: unknown = JSON.parse(line);
      if (
        !isRecord(event) ||
        event.schemaVersion !== "openclaw.diagnostics.v1" ||
        typeof event.timestamp !== "string" ||
        !Number.isFinite(Date.parse(event.timestamp))
      ) {
        throw new Error("invalid diagnostics timeline record");
      }
      const timestamp = Date.parse(event.timestamp);
      if (window && (timestamp < window.from || timestamp > window.through)) {
        return [];
      }
      if (event.type !== "span.end") {
        return [];
      }
      if (
        typeof event.name !== "string" ||
        typeof event.durationMs !== "number" ||
        !Number.isFinite(event.durationMs)
      ) {
        throw new Error("invalid diagnostics timeline span");
      }
      return [{ name: event.name, durationMs: event.durationMs }];
    });
}

function remainingMs(deadlineAt: number): number {
  return Math.max(0, deadlineAt - performance.now());
}

function requireRemainingMs(deadlineAt: number, label: string, now = performance.now()): number {
  const remaining = Math.max(0, deadlineAt - now);
  if (remaining <= 0) {
    throw new Error(`benchmark timed out while ${label}`);
  }
  return remaining;
}

async function requestHttp(params: {
  signal?: AbortSignal;
  accept: string;
  deadlineAt: number;
  path: string;
  port: number;
}): Promise<{ body: string; latencyMs: number; status: number }> {
  params.signal?.throwIfAborted();
  const startedAt = performance.now();
  const requestDeadlineAt = Math.min(params.deadlineAt, startedAt + HTTP_TIMEOUT_MS);
  requireRemainingMs(requestDeadlineAt, `requesting ${params.path}`);
  return await new Promise((resolve, reject) => {
    let settled = false;
    const settle = (run: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      run();
    };
    const fail = (error: Error) =>
      settle(() => {
        req.destroy();
        reject(error);
      });
    const req = request(
      {
        headers: { accept: params.accept },
        host: "127.0.0.1",
        method: "GET",
        path: params.path,
        port: params.port,
        signal: params.signal,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > MAX_HTTP_BODY_BYTES) {
            fail(new Error(`${params.path} response exceeded ${MAX_HTTP_BODY_BYTES} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.once("aborted", () => fail(new Error(`${params.path} response aborted`)));
        res.once("error", fail);
        res.once("end", () =>
          settle(() =>
            resolve({
              body: Buffer.concat(chunks).toString("utf8"),
              latencyMs: performance.now() - startedAt,
              status: res.statusCode ?? 0,
            }),
          ),
        );
      },
    );
    req.once("error", fail);
    // Request/socket timeouts measure inactivity; this timer owns the wall-clock deadline.
    const timer = setTimeout(
      () => fail(new Error(`${params.path} request timed out`)),
      Math.max(1, Math.ceil(remainingMs(requestDeadlineAt))),
    );
    timer.unref?.();
    req.end();
  });
}

function describeProbeError(error: unknown, activitySummaryDiagnostics = false): string {
  if (activitySummaryDiagnostics) {
    return "Probe failed; error details omitted in activity-summary diagnostics mode";
  }
  return sliceUtf16Safe(error instanceof Error ? error.message : String(error), 0, 500);
}

function formatProbeResult(name: string, probe: TimedProbe & { status?: number }): string {
  const status = probe.status === undefined ? "n/a" : probe.status;
  return `${name}: ok=${probe.ok} status=${status} latencyMs=${probe.latencyMs.toFixed(1)} error=${probe.error ? JSON.stringify(probe.error) : "none"}`;
}

function formatProbeFailure(sample: GatewaySample): string {
  return [
    "gateway probes did not become fast and healthy before concurrent load",
    formatProbeResult("readyz", sample.readyz),
    formatProbeResult("sessionsList", sample.sessionsList),
    formatProbeResult("controlUi", sample.controlUi),
  ].join("\n  ");
}

function tailLines(output: string, lineCount: number): string {
  return output.trimEnd().split(/\r?\n/u).slice(-lineCount).join("\n");
}

function captureChildOutput(
  child: ChildProcess,
  onOutput?: (stream: "stdout" | "stderr", chunk: Buffer) => void,
): {
  readOutput: () => string;
  readStderrTail: () => string;
  readFailureOutput: () => string;
  suppressFailureOutput: boolean;
} {
  if (!child.stdout || !child.stderr) {
    throw new Error("Gateway benchmark children require piped stdout and stderr");
  }
  let output = "";
  let stderr = "";
  const appendOutput = (chunk: Buffer) => {
    output = sliceUtf16Safe(`${output}${chunk.toString("utf8")}`, -64 * 1_024);
  };
  child.stdout.on("data", (chunk: Buffer) => {
    appendOutput(chunk);
    onOutput?.("stdout", chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    appendOutput(chunk);
    stderr = sliceUtf16Safe(`${stderr}${chunk.toString("utf8")}`, -64 * 1_024);
    onOutput?.("stderr", chunk);
  });
  return {
    readOutput: () => output,
    suppressFailureOutput: Boolean(onOutput),
    // Debug JSON carries arbitrary error metadata; only the bounded projector may retain it.
    readStderrTail: () => (onOutput ? "" : tailLines(stderr, GATEWAY_STDERR_TAIL_LINES)),
    readFailureOutput: () =>
      onOutput ? "Gateway diagnostic output omitted; inspect activitySummaryDiagnostics" : output,
  };
}

function formatRunFailure(
  error: unknown,
  gatewayOutput: {
    readOutput: () => string;
    readStderrTail: () => string;
    readFailureOutput?: () => string;
    suppressFailureOutput?: boolean;
  },
  mockOutput: { readOutput: () => string },
): string {
  if (gatewayOutput.suppressFailureOutput) {
    return "Gateway benchmark failed; raw output omitted in activity-summary diagnostics mode";
  }
  const output = gatewayOutput.readFailureOutput?.() ?? gatewayOutput.readOutput();
  return [
    error instanceof Error ? error.message : String(error),
    gatewayOutput.readStderrTail()
      ? `gateway stderr tail:\n${gatewayOutput.readStderrTail()}`
      : "gateway stderr tail: (empty)",
    output ? `gateway output tail:\n${output}` : "",
    mockOutput.readOutput() ? `mock provider output tail:\n${mockOutput.readOutput()}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

async function waitForMockServer(
  port: number,
  deadlineAt: number,
  signal?: AbortSignal,
): Promise<void> {
  let lastError: unknown;
  while (remainingMs(deadlineAt) > 0) {
    signal?.throwIfAborted();
    try {
      const result = await requestHttp({
        accept: "application/json",
        deadlineAt,
        path: "/health",
        port,
        signal,
      });
      if (result.status === 200) {
        return;
      }
    } catch (error) {
      lastError = error;
    }
    await abortableDelay(Math.min(25, remainingMs(deadlineAt)), undefined, { signal });
  }
  const detail =
    lastError instanceof Error
      ? lastError.message
      : typeof lastError === "string"
        ? lastError
        : "timeout";
  throw new Error(`mock provider did not become healthy: ${detail}`);
}

async function waitForGatewayDispatchReady(
  readOutput: () => string,
  deadlineAt: number,
  signal?: AbortSignal,
): Promise<void> {
  while (remainingMs(deadlineAt) > 0) {
    signal?.throwIfAborted();
    if (readOutput().includes("startup trace: sidecars.ready ")) {
      return;
    }
    await abortableDelay(Math.min(25, remainingMs(deadlineAt)), undefined, { signal });
  }
  throw new Error("gateway did not finish dispatch-ready sidecars");
}

function parseMockRequests(value: unknown, beforeMs: number, afterMs: number): MockRequestSnapshot {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id || value.id.length > 64) {
    throw new Error("mock request counter identity is missing");
  }
  const counts = <K extends string>(record: unknown, keys: readonly K[]): Record<K, number> => {
    if (
      !isRecord(record) ||
      Object.keys(record).length !== keys.length ||
      keys.some((key) => !Number.isSafeInteger(record[key]) || (record[key] as number) < 0)
    ) {
      throw new Error("mock request counters are invalid");
    }
    return Object.fromEntries(keys.map((key) => [key, record[key]])) as Record<K, number>;
  };
  return {
    id: value.id,
    ingress: counts(value.ingress, MOCK_INGRESS_KEYS),
    selections: counts(value.selections, MOCK_SELECTION_KEYS),
    beforeMs,
    afterMs,
  };
}

async function readMockRequests(
  port: number,
  deadlineAt: number,
  signal?: AbortSignal,
): Promise<MockRequestSnapshot> {
  const beforeMs = performance.now();
  const response = await requestHttp({
    accept: "application/json",
    port,
    path: "/health",
    deadlineAt,
    signal,
  });
  const afterMs = performance.now();
  if (response.status !== 200) {
    throw new Error(`mock request checkpoint failed: HTTP ${response.status}`);
  }
  return parseMockRequests(JSON.parse(response.body).requests, beforeMs, afterMs);
}

function summarizeMockRequests(checkpoints: readonly MockRequestSnapshot[]) {
  const phases = ["startupAndWarmup", "setup", "agentWarmup", "loadBracket", "postLoad"] as const;
  if (checkpoints.length !== phases.length + 1) {
    throw new Error("mock request checkpoints are incomplete");
  }
  const first = checkpoints[0]!;
  if (
    [...Object.values(first.ingress), ...Object.values(first.selections)].some(
      (count) => count !== 0,
    )
  ) {
    throw new Error("mock request counters were not zero before Gateway startup");
  }
  for (let index = 0; index < checkpoints.length; index += 1) {
    const current = checkpoints[index]!;
    const previous = checkpoints[Math.max(0, index - 1)]!;
    if (
      current.id !== first.id ||
      !Number.isFinite(current.beforeMs) ||
      !Number.isFinite(current.afterMs) ||
      current.afterMs < current.beforeMs ||
      (index > 0 && current.beforeMs < previous.afterMs) ||
      MOCK_INGRESS_KEYS.some((key) => current.ingress[key] < previous.ingress[key]) ||
      MOCK_SELECTION_KEYS.some((key) => current.selections[key] < previous.selections[key])
    ) {
      throw new Error("mock request checkpoints changed identity or regressed");
    }
  }
  const difference = (after: MockRequestSnapshot, before: MockRequestSnapshot) =>
    Object.fromEntries(
      MOCK_INGRESS_KEYS.map((key) => [key, after.ingress[key] - before.ingress[key]]),
    ) as MockRequestSnapshot["ingress"];
  return {
    // Acknowledged HTTP brackets partition ingress, not causal work or exact CPU windows.
    checkpoints,
    ingress: {
      ...Object.fromEntries(
        phases.map((phase, index) => [
          phase,
          difference(checkpoints[index + 1]!, checkpoints[index]!),
        ]),
      ),
      total: difference(checkpoints.at(-1)!, first),
    },
    selections: { ...checkpoints.at(-1)!.selections },
  };
}

function createTurnEvidence(toolEvents: boolean) {
  const turns = new Map<
    string,
    {
      sessionKey: string;
      phase: "warmup" | "load";
      toolCallId?: string;
      toolCompleted: boolean;
      final: boolean;
      observer: boolean;
    }
  >();
  const invalid = new Set<string>();
  const observed = { agentTool: 0, sessionTool: 0, starts: 0, results: 0 };
  return {
    register(runId: string, sessionKey: string, phase: "warmup" | "load" = "load") {
      if (turns.has(runId)) {
        throw new Error("duplicate benchmark run identity");
      }
      turns.set(runId, { sessionKey, phase, toolCompleted: false, final: false, observer: false });
    },
    onEvent(this: void, event: { event: string; payload?: unknown }) {
      const payload = event.payload;
      if (!isRecord(payload) || typeof payload.runId !== "string") {
        return;
      }
      const turn = turns.get(payload.runId);
      if (!turn) {
        return;
      }
      if (event.event === "session.observer") {
        if (payload.sessionKey === turn.sessionKey && payload.assessment === OBSERVER_ASSESSMENT) {
          turn.observer = true;
        }
        return;
      }
      const agentTool = event.event === "agent" && payload.stream === "tool";
      if (!toolEvents || (!agentTool && event.event !== "session.tool")) {
        return;
      }
      observed[agentTool ? "agentTool" : "sessionTool"]++;
      // The WebSocket callback cannot throw into runTurn's promise. Retain bounded
      // failure state through client teardown, including late duplicate results.
      const data = payload.data;
      if (
        payload.sessionKey !== turn.sessionKey ||
        !isRecord(data) ||
        data.name !== "exec" ||
        typeof data.toolCallId !== "string"
      ) {
        invalid.add("invalid-session-or-tool-envelope");
        return;
      }
      if (data.phase === "start") {
        observed.starts++;
        if (turn.toolCallId !== undefined) {
          invalid.add("duplicate-tool-start");
        }
        turn.toolCallId = data.toolCallId;
      } else if (data.phase === "result") {
        const result = isRecord(data.result) ? data.result : {};
        const details = isRecord(result.details) ? result.details : {};
        // capLiveExecResult removes duplicate aggregated output when live text exists.
        const output =
          typeof details.aggregated === "string"
            ? details.aggregated
            : Array.isArray(result.content)
              ? result.content
                  .flatMap((block) =>
                    isRecord(block) && block.type === "text" && typeof block.text === "string"
                      ? [block.text]
                      : [],
                  )
                  .join("\n")
              : undefined;
        observed.results++;
        for (const [failed, reason] of [
          [turn.toolCompleted, "duplicate-tool-result"],
          [turn.toolCallId !== data.toolCallId, "unmatched-tool-result"],
          [data.isError !== false, "tool-error-not-false"],
          [details.status !== "completed", "tool-status-not-completed"],
          [details.exitCode !== 0, "tool-exit-not-zero"],
          [
            output === undefined || !output.includes("openclaw-draft-proof"),
            "tool-output-marker-missing",
          ],
        ] as const) {
          if (failed) {
            invalid.add(reason);
          }
        }
        turn.toolCompleted = true;
      }
    },
    complete(runId: string, terminalReply: unknown) {
      const turn = turns.get(runId);
      if (
        !turn ||
        turn.final ||
        !isRecord(terminalReply) ||
        terminalReply.disposition !== "visible" ||
        terminalReply.text !== "OPENCLAW_E2E_DRAFTPROOF"
      ) {
        throw new Error("benchmark tool turn did not produce its expected visible final reply");
      }
      turn.final = true;
    },
    finish(phase: "warmup" | "load" = "load") {
      const allTurns = [...turns.values()];
      if (
        invalid.size > 0 ||
        (toolEvents &&
          allTurns.some((turn) => !turn.toolCallId || !turn.toolCompleted || !turn.final))
      ) {
        throw new Error(
          `benchmark tool lifecycle evidence is missing, duplicated, or unsuccessful: ${JSON.stringify(
            {
              observed,
              invalid: [...invalid],
              turns: allTurns.length,
              missingStarts: allTurns.filter((turn) => !turn.toolCallId).length,
              missingResults: allTurns.filter((turn) => !turn.toolCompleted).length,
              missingFinals: allTurns.filter((turn) => !turn.final).length,
            },
          )}`,
        );
      }
      // Validate late events from both phases, but keep warmup out of measured totals.
      const phaseTurns = allTurns.filter((turn) => turn.phase === phase);
      return {
        toolTurns: toolEvents ? phaseTurns.length : 0,
        observerModelDigestTurns: phaseTurns.filter((turn) => turn.observer).length,
      };
    },
  };
}

function buildConfig(
  root: string,
  mockPort: number,
  concurrency: number,
  pluginCount: number,
  browserSessionClicks: number,
  agentIds: string[],
  provider: CliOptions["provider"],
  activitySummaryDiagnostics = false,
  workspaceStress = false,
): string {
  const controlUiRoot = path.join(root, "control-ui");
  mkdirSync(controlUiRoot, { recursive: true });
  const checkoutIndex = path.join(process.cwd(), "ui", "index.html");
  if (browserSessionClicks > 0) {
    const builtUi = path.join(process.cwd(), "dist", "control-ui");
    if (!existsSync(path.join(builtUi, "index.html"))) {
      throw new Error(
        "--browser-session-clicks requires built Control UI assets; run pnpm ui:build",
      );
    }
    cpSync(builtUi, controlUiRoot, { recursive: true });
  } else {
    copyFileSync(
      existsSync(checkoutIndex)
        ? checkoutIndex
        : path.join(process.cwd(), "dist", "control-ui", "index.html"),
      path.join(controlUiRoot, "index.html"),
    );
  }

  const config = structuredClone(BASE_GATEWAY_BENCH_CONFIG) as Record<string, unknown>;
  if (activitySummaryDiagnostics) {
    config.logging = { consoleLevel: "debug", consoleStyle: "json" };
  }
  config.gateway = {
    ...(config.gateway as Record<string, unknown>),
    controlUi: { enabled: true, root: controlUiRoot },
  };
  if (provider === "openai") {
    configureLiveGatewayBenchmark(config, root, concurrency);
  } else {
    // The mock emits shell exec calls, not Code Mode JavaScript cells.
    config.tools = { codeMode: false };
    applyMockOpenAiModelConfig(config, {
      mockPort,
      modelRef: "openai/gpt-5.6-luna",
      utilityModelRef: `openai/${UTILITY_MODEL_ID}`,
    });
    if (workspaceStress) {
      // The configurable mock toolCall fixture is a Chat Completions contract.
      const model = (config as OpenClawConfig).models?.providers?.openai?.models.find(
        (entry) => entry.id === "gpt-5.6-luna",
      );
      if (!model) {
        throw new Error("Workspace stress model was not configured");
      }
      model.api = "openai-completions";
    }
  }
  const plugins = config.plugins as { entries: Record<string, unknown> };
  plugins.entries["memory-core"] = { config: { dreaming: { enabled: false } } };
  const agents = config.agents as Record<string, unknown>;
  agents.defaults = {
    ...(agents.defaults as Record<string, unknown>),
    maxConcurrent: concurrency,
  };
  const pluginFixtures =
    pluginCount > 0 ? writePluginFixtures(root, { count: pluginCount }) : undefined;
  const agentList =
    agentIds.length > 1 || provider === "openai"
      ? agentIds.map((id) => {
          const workspace = path.join(root, `workspace-${id}`);
          mkdirSync(workspace, { recursive: true });
          return { id, workspace };
        })
      : undefined;
  return writeGatewayBenchConfig(root, config, { agentList, pluginFixtures });
}

function configurePostgresBenchConfig(configPath: string): void {
  const config: OpenClawConfig = JSON.parse(readFileSync(configPath, "utf8"));
  config.database = {
    engine: "postgres",
    postgres: {
      connection: { source: "env", provider: "default", id: POSTGRES_CONNECTION_ENV },
      schemaPrefix: `gwbench_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
    },
  } satisfies NonNullable<OpenClawConfig["database"]>;
  writeFileSync(configPath, JSON.stringify(config));
}

async function readGatewayProtocolVersion(entry: string): Promise<number> {
  const protocolPath = path.join(
    path.dirname(path.resolve(entry)),
    "gateway",
    "protocol",
    "index.js",
  );
  const protocol: unknown = await import(pathToFileURL(protocolPath).href);
  if (
    typeof protocol !== "object" ||
    protocol === null ||
    !("PROTOCOL_VERSION" in protocol) ||
    typeof protocol.PROTOCOL_VERSION !== "number"
  ) {
    throw new Error(`Gateway protocol module is missing PROTOCOL_VERSION: ${protocolPath}`);
  }
  return protocol.PROTOCOL_VERSION;
}

async function connectGateway(
  port: number,
  deadlineAt: number,
  protocolVersion: number,
  subscribeSessions = true,
  onEvent?: Parameters<typeof createGatewayWsClient>[0]["onEvent"],
  toolEvents = false,
) {
  let requestDeadlineAt = deadlineAt;
  const client = createGatewayWsClient({
    handshakeTimeoutMs: Math.min(8_000, requireRemainingMs(deadlineAt, "connecting WebSocket")),
    openTimeoutMs: Math.min(8_000, requireRemainingMs(deadlineAt, "opening WebSocket")),
    url: `ws://127.0.0.1:${port}`,
    onEvent,
  });
  const requestRpc = async <T>(
    method: string,
    params: unknown,
    requestedTimeoutMs?: number,
  ): Promise<T> => {
    // A later phase may advance the client's deadline while this request is pending.
    // Keep its original budget with the failure; transport errors are not timer verdicts.
    const issuedAtMs = performance.now();
    const deadlineAtMs = requestDeadlineAt;
    const remainingAtIssueMs = requireRemainingMs(
      deadlineAtMs,
      `waiting for ${method}`,
      issuedAtMs,
    );
    const requestedCapMs = requestedTimeoutMs ?? 65_000;
    const selectedTimeoutMs = Math.max(1, Math.min(requestedCapMs, remainingAtIssueMs));
    let response: Awaited<ReturnType<typeof client.request>>;
    try {
      response = await client.request(method, params, selectedTimeoutMs);
    } catch (cause) {
      const rejectedAtMs = performance.now();
      const timing = {
        method,
        issuedAtMs,
        deadlineAtMs,
        remainingAtIssueMs,
        requestedCapMs,
        selectedTimeoutMs,
        scheduledExpiryAtMs: issuedAtMs + selectedTimeoutMs,
        rejectedAtMs,
        remainingAtRejectionMs: Math.max(0, deadlineAtMs - rejectedAtMs),
      };
      throw new Error(
        `${cause instanceof Error ? cause.message : String(cause)}\nRPC failure timing: ${JSON.stringify(timing)}`,
        { cause },
      );
    }
    if (!response.ok) {
      const message =
        response.error && typeof response.error === "object" && "message" in response.error
          ? String(response.error.message)
          : JSON.stringify(response.error);
      throw new Error(`${method} failed: ${message}`);
    }
    return response.payload as T;
  };

  try {
    await client.waitOpen();
    await requestRpc("connect", {
      minProtocol: protocolVersion,
      maxProtocol: protocolVersion,
      client: {
        id: "gateway-client",
        displayName: "gateway-concurrency-benchmark",
        version: "1.0.0",
        platform: process.platform,
        mode: "backend",
      },
      role: "operator",
      scopes: ["operator.read", "operator.write", "operator.admin"],
      caps: toolEvents ? ["tool-events"] : [],
    });
    if (subscribeSessions) {
      await requestRpc("sessions.subscribe", {});
    }
    return {
      close: client.close,
      waitClosed: () =>
        new Promise<void>((resolve, reject) => {
          if (client.ws.readyState === client.ws.CLOSED) {
            resolve();
            return;
          }
          const onClose = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            client.ws.off("close", onClose);
            reject(new Error("benchmark event client did not close"));
          }, HTTP_TIMEOUT_MS);
          timer.unref();
          client.ws.once("close", onClose);
        }),
      request: requestRpc,
      setDeadlineAt: (value: number) => {
        requestDeadlineAt = value;
      },
    };
  } catch (error) {
    client.close();
    throw error;
  }
}

function readGatewayProcessRssMb(pid: number | undefined): number | null {
  if (!pid) {
    return null;
  }
  if (process.platform !== "linux") {
    return readProcessRssMb(pid);
  }
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const match = /^VmRSS:\s+(\d+)\s+kB$/mu.exec(status);
    const rssKb = match ? Number(match[1]) : Number.NaN;
    return Number.isFinite(rssKb) && rssKb > 0 ? rssKb / 1024 : null;
  } catch {
    return null;
  }
}

async function timeRpcProbe(
  rpc: GatewayRpc,
  method: string,
  params: unknown,
  runStartedAt: number,
  activitySummaryDiagnostics = false,
): Promise<TimedProbe> {
  const startedAt = performance.now();
  try {
    await rpc(method, params);
    return {
      atMs: startedAt - runStartedAt,
      error: null,
      latencyMs: performance.now() - startedAt,
      ok: true,
    };
  } catch (error) {
    return {
      atMs: startedAt - runStartedAt,
      error: describeProbeError(error, activitySummaryDiagnostics),
      latencyMs: performance.now() - startedAt,
      ok: false,
    };
  }
}

function readProviderRequestLog(file: string): string[] {
  // A live append may have an incomplete final record. Its producer ordinal belongs to the next snapshot.
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").slice(0, -1) : [];
}

function summarizeProviderRequests(
  lines: string[],
  beforeLoad: number,
  afterLoad: number,
  warmup?: { beforeOrdinal: number; afterOrdinal: number },
) {
  if (beforeLoad < 0 || beforeLoad > afterLoad || afterLoad > lines.length) {
    throw new Error("mock provider request snapshots are out of order");
  }
  if (
    warmup &&
    (warmup.beforeOrdinal < 0 ||
      warmup.beforeOrdinal > warmup.afterOrdinal ||
      warmup.afterOrdinal > beforeLoad)
  ) {
    throw new Error("mock provider warmup snapshots are out of order");
  }
  const createPhase = () => ({
    total: 0,
    inference: 0,
    byEndpoint: {} as Record<string, number>,
    requestBytes: 0,
    unknownRequestBytes: 0,
    bytesByEndpoint: {} as Record<string, number>,
    bytesByPurpose: { "activity-recap": 0, "session-observer": 0, "benchmark-turn": 0, other: 0 },
    byPurpose: { "activity-recap": 0, "session-observer": 0, "benchmark-turn": 0, other: 0 },
  });
  const phases = {
    warmup: createPhase(),
    setup: createPhase(),
    load: createPhase(),
    afterLoad: createPhase(),
  };
  const turns = new Map<number, { withoutToolOutput: number; withToolOutput: number }>();
  let unboundInference = 0;
  const loadContinuations = { withPreviousResponse: 0, withToolOutput: 0, unboundToolOutput: 0 };
  for (const [index, line] of lines.entries()) {
    const record = JSON.parse(line) as {
      seq: number;
      method: string;
      path: string;
      body: unknown;
      requestBytes?: number;
      inferenceFacts?: MockInferenceFacts;
    };
    if (record.seq !== index + 1) {
      throw new Error("mock provider request log has a missing or repeated ordinal");
    }
    const phase =
      warmup && record.seq > warmup.beforeOrdinal && record.seq <= warmup.afterOrdinal
        ? phases.warmup
        : record.seq <= beforeLoad
          ? phases.setup
          : record.seq <= afterLoad
            ? phases.load
            : phases.afterLoad;
    const endpoint = `${record.method} ${record.path}`;
    const bytes = record.requestBytes;
    const knownBytes = typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes >= 0;
    phase.requestBytes += knownBytes ? bytes : 0;
    phase.unknownRequestBytes += Number(!knownBytes);
    phase.bytesByEndpoint[endpoint] =
      (phase.bytesByEndpoint[endpoint] ?? 0) + (knownBytes ? bytes : 0);
    phase.total += 1;
    phase.byEndpoint[endpoint] = (phase.byEndpoint[endpoint] ?? 0) + 1;
    if (
      record.method !== "POST" ||
      !["/v1/responses", "/v1/chat/completions"].includes(record.path)
    ) {
      continue;
    }
    phase.inference += 1;
    let body: unknown;
    // The mock intentionally replaces oversized or unparseable bodies with bounded evidence.
    // Keep those arrivals in the denominator even when a turn marker cannot be recovered.
    if (typeof record.body === "string") {
      try {
        body = JSON.parse(record.body);
      } catch {
        body = undefined;
      }
    }
    const facts = record.inferenceFacts ?? summarizeMockInferenceRequest(body);
    phase.byPurpose[facts.purpose] += 1;
    phase.bytesByPurpose[facts.purpose] += knownBytes ? bytes : 0;
    if (phase !== phases.load) {
      continue;
    }
    loadContinuations.withPreviousResponse += Number(facts.hasPreviousResponse);
    loadContinuations.withToolOutput += Number(facts.hasToolOutput);
    const turnIndex = facts.benchmarkPhase === "load" ? facts.turnIndex : undefined;
    if (turnIndex === undefined) {
      loadContinuations.unboundToolOutput += Number(facts.hasToolOutput);
      unboundInference += 1;
      continue;
    }
    const turn = turns.get(turnIndex) ?? { withoutToolOutput: 0, withToolOutput: 0 };
    turn[facts.hasToolOutput ? "withToolOutput" : "withoutToolOutput"] += 1;
    turns.set(turnIndex, turn);
  }
  return {
    scope:
      "complete request records observed at snapshots outside the timed load; arrivals, not HTTP completion status",
    beforeLoadOrdinal: beforeLoad,
    afterLoadOrdinal: afterLoad,
    ...phases,
    loadTurns: [...turns]
      .toSorted(([left], [right]) => left - right)
      .map(([turnIndex, counts]) => ({
        turnIndex,
        withoutToolOutput: counts.withoutToolOutput,
        withToolOutput: counts.withToolOutput,
      })),
    loadPurposes: phases.load.byPurpose,
    loadContinuations,
    unboundLoadInference: unboundInference,
    unclassifiedLoadInference: phases.load.byPurpose.other,
  };
}

async function runTurn(
  rpc: GatewayRpc,
  index: number,
  deadlineAt: number,
  toolEvents = false,
  options?: {
    onStarted?: () => void;
    warmup?: boolean;
    sessionKey?: string;
    accounting?: BenchmarkRun["turnAccounting"];
    evidence?: ReturnType<typeof createTurnEvidence>;
    live?: LiveGatewayEvidence;
  },
): Promise<void> {
  const requestedRunId = randomUUID();
  const sessionKey = options?.sessionKey ?? `agent:main:gateway-concurrency-${index + 1}`;
  const evidence = options?.evidence ?? createTurnEvidence(toolEvents);
  evidence.register(requestedRunId, sessionKey, options?.warmup ? "warmup" : "load");
  if (options?.accounting) {
    options.accounting.launched += 1;
  }
  const started = await rpc<{ runId?: string; status?: string }>("agent", {
    sessionKey,
    message:
      options?.live?.register(requestedRunId, sessionKey, index) ??
      (toolEvents
        ? `${TOOL_SUCCESS_MARKER} benchmark ${options?.warmup ? "warmup " : ""}tool stream ${index + 1}.`
        : `Reply with benchmark ${options?.warmup ? "warmup " : ""}stream ${index + 1}.`),
    deliver: false,
    idempotencyKey: requestedRunId,
  });
  options?.live?.accept(requestedRunId, started);
  options?.onStarted?.();
  if (options?.evidence && started.runId !== undefined && started.runId !== requestedRunId) {
    throw new Error("agent returned a different benchmark run identity");
  }
  if (started.status !== "accepted" && started.status !== "ok") {
    throw new Error(`agent ${index + 1} was not accepted: ${JSON.stringify(started)}`);
  }
  const remaining = requireRemainingMs(deadlineAt, `waiting for agent ${index + 1} completion`);
  // Agent waits share the load deadline; a shorter observation cap would abort
  // an active turn while the benchmark still has time to measure completion.
  const waitTimeoutMs = Math.max(0, Math.floor(remaining - AGENT_WAIT_RPC_GRACE_MS));
  const rpcTimeoutMs = Math.max(1, Math.ceil(remaining));
  const runId = started.runId ?? requestedRunId;
  const completed = await rpc<
    Awaited<ReturnType<ReturnType<typeof prepareExactAgentTurnWait>["wait"]>>["result"]
  >(
    "agent.wait",
    {
      runId,
      timeoutMs: waitTimeoutMs,
    },
    rpcTimeoutMs,
  );
  if (completed.status !== "ok") {
    throw new Error(`agent ${index + 1} did not complete: ${JSON.stringify(completed)}`);
  }
  if (options?.accounting) {
    options.accounting.terminalOk += 1;
  }
  if (completed.runId !== runId) {
    throw new Error("agent.wait returned a different or missing benchmark run identity");
  }
  const receipt = completed.terminalReceipt;
  const reply = completed.terminalReply;
  if (options?.live) {
    options.live.complete(runId, completed);
  } else if (
    completed.error ||
    completed.pendingError ||
    completed.yielded ||
    receipt?.runId !== runId ||
    !receipt.sessionId ||
    !receipt.turnId ||
    receipt.rerouted ||
    receipt.terminalDisposition !== "visible" ||
    receipt.effective.provider !== "openai" ||
    receipt.effective.model !== "gpt-5.6-luna" ||
    reply?.disposition !== "visible" ||
    reply.text !== (toolEvents ? TOOL_SUCCESS_MARKER : STREAM_SUCCESS_MARKER) ||
    (toolEvents && !receipt.successfulToolNames.includes("exec"))
  ) {
    throw new Error(`agent ${index + 1} terminal evidence failed: ${JSON.stringify(completed)}`);
  }
  if (toolEvents) {
    evidence.complete(requestedRunId, completed.terminalReply);
  }
  if (options?.accounting) {
    options.accounting.verified += 1;
  }
}

async function runSessionTurns(
  rpc: GatewayRpc,
  index: number,
  deadlineAt: number,
  options: {
    onStarted?: () => void;
    warmup?: boolean;
    sessionKey: string;
    toolEvents: boolean;
    turnsPerSession: number;
    evidence?: ReturnType<typeof createTurnEvidence>;
    accounting?: BenchmarkRun["turnAccounting"];
    live?: LiveGatewayEvidence;
    stopped?: () => boolean;
    admitUntil?: number;
  },
): Promise<number> {
  let turn = 0;
  for (
    ;
    options.admitUntil === undefined
      ? turn < options.turnsPerSession
      : performance.now() < options.admitUntil;
    turn += 1
  ) {
    if (options.stopped?.()) {
      return turn;
    }
    requireRemainingMs(deadlineAt, `starting session ${index + 1} turn ${turn + 1}`);
    await runTurn(
      rpc,
      options.admitUntil === undefined
        ? index * options.turnsPerSession + turn
        : turn * MAX_CONCURRENCY + index,
      deadlineAt,
      options.toolEvents,
      {
        sessionKey: options.sessionKey,
        warmup: options.warmup,
        accounting: options.accounting,
        onStarted: turn === 0 ? options.onStarted : undefined,
        evidence: options.evidence,
        live: options.live,
      },
    );
  }
  return turn;
}

async function sampleGateway(params: {
  deadlineAt: number;
  port: number;
  rpc: GatewayRpc;
  runStartedAt: number;
  activitySummaryDiagnostics?: ReturnType<typeof createActivitySummaryDiagnostics>;
  listParams?: Record<string, unknown>;
}): Promise<GatewaySample> {
  const atMs = performance.now() - params.runStartedAt;
  const safeHttpProbe = async (pathValue: string, accept: string) => {
    const startedAt = performance.now();
    try {
      return {
        ...(await requestHttp({
          accept,
          deadlineAt: params.deadlineAt,
          path: pathValue,
          port: params.port,
        })),
        error: null,
        ok: true,
      };
    } catch (error) {
      return {
        body: "",
        error: describeProbeError(error, Boolean(params.activitySummaryDiagnostics)),
        latencyMs: performance.now() - startedAt,
        ok: false,
        status: 0,
      };
    }
  };
  const probeSessions = async () => {
    const startedAt = performance.now();
    try {
      const payload = await params.rpc(
        "sessions.list",
        params.listParams ?? {},
        Math.min(HTTP_TIMEOUT_MS, requireRemainingMs(params.deadlineAt, "probing sessions.list")),
      );
      const latencyMs = performance.now() - startedAt;
      params.activitySummaryDiagnostics?.onProbe(payload);
      return { error: null, latencyMs, ok: true, payload };
    } catch (error) {
      return {
        error: describeProbeError(error, Boolean(params.activitySummaryDiagnostics)),
        latencyMs: performance.now() - startedAt,
        ok: false,
        payload: null,
      };
    }
  };
  const [readyz, controlUi, sessions] = await Promise.all([
    safeHttpProbe("/readyz", "application/json"),
    safeHttpProbe("/", "text/html"),
    probeSessions(),
  ]);
  const readyBody = (() => {
    if (readyz.status !== 200) {
      return {};
    }
    try {
      return JSON.parse(readyz.body) as { eventLoop?: Record<string, unknown> };
    } catch {
      return {};
    }
  })();
  const eventLoop = readyBody.eventLoop;
  return {
    controlUi: {
      atMs,
      error:
        controlUi.error ??
        (controlUi.status === 200 && !controlUi.body.includes("<html")
          ? "response body did not contain <html"
          : null),
      latencyMs: controlUi.latencyMs,
      ok: controlUi.ok && controlUi.status === 200 && controlUi.body.includes("<html"),
      status: controlUi.status,
    },
    readyz: {
      atMs,
      error: readyz.error,
      latencyMs: readyz.latencyMs,
      ok: readyz.ok && readyz.status === 200,
      status: readyz.status,
      degraded: typeof eventLoop?.degraded === "boolean" ? eventLoop.degraded : null,
      degradedSinceMs: asFiniteNumber(eventLoop?.degradedSinceMs) ?? null,
      delayP99Ms: asFiniteNumber(eventLoop?.delayP99Ms) ?? null,
      delayMaxMs: asFiniteNumber(eventLoop?.delayMaxMs) ?? null,
      utilization: asFiniteNumber(eventLoop?.utilization) ?? null,
      cpuCoreRatio: asFiniteNumber(eventLoop?.cpuCoreRatio) ?? null,
    },
    sessionsList: {
      atMs,
      error: sessions.error,
      latencyMs: sessions.latencyMs,
      ok: sessions.ok,
    },
  };
}

async function warmGatewayProbes(params: {
  deadlineAt: number;
  sample: (deadlineAt: number) => Promise<GatewaySample>;
  retryDelayMs?: number;
  targetMs?: number;
  samples?: GatewaySample[];
}): Promise<{ durationMs: number; samples: GatewaySample[] }> {
  const startedAt = performance.now();
  const samples = params.samples ?? [];
  const targetMs = params.targetMs ?? PROBE_WARMUP_TARGET_MS;
  while (remainingMs(params.deadlineAt) > 0) {
    const sample = await params.sample(params.deadlineAt);
    samples.push(sample);
    const healthy = sample.readyz.ok && sample.sessionsList.ok && sample.controlUi.ok;
    const fast =
      Math.max(
        sample.readyz.latencyMs,
        sample.sessionsList.latencyMs,
        sample.controlUi.latencyMs,
      ) <= targetMs;
    const eventLoopSettled = sample.readyz.degraded !== true;
    if (healthy && fast && eventLoopSettled) {
      return { durationMs: performance.now() - startedAt, samples };
    }
    await delay(
      Math.min(params.retryDelayMs ?? PROBE_WARMUP_RETRY_DELAY_MS, remainingMs(params.deadlineAt)),
    );
  }
  const lastSample = samples.at(-1);
  throw new Error(
    lastSample
      ? formatProbeFailure(lastSample)
      : "gateway probes did not run before the warmup deadline",
  );
}

async function runProbeRounds(params: {
  rounds?: number;
  deadlineAt: number;
  cadenceMs: number;
  cadenceFrom: "start" | "completion";
  runFirst: boolean;
  shouldContinue: () => boolean;
  stopped: () => boolean;
  runRound: (index: number) => Promise<void>;
}): Promise<number> {
  let completed = 0;
  const hasWork = () =>
    !params.stopped() &&
    (params.rounds === undefined
      ? (completed === 0 && params.runFirst) || params.shouldContinue()
      : completed < params.rounds);
  while (hasWork()) {
    requireRemainingMs(params.deadlineAt, "starting gateway probe round");
    const startedAt = performance.now();
    await params.runRound(completed);
    completed += 1;
    if (!hasWork()) {
      break;
    }
    const elapsed = params.cadenceFrom === "start" ? performance.now() - startedAt : 0;
    await delay(
      Math.min(
        Math.max(0, params.cadenceMs - elapsed),
        requireRemainingMs(params.deadlineAt, "pacing gateway probes"),
      ),
    );
  }
  return completed;
}

function observeBenchmarkChild(child: ChildProcess) {
  let exitEvent: GatewayChildExit | undefined;
  let closeEvent: GatewayChildExit | undefined;
  const observation = (exitCode: number | null, signal: string | null) => ({
    atMonotonicMicros: Number(process.hrtime.bigint() / 1_000n),
    exitCode,
    signal,
  });
  child.once("exit", (code, signal) => {
    exitEvent = observation(code, signal);
  });
  child.once("close", (code, signal) => {
    closeEvent = observation(code, signal);
  });
  return () => ({
    pid: child.pid,
    exitCode: child.exitCode,
    signalCode: child.signalCode,
    exitEvent,
    closeEvent,
  });
}

async function runGatewaySample(
  options: Omit<CliOptions, "json" | "maxControlMs" | "maxHandshakeMs" | "runs" | "warmup"> & {
    deadlineAt: number;
    signal?: AbortSignal;
  },
  retryPortCollision = true,
): Promise<
  | BenchmarkAttempt
  | {
      status: "control-ui";
      run: Awaited<ReturnType<typeof runControlUiLoad>>;
      resources: unknown;
      workers: unknown[];
      gatewayExit: unknown;
      shutdown: unknown;
      errors: unknown[];
      forcedCleanup: boolean;
      placement: unknown;
    }
> {
  let runStartedAt = performance.now();
  const partialRun: BenchmarkPartialRun = {
    controlPlane: [],
    controlUi: [],
    history: [],
    readyz: [],
    sessionsList: [],
    sessionUpdates: [],
    messageSubscriptions: [],
    messageSubscriptionsDuringLoad: [],
    memory: { before: null, after: null, peakRssMb: null },
    freshConnection: null,
    cpuUsage: null,
    probeWarmup: { durationMs: null, samples: [] },
  };
  const errors: Array<{ phase: BenchmarkFailurePhase; error: string }> = [];
  const cleanup: { rootRemoved: boolean | null } = { rootRemoved: null };
  let root: string | undefined;
  let loadResources: ReturnType<typeof createGatewayLoadResources> | undefined;
  let controlUiRun: Awaited<ReturnType<typeof runControlUiLoad>> | undefined;
  let resourceReport:
    | ReturnType<ReturnType<typeof createGatewayLoadResources>["finish"]>
    | undefined;
  let forcedCleanup = false;
  let shutdown: Awaited<ReturnType<typeof stopGatewayGracefully>> | undefined;
  let controlUiProviderAffinity: string | undefined;
  let workerReport: unknown[] = [];
  const controlUiToken = options.controlUiLoad ? randomUUID() : undefined;
  let activityDiagnostics: ReturnType<typeof createActivitySummaryDiagnostics> | undefined;
  let live: LiveGatewayEvidence | undefined;
  const agentIds = Array.from({ length: options.agentCount }, (_, index) =>
    index === 0 ? "main" : `bench-agent-${index + 1}`,
  );
  let gateway: ChildProcess | undefined;
  let failedGatewayStartupPort: number | undefined;
  let retryGatewayPort = false;
  let mockProvider: ChildProcessWithoutNullStreams | undefined;
  const spawnedChildren: ChildProcess[] = [];
  let client: Awaited<ReturnType<typeof connectGateway>> | undefined;
  let browserProbe: Awaited<ReturnType<typeof startGatewayBrowserProbe>> | undefined;
  const auxiliaryClients: Array<Awaited<ReturnType<typeof connectGateway>>> = [];
  let probesStopped = false;
  const pendingWork: Promise<unknown>[] = [];
  const concurrently = <T>(work: readonly Promise<T>[]) => {
    pendingWork.push(...work);
    return Promise.all(work);
  };
  const ownClient = (connected: Awaited<ReturnType<typeof connectGateway>>) => {
    if (probesStopped) {
      connected.close();
      throw new Error("benchmark attempt is stopping");
    }
    auxiliaryClients.push(connected);
    return connected;
  };
  let gatewayOutput = {
    readOutput: () => "",
    readStderrTail: () => "",
    readFailureOutput: () => "",
    suppressFailureOutput: options.activitySummaryDiagnostics,
  };
  let mockOutput = { readOutput: () => "", readStderrTail: () => "" };
  let result:
    | Omit<BenchmarkRun, "mockRequests" | "turnEvidence" | "providerRequests" | "agentWarmup">
    | undefined;
  let completedRun: BenchmarkRun | undefined;
  const mockCheckpoints: MockRequestSnapshot[] = [];
  const turnEvidence = createTurnEvidence(options.toolEvents);
  let gatewayExit: Awaited<ReturnType<typeof stopChild>> | undefined;
  let readGatewayProcess: ReturnType<typeof observeBenchmarkChild> | undefined;
  let readMockProviderProcess: ReturnType<typeof observeBenchmarkChild> | undefined;
  let mockProviderExit: Awaited<ReturnType<typeof stopChild>> | undefined;
  const recordFailure = (phase: BenchmarkFailurePhase, error: unknown) => {
    errors.push({ phase, error: formatRunFailure(error, gatewayOutput, mockOutput) });
  };
  const captureFailure = async (phase: BenchmarkFailurePhase, work: () => void | Promise<void>) => {
    try {
      await work();
    } catch (error) {
      recordFailure(phase, error);
    }
  };
  let timelineWindow: { from: number; through: number } | undefined;
  let timelineWindowComplete = false;
  const turnAccounting = { launched: 0, terminalOk: 0, verified: 0 };
  const agentWarmup = {
    durationMs: 0,
    launched: 0,
    terminalOk: 0,
    verified: 0,
    beforeOrdinal: 0,
    afterOrdinal: 0,
  };
  let agentWarmupStarted = false;
  let providerBeforeLoad: number | undefined;
  let providerAfterLoad: number | undefined;
  const postgresConnection = options.postgres ? process.env[POSTGRES_CONNECTION_ENV] : undefined;

  try {
    if (
      options.startBarrier &&
      (existsSync(options.startBarrier) || existsSync(`${options.output}.ready`))
    ) {
      throw new Error("Start barrier release and ready files must be absent before launch");
    }
    if (options.provider === "openai" && !process.env.OPENAI_API_KEY?.trim()) {
      throw new Error("OpenAI benchmark requires OPENAI_API_KEY");
    }
    if (options.postgres && !postgresConnection?.trim()) {
      throw new Error(`--postgres requires ${POSTGRES_CONNECTION_ENV}`);
    }
    const fixtureRoot = mkdtempSync(
      path.join(realpathSync(tmpdir()), "openclaw-gateway-concurrency-"),
    );
    root = fixtureRoot;
    cleanup.rootRemoved = false;
    const [port, mockPort] = await Promise.all([
      getFreePort(),
      options.provider === "mock" ? getFreePort() : Promise.resolve(0),
    ]);
    runStartedAt = performance.now();
    activityDiagnostics =
      options.activitySummaryDiagnostics && options.provider === "mock"
        ? createActivitySummaryDiagnostics(runStartedAt)
        : undefined;
    live =
      options.provider === "openai"
        ? createLiveGatewayEvidence(agentIds, options.turnsPerSession)
        : undefined;
    const timelinePath = path.join(fixtureRoot, "diagnostics-timeline.jsonl");
    const requestLogPath = path.join(
      mkdtempSync(path.join(fixtureRoot, "telemetry-")),
      "mock-provider-requests.jsonl",
    );
    const responseControlPath = path.join(fixtureRoot, "mock-provider-responses.json");
    const heapProfilePath = options.heapProfDir
      ? path.resolve(options.heapProfDir, `gateway-load-${randomUUID()}.heapprofile`)
      : undefined;
    const loadCpuProfilePath = options.loadCpuProfDir
      ? path.resolve(options.loadCpuProfDir, `gateway-load-${randomUUID()}.cpuprofile`)
      : undefined;
    const protocolVersion = await readGatewayProtocolVersion(options.entry);
    workload: try {
      const configPath = buildConfig(
        fixtureRoot,
        mockPort,
        options.concurrency,
        options.pluginCount,
        options.browserSessionClicks,
        agentIds,
        options.provider,
        Boolean(activityDiagnostics),
        Boolean(options.durationMs && options.toolEvents && options.workspaceFanout),
      );
      const workersPath = path.join(fixtureRoot, "workers.jsonl");
      if (options.postgres) {
        configurePostgresBenchConfig(configPath);
      }
      if (options.controlUiLoad) {
        const config = JSON.parse(readFileSync(configPath, "utf8"));
        config.gateway.auth = { mode: "token", token: controlUiToken };
        config.gateway.controlUi.allowedOrigins = [`http://127.0.0.1:${port}`];
        writeFileSync(configPath, JSON.stringify(config));
        loadResources = createGatewayLoadResources(
          options.controlUiLoad.cgroupParent,
          options.controlUiLoad.memoryLimitBytes,
        );
        loadResources.start();
        mkdirSync(options.controlUiLoad.transpilerCache, { recursive: true });
      }
      if (!live) {
        writeFileSync(
          responseControlPath,
          JSON.stringify({
            models: {
              ...(options.durationMs && options.toolEvents && options.workspaceFanout
                ? {
                    "gpt-5.6-luna": {
                      text: TOOL_SUCCESS_MARKER,
                      toolCall: {
                        name: "exec",
                        arguments: {
                          command:
                            'for file in owned-directory-*.txt; do cat "$file" >/dev/null; grep -q synthetic "$file" || exit 1; done; sleep 2; echo openclaw-draft-proof',
                        },
                      },
                    },
                  }
                : {}),
              [UTILITY_MODEL_ID]: {
                text: JSON.stringify({
                  headline: "Synthetic benchmark work is progressing.",
                  assessment: OBSERVER_ASSESSMENT,
                  health: "on-track",
                }),
              },
            },
          }),
        );
        mockProvider = spawn(process.execPath, ["scripts/e2e/mock-openai-server.mjs"], {
          cwd: process.cwd(),
          detached: process.platform !== "win32",
          env: {
            LANG: process.env.LANG ?? "en_US.UTF-8",
            PATH: process.env.PATH,
            MOCK_PORT: String(mockPort),
            MOCK_RESPONSE_CONTROL: responseControlPath,
            MOCK_REQUEST_LOG: requestLogPath,
            MOCK_RESPONSE_CHUNK_DELAY_MS: String(options.streamChunkDelayMs),
            SUCCESS_MARKER: STREAM_SUCCESS_MARKER,
          },
        });
        readMockProviderProcess = observeBenchmarkChild(mockProvider);
        await once(mockProvider, "spawn");
        spawnedChildren.push(mockProvider);
        mockOutput = captureChildOutput(mockProvider);
        await waitForMockServer(mockPort, options.deadlineAt, options.signal);
        if (options.controlUiLoad) {
          controlUiProviderAffinity = readFileSync(
            `/proc/${mockProvider.pid}/status`,
            "utf8",
          ).match(/^Cpus_allowed_list:\s*(.+)$/mu)?.[1];
        }
        mockCheckpoints.push(await readMockRequests(mockPort, options.deadlineAt, options.signal));
      }

      if (options.cpuProfDir) {
        mkdirSync(options.cpuProfDir, { recursive: true });
      }
      const gatewayArgs = buildGatewayBenchChildArgs(options.entry, port);
      gatewayArgs.unshift(
        "--import",
        new URL(
          options.controlUiLoad
            ? "./lib/gateway-bench-load-preload.mjs"
            : "./lib/gateway-bench-profile-preload.ts",
          import.meta.url,
        ).href,
      );
      if (options.durationMs && options.output) {
        mkdirSync(path.dirname(options.output), { recursive: true });
        const countsPreload = new URL(
          "./perf/owned-directory-load-counts-preload.mjs",
          import.meta.url,
        );
        countsPreload.searchParams.set("output", `${options.output}.filesystem.json`);
        gatewayArgs.unshift("--import", countsPreload.href);
      }
      if (options.controlUiLoad) {
        gatewayArgs[gatewayArgs.indexOf("--auth") + 1] = "token";
      }
      const stopPreload = new URL("./lib/gateway-bench-stop-preload.mjs", import.meta.url);
      stopPreload.searchParams.set("parentPid", String(process.pid));
      stopPreload.searchParams.set("entry", path.resolve(options.entry));
      gatewayArgs.unshift("--import", stopPreload.href);
      if (heapProfilePath || loadCpuProfilePath) {
        for (const profilePath of [heapProfilePath, loadCpuProfilePath]) {
          if (profilePath) {
            mkdirSync(path.dirname(profilePath), { recursive: true });
          }
        }
      }
      const profiledArgs = options.cpuProfDir
        ? ["--cpu-prof", `--cpu-prof-dir=${options.cpuProfDir}`, ...gatewayArgs]
        : gatewayArgs;
      const command = buildGatewayBenchCommand(profiledArgs, options);
      gateway = spawn(command.command, command.args, {
        cwd: process.cwd(),
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe", "ipc"],
        env: {
          ...createGatewayBenchEnv(fixtureRoot, configPath, {
            caseEnv: {
              ...(options.controlUiLoad
                ? {
                    OPENCLAW_BENCH_PARENT_PID: String(process.pid),
                    OPENCLAW_BENCH_CGROUP: loadResources!.directory,
                    OPENCLAW_BENCH_WORKERS: workersPath,
                    BUN_RUNTIME_TRANSPILER_CACHE_PATH: options.controlUiLoad.transpilerCache,
                  }
                : {}),
              ...(options.diagnosticsTimeline
                ? {
                    OPENCLAW_DIAGNOSTICS: "timeline",
                    OPENCLAW_DIAGNOSTICS_TIMELINE_PATH: timelinePath,
                  }
                : {}),
              OPENCLAW_SKIP_CHANNELS: "1",
              ...(postgresConnection ? { [POSTGRES_CONNECTION_ENV]: postgresConnection } : {}),
            },
          }),
          OPENAI_API_KEY: live ? process.env.OPENAI_API_KEY : "gateway-concurrency-benchmark",
        },
      });
      readGatewayProcess = observeBenchmarkChild(gateway);
      // A failed launch emits error instead of exit; reject into teardown before polling readiness.
      await once(gateway, "spawn");
      spawnedChildren.push(gateway);
      gatewayOutput = captureChildOutput(gateway, activityDiagnostics?.onOutput);
      const ready = await waitForInitialProbe({
        deadlineAt: options.deadlineAt,
        isDone: () =>
          options.signal?.aborted === true ||
          gateway?.exitCode != null ||
          gateway?.signalCode != null,
        path: "/readyz",
        port,
        startAt: runStartedAt,
      });
      if (ready.status !== 200) {
        if (gateway.exitCode !== null) {
          failedGatewayStartupPort = port;
        }
        throw new Error(`gateway did not become ready\n${gatewayOutput.readFailureOutput()}`);
      }
      await waitForGatewayDispatchReady(
        gatewayOutput.readOutput,
        options.deadlineAt,
        options.signal,
      );
      if (options.controlUiLoad && loadResources && controlUiToken) {
        if (!gateway.pid) {
          throw new Error("Gateway PID missing");
        }
        if (
          options.controlUiLoad.memoryLimitBytes !== undefined &&
          !loadResources.read().pids.includes(gateway.pid)
        ) {
          throw new Error("Ready Gateway is outside its benchmark memory cgroup");
        }
        controlUiRun = await runControlUiLoad({
          ...options.controlUiLoad,
          port,
          protocolVersion,
          token: controlUiToken,
          resources: loadResources,
          gatewayPid: gateway.pid,
          journalDir: fixtureRoot,
          signal: options.signal,
        });
        break workload;
      }
      client = await connectGateway(
        port,
        options.deadlineAt,
        protocolVersion,
        true,
        (event) => {
          activityDiagnostics?.onEvent(event);
          turnEvidence.onEvent(event);
          live?.onEvent(event);
        },
        options.toolEvents,
      );
      const rpc = client.request;
      await live?.verifyConfiguration(rpc);
      if (options.visibleObserver) {
        await rpc("sessions.observer.visibility", { visible: true });
      }
      // The first authenticated RPC lazily imports the server-method graph. It measured 6.9s
      // on an idle M4 Pro (previously 18.4s) and crossed 20s on Linux; hot probes took 15-40ms.
      // Keep that cold work out of the load-phase deadline and latency distributions.
      const probeWarmupDeadlineAt = performance.now() + PROBE_WARMUP_TIMEOUT_MS;
      client.setDeadlineAt(probeWarmupDeadlineAt);
      const probeWarmup = await warmGatewayProbes({
        samples: partialRun.probeWarmup.samples,
        deadlineAt: probeWarmupDeadlineAt,
        sample: (deadlineAt) =>
          sampleGateway({
            deadlineAt,
            port,
            rpc,
            runStartedAt,
            activitySummaryDiagnostics: activityDiagnostics,
          }),
      });
      partialRun.probeWarmup = probeWarmup;
      const setupDeadlineAt = performance.now() + options.timeoutMs;
      const setupStartedAt = performance.now();
      if (!live) {
        mockCheckpoints.push(await readMockRequests(mockPort, setupDeadlineAt));
      }
      client.setDeadlineAt(setupDeadlineAt);
      const sessionCount = Math.max(options.concurrency, options.sessionCount);
      const prepareSessions =
        options.agentCount > 1 ||
        options.browserSessionClicks > 0 ||
        options.workspaceFanout ||
        options.sessionCount > 0 ||
        options.historyClients > 0 ||
        options.historyMessages > 0 ||
        options.sessionUpdates > 0 ||
        options.subscribers > 0;
      const sessionAgents = Array.from(
        { length: sessionCount },
        (_, index) => agentIds[index % agentIds.length]!,
      );
      const sessionKeys = sessionAgents.map(
        (agentId, index) =>
          `agent:${agentId}:${options.durationMs && index < sessionCount - options.concurrency && index % 5 !== 0 ? "subagent:" : ""}gateway-concurrency-${index + 1}`,
      );
      const sessionSeedStartedAt = performance.now();
      const worktreeSource =
        options.durationMs && options.workspaceFanout
          ? path.join(fixtureRoot, "owned-directory-source")
          : undefined;
      if (worktreeSource) {
        mkdirSync(worktreeSource);
        for (let file = 0; file < 16; file++) {
          writeFileSync(
            path.join(worktreeSource, `owned-directory-${file}.txt`),
            "synthetic workspace observation fixture\n".repeat(128),
          );
        }
        const git = (...args: string[]) =>
          execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
            cwd: worktreeSource,
            env: {
              ...createGatewayBenchEnv(fixtureRoot, configPath, {}),
              ...(process.platform === "darwin"
                ? { DEVELOPER_DIR: "/Applications/Xcode.app/Contents/Developer" }
                : {}),
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_CONFIG_GLOBAL: "/dev/null",
            },
            stdio: "pipe",
          });
        git("init", "--quiet", "--initial-branch=main");
        git("add", ".");
        git(
          "-c",
          "user.name=Synthetic Benchmark",
          "-c",
          "user.email=benchmark@example.invalid",
          "commit",
          "--quiet",
          "-m",
          "Synthetic worktree fixture",
        );
      }
      if (prepareSessions) {
        if (options.durationMs) {
          for (const agentId of agentIds) {
            await rpc("sessions.create", {
              key: `agent:${agentId}:owned-directory-parent`,
              agentId,
            });
          }
        }
        let nextSessionIndex = 0;
        let seededSessionCount = 0;
        await concurrently(
          Array.from({ length: Math.min(MAX_SESSION_SEED_CONCURRENCY, sessionCount) }, async () => {
            for (;;) {
              const index = nextSessionIndex++;
              const sessionKey = sessionKeys[index];
              if (!sessionKey || probesStopped) {
                return;
              }
              const workspaceDir =
                options.workspaceFanout &&
                (!options.durationMs || index >= sessionCount - options.concurrency)
                  ? path.join(fixtureRoot, `workspace-${index + 1}`)
                  : undefined;
              if (workspaceDir && !worktreeSource) {
                mkdirSync(workspaceDir, { recursive: true });
              }
              const created = await rpc<{ sessionId: string; worktree?: { path?: string } }>(
                "sessions.create",
                {
                  key: sessionKey,
                  agentId: sessionAgents[index],
                  ...(workspaceDir
                    ? {
                        cwd: worktreeSource ?? workspaceDir,
                        ...(worktreeSource ? { worktree: true } : {}),
                      }
                    : {}),
                  ...(options.durationMs &&
                  index < sessionCount - options.concurrency &&
                  index % 5 !== 0
                    ? {
                        parentSessionKey: `agent:${sessionAgents[index]}:owned-directory-parent`,
                        spawnDepth: 1,
                      }
                    : {}),
                },
              );
              if (
                workspaceDir &&
                worktreeSource &&
                (!created.worktree?.path || !existsSync(path.join(created.worktree.path, ".git")))
              ) {
                throw new Error("Session creation did not bind its managed Git worktree");
              }
              if (options.durationMs && index < sessionCount - options.concurrency) {
                await rpc("sessions.patch", {
                  key: sessionKey,
                  expectedSessionId: created.sessionId,
                  archived: true,
                });
              }
              for (
                let messageIndex = 0;
                messageIndex < options.historyMessages;
                messageIndex += 1
              ) {
                const marker = `Synthetic history ${index + 1}/${messageIndex + 1}. `;
                const message = marker
                  .repeat(Math.ceil(options.historyMessageChars / marker.length))
                  .slice(0, options.historyMessageChars);
                await rpc("chat.inject", { sessionKey, message });
              }
              seededSessionCount += 1;
              if (sessionCount >= 250 && seededSessionCount % 250 === 0) {
                console.error(
                  `[bench-gateway-concurrency] seeded ${seededSessionCount}/${sessionCount} sessions`,
                );
              }
            }
          }),
        );
      }
      const sessionSeedDurationMs = performance.now() - sessionSeedStartedAt;
      partialRun.sessionSeedDurationMs = sessionSeedDurationMs;
      const browserTargets: BrowserSessionTarget[] = [];
      const browserHistoryMessages = options.browserHistoryMessages;
      if (options.browserSessionClicks > 0) {
        for (let index = 0; index <= options.browserSessionClicks; index += 1) {
          const target = {
            key: `agent:main:sidebar-click-${index}`,
            marker: `Sidebar click history ${index}.`,
          };
          await rpc("sessions.create", { key: target.key, agentId: "main" });
          for (let message = 0; message < browserHistoryMessages; message += 1) {
            const prefix = `## Synthetic message ${message + 1}\n\n${target.marker}\n\n`;
            const messageText =
              prefix +
              "Synthetic **benchmark** paragraph. "
                .repeat(Math.ceil(options.historyMessageChars / 35))
                .slice(0, Math.max(0, options.historyMessageChars - prefix.length));
            await rpc("chat.inject", { sessionKey: target.key, message: messageText });
          }
          browserTargets.push(target);
        }
        browserProbe = await startGatewayBrowserProbe({
          port,
          timeoutMs: requireRemainingMs(setupDeadlineAt, "opening browser"),
          initial: browserTargets[0]!,
          visibleSessions: options.concurrency + browserTargets.length,
        });
      }
      let browserInventory: NonNullable<BenchmarkRun["browser"]>["inventory"] | undefined;
      if (browserProbe) {
        const [unarchived, retained] = await Promise.all([
          rpc<{ totalCount: number }>("sessions.list", { limit: 1, archived: false }),
          rpc<{ totalCount: number }>("sessions.list", { limit: 1, archived: "all" }),
        ]);
        browserInventory = {
          seededLoadSessions: sessionCount,
          seededClickSessions: browserTargets.length,
          unarchivedSessions: unarchived.totalCount,
          retainedSessions: retained.totalCount,
        };
      }
      // Normal inventory maintenance can archive older fixture sessions while seeding.
      // Active turns and observers use the newest sessions; history still spans the inventory.
      if (browserProbe && browserInventory) {
        partialRun.browser = {
          newPageReadyMs: browserProbe.newPageReadyMs,
          initialSessionReadyMs: browserProbe.initialSessionReadyMs,
          historyMessagesPerTarget: browserHistoryMessages,
          inventory: browserInventory,
          clicks: [],
        };
      }
      const turnSessionKeys = sessionKeys.slice(-options.concurrency);
      const turnAgentIds = sessionAgents.slice(-options.concurrency);
      const agentCoverage: BenchmarkRun["agentCoverage"] =
        options.agentCount > 1
          ? {
              configuredAgentIds: agentIds,
              activeTurnAgentIds: [...new Set(turnAgentIds)],
              beforeLoad: [],
              completedTurns: [],
            }
          : undefined;
      if (agentCoverage) {
        partialRun.agentCoverage = agentCoverage;
        for (const agentId of agentIds) {
          // Require published runtime facts before measuring the configured roster.
          const models = await rpc<ModelsListResult>("models.list", {
            agentId,
            view: "configured",
            refresh: false,
          });
          if (
            (live ? [LIVE_GATEWAY_MODEL_ID] : ["gpt-5.6-luna", UTILITY_MODEL_ID]).some(
              (id) =>
                !models.models.some((model) => model.provider === "openai" && model.id === id),
            )
          ) {
            throw new Error(`Configured benchmark model is not published for ${agentId}`);
          }
          const storePath = path.join(
            fixtureRoot,
            "state",
            "agents",
            agentId,
            "agent",
            "openclaw-agent.sqlite",
          );
          const sessions: SessionsListResult[] = [];
          let offset = 0;
          for (;;) {
            const page = await rpc<SessionsListResult>("sessions.list", {
              agentId,
              archived: "all",
              limit: 1_000,
              offset,
            });
            if (page.path !== storePath || page.count !== page.sessions.length) {
              throw new Error(`Benchmark session store or page mismatch for ${agentId}`);
            }
            sessions.push(page);
            if (!page.hasMore) {
              break;
            }
            if (
              !Number.isSafeInteger(page.nextOffset) ||
              page.nextOffset == null ||
              page.nextOffset <= offset ||
              page.nextOffset > sessionCount + browserTargets.length
            ) {
              throw new Error(`Benchmark session pagination did not advance for ${agentId}`);
            }
            offset = page.nextOffset;
          }
          const expectedKeys = sessionKeys.filter((_, index) => sessionAgents[index] === agentId);
          const observedRows = sessions.flatMap((page) =>
            page.sessions.filter((row) => row.key.includes(":gateway-concurrency-")),
          );
          const observedKeys = new Set(observedRows.map((row) => row.key));
          if (
            observedRows.length !== expectedKeys.length ||
            observedKeys.size !== expectedKeys.length ||
            observedRows.some((row) => row.agentId !== agentId) ||
            expectedKeys.some((key) => !observedKeys.has(key))
          ) {
            throw new Error(
              `Benchmark session inventory or distinct store mismatch for ${agentId}`,
            );
          }
          agentCoverage.beforeLoad.push({ agentId, models, sessions });
        }
      }
      const messageSubscriptions: TimedProbe[] = [];
      partialRun.messageSubscriptions = messageSubscriptions;
      for (let index = 0; index < options.subscribers; index += 1) {
        const subscriber = await connectGateway(port, setupDeadlineAt, protocolVersion, false);
        ownClient(subscriber);
        if (options.durationMs) {
          const roster = await subscriber.request<{ subscribed?: boolean }>("sessions.subscribe", {
            limit: 100,
            archived: "all",
          });
          if (roster.subscribed !== true) {
            throw new Error("Sidebar roster subscription was not accepted");
          }
        }
        if (options.visibleObserver) {
          await subscriber.request("sessions.observer.visibility", { visible: true });
        }
        const subscription = await timeRpcProbe(
          subscriber.request,
          "sessions.messages.subscribe",
          { key: turnSessionKeys[index % turnSessionKeys.length] },
          runStartedAt,
          options.activitySummaryDiagnostics,
        );
        messageSubscriptions.push(subscription);
        if (!subscription.ok) {
          throw new Error(`session message subscription failed: ${subscription.error}`);
        }
      }
      const historyClients = await concurrently(
        Array.from({ length: options.historyClients }, async () =>
          ownClient(await connectGateway(port, setupDeadlineAt, protocolVersion, false)),
        ),
      );
      const sessionUpdateClients = await concurrently(
        Array.from(
          { length: options.sessionUpdates > 0 ? options.sessionUpdateClients : 0 },
          async () =>
            ownClient(await connectGateway(port, setupDeadlineAt, protocolVersion, false)),
        ),
      );
      const subscriptionProbeClient =
        options.subscribers > 0
          ? ownClient(await connectGateway(port, setupDeadlineAt, protocolVersion, false))
          : undefined;
      if (!live) {
        mockCheckpoints.push(await readMockRequests(mockPort, setupDeadlineAt));
      }
      let preparedDeadlineAt = setupDeadlineAt;
      if (!live) {
        agentWarmup.beforeOrdinal = readProviderRequestLog(requestLogPath).length;
      }
      activityDiagnostics?.setPhase("warmup");
      const agentWarmupStartedAt = performance.now();
      agentWarmupStarted = true;
      if (options.agentWarmupTurns > 0) {
        const warmupDeadlineAt = performance.now() + options.timeoutMs;
        preparedDeadlineAt = warmupDeadlineAt;
        client.setDeadlineAt(warmupDeadlineAt);
        try {
          await concurrently(
            turnSessionKeys.map((sessionKey, index) =>
              runSessionTurns(rpc, index, warmupDeadlineAt, {
                sessionKey,
                warmup: true,
                toolEvents: options.toolEvents,
                turnsPerSession: options.agentWarmupTurns,
                accounting: agentWarmup,
                stopped: () => probesStopped,
                evidence: turnEvidence,
              }),
            ),
          );
        } finally {
          agentWarmup.durationMs = performance.now() - agentWarmupStartedAt;
          agentWarmup.afterOrdinal = readProviderRequestLog(requestLogPath).length;
        }
      } else {
        agentWarmup.afterOrdinal = agentWarmup.beforeOrdinal;
      }
      if (options.startBarrier && options.output) {
        const controller = new AbortController();
        const signal = options.signal
          ? AbortSignal.any([options.signal, controller.signal])
          : controller.signal;
        const cancel = () => controller.abort(new Error("Start barrier interrupted"));
        process.on("SIGINT", cancel);
        process.on("SIGTERM", cancel);
        try {
          signal.throwIfAborted();
          requireRemainingMs(preparedDeadlineAt, "preparing synchronized start");
          mkdirSync(path.dirname(options.output), { recursive: true });
          const readyPath = `${options.output}.ready`;
          writeFileSync(readyPath, `${process.pid}\n`, { flag: "wx" });
          console.error(`[bench-gateway-concurrency] ready: ${readyPath}`);
          while (!existsSync(options.startBarrier)) {
            await abortableDelay(
              Math.min(100, requireRemainingMs(preparedDeadlineAt, "waiting for start barrier")),
              undefined,
              { signal },
            );
          }
          signal.throwIfAborted();
          requireRemainingMs(preparedDeadlineAt, "releasing start barrier");
        } finally {
          process.off("SIGINT", cancel);
          process.off("SIGTERM", cancel);
        }
      }
      // Warm turns exercise this Gateway's runtime; they do not prove background queues drained.
      const memoryBefore = await readGatewayMemory(rpc, runStartedAt);
      partialRun.memory.before = memoryBefore;
      if (!live) {
        mockCheckpoints.push(await readMockRequests(mockPort, preparedDeadlineAt));
      }
      if (loadCpuProfilePath) {
        await controlGatewayProfile(gateway, "cpu", "start", loadCpuProfilePath, {
          includeWorkers: !options.durationMs,
        });
      }
      if (heapProfilePath) {
        await controlGatewayProfile(gateway, "heap", "start", heapProfilePath, {
          includeWorkers: !options.durationMs,
        });
      }
      const setupDurationMs = performance.now() - setupStartedAt;
      partialRun.setupDurationMs = setupDurationMs;
      // Large session fixtures are setup, not benchmarked load. Every measured
      // run therefore gets its complete timeout after all clients are ready.
      activityDiagnostics?.setPhase("load");
      const loadDeadlineAt = performance.now() + options.timeoutMs;
      client.setDeadlineAt(loadDeadlineAt);
      for (const auxiliaryClient of auxiliaryClients) {
        auxiliaryClient.setDeadlineAt(loadDeadlineAt);
      }
      const controlPlane: BenchmarkRun["controlPlane"] = [];
      partialRun.controlPlane = controlPlane;
      const controlUi: ControlUiProbe[] = [];
      partialRun.controlUi = controlUi;
      const history: BenchmarkRun["history"] = [];
      partialRun.history = history;
      const messageSubscriptionsDuringLoad: TimedProbe[] = [];
      partialRun.messageSubscriptionsDuringLoad = messageSubscriptionsDuringLoad;
      const readyz: ReadyProbe[] = [];
      partialRun.readyz = readyz;
      const sessionsList: TimedProbe[] = [];
      partialRun.sessionsList = sessionsList;
      const sessionUpdates: TimedProbe[] = [];
      partialRun.sessionUpdates = sessionUpdates;
      let peakRssMb = memoryBefore.rssMb;
      partialRun.memory.peakRssMb = peakRssMb;
      let lastRssSampleAt = performance.now();
      let turnsDone = false;
      let updatesDone = options.sessionUpdates === 0;
      let browserDone = !browserProbe;
      const workloadDone = () => probesStopped || (turnsDone && updatesDone && browserDone);
      let startedTurnCount = 0;
      const { promise: allTurnsStarted, resolve: resolveAllTurnsStarted } = createDeferredCore();
      if (!live) {
        providerBeforeLoad = readProviderRequestLog(requestLogPath).length;
      }
      const processPlacement =
        process.platform === "linux" && mockProvider?.pid
          ? {
              driver: {
                pid: process.pid,
                affinity: readFileSync("/proc/self/status", "utf8").match(
                  /^Cpus_allowed_list:\s*(.+)$/mu,
                )?.[1],
              },
              mockProvider: {
                pid: mockProvider.pid,
                affinity: readFileSync(`/proc/${mockProvider.pid}/status`, "utf8").match(
                  /^Cpus_allowed_list:\s*(.+)$/mu,
                )?.[1],
              },
            }
          : undefined;
      partialRun.processPlacement = processPlacement;
      const cpuBefore = await readGatewayCpuUsage(gateway);
      const stopLoadDiagnostics = options.durationMs
        ? await startGatewayDiagnostics(gateway, "fixed-duration")
        : undefined;
      const turnsStartedAt = performance.now();
      const admitUntil = options.durationMs ? turnsStartedAt + options.durationMs : undefined;
      // Keep the live artifact intact: buffered setup writes can arrive after this boundary.
      // Inclusive millisecond timestamps conservatively include events on the boundary.
      const timelineFrom = Date.now();
      const loadStartMonotonicMicros = Number(process.hrtime.bigint() / 1_000n);
      timelineWindow = { from: timelineFrom, through: timelineFrom };
      partialRun.loadWindow = {
        startMonotonicMicros: loadStartMonotonicMicros,
        endMonotonicMicros: null,
      };
      const turns = concurrently(
        turnSessionKeys.map((sessionKey, index) =>
          runSessionTurns(rpc, index, loadDeadlineAt, {
            onStarted: () => {
              startedTurnCount += 1;
              if (startedTurnCount === options.concurrency) {
                resolveAllTurnsStarted();
              }
            },
            sessionKey,
            toolEvents: options.toolEvents,
            turnsPerSession: options.turnsPerSession,
            admitUntil,
            evidence: turnEvidence,
            accounting: turnAccounting,
            stopped: () => probesStopped,
            live,
          }),
        ),
      ).finally(() => {
        turnsDone = true;
        resolveAllTurnsStarted();
      });
      const freshConnection = allTurnsStarted.then(async (): Promise<FreshConnectionProbe> => {
        const startedAt = performance.now();
        try {
          const freshClient = await connectGateway(port, loadDeadlineAt, protocolVersion, false);
          freshClient.close();
          return { error: null, latencyMs: performance.now() - startedAt, ok: true };
        } catch (error) {
          return {
            error: describeProbeError(error, options.activitySummaryDiagnostics),
            latencyMs: performance.now() - startedAt,
            ok: false,
          };
        }
      });
      pendingWork.push(
        freshConnection.then((value) => {
          partialRun.freshConnection = value;
        }),
      );
      const browserClicks = allTurnsStarted.then(async (): Promise<BrowserSessionClick[]> => {
        try {
          if (!browserProbe) {
            return [];
          }
          const clicks: BrowserSessionClick[] = partialRun.browser?.clicks ?? [];
          const targets = [...browserTargets.slice(1), browserTargets.at(-2)!];
          for (const [index, target] of targets.entries()) {
            clicks.push(
              await browserProbe.click(
                target,
                index === targets.length - 1,
                () => !turnsDone,
                Math.min(30_000, requireRemainingMs(loadDeadlineAt, "clicking sidebar session")),
              ),
            );
          }
          return clicks;
        } finally {
          browserDone = true;
        }
      });
      pendingWork.push(browserClicks);
      const sampler = runProbeRounds({
        rounds: options.probeRounds,
        deadlineAt: loadDeadlineAt,
        cadenceMs: options.cadenceMs,
        cadenceFrom: "start",
        runFirst: true,
        shouldContinue: () => !workloadDone() && readyz.length < MAX_SAMPLES_PER_RUN,
        stopped: () => probesStopped,
        runRound: async () => {
          const subscriptionKey = turnSessionKeys[readyz.length % turnSessionKeys.length];
          const [sample, subscription, controlProbes] = await Promise.all([
            sampleGateway({
              deadlineAt: loadDeadlineAt,
              port,
              rpc,
              runStartedAt,
              activitySummaryDiagnostics: activityDiagnostics,
              ...(options.durationMs
                ? {
                    listParams: {
                      limit: 100,
                      archived: "all",
                      ...(readyz.length % 3 === 1 ? { search: "gateway-concurrency-9" } : {}),
                      ...(readyz.length % 3 === 2
                        ? { includeDerivedTitles: true, includeLastMessage: true }
                        : {}),
                    },
                  }
                : {}),
            }),
            subscriptionProbeClient && subscriptionKey
              ? timeRpcProbe(
                  subscriptionProbeClient.request,
                  "sessions.messages.subscribe",
                  { key: subscriptionKey },
                  runStartedAt,
                  options.activitySummaryDiagnostics,
                )
              : Promise.resolve(undefined),
            options.controlPlane
              ? Promise.all(
                  ["cron.list", "cron.status"].map(async (method) =>
                    Object.assign(
                      await timeRpcProbe(
                        rpc,
                        method,
                        {},
                        runStartedAt,
                        options.activitySummaryDiagnostics,
                      ),
                      { method },
                    ),
                  ),
                )
              : Promise.resolve([]),
          ]);
          controlPlane.push(...controlProbes);
          if (subscription) {
            messageSubscriptionsDuringLoad.push(subscription);
            if (subscription.ok) {
              await subscriptionProbeClient?.request("sessions.messages.unsubscribe", {
                key: subscriptionKey,
              });
            }
          }
          readyz.push(sample.readyz);
          sessionsList.push(sample.sessionsList);
          controlUi.push(sample.controlUi);
          if (performance.now() - lastRssSampleAt >= 1_000) {
            // Linux reads procfs without spawning a process. Non-Linux hosts use
            // the shared ps fallback at most once per second to bound perturbation.
            peakRssMb = Math.max(peakRssMb, readGatewayProcessRssMb(gateway?.pid) ?? 0);
            partialRun.memory.peakRssMb = peakRssMb;
            lastRssSampleAt = performance.now();
          }
        },
      });
      pendingWork.push(sampler);
      const historyLoad = Promise.all(
        historyClients.map((historyClient, clientIndex) => {
          let offset = clientIndex * options.historyBurst;
          const job = runProbeRounds({
            rounds: options.probeRounds,
            deadlineAt: loadDeadlineAt,
            cadenceMs: options.cadenceMs,
            cadenceFrom: "completion",
            runFirst: false,
            shouldContinue: () => !workloadDone() && history.length < MAX_SAMPLES_PER_RUN,
            stopped: () => probesStopped,
            runRound: async () => {
              const probes = await Promise.all(
                Array.from({ length: options.historyBurst }, (_, index) => {
                  const sessionKey = sessionKeys[(offset + index) % sessionKeys.length]!;
                  const probe = timeRpcProbe(
                    historyClient.request,
                    "chat.history",
                    { sessionKey },
                    runStartedAt,
                    options.activitySummaryDiagnostics,
                  );
                  return agentCoverage
                    ? probe.then((sample) => ({ ...sample, sessionKey }))
                    : probe;
                }),
              );
              history.push(...probes);
              offset += options.historyBurst;
            },
          });
          pendingWork.push(job);
          return job;
        }),
      );
      let nextUpdateIndex = 0;
      const sessionUpdateLoad = concurrently(
        sessionUpdateClients.map(async (updateClient) => {
          for (;;) {
            const index = nextUpdateIndex++;
            if (index >= options.sessionUpdates || probesStopped) {
              return;
            }
            const sessionKey = sessionKeys[index % sessionKeys.length];
            const update = await timeRpcProbe(
              updateClient.request,
              "sessions.patch",
              { key: sessionKey, label: `Benchmark update ${index + 1}` },
              runStartedAt,
              options.activitySummaryDiagnostics,
            );
            sessionUpdates.push(update);
            if (!update.ok) {
              throw new Error(`sessions.patch load probe failed: ${update.error}`);
            }
          }
        }),
      ).finally(() => {
        updatesDone = true;
      });
      const [freshConnectionResult, sessionTurnCounts, browserClickResults] = await Promise.all([
        freshConnection,
        turns,
        browserClicks,
        sampler,
        historyLoad,
        sessionUpdateLoad,
      ]);
      partialRun.turnCount = sessionTurnCounts.reduce((sum, count) => sum + count, 0);
      const cpuAfter = await readGatewayCpuUsage(gateway);
      const loadDiagnostics = await stopLoadDiagnostics?.();
      partialRun.loadDiagnostics = loadDiagnostics;
      partialRun.cpuUsage = measureGatewayCpuUsage(cpuBefore, cpuAfter);
      const loadEndMonotonicMicros = Number(process.hrtime.bigint() / 1_000n);
      partialRun.loadWindow = {
        startMonotonicMicros: loadStartMonotonicMicros,
        endMonotonicMicros: loadEndMonotonicMicros,
      };
      const turnsDurationMs = performance.now() - turnsStartedAt;
      partialRun.turnsDurationMs = turnsDurationMs;
      if (!live) {
        providerAfterLoad = readProviderRequestLog(requestLogPath).length;
      }
      const memoryAfter = await readGatewayMemory(rpc, runStartedAt);
      partialRun.memory.after = memoryAfter;
      timelineWindow = { from: timelineFrom, through: Date.now() };
      timelineWindowComplete = true;
      let loadCpuProfile: BenchmarkRun["loadCpuProfile"];
      if (loadCpuProfilePath) {
        await controlGatewayProfile(gateway, "cpu", "stop", loadCpuProfilePath);
        loadCpuProfile = {
          ...readGatewayCpuProfile(loadCpuProfilePath),
          scope: "main-isolate",
          ...(!options.durationMs
            ? { workersManifestPath: `${loadCpuProfilePath}.workers.json` }
            : {}),
        };
      }
      partialRun.loadCpuProfile = loadCpuProfile;
      let heapProfile: BenchmarkRun["heapProfile"];
      if (heapProfilePath) {
        await controlGatewayProfile(gateway, "heap", "stop", heapProfilePath);
        heapProfile = {
          ...readGatewayHeapProfile(heapProfilePath),
          scope: "main-isolate",
          ...(!options.durationMs
            ? { workersManifestPath: `${heapProfilePath}.workers.json` }
            : {}),
        };
      }
      partialRun.heapProfile = heapProfile;
      await live?.captureHistories(rpc);
      if (options.historyClients > 0 && !history.some((sample) => sample.ok)) {
        const failure = history[0]?.error ?? "no requests completed before turns finished";
        throw new Error(`all configured chat.history load probes failed: ${failure}`);
      }
      peakRssMb = Math.max(peakRssMb, memoryAfter.rssMb);
      partialRun.memory.peakRssMb = peakRssMb;
      if (!live) {
        mockCheckpoints.push(await readMockRequests(mockPort, loadDeadlineAt));
      }

      if (agentCoverage) {
        agentCoverage.completedTurns = agentIds.map((agentId) => ({
          agentId,
          count: sessionTurnCounts.reduce(
            (total, count, index) => total + (turnAgentIds[index] === agentId ? count : 0),
            0,
          ),
        }));
      }
      result = {
        ...(agentCoverage ? { agentCoverage } : {}),
        ...(browserProbe && browserInventory
          ? {
              browser: {
                newPageReadyMs: browserProbe.newPageReadyMs,
                initialSessionReadyMs: browserProbe.initialSessionReadyMs,
                historyMessagesPerTarget: browserHistoryMessages,
                inventory: browserInventory,
                clicks: browserClickResults,
              },
            }
          : {}),
        ...(heapProfile ? { heapProfile } : {}),
        ...(loadCpuProfile ? { loadCpuProfile } : {}),
        ...(loadDiagnostics ? { loadDiagnostics } : {}),
        controlPlane,
        controlUi,
        cpuUsage: measureGatewayCpuUsage(cpuBefore, cpuAfter),
        processPlacement,
        durationMs: performance.now() - runStartedAt,
        freshConnection: freshConnectionResult,
        history,
        loadWindow: {
          startMonotonicMicros: loadStartMonotonicMicros,
          endMonotonicMicros: loadEndMonotonicMicros,
        },
        memory: { after: memoryAfter, before: memoryBefore, peakRssMb },
        messageSubscriptions,
        messageSubscriptionsDuringLoad,
        turnAccounting,
        probeWarmup,
        pluginMetadataScans: summarizePluginMetadataScans([]),
        readyz,
        sessionSeedDurationMs,
        sessionsList,
        sessionUpdates,
        setupDurationMs,
        turnCount: sessionTurnCounts.reduce((sum, count) => sum + count, 0),
        turnsDurationMs,
      };
    } catch (error) {
      const detail = formatRunFailure(error, gatewayOutput, mockOutput);
      console.error(
        `turn accounting at failure: ${JSON.stringify({ requested: options.concurrency * options.turnsPerSession, ...turnAccounting, agentWarmup })}`,
      );
      if (!live) {
        try {
          const requests = readProviderRequestLog(requestLogPath);
          console.error(
            `provider requests at failure: ${JSON.stringify(summarizeProviderRequests(requests, providerBeforeLoad ?? requests.length, providerAfterLoad ?? requests.length, agentWarmup))}`,
          );
        } catch (accountingError) {
          console.error(
            activityDiagnostics
              ? "provider request accounting failed; diagnostic error details omitted"
              : `provider request accounting failed: ${String(accountingError)}`,
          );
        }
      }
      errors.push({ phase: "workload", error: detail });
      if (timelineWindow && !timelineWindowComplete) {
        timelineWindow.through = Date.now();
      }
      if (partialRun.loadWindow?.endMonotonicMicros === null) {
        partialRun.loadWindow.endMonotonicMicros = Number(process.hrtime.bigint() / 1_000n);
      }
    } finally {
      activityDiagnostics?.setPhase("shutdown");
      probesStopped = true;
      await captureFailure("cleanup", () => browserProbe?.close());
      for (const auxiliaryClient of auxiliaryClients) {
        await captureFailure("cleanup", () => auxiliaryClient.close());
      }
      await captureFailure("cleanup", async () => {
        if (gateway) {
          const exitedBeforeShutdown = gateway.exitCode !== null || gateway.signalCode !== null;
          try {
            // Every mode joins Gateway-owned drain before bounded process-tree cleanup.
            // This also flushes startup CPU profiles without a competing signal path.
            if (!exitedBeforeShutdown) {
              shutdown = await stopGatewayGracefully(gateway, GATEWAY_SERVICE_STOP_TIMEOUT_MS);
            }
          } finally {
            gatewayExit = await stopChild(gateway, {
              onForceKill: () => {
                forcedCleanup = true;
              },
            });
            if (!exitedBeforeShutdown) {
              gatewayExit.exitedBeforeTeardown = false;
            }
          }
        }
      });
      // Keep the event client through Gateway drain, then join every acquired task.
      await captureFailure("cleanup", () => client?.close());
      await Promise.allSettled(pendingWork);
    }
    // close() initiates a handshake; retain late event evidence until it settles.
    await captureFailure("cleanup", () => client?.waitClosed());
    if (!live && mockProvider) {
      await captureFailure("diagnostics", async () => {
        mockCheckpoints.push(await readMockRequests(mockPort, performance.now() + HTTP_TIMEOUT_MS));
      });
    }
    await captureFailure("diagnostics", async () => {
      if (controlUiRun && loadResources) {
        const startMs = controlUiRun.startNs ? Number(BigInt(controlUiRun.startNs)) / 1e6 : null;
        resourceReport = loadResources.finish(
          startMs === null ? undefined : { startMs, endMs: startMs + controlUiRun.durationMs },
        );
        workerReport = readFileSync(path.join(fixtureRoot, "workers.jsonl"), "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line));
        if (gatewayExit?.exitCode !== 0 || gatewayExit.signal !== null) {
          throw new Error("Control UI Gateway did not exit cleanly");
        }
        return;
      }
      retryGatewayPort =
        retryPortCollision &&
        failedGatewayStartupPort !== undefined &&
        !live &&
        !activityDiagnostics &&
        !options.controlUiLoad &&
        gatewayOutput
          .readOutput()
          .includes(
            `listen EADDRINUSE: address already in use 127.0.0.1:${failedGatewayStartupPort}\n`,
          );
      if (options.diagnosticsTimeline && gateway && !retryGatewayPort) {
        if (!gatewayExit || gatewayExit.exitCode !== 0 || gatewayExit.signal !== null) {
          throw new Error(
            formatRunFailure(
              new Error(
                `Gateway did not exit cleanly; diagnostics timeline may be incomplete: ${JSON.stringify({ helper: gatewayExit, child: readGatewayProcess?.() })}`,
              ),
              gatewayOutput,
              mockOutput,
            ),
          );
        }
        if (gatewayOutput.readOutput().includes("[diagnostics] failed to write timeline event")) {
          throw new Error("Gateway reported a diagnostics timeline write failure");
        }
        const scans = summarizePluginMetadataScans(
          readDiagnosticsTimelineSpans(timelinePath, timelineWindow),
        );
        if (timelineWindow) {
          partialRun.pluginMetadataScans = scans;
        }
        if (result) {
          result.pluginMetadataScans = scans;
        }
        // Keep owner spans with explicit profiles before fixture cleanup.
        // Copy only after shutdown so artifact retention adds no measured load work.
        const profilePath = loadCpuProfilePath ?? heapProfilePath;
        if (profilePath) {
          const diagnosticsTimelinePath = `${profilePath}.timeline.jsonl`;
          copyFileSync(timelinePath, diagnosticsTimelinePath);
          partialRun.diagnosticsTimelinePath = diagnosticsTimelinePath;
          if (result) {
            result.diagnosticsTimelinePath = diagnosticsTimelinePath;
          }
        }
      }
      if (!result) {
        return;
      }
      if (!live && (providerBeforeLoad === undefined || providerAfterLoad === undefined)) {
        throw new Error("Missing provider request load snapshots");
      }
      if (
        live &&
        (!gateway ||
          gatewayExit?.exitCode !== 0 ||
          gatewayExit.signal !== null ||
          inspectManagedProcessGroup(gateway, { errorPolicy: "indeterminate" }) !== "dead")
      ) {
        throw new Error("Live Gateway did not stop cleanly before transcript verification");
      }
      completedRun = {
        ...result,
        ...(live
          ? { liveProof: live.finish(fixtureRoot) }
          : {
              providerRequests: summarizeProviderRequests(
                readProviderRequestLog(requestLogPath),
                providerBeforeLoad!,
                providerAfterLoad!,
                agentWarmup,
              ),
              mockRequests: summarizeMockRequests(mockCheckpoints),
            }),
        turnEvidence: turnEvidence.finish(),
        agentWarmup: {
          ...(live ? { durationMs: 0, launched: 0, terminalOk: 0, verified: 0 } : agentWarmup),
          turnEvidence: turnEvidence.finish("warmup"),
        },
        gatewayProcess: readGatewayProcess?.(),
        ...(activityDiagnostics
          ? { activitySummaryDiagnostics: activityDiagnostics.finish() }
          : {}),
        ...(gatewayExit ? { gatewayExit } : {}),
      };
      Object.assign(partialRun, completedRun);
    });
  } catch (error) {
    recordFailure("workload", error);
  } finally {
    await captureFailure("cleanup", async () => {
      if (mockProvider) {
        mockProviderExit = await stopChild(mockProvider);
      }
    });
    await captureFailure("cleanup", async () => {
      if (loadResources) {
        try {
          resourceReport ??= loadResources.finish();
        } finally {
          const resourceCleanup = await loadResources.close();
          forcedCleanup ||= resourceCleanup.forced;
        }
      }
      if (
        spawnedChildren.some(
          (child) => inspectManagedProcessGroup(child, { errorPolicy: "indeterminate" }) !== "dead",
        )
      ) {
        // Bounded stop receipts do not prove that every owned process exited.
        throw new Error("Benchmark child group unsettled; isolated fixture retained");
      } else if (root) {
        rmSync(root, { force: true, maxRetries: 3, recursive: true, retryDelay: 100 });
        cleanup.rootRemoved = true;
      }
    });
  }
  const memoryBudget = resourceReport?.memoryBudget;
  if (memoryBudget && (memoryBudget.events.oom > 0 || memoryBudget.events.oom_kill > 0)) {
    errors.push({ phase: "diagnostics", error: "Gateway cgroup recorded out-of-memory events" });
  }
  if (controlUiRun) {
    if (
      options.gatewayCpus &&
      resourceReport?.threads.some(
        (thread) => !gatewayAffinityMatches(thread.affinity, options.gatewayCpus!),
      )
    ) {
      errors.push({
        phase: "diagnostics",
        error: "Observed Gateway thread outside requested CPU affinity",
      });
    }
    if (forcedCleanup || resourceReport?.errors.length) {
      errors.push({
        phase: "cleanup",
        error: "Forced Gateway cleanup or incomplete resource observations",
      });
    }
    return {
      status: "control-ui",
      run: controlUiRun,
      resources: resourceReport,
      workers: workerReport,
      gatewayExit,
      shutdown,
      errors,
      forcedCleanup,
      placement: {
        controller: {
          pid: process.pid,
          affinity: readFileSync("/proc/self/status", "utf8").match(
            /^Cpus_allowed_list:\s*(.+)$/mu,
          )?.[1],
        },
        mockProvider: { pid: mockProvider?.pid, affinity: controlUiProviderAffinity },
      },
    };
  }
  if (completedRun && errors.length === 0) {
    return { status: "success", run: completedRun };
  }
  if (
    retryGatewayPort &&
    options.signal?.aborted !== true &&
    remainingMs(options.deadlineAt) > 0 &&
    errors.length === 1 &&
    errors[0]?.phase === "workload" &&
    cleanup.rootRemoved === true
  ) {
    console.error(
      "[bench-gateway-concurrency] Gateway startup port occupied; retrying with a fresh port",
    );
    return runGatewaySample(options, false);
  }
  partialRun.durationMs = performance.now() - runStartedAt;
  if (options.controlUiLoad) {
    partialRun.controlUiResources = { resourceReport, forcedCleanup, workerReport };
  }
  partialRun.turnAccounting = turnAccounting;
  if (live) {
    partialRun.liveProof = live.snapshot();
  }
  partialRun.gatewayProcess = readGatewayProcess?.();
  if (gatewayExit) {
    partialRun.gatewayExit = gatewayExit;
  }
  if (agentWarmupStarted) {
    partialRun.agentWarmup = completedRun?.agentWarmup ?? { ...agentWarmup, turnEvidence: null };
  }
  if (activityDiagnostics) {
    partialRun.activitySummaryDiagnostics =
      completedRun?.activitySummaryDiagnostics ?? activityDiagnostics.finish();
  }
  if ((live || activityDiagnostics) && options.output) {
    try {
      mkdirSync(path.dirname(options.output), { recursive: true });
      writeFileSync(
        `${options.output}.failure.json`,
        redactLiveBenchmarkText(
          JSON.stringify(
            {
              mode: live ? "live-openai-agent" : "mock-activity-summary-diagnostics",
              status: "failed",
              ...(live ? { liveProof: live.snapshot() } : {}),
              ...(activityDiagnostics
                ? { activitySummaryDiagnostics: partialRun.activitySummaryDiagnostics }
                : {}),
              turnAccounting,
              gatewayExit,
              gatewayProcess: readGatewayProcess?.(),
              error: activityDiagnostics
                ? "Benchmark did not complete"
                : (errors[0]?.error ?? "Benchmark did not complete"),
            },
            null,
            2,
          ),
        ) + "\n",
        { mode: 0o600 },
      );
    } catch {
      console.error("Benchmark failure evidence could not be written");
    }
  }
  return {
    status: "failure",
    errors,
    partialRun,
    cleanup,
    mockProviderExit,
    mockProviderProcess: readMockProviderProcess?.(),
  };
}

function liveRunPassed(run: BenchmarkRun, options: CliOptions): boolean {
  const expectedTurns = options.concurrency * options.turnsPerSession;
  const probesMatch = (samples: readonly { ok: boolean }[], expected?: number) =>
    (expected === undefined ? samples.length > 0 : samples.length === expected) &&
    samples.every((sample) => sample.ok);
  const rounds = options.probeRounds;
  return (
    run.liveProof?.passed === true &&
    run.liveProof.requestedTurns === expectedTurns &&
    run.turnCount === expectedTurns &&
    Object.values(run.turnAccounting).every((count) => count === expectedTurns) &&
    run.gatewayExit?.exitCode === 0 &&
    run.gatewayExit.signal === null &&
    run.freshConnection.ok &&
    probesMatch(run.readyz, rounds) &&
    probesMatch(run.controlUi, rounds) &&
    probesMatch(run.sessionsList, rounds) &&
    probesMatch(run.sessionUpdates, options.sessionUpdates) &&
    probesMatch(
      run.history,
      options.historyClients === 0
        ? 0
        : rounds === undefined
          ? undefined
          : rounds * options.historyClients * options.historyBurst,
    ) &&
    probesMatch(run.messageSubscriptions, options.subscribers) &&
    probesMatch(run.messageSubscriptionsDuringLoad, options.subscribers === 0 ? 0 : rounds) &&
    (options.controlPlane
      ? ["cron.list", "cron.status"].every((method) =>
          probesMatch(
            run.controlPlane.filter((sample) => sample.method === method),
            rounds,
          ),
        )
      : run.controlPlane.length === 0)
  );
}

function summarizeRuns(
  runs: readonly BenchmarkRun[],
  options: Pick<CliOptions, "maxControlMs" | "maxHandshakeMs"> = {},
) {
  const summarize = <T>(samples: readonly T[], read: (sample: T) => number | null | undefined) =>
    summarizeNumbers(samples.map(read).filter((value): value is number => value != null));
  const controlPlane = runs.flatMap((run) => run.controlPlane);
  const browserClicks = runs.flatMap((run) => run.browser?.clicks ?? []);
  const controlUi = runs.flatMap((run) => run.controlUi);
  const readyz = runs.flatMap((run) => run.readyz);
  const sessionsList = runs.flatMap((run) => run.sessionsList);
  const history = runs.flatMap((run) => run.history);
  const subscriptions = runs.flatMap((run) => run.messageSubscriptions);
  const subscriptionsDuringLoad = runs.flatMap((run) => run.messageSubscriptionsDuringLoad);
  const sessionUpdates = runs.flatMap((run) => run.sessionUpdates);
  const mockRequests = runs.flatMap((run) => (run.mockRequests ? [run.mockRequests] : []));
  // Setup subscriptions and warmup probes are not load-phase measurements.
  const controlMethods = ["cron.list", "cron.status"];
  const controlMethodProbes = controlMethods.map((method) => ({
    method,
    samples: controlPlane.filter((sample) => sample.method === method),
  }));
  const budgetViolations = [
    ...controlMethodProbes.map(({ method, samples }) => ({
      name: `Gateway ${method} probe`,
      maxMs: options.maxControlMs,
      samples,
    })),
    {
      name: "fresh Gateway connection",
      maxMs: options.maxHandshakeMs,
      samples: runs.map((run) => run.freshConnection),
    },
    ...(
      [
        ["readyz", readyz],
        ["Control UI", controlUi],
        ["sessions.list", sessionsList],
        ["chat.history", history],
        ["sessions.messages.subscribe", subscriptionsDuringLoad],
        ["sessions.patch", sessionUpdates],
      ] as const
    ).map(([name, samples]) => ({
      name: `Gateway ${name} probe`,
      maxMs: options.maxControlMs,
      samples,
    })),
  ].flatMap(({ name, maxMs, samples }) => {
    if (maxMs === undefined) {
      return [];
    }
    const violation = samples.find((sample) => !sample.ok || sample.latencyMs > maxMs);
    return violation
      ? [
          `${name} exceeded ${maxMs}ms: ok=${violation.ok} ` +
            `latencyMs=${violation.latencyMs.toFixed(1)} error=${violation.error ?? "none"}`,
        ]
      : [];
  });
  for (const sample of browserClicks) {
    if (sample.error) {
      budgetViolations.push(`Browser session ${sample.sessionKey} failed: ${sample.error}`);
    }
  }
  return {
    ...(browserClicks.length > 0
      ? {
          browserSessionClicks: {
            failedSamples: browserClicks.filter((sample) => sample.error !== null).length,
            samplesOutsideActiveLoad: browserClicks.filter(
              (sample) => !sample.activeLoadAtStart || !sample.activeLoadAtFinish,
            ).length,
            firstVisitReadyMs: summarizeNumbers(
              browserClicks.flatMap((sample) =>
                !sample.revisit && sample.readyMs !== null ? [sample.readyMs] : [],
              ),
            ),
            revisitReadyMs: summarizeNumbers(
              browserClicks.flatMap((sample) =>
                sample.revisit && sample.readyMs !== null ? [sample.readyMs] : [],
              ),
            ),
          },
        }
      : {}),
    budgetViolations,
    gatewayProcessCpuMs: summarize(runs, (run) => run.cpuUsage.process.totalMs),
    gatewayProcessCpuMsPerTurn: summarize(
      runs,
      (run) => run.cpuUsage.process.totalMs / run.turnCount,
    ),
    gatewayMainThreadCpuMs: summarize(runs, (run) => run.cpuUsage.mainThread.totalMs),
    gatewayProcessCpuCoreRatio: summarize(
      runs,
      (run) => run.cpuUsage.process.totalMs / run.cpuUsage.wallMs,
    ),
    gatewaySampledAllocatedBytes: summarize(runs, (run) => run.heapProfile?.sampledAllocatedBytes),
    gatewaySampledAllocatedBytesPerTurn: summarize(
      runs,
      (run) => run.heapProfile && run.heapProfile.sampledAllocatedBytes / run.turnCount,
    ),
    controlPlane: Object.fromEntries(
      controlMethodProbes.map(({ method, samples }) => [
        method,
        {
          failedSamples: samples.filter((sample) => !sample.ok).length,
          latencyMs: summarize(samples, (sample) => sample.latencyMs),
        },
      ]),
    ),
    controlUiFailedSamples: controlUi.filter((sample) => !sample.ok).length,
    controlUiLatencyMs: summarize(controlUi, (sample) => sample.latencyMs),
    cpuCoreRatio: summarize(readyz, (sample) => sample.cpuCoreRatio),
    degradedSamples: readyz.filter((sample) => sample.degraded === true).length,
    eventLoopDelayMaxMs: summarize(readyz, (sample) => sample.delayMaxMs),
    eventLoopDelayP99Ms: summarize(readyz, (sample) => sample.delayP99Ms),
    eventLoopUtilization: summarize(readyz, (sample) => sample.utilization),
    freshConnectionFailedRuns: runs.filter((run) => !run.freshConnection.ok).length,
    freshConnectionLatencyMs: summarize(runs, (run) => run.freshConnection.latencyMs),
    gatewayUncleanExits: runs.filter(
      (run) =>
        run.gatewayExit && (run.gatewayExit.exitCode !== 0 || run.gatewayExit.signal !== null),
    ).length,
    gatewayExternalGrowthMb: summarize(runs, (run) => {
      const before = run.memory.before.externalMb;
      const after = run.memory.after.externalMb;
      return before === undefined || after === undefined ? undefined : after - before;
    }),
    gatewayExternalMb: summarize(runs, (run) => run.memory.after.externalMb),
    gatewayArrayBuffersGrowthMb: summarize(runs, (run) => {
      const before = run.memory.before.arrayBuffersMb;
      const after = run.memory.after.arrayBuffersMb;
      return before === undefined || after === undefined ? undefined : after - before;
    }),
    gatewayArrayBuffersMb: summarize(runs, (run) => run.memory.after.arrayBuffersMb),
    gatewayHeapGrowthMb: summarize(
      runs,
      (run) => run.memory.after.heapUsedMb - run.memory.before.heapUsedMb,
    ),
    gatewayHeapUsedMb: summarize(runs, (run) => run.memory.after.heapUsedMb),
    gatewayPeakRssMb: summarize(runs, (run) => run.memory.peakRssMb),
    gatewayRssGrowthMb: summarize(runs, (run) => run.memory.after.rssMb - run.memory.before.rssMb),
    historyFailedSamples: history.filter((sample) => !sample.ok).length,
    historyLatencyMs: summarize(history, (sample) => sample.latencyMs),
    historySampleCount: history.length,
    messageSubscriptionFailedSamples: subscriptions.filter((sample) => !sample.ok).length,
    messageSubscriptionLatencyMs: summarize(subscriptions, (sample) => sample.latencyMs),
    messageSubscriptionLoadFailedSamples: subscriptionsDuringLoad.filter((sample) => !sample.ok)
      .length,
    messageSubscriptionLoadLatencyMs: summarize(
      subscriptionsDuringLoad,
      (sample) => sample.latencyMs,
    ),
    ...(mockRequests.length === runs.length
      ? {
          mockRequestIngress: Object.fromEntries(
            MOCK_INGRESS_KEYS.map((key) => [
              key,
              mockRequests.reduce((count, requests) => count + requests.ingress.total[key], 0),
            ]),
          ),
          mockResponseSelections: Object.fromEntries(
            MOCK_SELECTION_KEYS.map((key) => [
              key,
              mockRequests.reduce((count, requests) => count + requests.selections[key], 0),
            ]),
          ),
        }
      : {}),
    toolTurns: runs.reduce((count, run) => count + run.turnEvidence.toolTurns, 0),
    observerModelDigestTurns: runs.reduce(
      (count, run) => count + run.turnEvidence.observerModelDigestTurns,
      0,
    ),
    pluginMetadataScanCount: runs.reduce((sum, run) => sum + run.pluginMetadataScans.count, 0),
    pluginMetadataScanTotalDurationMs: runs.reduce(
      (sum, run) => sum + run.pluginMetadataScans.totalDurationMs,
      0,
    ),
    readyzLatencyMs: summarize(readyz, (sample) => sample.latencyMs),
    readyzFailedSamples: readyz.filter((sample) => !sample.ok).length,
    sampleCount: readyz.length,
    sessionSeedDurationMs: summarize(runs, (run) => run.sessionSeedDurationMs),
    sessionsListLatencyMs: summarize(sessionsList, (sample) => sample.latencyMs),
    sessionsListFailedSamples: sessionsList.filter((sample) => !sample.ok).length,
    sessionUpdateFailedSamples: sessionUpdates.filter((sample) => !sample.ok).length,
    sessionUpdateLatencyMs: summarize(sessionUpdates, (sample) => sample.latencyMs),
    sessionUpdateSampleCount: sessionUpdates.length,
    setupDurationMs: summarize(runs, (run) => run.setupDurationMs),
    turnCount: runs.reduce((sum, run) => sum + run.turnCount, 0),
    turnsDurationMs: summarize(runs, (run) => run.turnsDurationMs),
  };
}

async function runBenchmarkSamples(params: {
  now?: () => number;
  onProgress?: (message: string) => void;
  options: CliOptions;
  runSample?: typeof runGatewaySample;
}): Promise<{
  runs: BenchmarkRun[];
  warmupRuns: BenchmarkRun[];
  failedAttempt?: FailedBenchmarkAttempt;
}> {
  const now = params.now ?? performance.now.bind(performance);
  const runSample = params.runSample ?? runGatewaySample;
  const runs: BenchmarkRun[] = [];
  const warmupRuns: BenchmarkRun[] = [];
  const total = params.options.runs + params.options.warmup;
  for (let index = 0; index < total; index += 1) {
    // Each sample gets the same budget so earlier runs cannot shrink later agent waits.
    // runGatewaySample extends this deadline by its probe warmup before load starts.
    const deadlineAt = now() + params.options.timeoutMs;
    const attempt = await runSample({ ...params.options, deadlineAt });
    if (attempt.status === "control-ui") {
      throw new Error("Control UI runs use their fixed-duration report");
    }
    if (attempt.status === "failure") {
      return {
        runs,
        warmupRuns,
        failedAttempt: {
          ...attempt,
          phase: index < params.options.warmup ? "warmup" : "measured",
          index: index < params.options.warmup ? index + 1 : index - params.options.warmup + 1,
        },
      };
    }
    const run = attempt.run;
    if (index >= params.options.warmup) {
      runs.push(run);
      params.onProgress?.(
        `[bench-gateway-concurrency] run ${runs.length}/${params.options.runs}: turns=${run.turnCount} samples=${run.readyz.length} duration=${run.durationMs.toFixed(1)}ms`,
      );
    } else {
      warmupRuns.push(run);
      params.onProgress?.(
        `[bench-gateway-concurrency] warmup ${index + 1}/${params.options.warmup}: duration=${run.durationMs.toFixed(1)}ms`,
      );
    }
  }
  return { runs, warmupRuns };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (hasHelpFlag(argv)) {
    printUsage();
    return;
  }
  const options = parseOptions(argv);
  if (options.controlUiLoad) {
    if (process.versions.bun) {
      throw new CliArgumentError(
        "Control UI load requires a Node controller; select Bun with --gateway-runtime",
      );
    }
    const controller = new AbortController();
    const cancel = () => controller.abort(new Error("Control UI benchmark interrupted"));
    process.on("SIGINT", cancel);
    process.on("SIGTERM", cancel);
    const attempt = await runGatewaySample({
      ...options,
      deadlineAt: performance.now() + options.timeoutMs,
      signal: controller.signal,
    }).finally(() => {
      process.off("SIGINT", cancel);
      process.off("SIGTERM", cancel);
    });
    const payload = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      gatewayRuntime: options.gatewayRuntime,
      gatewayCpus: options.gatewayCpus,
      cache: {
        policy: "explicit-retained-directory",
        transpilerCache: options.controlUiLoad.transpilerCache,
      },
      ...attempt,
    };
    const json = `${JSON.stringify(payload, null, 2)}\n`;
    if (options.output) {
      mkdirSync(path.dirname(options.output), { recursive: true });
      writeFileSync(options.output, json);
    }
    if (options.json || !options.output) {
      console.log(json);
    }
    if (attempt.status !== "control-ui" || !attempt.run.valid || attempt.errors.length > 0) {
      throw new Error("Control UI load failed; inspect retained report");
    }
    return;
  }
  const { runs, warmupRuns, failedAttempt } = await runBenchmarkSamples({
    onProgress: console.error,
    options,
  });
  const payload = {
    agentCount: options.agentCount,
    databaseEngine: options.postgres ? "postgres" : "sqlite",
    browserHistoryMessages: options.browserHistoryMessages,
    browserSessionClicks: options.browserSessionClicks,
    cadenceMs: options.cadenceMs,
    concurrency: options.concurrency,
    durationMs: options.durationMs,
    startBarrier: options.startBarrier,
    controlPlane: options.controlPlane,
    historyMessages: options.historyMessages,
    historyMessageChars: options.historyMessageChars,
    diagnosticsTimeline: options.diagnosticsTimeline,
    entry:
      failedAttempt && options.activitySummaryDiagnostics
        ? "[omitted in activity-summary diagnostics mode]"
        : options.entry,
    generatedAt: new Date().toISOString(),
    historyBurst: options.historyBurst,
    historyClients: options.historyClients,
    mode:
      options.provider === "openai"
        ? "live-openai-agent"
        : options.activitySummaryDiagnostics
          ? "mock-activity-summary-diagnostics"
          : "mock-streaming-agent",
    provider: options.provider,
    pluginCount: options.pluginCount,
    probeWorkload: {
      mode: options.probeRounds === undefined ? "adaptive" : "fixed-rounds",
      samplerRoundsPerRun: options.probeRounds ?? null,
      historyRequestsPerRun:
        options.probeRounds === undefined
          ? null
          : options.probeRounds * options.historyClients * options.historyBurst,
      peakRssSampling: "sampler-rounds-and-final-memory",
    },
    runs,
    warmupRuns,
    ...(failedAttempt ? { failedAttempt } : {}),
    sessionCount: Math.max(options.sessionCount, options.concurrency),
    sessionUpdateClients: options.sessionUpdates > 0 ? options.sessionUpdateClients : 0,
    sessionUpdates: options.sessionUpdates,
    ...(options.provider === "mock" ? { streamChunkDelayMs: options.streamChunkDelayMs } : {}),
    effectivePacing:
      options.provider === "openai"
        ? { kind: "live-provider" }
        : options.toolEvents
          ? { kind: "shell-delay", toolDelayMs: 2000, streamChunkDelayMs: 0 }
          : { kind: "text-stream", streamChunkDelayMs: options.streamChunkDelayMs },
    subscribers: options.subscribers,
    summary: summarizeRuns(runs, options),
    toolEvents: options.toolEvents,
    turnsPerSession: options.turnsPerSession,
    agentWarmupTurns: options.agentWarmupTurns,
    gatewayCpus: options.gatewayCpus,
    gatewayRuntime:
      failedAttempt && options.activitySummaryDiagnostics
        ? "[omitted in activity-summary diagnostics mode]"
        : options.gatewayRuntime,
    visibleObserver: options.visibleObserver,
    workspaceFanout: options.workspaceFanout,
  };
  if (options.output) {
    mkdirSync(path.dirname(options.output), { recursive: true });
    writeFileSync(options.output, `${redactLiveBenchmarkText(JSON.stringify(payload, null, 2))}\n`);
  }
  if (options.json || !options.output) {
    console.log(redactLiveBenchmarkText(JSON.stringify(payload, null, 2)));
  }
  if (failedAttempt) {
    throw new Error(
      `Benchmark ${failedAttempt.phase} attempt ${failedAttempt.index} failed: ${failedAttempt.errors.map((failure) => `${failure.phase}: ${failure.error}`).join("\n")}`,
    );
  }
  if (options.provider === "openai" && runs.some((run) => !liveRunPassed(run, options))) {
    throw new Error("Live benchmark functional verification failed; inspect the retained result");
  }
  if (payload.summary.budgetViolations.length > 0) {
    throw new Error(payload.summary.budgetViolations.join("\n"));
  }
}

export const testing = {
  connectGateway,
  waitForGatewayDispatchReady,
  parseOptions,
  parseMockRequests,
  summarizeMockRequests,
  createTurnEvidence,
  captureChildOutput,
  buildConfig,
  configurePostgresBenchConfig,
  formatProbeFailure,
  formatRunFailure,
  requestHttp,
  runBenchmarkSamples,
  runProbeRounds,
  runSessionTurns,
  runTurn,
  sampleGateway,
  readDiagnosticsTimelineSpans,
  summarizePluginMetadataScans,
  summarizeNumbers,
  summarizeRuns,
  summarizeProviderRequests,
  tailLines,
  warmGatewayProbes,
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  void main()
    .catch((error: unknown) => {
      console.error(
        redactLiveBenchmarkText(
          process.argv.slice(2).includes("--activity-summary-diagnostics")
            ? "Activity-summary diagnostic benchmark failed; inspect retained observations"
            : error instanceof CliArgumentError
              ? error.message
              : error instanceof Error
                ? (error.stack ?? error.message)
                : String(error),
        ),
      );
      process.exitCode = 1;
    })
    .finally(() => {
      if (process.exitCode && process.exitCode !== 0) {
        console.error(`[bench-gateway-concurrency] FAILED (exit ${process.exitCode})`);
      }
    });
}
