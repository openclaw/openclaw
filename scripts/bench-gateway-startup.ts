// teamBoot includes a matching config backup so early environment selection exercises
// config-health recovery reads. Seed with --case teamBoot --fixture-root <path> --seed-only;
// measure a fresh copy per boot with --runs 1 --warmup 0 and --output <json>.
// Compare >=5 boots per revision; --heap-prof-dir collects allocations in a separate pass.
// slowAgentDatabase measures authenticated connect and sessions.list while one real
// integrity scan is held by --agent-gate-delay-ms. Seed separate fixtures per arm;
// use --agent-database-mib 8 for an inexpensive controlled startup-recovery probe.
// Every agent starts unsealed; ready-agent scans wait at most 6s, exceeding the
// 5s foreground admission budget, so their migrations overlap the slow inspection.
// --publication-api-delay-ms 500 seeds four historical publications; a private gh/fetch
// fixture delays read-only GitHub observations and never uses real credentials or GitHub.
// --restart-sessions 9 adds interrupted sessions plus 155 stale runs, synthetic inference,
// and real startup read RPCs. Restore pristine state before each comparison sample.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createCipheriv } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { loadavg, tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION } from "../packages/gateway-protocol/src/version.ts";
import { isRecord } from "../packages/normalization-core/src/record-coerce.ts";
import type { InternalSessionEntry } from "../src/config/sessions/types.js";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";
import { validateConfigObjectRaw } from "../src/config/validation-core.js";
import { isMainModule } from "../src/infra/is-main.js";
import { writeBenchmarkJson } from "./lib/benchmark-harness.mts";
import { listBundledPluginPackArtifacts } from "./lib/bundled-plugin-build-entries.mjs";
import { delay, stopChild } from "./lib/gateway-bench-child.ts";
import {
  getFreePort,
  readProcessTreeCpuMs,
  startGatewayRssSampling,
} from "./lib/gateway-bench-probes.ts";
import {
  BASE_GATEWAY_BENCH_CONFIG,
  buildGatewayBenchChildArgs,
  buildGatewayBenchCommand,
  classifyGatewayReadyLog,
  CliArgumentError,
  collectOutputLines,
  collectTraceLine,
  createGatewayBenchEnv,
  flushOutputLineBuffers,
  formatMb,
  formatMs,
  formatStats,
  gatewayBenchCpuProfileArgs,
  hasHelpFlag,
  parseGatewayBenchRuntimeOptions,
  parseNonNegativeInt,
  parsePositiveInt,
  resolveCases as resolveGatewayBenchCases,
  resolveEntry as resolveGatewayBenchEntry,
  resolveOutputPath,
  STALLED_CATALOG_MODEL_ID,
  STALLED_CATALOG_PROVIDER_ID,
  summarizeNumbers,
  summarizeTraceStats,
  type InitialProbeResult,
  type GatewayBenchRuntimeOptions,
  parseCliArgs,
  writeGatewayBenchConfig,
  writePluginFixtures,
  waitForInitialProbe as waitForProbe,
} from "./lib/gateway-bench-runtime.ts";
import { summarizeGatewayModuleLoads } from "./lib/gateway-startup-module-counts.mjs";
import {
  STARTUP_RESUME_AGENT,
  STARTUP_RESUME_SKIPPED,
  startupResumeConfig,
  startStartupResumeProvider,
  probeStartupReads,
  type StartupReadProbe,
} from "./lib/gateway-startup-resume.ts";
import { selectSlowStartupTraceDurations } from "./lib/gateway-startup-trace-ranking.js";
import { createGatewayWsClient } from "./lib/gateway-ws-client.ts";
import type { seedFleetHistory } from "./perf/fleet-startup-history.ts";

type FleetReader = Awaited<ReturnType<typeof seedFleetHistory>>;

type GatewayBenchCase = {
  agentDatabaseMib?: number;
  agentTopology?: "incident-scale" | "single" | "shared-eleven-plus-distinct-one";
  bundledPluginFixture?: OpenClawConfig;
  completionTracePhase?: string;
  config: Record<string, unknown>;
  configSource?: string;
  env?: Record<string, string>;
  id: string;
  incidentFixture?: "combined" | "database" | "null-metadata" | "packaged-plugins" | "workspace";
  name: string;
  pluginActivationOnStartup?: boolean;
  pluginCount?: number;
  pluginMigrationFixture?: "pending" | "deferred";
  providerCatalogStallMs?: number;
  providerStaticCatalogModelCount?: number;
  providerStaticCatalogStallMs?: number;
  publicationGitDelayMs?: number;
  publicationApiDelayMs?: number;
  restartSessions?: number;
  heldAgentSchema?: boolean;
  teamScale?: boolean;
  runByDefault?: boolean;
};

type ExitListenerSnapshot = {
  peak: number;
  current: number;
  defaultLimit: number;
  registrations: { name: string; stack: string; count: number; removed: boolean }[];
  warnings: { name: string; message: string; stack: string }[];
};

type GatewaySample = {
  buildCommit?: string;
  restartRecovery?: {
    resumed: number;
    skipped: number;
    completeMs?: number;
    inferenceMs: number[];
    errors: string[];
  };
  startupReads?: StartupReadProbe;
  exitListeners?: ExitListenerSnapshot;
  pluginMigration?: { total: number; completed: number; warnings: number };
  publicationRecovery?: { startedAtMs: number; releasedAtMs: number; delayMs: number };
  publicationApi?: {
    calls: { endpoint: string; startedAtMs: number; releasedAtMs: number }[];
    receipts: { request_id: string; status: string; pull_request_url: string | null }[];
  };
  /** Successful ordinary per-agent chat.history completion, measured from spawn. */
  agentRecoveryMs?: Record<string, number>;
  integrityGateMs?: Record<string, number>;
  agentDatabaseAdmissionErrors?: number;
  completionMs: number | null;
  cpuCoreRatio: number | null;
  cpuMs: number | null;
  exitedBeforeTeardown?: boolean;
  exitCode: number | null;
  exitMs?: number;
  firstOutputMs: number | null;
  firstSessionRpc: {
    ms: number | null;
    connectMs: number | null;
    attempts: number;
    lastError: string | null;
  };
  gatewayReadyLogLine: string | null;
  gatewayReadyLogMs: number | null;
  healthz: InitialProbeResult;
  heapProfilePath?: string;
  snapshotCounts?: { directories: number; files: number; bytes: number; processes: number };
  moduleCounts?: ReturnType<typeof summarizeGatewayModuleLoads>;
  moduleCountsAtHttpListen?: ReturnType<typeof summarizeGatewayModuleLoads>;
  httpListenLogLine: string | null;
  httpListenLogMs: number | null;
  hostLoadBefore: number[];
  hostLoadAfter: number[];
  maxRssMb: number | null;
  outputTail: string;
  readyz: InitialProbeResult;
  shutdownForced: boolean;
  shutdownMs: number;
  signal: string | null;
  startupTrace: Record<string, number>;
  startupTraceLines: string[];
};

type CaseResult = ReturnType<typeof summarizeCase>;

type BenchmarkFailure = {
  id: string;
  reason: string;
  sampleIndex: number;
};

type CliOptions = GatewayBenchRuntimeOptions & {
  cases: GatewayBenchCase[];
  cpuProfDir?: string;
  entry: string;
  exitListeners: boolean;
  assertExitListeners: boolean;
  heapProfDir?: string;
  installedCohort?: string;
  installedChild: boolean;
  installedCpuDiagnostic: boolean;
  json: boolean;
  output?: string;
  runs: number;
  timeoutMs: number;
  warmup: number;
  fixtureRoot?: string;
  seedOnly: boolean;
  snapshotCounts: boolean;
  moduleCounts: boolean;
  agentDatabaseMib: number;
  agentGateDelayMs: number;
  startAt?: number;
};

const DEFAULT_RUNS = 5;
const DEFAULT_WARMUP = 1;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_ENTRY = "dist/entry.js";
const TEAM_BOOT_AUTH_TOKEN = "synthetic-startup-benchmark-token";
const INCIDENT_COMBINED_HEALTHZ_P95_MAX_MS = 30_000;
const INCIDENT_COMBINED_READYZ_P95_MAX_MS = 60_000;
const BOOLEAN_FLAGS = new Set([
  "--help",
  "-h",
  "--json",
  "--installed-child",
  "--installed-cpu-diagnostic",
  "--seed-only",
  "--team-scale",
  "--held-agent-schema",
  "--snapshot-counts",
  "--module-counts",
  "--exit-listeners",
  "--assert-exit-listeners",
]);
const VALUE_FLAGS = new Set([
  "--case",
  "--config",
  "--cpu-prof-dir",
  "--entry",
  "--gateway-runtime",
  "--gateway-cpus",
  "--heap-prof-dir",
  "--log-file",
  "--installed-cohort",
  "--output",
  "--runs",
  "--timeout-ms",
  "--warmup",
  "--fixture-root",
  "--agent-database-mib",
  "--agent-gate-delay-ms",
  "--start-at",
  "--bundled-plugin-fixture",
  "--publication-git-delay-ms",
  "--publication-api-delay-ms",
  "--plugin-migration-fixture",
  "--restart-sessions",
]);

const BASE_CONFIG = BASE_GATEWAY_BENCH_CONFIG;
const LARGE_PLUGIN_MODEL_AGENT_COUNT = 256;
const LARGE_PLUGIN_MODEL_COUNT = 58;
const LARGE_PLUGIN_MODEL_PROVIDER_IDS = ["openai", "google", "minimax"] as const;

function buildLargePluginModelAgentEntries() {
  const model = {
    primary: `${LARGE_PLUGIN_MODEL_PROVIDER_IDS[0]}/model-01`,
    fallbacks: Array.from({ length: LARGE_PLUGIN_MODEL_COUNT - 1 }, (_, offset) => {
      const index = offset + 1;
      const provider = LARGE_PLUGIN_MODEL_PROVIDER_IDS[index % 3];
      return `${provider}/model-${String(index + 1).padStart(2, "0")}`;
    }),
  };
  return Object.fromEntries(
    Array.from({ length: LARGE_PLUGIN_MODEL_AGENT_COUNT }, (_, index) => [
      `agent-${String(index + 1).padStart(4, "0")}`,
      { model },
    ]),
  );
}

function preparedRuntimeConfig(): Record<string, unknown> {
  const model = `${STALLED_CATALOG_PROVIDER_ID}/${STALLED_CATALOG_MODEL_ID}`;
  return {
    ...BASE_CONFIG,
    agents: {
      defaults: {
        model: { primary: model },
        modelPolicy: { allow: [model] },
        models: { [model]: { agentRuntime: { id: "openclaw" } } },
      },
    },
  };
}

const GATEWAY_CASES: readonly GatewayBenchCase[] = [
  {
    id: "teamBoot",
    completionTracePhase: "plugins.runtime-post-bind",
    name: "gateway, 44 startup plugins, eight agents and 10000 sessions",
    agentTopology: "incident-scale",
    pluginActivationOnStartup: true,
    pluginCount: 44,
    runByDefault: false,
    env: { OPENCLAW_SKIP_CHANNELS: "1" },
    config: {
      ...BASE_CONFIG,
      gateway: { ...BASE_CONFIG.gateway, auth: { mode: "token", token: TEAM_BOOT_AUTH_TOKEN } },
      plugins: {
        ...BASE_CONFIG.plugins,
        entries: { ...BASE_CONFIG.plugins.entries, "memory-core": { enabled: false } },
      },
      cron: { enabled: false },
    },
  },
  {
    id: "fleetHistory",
    name: "gateway, first saved chat history across 570 agent stores",
    runByDefault: false,
    config: BASE_CONFIG,
  },
  {
    id: "slowAgentDatabase",
    name: "gateway, one checking agent and four ready agents",
    runByDefault: false,
    config: {
      ...BASE_CONFIG,
      gateway: { ...BASE_CONFIG.gateway, auth: { mode: "token", token: TEAM_BOOT_AUTH_TOKEN } },
      plugins: { enabled: false },
      cron: { enabled: false },
    },
    env: { OPENCLAW_SKIP_CHANNELS: "1" },
  },
  {
    id: "default",
    name: "gateway default",
    config: BASE_CONFIG,
  },
  {
    id: "pluginMetadataMaintenance",
    name: "gateway through post-ready plugin metadata refresh",
    runByDefault: false,
    completionTracePhase: "startup.maintenance.plugin-registry",
    env: { OPENCLAW_SKIP_CHANNELS: "1" },
    config: BASE_CONFIG,
  },
  {
    id: "skipChannels",
    name: "gateway, skip channels",
    env: { OPENCLAW_SKIP_CHANNELS: "1" },
    config: BASE_CONFIG,
  },
  {
    id: "preparedRuntimeCatalogStall",
    name: "gateway, prepared runtime with CPU-stalling live catalog",
    env: { OPENCLAW_SKIP_CHANNELS: "1" },
    providerCatalogStallMs: 2_000,
    config: preparedRuntimeConfig(),
  },
  {
    id: "preparedRuntimeScaleOne",
    name: "gateway, prepared runtime scale with one agent",
    agentTopology: "single",
    completionTracePhase: "sidecars.ready",
    env: { OPENCLAW_SKIP_CHANNELS: "1" },
    providerStaticCatalogModelCount: 64,
    providerStaticCatalogStallMs: 100,
    config: preparedRuntimeConfig(),
  },
  {
    id: "preparedRuntimeScaleMany",
    name: "gateway, prepared runtime scale with 11 shared-workspace agents and one distinct",
    agentTopology: "shared-eleven-plus-distinct-one",
    completionTracePhase: "sidecars.ready",
    env: { OPENCLAW_SKIP_CHANNELS: "1" },
    providerStaticCatalogModelCount: 64,
    providerStaticCatalogStallMs: 100,
    config: preparedRuntimeConfig(),
  },
  {
    id: "oneInternalHook",
    name: "gateway, one configured internal hook",
    env: { OPENCLAW_SKIP_CHANNELS: "1" },
    config: {
      ...BASE_CONFIG,
      hooks: {
        internal: {
          entries: {
            "session-memory": { enabled: true },
          },
        },
      },
    },
  },
  {
    id: "allInternalHooks",
    name: "gateway, all internal hooks",
    env: { OPENCLAW_SKIP_CHANNELS: "1" },
    config: {
      ...BASE_CONFIG,
      hooks: {
        internal: {
          enabled: true,
        },
      },
    },
  },
  {
    id: "fiftyPlugins",
    name: "gateway, 50 manifest plugins",
    env: { OPENCLAW_SKIP_CHANNELS: "1" },
    pluginActivationOnStartup: true,
    pluginCount: 50,
    config: BASE_CONFIG,
  },
  {
    id: "fiftyStartupLazyPlugins",
    name: "gateway, 50 startup-lazy manifest plugins",
    env: { OPENCLAW_SKIP_CHANNELS: "1" },
    pluginActivationOnStartup: false,
    pluginCount: 50,
    config: BASE_CONFIG,
  },
  {
    id: "largePluginModelConfig",
    name: `gateway, ${LARGE_PLUGIN_MODEL_AGENT_COUNT} agents with ${LARGE_PLUGIN_MODEL_COUNT} plugin-owned model refs each`,
    completionTracePhase: "config.snapshot.auto-enable",
    env: { OPENCLAW_SKIP_CHANNELS: "1" },
    runByDefault: false,
    config: {
      ...BASE_CONFIG,
      agents: {
        ownership: "explicit",
        entries: buildLargePluginModelAgentEntries(),
      },
      plugins: {
        enabled: true,
        allow: [...LARGE_PLUGIN_MODEL_PROVIDER_IDS],
      },
    },
  },
  {
    id: "incidentDatabase",
    name: "gateway, incident-scale database",
    incidentFixture: "database",
    runByDefault: false,
    config: BASE_CONFIG,
  },
  {
    id: "incidentNullMetadata",
    name: "gateway, incident-scale NULL metadata repair",
    incidentFixture: "null-metadata",
    runByDefault: false,
    config: BASE_CONFIG,
  },
  {
    id: "incidentWorkspace",
    name: "gateway, incident-scale workspace",
    agentTopology: "incident-scale",
    incidentFixture: "workspace",
    runByDefault: false,
    config: BASE_CONFIG,
  },
  {
    id: "incidentPackagedPlugins",
    name: "gateway, packaged plugin inventory",
    env: { OPENCLAW_DISABLE_BUNDLED_ENTRY_SOURCE_FALLBACK: "1" },
    incidentFixture: "packaged-plugins",
    runByDefault: false,
    config: BASE_CONFIG,
  },
  {
    id: "incidentCombined",
    name: "gateway, incident-scale combined load",
    agentTopology: "incident-scale",
    env: { OPENCLAW_DISABLE_BUNDLED_ENTRY_SOURCE_FALLBACK: "1" },
    incidentFixture: "combined",
    runByDefault: false,
    config: BASE_CONFIG,
  },
] as const;

function resolveCases(caseIds: string[]): GatewayBenchCase[] {
  const defaultCases = GATEWAY_CASES.filter((benchCase) => benchCase.runByDefault !== false);
  return resolveGatewayBenchCases(caseIds, caseIds.length === 0 ? defaultCases : GATEWAY_CASES, {
    allByDefault: true,
    validateDuplicatesFirst: true,
  });
}

// A caller-provided config replaces one case's synthetic config. Flags that seed or
// rewrite config-owned state are rejected so the measured file stays the only source.
const MAX_BENCH_CONFIG_BYTES = 16 * 1024 * 1024;
const CONFIG_OVERRIDE_CONFLICT_FLAGS = [
  "--agent-database-mib",
  "--agent-gate-delay-ms",
  "--bundled-plugin-fixture",
  "--fixture-root",
  "--plugin-migration-fixture",
  "--publication-api-delay-ms",
  "--publication-git-delay-ms",
  "--restart-sessions",
  "--seed-only",
  "--team-scale",
] as const;

function readBenchConfig(configPath: string): {
  config: Record<string, unknown>;
  resolvedPath: string;
} {
  const resolvedPath = path.resolve(configPath);
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(resolvedPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new CliArgumentError(
        `--config could not be inspected (${resolvedPath}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    throw new CliArgumentError(`--config file not found: ${resolvedPath}`);
  }
  if (!stats.isFile()) {
    throw new CliArgumentError(`--config must be a file: ${resolvedPath}`);
  }
  if (stats.size > MAX_BENCH_CONFIG_BYTES) {
    throw new CliArgumentError("--config must not exceed 16 MiB");
  }
  let raw: string;
  try {
    raw = readFileSync(resolvedPath, "utf8");
  } catch (error) {
    throw new CliArgumentError(
      `--config could not be read (${resolvedPath}): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let parsed: unknown;
  try {
    // PowerShell 5.1 writes a UTF-8 BOM by default; Windows configs commonly have one.
    parsed = JSON.parse(raw.replace(/^\uFEFF/u, ""));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliArgumentError(`--config is not valid JSON (${resolvedPath}): ${detail}`);
  }
  if (!isRecord(parsed)) {
    throw new CliArgumentError(`--config must contain a JSON object: ${resolvedPath}`);
  }
  const validated = validateConfigObjectRaw(parsed);
  if (!validated.ok) {
    throw new CliArgumentError(
      `--config is invalid (${resolvedPath}): ${validated.issues.map((issue) => issue.path).join(", ")}`,
    );
  }
  return { config: validated.config as unknown as Record<string, unknown>, resolvedPath };
}

function parseOptions(argv: string[] = process.argv.slice(2)): CliOptions {
  const flags = parseCliArgs(argv, {
    booleanFlags: BOOLEAN_FLAGS,
    repeatableValueFlags: new Set(["--case"]),
    valueFlags: VALUE_FLAGS,
  });
  const installedCohort = flags.get("--installed-cohort")?.[0];
  const installedChild = flags.has("--installed-child");
  const installedCpuDiagnostic = flags.has("--installed-cpu-diagnostic");
  if (installedChild && !installedCohort) {
    throw new CliArgumentError("--installed-child requires --installed-cohort");
  }
  if (installedCpuDiagnostic && !installedCohort) {
    throw new CliArgumentError("--installed-cpu-diagnostic requires --installed-cohort");
  }
  if (installedCohort) {
    for (const flag of [
      "--case",
      "--config",
      "--entry",
      "--gateway-runtime",
      "--gateway-cpus",
      "--runs",
      "--warmup",
      "--cpu-prof-dir",
      "--heap-prof-dir",
      "--log-file",
      "--timeout-ms",
      "--exit-listeners",
      "--assert-exit-listeners",
    ]) {
      if (argv.includes(flag)) {
        throw new CliArgumentError(`${flag} is not supported with --installed-cohort`);
      }
    }
    if (!flags.get("--output")?.[0]) {
      throw new CliArgumentError("--installed-cohort requires --output");
    }
  }
  let cases = installedCohort ? [] : resolveCases(flags.get("--case") ?? []);
  const logFile = resolveOutputPath(flags.get("--log-file")?.[0]);
  if (logFile) {
    cases = cases.map((benchCase) => ({
      ...benchCase,
      config: {
        ...benchCase.config,
        logging: { file: path.resolve(logFile) },
      },
    }));
  }
  if (cases.length === 1 && cases[0]?.id === "teamBoot" && flags.has("--agent-database-mib")) {
    cases = [
      {
        ...cases[0],
        agentDatabaseMib: parseNonNegativeInt(
          flags.get("--agent-database-mib")?.[0],
          0,
          "--agent-database-mib",
        ),
      },
    ];
  }
  if (flags.has("--team-scale")) {
    if (cases.length !== 1 || cases[0]?.id !== "teamBoot") {
      throw new CliArgumentError("--team-scale requires --case teamBoot");
    }
    cases = [{ ...cases[0], teamScale: true, pluginCount: 46 }];
  }
  if (flags.has("--held-agent-schema")) {
    if (cases.length !== 1 || cases[0]?.id !== "teamBoot") {
      throw new CliArgumentError("--held-agent-schema requires --case teamBoot");
    }
    cases = [{ ...cases[0], heldAgentSchema: true }];
  }
  if (flags.has("--restart-sessions")) {
    if (cases.length !== 1 || cases[0]?.id !== "teamBoot") {
      throw new CliArgumentError("--restart-sessions requires --case teamBoot");
    }
    const restartSessions = parsePositiveInt(
      flags.get("--restart-sessions")?.[0],
      9,
      "--restart-sessions",
    );
    if (restartSessions + STARTUP_RESUME_SKIPPED > 1250) {
      throw new CliArgumentError(
        "--restart-sessions plus skipped rows must fit the 1250-session agent",
      );
    }
    cases = [
      { ...cases[0], restartSessions, config: { ...cases[0].config, ...startupResumeConfig() } },
    ];
  }
  if (flags.has("--plugin-migration-fixture")) {
    const pluginMigrationFixture = flags.get("--plugin-migration-fixture")?.[0];
    if (
      cases.length !== 1 ||
      cases[0]?.id !== "teamBoot" ||
      (pluginMigrationFixture !== "pending" && pluginMigrationFixture !== "deferred")
    ) {
      throw new CliArgumentError(
        "--plugin-migration-fixture requires --case teamBoot and pending or deferred",
      );
    }
    cases = [{ ...cases[0], pluginMigrationFixture }];
  }
  if (flags.has("--publication-git-delay-ms")) {
    if (cases.length !== 1 || cases[0]?.id !== "teamBoot" || process.platform === "win32") {
      throw new CliArgumentError("--publication-git-delay-ms requires --case teamBoot on POSIX");
    }
    const publicationGitDelayMs = parsePositiveInt(
      flags.get("--publication-git-delay-ms")?.[0],
      10_000,
      "--publication-git-delay-ms",
    );
    if (publicationGitDelayMs > 30_000) {
      throw new CliArgumentError("--publication-git-delay-ms must not exceed 30000");
    }
    cases = [{ ...cases[0], publicationGitDelayMs }];
  }
  if (flags.has("--publication-api-delay-ms")) {
    if (
      cases.length !== 1 ||
      cases[0]?.id !== "teamBoot" ||
      process.platform === "win32" ||
      flags.has("--publication-git-delay-ms")
    ) {
      throw new CliArgumentError(
        "--publication-api-delay-ms requires --case teamBoot on POSIX without --publication-git-delay-ms",
      );
    }
    const publicationApiDelayMs = parsePositiveInt(
      flags.get("--publication-api-delay-ms")?.[0],
      500,
      "--publication-api-delay-ms",
    );
    if (publicationApiDelayMs < 200 || publicationApiDelayMs > 800) {
      throw new CliArgumentError("--publication-api-delay-ms must be between 200 and 800");
    }
    cases = [{ ...cases[0], publicationApiDelayMs }];
  }
  const bundledPluginFixturePath = flags.get("--bundled-plugin-fixture")?.[0];
  if (bundledPluginFixturePath !== undefined) {
    if (cases.length !== 1 || cases[0]?.id !== "teamBoot") {
      throw new CliArgumentError("--bundled-plugin-fixture requires --case teamBoot only");
    }
    const value: unknown = JSON.parse(readFileSync(bundledPluginFixturePath, "utf8"));
    if (
      !isRecord(value) ||
      Object.keys(value).some(
        (key) => !["plugins", "models", "tools", "channels", "secrets"].includes(key),
      )
    ) {
      throw new CliArgumentError(
        "--bundled-plugin-fixture may configure only plugins, models, tools, channels, and secrets",
      );
    }
    const validated = validateConfigObjectRaw(value);
    if (!validated.ok) {
      throw new CliArgumentError(
        `--bundled-plugin-fixture has invalid config: ${validated.issues.map((issue) => issue.path).join(", ")}`,
      );
    }
    const bundledPluginIds = validated.config.plugins?.allow ?? [];
    if (
      bundledPluginIds.length === 0 ||
      bundledPluginIds.length > cases[0].pluginCount! ||
      bundledPluginIds.some((id) => !id.trim()) ||
      new Set(bundledPluginIds).size !== bundledPluginIds.length ||
      validated.config.plugins?.load !== undefined
    ) {
      throw new CliArgumentError(
        "--bundled-plugin-fixture requires 1–44 unique plugins.allow IDs and no plugins.load paths",
      );
    }
    const { plugins, models, tools, channels, secrets } = validated.config;
    cases = [{ ...cases[0], bundledPluginFixture: { plugins, models, tools, channels, secrets } }];
  }
  if (
    cases[0]?.pluginMigrationFixture &&
    (cases[0].bundledPluginFixture?.plugins?.allow?.length ?? 0) >= cases[0].pluginCount!
  ) {
    throw new CliArgumentError("--plugin-migration-fixture requires a synthetic plugin slot");
  }
  const configPath = flags.get("--config")?.[0];
  if (configPath !== undefined) {
    if (cases.length !== 1) {
      throw new CliArgumentError("--config requires exactly one --case");
    }
    for (const flag of CONFIG_OVERRIDE_CONFLICT_FLAGS) {
      if (flags.has(flag)) {
        throw new CliArgumentError(`${flag} is not supported with --config`);
      }
    }
    const loaded = readBenchConfig(configPath);
    cases = [
      {
        id: "customConfig",
        name: `gateway with config ${path.basename(loaded.resolvedPath)}`,
        config: loaded.config,
        configSource: loaded.resolvedPath,
      },
    ];
  }
  return {
    ...parseGatewayBenchRuntimeOptions(flags),
    cases,
    cpuProfDir: flags.get("--cpu-prof-dir")?.[0],
    entry: resolveGatewayBenchEntry(flags.get("--entry")?.[0], DEFAULT_ENTRY),
    heapProfDir: flags.get("--heap-prof-dir")?.[0],
    exitListeners: flags.has("--exit-listeners") || flags.has("--assert-exit-listeners"),
    assertExitListeners: flags.has("--assert-exit-listeners"),
    installedCohort,
    installedChild,
    installedCpuDiagnostic,
    json: flags.has("--json"),
    output: resolveOutputPath(flags.get("--output")?.[0]),
    runs: parsePositiveInt(flags.get("--runs")?.[0], DEFAULT_RUNS, "--runs"),
    timeoutMs: parsePositiveInt(flags.get("--timeout-ms")?.[0], DEFAULT_TIMEOUT_MS, "--timeout-ms"),
    warmup: parseNonNegativeInt(flags.get("--warmup")?.[0], DEFAULT_WARMUP, "--warmup"),
    fixtureRoot: flags.get("--fixture-root")?.[0],
    seedOnly: flags.has("--seed-only"),
    snapshotCounts: flags.has("--snapshot-counts"),
    moduleCounts: flags.has("--module-counts"),
    agentDatabaseMib: parseNonNegativeInt(
      flags.get("--agent-database-mib")?.[0],
      512,
      "--agent-database-mib",
    ),
    agentGateDelayMs: parseNonNegativeInt(
      flags.get("--agent-gate-delay-ms")?.[0],
      10_000,
      "--agent-gate-delay-ms",
    ),
    startAt: flags.has("--start-at")
      ? parsePositiveInt(flags.get("--start-at")?.[0], 0, "--start-at")
      : undefined,
  };
}

function printUsage(): void {
  console.log(`OpenClaw Gateway startup benchmark

Usage:
  pnpm test:startup:gateway -- [options]
  node --import tsx scripts/bench-gateway-startup.ts [options]

Options:
  --case <id>          Specific case id to run; repeatable
  --config <path>      Measure one caller-provided config JSON instead of a case config
  --entry <path>       Gateway CLI entry file (default: ${DEFAULT_ENTRY})
  --gateway-runtime <path> Gateway executable (default: the benchmark runtime)
  --gateway-cpus <list> Linux Gateway-only CPU affinity (comma-separated CPU numbers)
  --runs <n>           Measured runs per case (default: ${DEFAULT_RUNS})
  --warmup <n>         Warmup runs per case (default: ${DEFAULT_WARMUP})
  --timeout-ms <ms>    Per-run timeout (default: ${DEFAULT_TIMEOUT_MS})
  --cpu-prof-dir <dir> Write one V8 CPU profile per run
  --heap-prof-dir <dir> Sample main-thread allocations through /readyz, including collected objects
  --exit-listeners     Trace every main-thread exit registration and warning through startup
  --assert-exit-listeners Fail if startup exceeds the default exit-listener limit (implies tracing)
  --installed-cohort <path> Measure one fresh installed startup and eight retained-state restarts
  --installed-cpu-diagnostic Profile one established startup after an unprofiled fresh prime; requires --installed-cohort
  --output <path>      Write machine-readable JSON to a file
  --json               Emit machine-readable JSON
  --help, -h           Show this text
  --fixture-root <path> Prepared teamBoot or slowAgentDatabase fixture (requires --runs 1 --warmup 0)
  --snapshot-counts   Count private SQLite staging directories/bytes and retain full Gateway output
  --module-counts     Count loaded module files at listener log and completion (diagnostic pass)
  --log-file <path>   Use an explicit isolated logfile when fixture ancestors cannot host default logs
  --seed-only         Create a new --fixture-root without launching a Gateway
  --bundled-plugin-fixture <path> Synthetic plugins/models/tools/channels/secrets config for teamBoot
  --plugin-migration-fixture <status> Seed a pending or deferred config-only teamBoot obligation
  --team-scale                   Seed 46 plugins, 12 GiB shared/35 GiB agent data and 62k workspace files
  --held-agent-schema            Add a retained schema-41 agent, historical ACP binding and empty agent directories
  --restart-sessions <n> Resume n interrupted sessions plus 155 stale runs; probe startup reads
  --publication-git-delay-ms <n> Seed one pending teamBoot publication with a slow local Git read (1–30000)
  --publication-api-delay-ms <n> Recover four historical publications through delayed mock GitHub reads (200–800)
  --agent-database-mib <n> Slow-agent cache payload (default: 512), or teamBoot total transcript database size
  --agent-gate-delay-ms <n> Benchmark-only delay before the real integrity scan (default: 10000)
  --start-at <epoch-ms> Synchronize prepared fixture startup with a concurrent comparison

Case ids:
  ${GATEWAY_CASES.map((benchCase) => `${benchCase.id} (${benchCase.name})`).join("\n  ")}
`);
}

function summarizeCase(benchCase: GatewayBenchCase, samples: GatewaySample[]) {
  const startupTrace = summarizeTraceStats(samples, (sample) => sample.startupTrace);
  const summarize = (read: (sample: GatewaySample) => number | null) =>
    summarizeNumbers(
      samples.map(read).filter((value): value is number => typeof value === "number"),
    );
  return {
    id: benchCase.id,
    name: benchCase.name,
    ...(benchCase.configSource ? { configSource: benchCase.configSource } : {}),
    ...(benchCase.id === "teamBoot"
      ? {
          expectedPluginCount: benchCase.pluginCount ?? 44,
          pluginMigrationFixture: benchCase.pluginMigrationFixture,
          bundledPluginIds: benchCase.bundledPluginFixture?.plugins?.allow ?? [],
          publicationGitDelayMs: benchCase.publicationGitDelayMs,
          publicationApiDelayMs: benchCase.publicationApiDelayMs,
          restartSessions: benchCase.restartSessions,
        }
      : {}),
    samples,
    summary: {
      completionMs: summarize((sample) => sample.completionMs),
      firstOutputMs: summarize((sample) => sample.firstOutputMs),
      firstConnectMs: summarize((sample) => sample.firstSessionRpc.connectMs),
      firstSessionRpcMs: summarize((sample) => sample.firstSessionRpc.ms),
      cpuCoreRatio: summarize((sample) => sample.cpuCoreRatio),
      cpuMs: summarize((sample) => sample.cpuMs),
      gatewayReadyLogMs: summarize((sample) => sample.gatewayReadyLogMs),
      healthzMs: summarize((sample) => sample.healthz.ms),
      httpListenLogMs: summarize((sample) => sample.httpListenLogMs),
      maxRssMb: summarize((sample) => sample.maxRssMb),
      readyzMs: summarize((sample) => sample.readyz.ms),
      shutdownMs: summarize((sample) => sample.shutdownMs),
      startupTrace,
    },
  };
}

function collectResultFailures(
  results: CaseResult[],
  assertExitListeners = false,
): BenchmarkFailure[] {
  const failures: BenchmarkFailure[] = [];
  for (const result of results) {
    result.samples.forEach((sample, index) => {
      const missing: string[] = [];
      if (sample.healthz.status !== 200 || sample.healthz.ms == null) {
        missing.push("/healthz");
      }
      if (sample.readyz.status !== 200 || sample.readyz.ms == null) {
        missing.push("/readyz");
      }
      if (sample.firstSessionRpc.ms == null) {
        missing.push(result.id === "fleetHistory" ? "chat.history" : "sessions.list");
      }
      if (sample.completionMs == null) {
        missing.push("completion");
      }
      if (sample.cpuMs == null || sample.cpuCoreRatio == null) {
        missing.push("cpu");
      }
      if (sample.maxRssMb == null) {
        missing.push("rss");
      }
      if (
        result.publicationGitDelayMs !== undefined &&
        (!sample.publicationRecovery ||
          sample.publicationRecovery.delayMs !== result.publicationGitDelayMs ||
          sample.publicationRecovery.releasedAtMs - sample.publicationRecovery.startedAtMs <
            result.publicationGitDelayMs)
      ) {
        missing.push("pending publication reached and completed its delayed Git read");
      }
      if (
        result.publicationApiDelayMs !== undefined &&
        (sample.publicationApi?.receipts.length !== 4 ||
          sample.publicationApi.receipts.some(
            (row) => row.status !== "published" || !row.pull_request_url,
          ) ||
          sample.publicationApi.calls.filter((call) => call.endpoint.endsWith("/pulls")).length !==
            4)
      ) {
        missing.push(
          "four historical publications confirmed through mock GitHub and durable receipts",
        );
      }
      if (
        result.restartSessions !== undefined &&
        (sample.restartRecovery?.resumed !== result.restartSessions ||
          sample.restartRecovery.skipped !== STARTUP_RESUME_SKIPPED ||
          sample.restartRecovery.inferenceMs.length !== result.restartSessions ||
          sample.restartRecovery.errors.length ||
          !sample.startupReads ||
          Object.values(sample.startupReads.methods).some(
            (read) => read.firstSuccessMs === undefined || read.errors.length,
          ))
      ) {
        missing.push("restart admission/inference and successful startup read RPCs");
      }
      if (result.id === "slowAgentDatabase") {
        if (
          SLOW_DATABASE_AGENT_IDS.some((agentId) => sample.agentRecoveryMs?.[agentId] === undefined)
        ) {
          missing.push("per-agent database admission");
        }
        if (sample.integrityGateMs?.["gate-passed"] === undefined) {
          missing.push("full integrity scan");
        }
      }
      if (assertExitListeners) {
        if (!sample.exitListeners) {
          missing.push("exit-listener capture");
        } else if (sample.exitListeners.peak > sample.exitListeners.defaultLimit) {
          failures.push({
            id: result.id,
            reason: `exit listeners peaked at ${sample.exitListeners.peak} (default limit ${sample.exitListeners.defaultLimit})`,
            sampleIndex: index + 1,
          });
        }
      }
      if (missing.length > 0) {
        failures.push({
          id: result.id,
          reason: `missing ${missing.join(", ")}`,
          sampleIndex: index + 1,
        });
        return;
      }
      if (result.id === "teamBoot") {
        const expectedMigrations = result.pluginMigrationFixture ? 1 : 0;
        if (
          sample.pluginMigration?.total !== expectedMigrations ||
          sample.pluginMigration.completed !== expectedMigrations ||
          sample.pluginMigration.warnings !== 0
        ) {
          failures.push({
            id: result.id,
            reason:
              "plugin migration confirmation did not settle the synthetic obligations cleanly",
            sampleIndex: index + 1,
          });
        }
      }
      if (result.expectedPluginCount !== undefined) {
        const inventory = /http server listening \((\d+) plugins?: ([^;)]+)/u.exec(
          sample.httpListenLogLine ?? "",
        );
        const loadedIds = new Set(inventory?.[2]?.split(", ") ?? []);
        const missingBundled = result.bundledPluginIds?.filter((id) => !loadedIds.has(id)) ?? [];
        if (
          Number(inventory?.[1]) !== result.expectedPluginCount ||
          loadedIds.size !== result.expectedPluginCount ||
          missingBundled.length > 0
        ) {
          failures.push({
            id: result.id,
            reason: `plugin inventory mismatch: expected ${result.expectedPluginCount}, observed ${inventory?.[1] ?? "unreported"}; missing bundled: ${missingBundled.join(", ") || "none"}`,
            sampleIndex: index + 1,
          });
        }
      }
      if (result.id === "slowAgentDatabase") {
        const gatePassed = sample.integrityGateMs!["gate-passed"]!;
        for (const agentId of SLOW_DATABASE_AGENT_IDS) {
          const admitted = sample.agentRecoveryMs![agentId]!;
          const slow = agentId === "bench-slow";
          if (slow ? admitted <= gatePassed : admitted >= gatePassed) {
            failures.push({
              id: result.id,
              reason: `${agentId} database read completed at ${admitted.toFixed(1)}ms; must complete ${slow ? "after" : "before"} integrity gate passed at ${gatePassed.toFixed(1)}ms`,
              sampleIndex: index + 1,
            });
          }
        }
        if (sample.agentDatabaseAdmissionErrors !== 0) {
          failures.push({
            id: result.id,
            reason: `database admission errors: ${sample.agentDatabaseAdmissionErrors ?? "missing count"}`,
            sampleIndex: index + 1,
          });
        }
      }
      if (sample.exitedBeforeTeardown === true) {
        failures.push({
          id: result.id,
          reason:
            sample.signal == null
              ? `child exited ${sample.exitCode ?? "before teardown"}`
              : `child exited by ${sample.signal}`,
          sampleIndex: index + 1,
        });
      } else if (
        result.id === "teamBoot" &&
        (sample.shutdownForced || sample.exitCode !== 0 || sample.signal !== null)
      ) {
        failures.push({
          id: result.id,
          reason: `unclean shutdown (exitCode=${sample.exitCode}, signal=${sample.signal}, forced=${sample.shutdownForced})`,
          sampleIndex: index + 1,
        });
      }
    });
    if (result.id !== "incidentCombined") {
      continue;
    }
    for (const [probe, stats, limit] of [
      ["/healthz", result.summary.healthzMs, INCIDENT_COMBINED_HEALTHZ_P95_MAX_MS],
      ["/readyz", result.summary.readyzMs, INCIDENT_COMBINED_READYZ_P95_MAX_MS],
    ] as const) {
      const p95 = stats?.p95;
      if (p95 == null || p95 >= limit) {
        failures.push({
          id: result.id,
          reason: `${probe} p95 ${p95 == null ? "missing" : formatMs(p95)} must be under ${formatMs(limit)}`,
          sampleIndex: 0,
        });
      }
    }
  }
  return failures;
}

function printBenchmarkFailures(failures: BenchmarkFailure[]): void {
  if (failures.length === 0) {
    return;
  }
  console.error(
    `[gateway-startup-bench] failed: ${failures.length} sample(s) did not satisfy startup or lifecycle checks`,
  );
  for (const failure of failures.slice(0, 8)) {
    console.error(
      `[gateway-startup-bench] ${failure.id} ${failure.sampleIndex ? `run ${failure.sampleIndex}` : "summary"}: ${failure.reason}`,
    );
  }
  if (failures.length > 8) {
    console.error(`[gateway-startup-bench] ${failures.length - 8} more sample failure(s) omitted`);
  }
}

function formatRatio(value: number | null): string {
  if (value == null) {
    return "n/a";
  }
  return value.toFixed(3);
}

async function waitForStartupTracePhase(params: {
  deadlineAt: number;
  isDone: () => boolean;
  phase: string;
  startupTrace: Record<string, number>;
}): Promise<number | null> {
  const totalKey = `${params.phase}.total`;
  while (performance.now() < params.deadlineAt) {
    if (Object.hasOwn(params.startupTrace, totalKey)) {
      return params.startupTrace[totalKey] ?? null;
    }
    if (params.isDone()) {
      return null;
    }
    await delay(25);
  }
  return null;
}

function buildBenchAgentList(
  root: string,
  topology: GatewayBenchCase["agentTopology"],
): Array<{ id: string; workspace: string }> | undefined {
  if (!topology) {
    return undefined;
  }
  const sharedWorkspace = path.join(root, "shared-workspace");
  const distinctWorkspace = path.join(root, "distinct-workspace");
  mkdirSync(sharedWorkspace, { recursive: true });
  if (topology === "single") {
    return [{ id: "main", workspace: sharedWorkspace }];
  }
  if (topology === "incident-scale") {
    return Array.from({ length: 8 }, (_, index) => ({
      id: `incident-agent-${String(index + 1).padStart(2, "0")}`,
      workspace: path.join(root, "workspaces", `agent-${String(index + 1).padStart(2, "0")}`),
    }));
  }
  mkdirSync(distinctWorkspace, { recursive: true });
  return Array.from({ length: 12 }, (_, index) => ({
    id: `agent-${String(index + 1).padStart(2, "0")}`,
    workspace: index === 11 ? distinctWorkspace : sharedWorkspace,
  }));
}

const INCIDENT_AUDIT_ROW_COUNT = 200_000;
const INCIDENT_WORKSPACE_FILE_BYTES = 10 * 1024;
const INCIDENT_WORKSPACE_FILE_COUNT = 80_000;
const INCIDENT_WORKSPACE_COUNT = 8;
const INCIDENT_WORKSPACE_FILES_PER_DIRECTORY = 1_000;

type IncidentFixtureOptions = {
  auditRowCount?: number;
  kind: NonNullable<GatewayBenchCase["incidentFixture"]>;
  workspaceFileBytes?: number;
  workspaceFileCount?: number;
};

function fixtureIncludesDatabase(kind: IncidentFixtureOptions["kind"]): boolean {
  return kind === "combined" || kind === "database" || kind === "null-metadata";
}

function fixtureIncludesWorkspace(kind: IncidentFixtureOptions["kind"]): boolean {
  return kind === "combined" || kind === "workspace";
}

function fixtureIncludesNullMetadata(kind: IncidentFixtureOptions["kind"]): boolean {
  return kind === "combined" || kind === "null-metadata";
}

function fixtureIncludesPackagedPlugins(kind: IncidentFixtureOptions["kind"]): boolean {
  return kind === "combined" || kind === "packaged-plugins";
}

function listIncidentPackagedPluginArtifacts(env = process.env): string[] {
  return listBundledPluginPackArtifacts({
    env: { ...env, OPENCLAW_BUNDLED_PLUGIN_BUILD_IDS: undefined },
  });
}

function assertIncidentPackagedPluginInventory(): void {
  const missing = listIncidentPackagedPluginArtifacts().filter(
    (artifact) => !existsSync(path.resolve(process.cwd(), artifact)),
  );
  if (missing.length > 0) {
    throw new Error(
      `Incident packaged-plugin benchmark requires a built plugin inventory; ${missing.length} required artifact(s) are missing. Run pnpm build first.`,
    );
  }
}

function createIncidentWorkspaces(root: string, options: IncidentFixtureOptions): void {
  if (!fixtureIncludesWorkspace(options.kind)) {
    return;
  }
  const fileCount = options.workspaceFileCount ?? INCIDENT_WORKSPACE_FILE_COUNT;
  const fileBytes = options.workspaceFileBytes ?? INCIDENT_WORKSPACE_FILE_BYTES;
  const contents = Buffer.alloc(fileBytes, "x");
  for (let index = 0; index < fileCount; index += 1) {
    const workspaceIndex = index % INCIDENT_WORKSPACE_COUNT;
    const directoryIndex = Math.floor(index / INCIDENT_WORKSPACE_FILES_PER_DIRECTORY);
    const directory = path.join(
      root,
      "workspaces",
      `agent-${String(workspaceIndex + 1).padStart(2, "0")}`,
      "incident-artifacts",
      `batch-${String(directoryIndex).padStart(3, "0")}`,
    );
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, `artifact-${String(index).padStart(6, "0")}.bin`), contents);
  }
}

function seedIncidentAuditRows(database: import("node:sqlite").DatabaseSync, count: number): void {
  const payload = `fixture:${"x".repeat(1024)}`;
  const insert = database.prepare(
    `INSERT INTO audit_events (
       event_id, source_id, source_sequence, occurred_at, kind, action, status, actor_type,
       actor_id, agent_id, session_key, run_id, channel, target_ref
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  database.exec("BEGIN IMMEDIATE;");
  try {
    for (let index = 0; index < count; index += 1) {
      const id = `incident-audit-${String(index).padStart(8, "0")}`;
      insert.run(
        id,
        `source-${id}`,
        index + 1,
        1_750_000_000_000 + index,
        "gateway.admission",
        "accepted",
        "ok",
        "system",
        "incident-fixture",
        "incident-agent-01",
        "agent:incident-agent-01:main",
        `run-${id}`,
        "fixture",
        payload,
      );
    }
    database.exec("COMMIT;");
  } catch (error) {
    database.exec("ROLLBACK;");
    throw error;
  }
  // Retain half the rows after a large write so the fixture keeps the incident's
  // high freelist pressure without storing any customer content.
  database.prepare("DELETE FROM audit_events WHERE source_sequence % 2 = 0").run();
}

async function writeIncidentFixture(root: string, options: IncidentFixtureOptions): Promise<void> {
  createIncidentWorkspaces(root, options);
  if (!fixtureIncludesDatabase(options.kind)) {
    return;
  }
  const env = { OPENCLAW_STATE_DIR: path.join(root, "state") };
  const [{ DatabaseSync }, agentDatabase, stateDatabase] = await Promise.all([
    import("node:sqlite"),
    import("../src/state/openclaw-agent-db.js"),
    import("../src/state/openclaw-state-db.js"),
  ]);
  const state = stateDatabase.openOpenClawStateDatabase({ env });
  const agents = Array.from({ length: INCIDENT_WORKSPACE_COUNT }, (_, index) =>
    agentDatabase.openOpenClawAgentDatabase({
      agentId: `incident-agent-${String(index + 1).padStart(2, "0")}`,
      env,
    }),
  );
  const statePath = state.path;
  const agentPaths = agents.map((agent) => agent.path);
  try {
    state.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    agents.forEach((agent) => agent.db.exec("PRAGMA wal_checkpoint(TRUNCATE);"));
  } finally {
    agentDatabase.closeOpenClawAgentDatabasesForTest();
    stateDatabase.closeOpenClawStateDatabaseForTest();
  }
  const stateHandle = new DatabaseSync(statePath);
  try {
    seedIncidentAuditRows(stateHandle, options.auditRowCount ?? INCIDENT_AUDIT_ROW_COUNT);
    if (fixtureIncludesNullMetadata(options.kind)) {
      stateHandle
        .prepare("UPDATE schema_meta SET app_version = NULL WHERE meta_key = 'primary'")
        .run();
    }
    stateHandle.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } finally {
    stateHandle.close();
  }
  if (!fixtureIncludesNullMetadata(options.kind)) {
    return;
  }
  for (const agentPath of agentPaths) {
    const agent = new DatabaseSync(agentPath);
    try {
      agent.prepare("UPDATE schema_meta SET app_version = NULL WHERE meta_key = 'primary'").run();
      agent.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } finally {
      agent.close();
    }
  }
}

async function withGatewayBenchRoot<T>(run: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(path.join(tmpdir(), "openclaw-gateway-bench-"));
  try {
    return await run(root);
  } finally {
    rmSync(root, { force: true, maxRetries: 3, recursive: true, retryDelay: 100 });
  }
}

function writeConfig(root: string, benchCase: GatewayBenchCase): string {
  const fixture = benchCase.bundledPluginFixture;
  const bundledPluginIds = fixture?.plugins?.allow ?? [];
  const hasCatalogFixture =
    benchCase.providerCatalogStallMs !== undefined ||
    benchCase.providerStaticCatalogStallMs !== undefined;
  const pluginCount = hasCatalogFixture
    ? 1
    : (benchCase.pluginCount ?? 0) - bundledPluginIds.length;
  const pluginFixtures = pluginCount
    ? writePluginFixtures(root, {
        activationOnStartup: hasCatalogFixture ? true : benchCase.pluginActivationOnStartup,
        count: pluginCount,
        providerCatalogStallMs: benchCase.providerCatalogStallMs,
        providerStaticCatalogModelCount: benchCase.providerStaticCatalogModelCount,
        providerStaticCatalogStallMs: benchCase.providerStaticCatalogStallMs,
      })
    : null;
  if (benchCase.pluginMigrationFixture) {
    const pluginRoot = path.join(root, "plugins", "bench-plugin-01");
    const manifestPath = path.join(pluginRoot, "openclaw.plugin.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    writeFileSync(
      manifestPath,
      `${JSON.stringify({ ...manifest, doctorContract: { stateMigrations: [] } }, null, 2)}\n`,
    );
    writeFileSync(
      path.join(pluginRoot, "doctor-contract-api.cjs"),
      "module.exports = { stateMigrations: [] };\n",
    );
  }
  const agentList =
    benchCase.id === "slowAgentDatabase"
      ? SLOW_DATABASE_AGENT_IDS.map((id) => ({ id, workspace: path.join(root, "workspace", id) }))
      : buildBenchAgentList(root, benchCase.agentTopology);
  const plugins = benchCase.config.plugins as OpenClawConfig["plugins"];
  const config = fixture
    ? {
        ...benchCase.config,
        ...fixture,
        plugins: {
          ...plugins,
          ...fixture.plugins,
          entries: {
            ...plugins?.entries,
            ...fixture.plugins?.entries,
            ...Object.fromEntries(
              bundledPluginIds.map((id) => [
                id,
                { ...fixture.plugins?.entries?.[id], enabled: true },
              ]),
            ),
          },
        },
      }
    : benchCase.config;
  return writeGatewayBenchConfig(root, config, { agentList, pluginFixtures });
}

const SLOW_DATABASE_AGENT_IDS = [
  "bench-fast-01",
  "bench-fast-02",
  "bench-fast-03",
  "bench-fast-04",
  "bench-slow",
] as const;

async function seedTeamBootPublication(
  root: string,
  delayMs: number,
  agentId: string,
  api = false,
  index = 0,
) {
  const [
    { resolveExecutablePath },
    { insertRegistryWorktreeInDatabase },
    { resolveRepositoryIdentity },
    stateDb,
    agentDb,
    { writeSessionEntry },
    {
      insertGitHubPublicationRequest,
      claimGitHubPublicationExecutionInDatabase,
      createGitHubPublicationExecutionStoreInDatabase,
    },
    { digestGitHubPublicationRequest },
  ] = await Promise.all([
    import("../src/infra/executable-path.js"),
    import("../src/agents/worktrees/registry-run-end.worker.js"),
    import("../src/agents/worktrees/repository-paths.js"),
    import("../src/state/openclaw-state-db.js"),
    import("../src/state/openclaw-agent-db.js"),
    import("../src/config/sessions/session-accessor.sqlite-entry-store.js"),
    import("../src/gateway/github-publication-store.worker.js"),
    import("../src/gateway/github-publication-receipt.js"),
  ]);
  const gitPath = resolveExecutablePath("git");
  if (!gitPath) {
    throw new Error("The pending-publication fixture requires Git");
  }
  const suffix = api ? `-${index}` : "";
  const repoRoot = path.join(root, `publication-repository${suffix}`);
  const worktreePath = path.join(root, `publication-worktree${suffix}`);
  const branch = `bench-publication${suffix}`;
  const git = (...args: string[]) => execFileSync(gitPath, args, { stdio: "pipe" });
  git("init", "--initial-branch=main", repoRoot);
  git(
    "-C",
    repoRoot,
    "-c",
    "user.name=Startup Benchmark",
    "-c",
    "user.email=startup-benchmark@example.invalid",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "--allow-empty",
    "--message",
    "test: seed synthetic publication workspace",
  );
  git("-C", repoRoot, "worktree", "add", "-b", branch, worktreePath);
  if (api) {
    git("-C", repoRoot, "remote", "add", "origin", "https://github.com/synthetic/startup.git");
  }
  const repository = await resolveRepositoryIdentity(repoRoot);
  const sessionKey = `agent:${agentId}:bench-${index}`;
  const sessionId = `team-boot-${agentId}-${index}`;
  const requestId = `startup-publication${suffix}`;
  const sourceHeadCommit = git("-C", worktreePath, "rev-parse", "HEAD").toString().trim();
  const workspaceTree = git("-C", worktreePath, "rev-parse", "HEAD^{tree}").toString().trim();
  if (api) {
    git(
      "-C",
      worktreePath,
      "-c",
      "user.name=Startup Benchmark",
      "-c",
      "user.email=startup-benchmark@example.invalid",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "--allow-empty",
      "--message",
      `test: synthetic published commit\n\nOpenClaw-Publication: ${requestId}`,
    );
  }
  const headCommit = git("-C", worktreePath, "rev-parse", "HEAD").toString().trim();
  const now = api ? Date.now() : Date.parse("2026-10-19T00:00:00Z");
  const worktree = {
    id: `startup-publication-worktree${suffix}`,
    name: "Synthetic publication workspace",
    path: worktreePath,
    repoRoot: repository.repoRoot,
    repoFingerprint: repository.fingerprint,
    branch,
    baseRef: "main",
    ownerKind: "session" as const,
    ownerId: sessionKey,
    createdAt: now,
    lastActiveAt: now,
  };
  agentDb.runOpenClawAgentWriteTransaction(
    (database) => {
      writeSessionEntry(database, sessionKey, {
        sessionId,
        updatedAt: now,
        label: `Synthetic startup session ${index}`,
        visibility: "shared",
        worktree: { id: worktree.id, branch, repoRoot: worktree.repoRoot },
        spawnedCwd: worktreePath,
      });
    },
    { agentId },
  );
  stateDb.runOpenClawStateWriteTransaction((database) => {
    const { db } = database;
    insertRegistryWorktreeInDatabase(db, { record: worktree, provisionedPaths: [] });
    const request = { sessionKey, agentId, idempotencyKey: requestId, draft: false };
    insertGitHubPublicationRequest(db, {
      request,
      requestId,
      requestDigest: digestGitHubPublicationRequest({ ...request, sessionId }),
      sessionId,
      lifecycleRevision: null,
      requester: { version: 1, actor: { kind: "system" }, scopes: ["operator.admin"], grant: null },
      now,
      worktree,
      identity: {
        source: api ? "system-detected" : "system-configured",
        ...(api ? {} : { profileId: "startup-fixture" }),
        account: { accountId: 1, login: "startup-fixture", avatarUrl: null },
      },
      ...(api
        ? { snapshot: { sourceHeadCommit, sourceIndexTree: workspaceTree, workspaceTree } }
        : {}),
      assertCurrent() {},
    });
    if (api) {
      const instance = "synthetic-retired-gateway";
      const row = claimGitHubPublicationExecutionInDatabase(database, requestId, instance);
      createGitHubPublicationExecutionStoreInDatabase(database, instance).updatePublishingFacts({
        row,
        repository: "synthetic/startup",
        branch,
        baseBranch: "main",
        sourceHeadCommit,
        workspaceTree,
        headCommit,
      });
    }
    // Historical custody permits observation of recorded effects, never a new publication.
    // The Git-only fixture has no effects and refuses before any GitHub operation.
    db.prepare(
      "UPDATE github_publication_session_lifecycles SET requester_authority_json = NULL WHERE publication_kind = 'shared' AND request_id IN ('startup-publication', 'startup-publication-0', 'startup-publication-1', 'startup-publication-2', 'startup-publication-3')",
    ).run();
  });
  if (api) {
    return { requestId, branch, sourceHeadCommit, workspaceTree, headCommit };
  }
  const bin = path.join(root, "publication-bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "package.json"), '{"type":"commonjs"}\n');
  writeFileSync(
    path.join(bin, "git"),
    `#!${process.execPath}
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const { setTimeout } = require("node:timers/promises");
(async () => {
  const args = process.argv.slice(2);
  let startedAtMs;
  if (process.cwd() === ${JSON.stringify(worktreePath)} &&
      JSON.stringify(args) === JSON.stringify(["config", "--local", "--includes", "--bool", "--get", "extensions.worktreeConfig"])) {
    startedAtMs = Date.now();
    writeFileSync(${JSON.stringify(path.join(root, "publication-git-started.json"))}, JSON.stringify({ startedAtMs, delayMs: ${delayMs} }), { flag: "wx" });
    await setTimeout(${delayMs});
  }
  const child = spawn(${JSON.stringify(gitPath)}, args, { stdio: "inherit" });
  child.on("error", (error) => { console.error(error); process.exitCode = 1; });
  child.on("exit", (code, signal) => {
    if (startedAtMs !== undefined && !signal && (code === 0 || code === 1)) {
      writeFileSync(${JSON.stringify(path.join(root, "publication-git-released.json"))}, JSON.stringify({ startedAtMs, releasedAtMs: Date.now(), delayMs: ${delayMs} }));
    }
    if (signal) process.kill(process.pid, signal); else process.exitCode = code ?? 1;
  });
})().catch((error) => { console.error(error); process.exitCode = 1; });
`,
    { mode: 0o755 },
  );
  return undefined;
}

function writePublicationApiFixture(
  root: string,
  delayMs: number,
  receipts: Awaited<ReturnType<typeof seedTeamBootPublication>>[],
) {
  const bin = path.join(root, "publication-bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "package.json"), '{"type":"commonjs"}\n');
  const calls = path.join(root, "publication-api-calls.jsonl");
  writeFileSync(
    path.join(root, "publication-api-preload.mjs"),
    `import { appendFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname !== "api.github.com") return originalFetch(input, init);
  if (url.href !== "https://api.github.com/user" || init?.method !== "GET" || init?.headers?.Authorization !== "Bearer synthetic-startup-publication-token") throw new Error("Unexpected mock GitHub fetch");
  const startedAtMs = Date.now();
  await setTimeout(${delayMs});
  appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ endpoint: "/user", startedAtMs, releasedAtMs: Date.now() }) + "\\n");
  return new Response(JSON.stringify({ id: 1, login: "startup-fixture", avatar_url: null }), { status: 200, headers: { "x-oauth-scopes": "repo" } });
};
`,
  );
  writeFileSync(
    path.join(bin, "gh"),
    `#!${process.execPath}
const { appendFileSync } = require("node:fs");
const { setTimeout } = require("node:timers/promises");
const receipts = ${JSON.stringify(receipts)};
(async () => {
  const args = process.argv.slice(2);
  const methodIndex = args.indexOf("--method");
  if (args[0] !== "api" || args[1] !== "--hostname" || args[2] !== "github.com" || args.includes("--input") || (methodIndex !== -1 && args[methodIndex + 1] !== "GET")) throw new Error("Unexpected mock GitHub command");
  const endpoint = args.find((arg) => arg.startsWith("repos/"));
  let result;
  if (endpoint === "repos/synthetic/startup") {
    result = { fork: false, default_branch: "main", parent: { name: null, default_branch: null, owner: { login: null } } };
  } else if (endpoint?.startsWith("repos/synthetic/startup/git/commits/")) {
    const receipt = receipts.find((row) => endpoint.endsWith("/" + row.headCommit));
    if (!receipt) throw new Error("Unknown mock GitHub commit");
    result = { sha: receipt.headCommit, tree: { sha: receipt.workspaceTree }, parents: [{ sha: receipt.sourceHeadCommit }], message: "test: synthetic published commit\\n\\nOpenClaw-Publication: " + receipt.requestId };
  } else if (endpoint === "repos/synthetic/startup/pulls") {
    const receipt = receipts.find((row) => args.includes("head=synthetic:" + row.branch));
    if (!receipt) throw new Error("Unknown mock GitHub branch");
    result = [{ url: "https://github.com/synthetic/startup/pull/" + (receipts.indexOf(receipt) + 1), userId: 1, state: "open", body: "<!-- openclaw-publication:" + receipt.requestId + " -->", headSha: receipt.headCommit, headRef: receipt.branch, baseRef: "main" }];
  } else throw new Error("Unexpected mock GitHub endpoint: " + endpoint);
  const startedAtMs = Date.now();
  await setTimeout(${delayMs});
  appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ endpoint, startedAtMs, releasedAtMs: Date.now() }) + "\\n");
  process.stdout.write(JSON.stringify(result));
})().catch((error) => { console.error(error.message); process.exitCode = 1; });
`,
    { mode: 0o755 },
  );
}

async function inspectPublicationApiFixture(
  root: string,
): Promise<NonNullable<GatewaySample["publicationApi"]>> {
  const env = createGatewayBenchEnv(root, path.join(root, "openclaw.json"), {});
  const stateDb = await import("../src/state/openclaw-state-db.js");
  const previousEnv = process.env;
  process.env = env;
  try {
    const database = stateDb.openOpenClawStateDatabase({ env });
    const { listSharedGitHubPublicationsInDatabase } =
      await import("../src/gateway/github-publication-store.worker.js");
    const receipts = listSharedGitHubPublicationsInDatabase(database.db, {}).map(
      ({ request_id, status, pull_request_url }) => ({ request_id, status, pull_request_url }),
    );
    const callsPath = path.join(root, "publication-api-calls.jsonl");
    const calls = existsSync(callsPath)
      ? readFileSync(callsPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
    return { calls, receipts };
  } finally {
    await stateDb.closeOpenClawStateDatabaseAsync();
    process.env = previousEnv;
  }
}

async function inspectTeamBootPluginMigrations(root: string) {
  const env = createGatewayBenchEnv(root, path.join(root, "openclaw.json"), {});
  const stateDb = await import("../src/state/openclaw-state-db.js");
  const previousEnv = process.env;
  process.env = env;
  try {
    const { db } = stateDb.openOpenClawStateDatabase({ env });
    const counts = db
      .prepare(
        `SELECT COUNT(*) AS total,
                COUNT(CASE WHEN status = 'completed' THEN 1 END) AS completed
         FROM migration_runs WHERE id LIKE ?`,
      )
      .get("deferred-plugin-migration:%");
    if (
      !isRecord(counts) ||
      typeof counts.total !== "number" ||
      typeof counts.completed !== "number"
    ) {
      throw new Error("Plugin migration fixture counts are unavailable");
    }
    return { total: counts.total, completed: counts.completed };
  } finally {
    await stateDb.closeOpenClawStateDatabaseAsync();
    process.env = previousEnv;
  }
}

async function seedTeamBootFixture(root: string, benchCase: GatewayBenchCase): Promise<void> {
  mkdirSync(root);
  const configPath = writeConfig(root, benchCase);
  const env = createGatewayBenchEnv(root, configPath, { caseEnv: benchCase.env });
  const previousEnv = process.env;
  process.env = { ...env };
  try {
    const [agentDb, stateDb, { writeSessionEntry }, { writeConfigMachineStateAsync }] =
      await Promise.all([
        import("../src/state/openclaw-agent-db.js"),
        import("../src/state/openclaw-state-db.js"),
        import("../src/config/sessions/session-accessor.sqlite-entry-store.js"),
        import("../src/state/config-machine-state-async.js"),
      ]);
    const { appendTranscriptEventsInTransaction } =
      await import("../src/config/sessions/session-accessor.sqlite-transcript-store.js");
    const now = Date.parse("2026-10-19T00:00:00Z");
    const agents = buildBenchAgentList(root, benchCase.agentTopology)!;
    const cipher = createCipheriv("aes-256-ctr", Buffer.alloc(32), Buffer.alloc(16));
    const databasePaths: string[] = [];
    let statePath = "";
    let heldAgentPath: string | undefined;
    try {
      for (const { id: agentId, workspace } of agents) {
        mkdirSync(workspace, { recursive: true });
        const database = agentDb.openOpenClawAgentDatabase({ agentId, env });
        agentDb.runOpenClawAgentWriteTransaction(
          (writable) => {
            for (let index = 0; index < 1250; index++) {
              const entry: InternalSessionEntry = {
                sessionId: `team-boot-${agentId}-${index}`,
                updatedAt: now - index,
                label: `Synthetic startup session ${index}`,
                visibility: "shared",
                ...(benchCase.restartSessions && agentId === STARTUP_RESUME_AGENT
                  ? index < benchCase.restartSessions
                    ? { resumeAfterRestart: {} }
                    : index < benchCase.restartSessions + STARTUP_RESUME_SKIPPED
                      ? { lifecycleRunId: `synthetic-stale-${index}`, startedAt: now - 86_400_000 }
                      : {}
                  : {}),
              };
              writeSessionEntry(writable, `agent:${agentId}:bench-${index}`, entry);
              // Creation retires private restart markers; shutdown marks the existing incarnation.
              if (entry.resumeAfterRestart) {
                writeSessionEntry(writable, `agent:${agentId}:bench-${index}`, entry);
              }
            }
          },
          { agentId, env },
        );
        database.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        // Real incompressible transcript pages exercise state-size-dependent startup work.
        const targetBytes = ((benchCase.agentDatabaseMib ?? 0) * 1024 * 1024) / agents.length;
        let message = 0;
        while (statSync(database.path).size < targetBytes) {
          agentDb.runOpenClawAgentWriteTransaction(
            (writable) => {
              for (let index = 0; index < 32; index++) {
                const sessionIndex = message % 1250;
                appendTranscriptEventsInTransaction(
                  writable,
                  {
                    agentId,
                    sessionKey: `agent:${agentId}:bench-${sessionIndex}`,
                    sessionId: `team-boot-${agentId}-${sessionIndex}`,
                  },
                  [
                    {
                      type: "message",
                      id: `startup-size-${message++}`,
                      parentId: null,
                      timestamp: new Date(now).toISOString(),
                      message: {
                        role: "user",
                        content: [
                          {
                            type: "text",
                            text: cipher.update(Buffer.alloc(192 * 1024)).toString("base64"),
                          },
                        ],
                        timestamp: now,
                      },
                    },
                  ],
                );
              }
            },
            { agentId, env },
          );
          database.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        }
        if (benchCase.teamScale && databasePaths.length === 0) {
          // Inert canonical cache pages model a large agent DB without inventing schema.
          const insert = database.db.prepare(
            "INSERT INTO cache_entries(scope, key, blob, updated_at) VALUES ('startup-benchmark', ?, ?, ?)",
          );
          for (let index = 0; index < 35 * 1024; index++) {
            insert.run(String(index), cipher.update(Buffer.alloc(1024 * 1024)), now);
            if (index % 32 === 31) {
              database.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
            }
          }
        }
        databasePaths.push(database.path);
      }
      const state = stateDb.openOpenClawStateDatabase({ env });
      statePath = state.path;
      if (benchCase.pluginMigrationFixture) {
        const { recordDeferredPluginMigrationsInTransaction } =
          await import("../src/infra/deferred-plugin-migrations.js");
        // Config-only obligations can complete from an explicit stateless contract.
        const obligation = {
          pluginId: "bench-plugin-01",
          reason: "Synthetic config-only completion fixture",
          command: "openclaw doctor --fix",
        };
        stateDb.runOpenClawStateWriteTransaction(
          ({ db }) => {
            recordDeferredPluginMigrationsInTransaction(db, { pending: [obligation] });
            if (benchCase.pluginMigrationFixture === "deferred") {
              recordDeferredPluginMigrationsInTransaction(db, {
                pending: [],
                expectedPending: [obligation],
                settlements: [
                  { pluginId: obligation.pluginId, status: "deferred", reason: obligation.reason },
                ],
              });
            }
          },
          { env, database: state },
        );
      }
      if (benchCase.publicationGitDelayMs !== undefined) {
        await seedTeamBootPublication(root, benchCase.publicationGitDelayMs, agents[0]!.id);
      }
      if (benchCase.publicationApiDelayMs !== undefined) {
        const receipts = [];
        for (let index = 0; index < 4; index++) {
          receipts.push(
            await seedTeamBootPublication(
              root,
              benchCase.publicationApiDelayMs,
              agents[0]!.id,
              true,
              index,
            ),
          );
        }
        writePublicationApiFixture(root, benchCase.publicationApiDelayMs, receipts);
      }
      // An inert machine-state namespace adds real, incompressible pages without
      // making startup parse 128 MiB of synthetic records or changing the schema.
      const sharedMib = benchCase.teamScale ? 12 * 1024 : 128;
      for (let index = 0; index < sharedMib; index++) {
        if (index % 8 === 0 && process.platform === "linux") {
          const dirtyKb = Number(
            /^Dirty:\s+(\d+) kB$/mu.exec(readFileSync("/proc/meminfo", "utf8"))?.[1],
          );
          if (!Number.isFinite(dirtyKb) || dirtyKb >= 2 * 1024 * 1024) {
            throw new Error(
              "Fixture generation stopped: Linux Dirty must remain below 2 GiB; retry with a new root after writes settle.",
            );
          }
        }
        const payload = cipher.update(Buffer.alloc(768 * 1024)).toString("base64");
        await writeConfigMachineStateAsync(`startup-benchmark.payload.${index}`, payload, { env });
        if (index % 8 === 7) {
          state.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
          await delay(100);
        }
      }
      if (benchCase.teamScale) {
        for (let index = 0; index < 62_000; index++) {
          const workspace = agents[index % agents.length]!.workspace;
          const directory = path.join(workspace, `synthetic-${Math.floor(index / 1000)}`);
          mkdirSync(directory, { recursive: true });
          writeFileSync(path.join(directory, `${index}.bin`), cipher.update(Buffer.alloc(19_050)));
        }
      }
      if (benchCase.heldAgentSchema) {
        const agentId = "retained-benchmark";
        heldAgentPath = agentDb.openOpenClawAgentDatabase({ agentId, env }).path;
        const { writeAcpSessionMetaForMigration } =
          await import("../src/acp/runtime/session-meta.js");
        writeAcpSessionMetaForMigration({
          env,
          sessionKey: `agent:${agentId}:acp:historical`,
          lifecycleRevision: "retained-benchmark-revision",
          meta: {
            backend: "fixture",
            agent: agentId,
            runtimeSessionName: "retained",
            mode: "persistent",
            state: "idle",
            lastActivityAt: now,
          },
          now: () => now,
        });
        const { beginAgentDeletionJournalInDatabase, completeAgentDeletionJournalInDatabase } =
          await import("../src/state/agent-deletion-journal.js");
        stateDb.runOpenClawStateWriteTransaction(
          (database) => {
            beginAgentDeletionJournalInDatabase(database, {
              agentId,
              operationId: "synthetic-retained-deletion",
              agentDir: path.dirname(heldAgentPath!),
              workspaceDir: path.join(root, "workspace-retained"),
              sessionsDir: path.join(root, "state", "agents", agentId, "sessions"),
              deleteFiles: false,
            });
            completeAgentDeletionJournalInDatabase(
              database,
              agentId,
              "synthetic-retained-deletion",
            );
          },
          { env },
        );
      }
    } finally {
      await agentDb.closeOpenClawAgentDatabasesAsync();
      await stateDb.closeOpenClawStateDatabaseAsync();
    }
    if (heldAgentPath) {
      // Exclusive offline fixture custody reproduces the schema-41 -> 42 update boundary.
      const { DatabaseSync } = await import("node:sqlite");
      const held = new DatabaseSync(heldAgentPath);
      try {
        held.exec(
          "DROP TABLE agent_tool_usage; PRAGMA user_version=41; UPDATE schema_meta SET schema_version=41",
        );
      } finally {
        held.close();
      }
      for (const agentId of ["claude", "codex", "visitors"]) {
        mkdirSync(path.join(root, "state", "agents", agentId, "agent"), { recursive: true });
      }
    }
    writeBenchmarkJson(
      {
        pluginCount: benchCase.pluginCount,
        agentDatabaseMib: benchCase.agentDatabaseMib,
        pluginMigrationFixture: benchCase.pluginMigrationFixture,
        teamScale: benchCase.teamScale ?? false,
        heldAgentSchema: benchCase.heldAgentSchema ?? false,
        workspaceFileCount: benchCase.teamScale ? 62_000 : 0,
        workspaceBytes: benchCase.teamScale ? 62_000 * 19_050 : 0,
        bundledPluginFixture: benchCase.bundledPluginFixture ?? {},
        publicationGitDelayMs: benchCase.publicationGitDelayMs,
        publicationApiDelayMs: benchCase.publicationApiDelayMs,
        restartSessions: benchCase.restartSessions,
        externalPluginCount:
          benchCase.pluginCount! - (benchCase.bundledPluginFixture?.plugins?.allow?.length ?? 0),
        agentCount: agents.length,
        sessionCount: agents.length * 1250,
        stateDatabaseBytes: statSync(statePath).size,
        agentDatabaseBytes: databasePaths.map((databasePath) => statSync(databasePath).size),
        workerEnvironments: "default local startup; no provisioned remote workers",
      },
      path.join(root, "team-boot-fixture.json"),
    );
  } finally {
    process.env = previousEnv;
  }
}

async function seedSlowAgentFixture(root: string, mib: number, gateDelayMs: number): Promise<void> {
  mkdirSync(root);
  const benchCase = GATEWAY_CASES.find((entry) => entry.id === "slowAgentDatabase")!;
  const configPath = writeConfig(root, benchCase);
  const env = createGatewayBenchEnv(root, configPath, { caseEnv: benchCase.env });
  const previousEnv = process.env;
  process.env = { ...env };
  try {
    const [agentDb, { writeSessionEntry }] = await Promise.all([
      import("../src/state/openclaw-agent-db.js"),
      import("../src/config/sessions/session-accessor.sqlite-entry-store.js"),
    ]);
    const now = Date.now() - 60_000;
    const databases: Array<{ agentId: string; path: string }> = [];
    let slowPath = "";
    try {
      for (const agentId of SLOW_DATABASE_AGENT_IDS) {
        const database = agentDb.openOpenClawAgentDatabase({ agentId, env });
        agentDb.runOpenClawAgentWriteTransaction(
          (writable) => {
            writeSessionEntry(writable, `agent:${agentId}:bench-0`, {
              sessionId: `slow-db-bench-${agentId}`,
              label: "Synthetic startup session 0",
              updatedAt: now,
            });
          },
          { agentId, env },
        );
        if (agentId === "bench-slow") {
          slowPath = database.path;
          // An unused canonical cache scope adds real pages without loading payloads at boot.
          const payload = createCipheriv("aes-256-ctr", Buffer.alloc(32), Buffer.alloc(16)).update(
            Buffer.alloc(1024 * 1024),
          );
          const insert = database.db.prepare(
            "INSERT INTO cache_entries(scope, key, blob, updated_at) VALUES ('startup-benchmark', ?, ?, ?)",
          );
          for (let index = 0; index < mib; index++) {
            insert.run(String(index), payload, now);
            if (index % 16 === 15) {
              database.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
            }
          }
        }
        database.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        databases.push({ agentId, path: database.path });
      }
    } finally {
      await agentDb.closeOpenClawAgentDatabasesAsync();
    }
    // Exclusive offline fixture custody: the next owner must perform its real full scan.
    for (const database of databases) {
      rmSync(`${database.path}.seal`, { force: true });
    }
    writeFileSync(
      path.join(root, "slow-agent-fixture.json"),
      JSON.stringify(
        {
          databases: databases.map(({ agentId, path: databasePath }) => ({
            agentId,
            bytes: statSync(databasePath).size,
          })),
          gateDelayMs,
          readyAgentGateDelayMs: Math.min(6_000, gateDelayMs),
        },
        null,
        2,
      ),
    );
    writeFileSync(
      path.join(root, "slow-agent-preload.mjs"),
      `
import { DatabaseSync } from 'node:sqlite';
const slowPath = ${JSON.stringify(slowPath)};
const databasePaths = new Set(${JSON.stringify(databases.map((database) => database.path))});
const original = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function(sql) {
  if (databasePaths.has(this.location()) && /^PRAGMA integrity_check(?:\\(\\d+\\))?;?$/i.test(sql.trim())) {
    const slow = this.location() === slowPath;
    if (slow) console.log('[slow-agent-bench] gate-start');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, slow ? ${gateDelayMs} : ${Math.min(6_000, gateDelayMs)});
    const statement = original.call(this, sql);
    const all = statement.all;
    statement.all = function(...args) {
      const rows = all.apply(this, args);
      if (slow && rows.length === 1 && rows[0].integrity_check === 'ok') {
        console.log('[slow-agent-bench] gate-passed');
      }
      return rows;
    };
    return statement;
  }
  return original.call(this, sql);
};
`,
    );
  } finally {
    process.env = previousEnv;
  }
}

async function waitForFirstSessionRpc(params: {
  port: number;
  startAt: number;
  deadlineAt: number;
  isDone: () => boolean;
  requireSeededSession: boolean;
  readyAgentId?: string;
  agentId?: string;
  authToken?: string;
  fleetReader?: FleetReader;
}): Promise<GatewaySample["firstSessionRpc"]> {
  let attempts = 0;
  let lastError: string | null = null;
  let connectMs: number | null = null;
  const fleet = params.fleetReader;
  const method = params.agentId ? "chat.history" : "sessions.list";
  const sessionKey = `agent:${params.agentId ?? "incident-agent-01"}:bench-0`;
  while (performance.now() < params.deadlineAt && !params.isDone()) {
    attempts++;
    const remaining = () => Math.max(1, params.deadlineAt - performance.now());
    const challenge = fleet
      ? Promise.withResolvers<{ nonce: string; ts: number } | null>()
      : undefined;
    const client = createGatewayWsClient({
      url: `ws://127.0.0.1:${params.port}`,
      onEvent({ event, payload }) {
        if (
          event === "connect.challenge" &&
          isRecord(payload) &&
          typeof payload.nonce === "string" &&
          typeof payload.ts === "number"
        ) {
          challenge?.resolve({ nonce: payload.nonce, ts: payload.ts });
        }
      },
      openTimeoutMs: remaining(),
      handshakeTimeoutMs: remaining(),
    });
    const challengeTimer = challenge
      ? setTimeout(() => challenge.resolve(null), remaining())
      : undefined;
    if (challenge) {
      client.ws.once("close", () => challenge.resolve(null));
    }
    try {
      await client.waitOpen();
      const received = await challenge?.promise;
      if (fleet && !received) {
        throw new Error("Gateway closed or timed out before device challenge");
      }
      const connected = await client.request(
        "connect",
        {
          minProtocol: PROTOCOL_VERSION,
          maxProtocol: PROTOCOL_VERSION,
          client: {
            id: "gateway-client",
            displayName: "startup-benchmark",
            version: "1.0.0",
            platform: process.platform,
            mode: "backend",
          },
          role: "operator",
          ...(params.authToken ? { auth: { token: params.authToken } } : {}),
          ...(fleet && received ? fleet.sign(received.nonce, received.ts) : {}),
          scopes: ["operator.read"],
          caps: [],
        },
        remaining(),
      );
      if (!connected.ok) {
        throw new Error(`connect: ${JSON.stringify(connected.error)}`);
      }
      if (fleet) {
        const grant = isRecord(connected.payload) ? connected.payload.auth : undefined;
        assert(
          isRecord(grant) && grant.method === "device-token",
          "Fleet reader must use its device token",
        );
        assert.deepEqual(grant.scopes, ["operator.read"]);
      }
      connectMs ??= performance.now() - params.startAt;
      const response = await client.request(
        method,
        params.agentId
          ? { sessionKey, agentId: params.agentId, limit: 1 }
          : {
              limit: params.readyAgentId ? 100 : 1,
              ...(params.requireSeededSession
                ? { agentId: "incident-agent-01", label: "Synthetic startup session 0" }
                : {}),
            },
        remaining(),
      );
      if (!response.ok) {
        throw new Error(`${method}: ${JSON.stringify(response.error)}`);
      }
      if (params.agentId) {
        // Keyed history reads use the selected agent's DB worker, unlike the shared list projection.
        if (
          !isRecord(response.payload) ||
          response.payload.sessionKey !== sessionKey ||
          response.payload.sessionId !== (fleet?.sessionId ?? `slow-db-bench-${params.agentId}`) ||
          !Array.isArray(response.payload.messages) ||
          (fleet && !response.payload.messages.some(fleet.matchesMessage))
        ) {
          throw new Error("chat.history has not returned the seeded session");
        }
      } else {
        if (
          !response.payload ||
          typeof response.payload !== "object" ||
          !("sessions" in response.payload) ||
          !Array.isArray(response.payload.sessions)
        ) {
          throw new Error("sessions.list returned no sessions array");
        }
        if (
          params.requireSeededSession &&
          !response.payload.sessions.some(
            (session: unknown) =>
              session !== null &&
              typeof session === "object" &&
              "key" in session &&
              session.key === sessionKey,
          )
        ) {
          throw new Error("sessions.list has not returned the seeded session");
        }
        if (
          params.readyAgentId &&
          !response.payload.sessions.some(
            (session: unknown) =>
              isRecord(session) &&
              typeof session.key === "string" &&
              session.key.startsWith(`agent:${params.readyAgentId}:`),
          )
        ) {
          throw new Error("sessions.list has not returned a ready agent's session");
        }
      }
      return { ms: performance.now() - params.startAt, connectMs, attempts, lastError };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    } finally {
      clearTimeout(challengeTimer);
      if (client.ws.readyState !== client.ws.CLOSED) {
        const closed = new Promise<void>((resolve) => {
          client.ws.once("close", () => resolve());
        });
        const timer = setTimeout(() => client.ws.terminate(), 1_000);
        try {
          client.close();
          await closed;
        } finally {
          clearTimeout(timer);
        }
      }
    }
    await delay(25);
  }
  return { ms: null, connectMs, attempts, lastError };
}

async function captureStartupHeapProfile(
  child: ChildProcess,
  directory: string,
  timeoutMs: number,
): Promise<string> {
  const outputPath = path.resolve(directory, `gateway-startup-${child.pid}.heapprofile`);
  return await new Promise<string>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
      child.off("error", onError);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onExit = () => onError(new Error("Gateway exited before startup heap capture completed"));
    const onMessage = (message: unknown) => {
      if (!isRecord(message) || message.type !== "openclaw-startup-heap:captured") {
        return;
      }
      if (typeof message.error === "string") {
        onError(new Error(message.error));
      } else if (message.outputPath === outputPath) {
        cleanup();
        resolve(outputPath);
      }
    };
    const timer = setTimeout(
      () => onError(new Error("Gateway startup heap capture timed out")),
      timeoutMs,
    );
    child.on("message", onMessage);
    child.once("exit", onExit);
    child.once("error", onError);
    child.send({ type: "openclaw-startup-heap:capture", outputPath }, (error) => {
      if (error) {
        onError(error);
      }
    });
  });
}

async function captureStartupExitListeners(
  child: ChildProcess,
  timeoutMs: number,
): Promise<ExitListenerSnapshot> {
  return await new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
      child.off("error", onError);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onExit = () => onError(new Error("Gateway exited before exit-listener capture"));
    // The benchmark preload owns this IPC response.
    const onMessage = (message: { type?: string; exitListeners?: ExitListenerSnapshot }) => {
      if (message?.type !== "openclaw-startup-exit-listeners:captured" || !message.exitListeners) {
        return;
      }
      cleanup();
      resolve(message.exitListeners);
    };
    const timer = setTimeout(
      () => onError(new Error("Exit-listener capture timed out")),
      timeoutMs,
    );
    child.on("message", onMessage);
    child.once("exit", onExit);
    child.once("error", onError);
    child.send({ type: "openclaw-startup-exit-listeners:capture" }, (error) => {
      if (error) {
        onError(error);
      }
    });
  });
}

async function runGatewaySample(
  options: GatewayBenchRuntimeOptions & {
    benchCase: GatewayBenchCase;
    cpuProfDir?: string;
    entry: string;
    heapProfDir?: string;
    exitListeners?: boolean;
    snapshotCounts?: boolean;
    moduleCounts?: boolean;
    sampleIndex: number;
    timeoutMs: number;
    fixtureRoot?: string;
    startAt?: number;
  },
): Promise<GatewaySample> {
  const withRoot = options.fixtureRoot
    ? async <T>(run: (root: string) => Promise<T>) => run(path.resolve(options.fixtureRoot!))
    : withGatewayBenchRoot;
  return await withRoot(async (root) => {
    const slowAgent = options.benchCase.id === "slowAgentDatabase";
    const preload = slowAgent ? path.join(root, "slow-agent-preload.mjs") : undefined;
    let port = 0;
    for (let attempt = 0; port < 40000 && attempt < 32; attempt++) {
      port = await getFreePort();
    }
    if (port < 40000) {
      throw new CliArgumentError(
        "could not allocate a benchmark port >= 40000 after 32 attempts; ensure the host's ephemeral port range includes ports >= 40000",
      );
    }
    let resumeProvider: Awaited<ReturnType<typeof startStartupResumeProvider>> | undefined;
    const fleet =
      options.benchCase.id === "fleetHistory"
        ? await import("./perf/fleet-startup-history.ts")
        : undefined;
    let buildCommit: string | undefined;
    if (fleet) {
      // The fixture writers and runtime must come from the same checkout.
      buildCommit = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        encoding: "utf8",
      }).trim();
      const buildInfo: unknown = JSON.parse(
        readFileSync(path.join(path.dirname(options.entry), "build-info.json"), "utf8"),
      );
      assert(
        isRecord(buildInfo) && buildInfo.commit === buildCommit,
        "Build the selected entry from this revision with the sourcePerformance build profile",
      );
    }
    const configPath = fleet
      ? fleet.writeFleetHistoryConfig(root)
      : writeConfig(root, options.benchCase);
    if (options.benchCase.id === "teamBoot") {
      copyFileSync(configPath, `${configPath}.bak`);
    }
    const env = createGatewayBenchEnv(root, configPath, { caseEnv: options.benchCase.env });
    const fleetReader = await fleet?.seedFleetHistory(root, env);
    const heapExitPath = options.heapProfDir
      ? path.resolve(
          options.heapProfDir,
          `gateway-startup-fatal-${path.basename(root)}.heapprofile`,
        )
      : undefined;
    if (heapExitPath) {
      env.OPENCLAW_BENCH_HEAP_EXIT_PATH = heapExitPath;
    }
    const publicationMarker =
      options.benchCase.publicationGitDelayMs !== undefined
        ? path.join(root, "publication-git-released.json")
        : undefined;
    if (publicationMarker) {
      if (existsSync(path.join(root, "publication-git-started.json"))) {
        throw new CliArgumentError(
          "The pending-publication fixture has already run; seed a new root",
        );
      }
      env.PATH = `${path.join(root, "publication-bin")}${path.delimiter}${env.PATH ?? ""}`;
      // Keep startup PATH hardening from moving the real Git ahead of the fixture wrapper.
      env.OPENCLAW_PATH_BOOTSTRAPPED = "1";
    }
    if (options.benchCase.publicationApiDelayMs !== undefined) {
      if (existsSync(path.join(root, "publication-api-calls.jsonl"))) {
        throw new CliArgumentError("The publication API fixture has already run; seed a new root");
      }
      env.PATH = `${path.join(root, "publication-bin")}${path.delimiter}${env.PATH ?? ""}`;
      env.OPENCLAW_PATH_BOOTSTRAPPED = "1";
      env.GH_TOKEN = "synthetic-startup-publication-token";
      env.NODE_OPTIONS = `--import=${path.join(root, "publication-api-preload.mjs")}`;
    }
    if (preload) {
      env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --import=${preload}`.trim();
    }
    const snapshotCountPath = options.snapshotCounts
      ? path.join(root, "snapshot-counts.jsonl")
      : undefined;
    if (snapshotCountPath) {
      writeFileSync(snapshotCountPath, "");
      env.OPENCLAW_BENCH_SNAPSHOT_COUNTS = snapshotCountPath;
      const observer = fileURLToPath(
        new URL("./lib/gateway-startup-snapshot-counts.mjs", import.meta.url),
      );
      env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --import=${observer}`.trim();
    }
    const agentRecoveryMs: Record<string, number> = {};
    const moduleCountPath = options.moduleCounts
      ? path.join(root, "module-counts.jsonl")
      : undefined;
    if (moduleCountPath) {
      writeFileSync(moduleCountPath, "");
      env.OPENCLAW_BENCH_MODULE_COUNTS = moduleCountPath;
      const observer = new URL("./lib/gateway-startup-module-counts.mjs", import.meta.url).href;
      env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --import=${observer}`.trim();
    }
    const integrityGateMs: Record<string, number> = {};
    let agentDatabaseAdmissionErrors = 0;
    let pluginMigrationWarnings = 0;
    if (options.benchCase.incidentFixture) {
      await writeIncidentFixture(root, { kind: options.benchCase.incidentFixture });
      if (fixtureIncludesPackagedPlugins(options.benchCase.incidentFixture)) {
        assertIncidentPackagedPluginInventory();
      }
    }
    if (options.startAt !== undefined) {
      const remaining = options.startAt - Date.now();
      if (remaining < 0) {
        throw new CliArgumentError("--start-at deadline has already passed");
      }
      await delay(remaining);
    }
    const startupTrace: Record<string, number> = {};
    const startupTraceLines: string[] = [];
    const output: string[] = [];
    const outputBuffers: Record<"stderr" | "stdout", string> = { stderr: "", stdout: "" };
    let firstOutputMs: number | null = null;
    let gatewayReadyLogLine: string | null = null;
    let gatewayReadyLogMs: number | null = null;
    let httpListenLogLine: string | null = null;
    let httpListenLogMs: number | null = null;
    let moduleCountsAtHttpListen: ReturnType<typeof summarizeGatewayModuleLoads> | undefined;
    let childExited = false;
    let exitMs: number | undefined;
    let heapProfilePath: string | undefined;
    let startupReads: StartupReadProbe | undefined;
    const restartRecovery = options.benchCase.restartSessions
      ? { resumed: 0, skipped: 0, completeMs: undefined as number | undefined }
      : undefined;
    let child: ChildProcess | undefined;
    let rssSampler: ReturnType<typeof startGatewayRssSampling> | undefined;

    try {
      if (options.benchCase.restartSessions) {
        resumeProvider = await startStartupResumeProvider();
        writeConfig(root, {
          ...options.benchCase,
          config: { ...options.benchCase.config, ...resumeProvider.config },
        });
        copyFileSync(configPath, `${configPath}.bak`);
      }
      const nodeOptions = [
        ...(options.exitListeners
          ? [
              "--trace-warnings",
              "--import",
              fileURLToPath(new URL("./lib/gateway-startup-exit-listeners.mjs", import.meta.url)),
            ]
          : []),
        ...(options.heapProfDir
          ? [
              "--import",
              fileURLToPath(new URL("./lib/gateway-startup-heap-profile.mjs", import.meta.url)),
            ]
          : []),
        ...(preload ? ["--import", preload] : []),
        ...gatewayBenchCpuProfileArgs(options.cpuProfDir),
      ];
      const childArgs = buildGatewayBenchChildArgs(
        options.entry,
        port,
        nodeOptions,
        options.benchCase.id === "teamBoot" || slowAgent || fleet ? "token" : "none",
      );
      const command = buildGatewayBenchCommand(childArgs, options);
      const hostLoadBefore = loadavg();
      const startAt = performance.now();
      const deadlineAt = startAt + options.timeoutMs;
      child = spawn(command.command, command.args, {
        cwd: process.cwd(),
        detached: process.platform !== "win32",
        env,
        stdio: [
          "pipe",
          "pipe",
          "pipe",
          ...(options.heapProfDir || options.exitListeners ? ["ipc" as const] : []),
        ],
      });
      try {
        await once(child, "spawn");
      } catch (error) {
        child = undefined;
        throw error;
      }
      const startedChild = child;
      // Node's IPC spawn overload does not retain the three configured pipe types.
      assert(startedChild.stdout && startedChild.stderr, "Gateway output pipes are required");
      const cpuStartMs = readProcessTreeCpuMs(startedChild.pid);
      rssSampler = startGatewayRssSampling(startedChild);
      startedChild.once("exit", () => {
        childExited = true;
        exitMs = performance.now() - startAt;
      });

      const onLine = (line: string, nowMs: number) => {
        if (resumeProvider) {
          appendFileSync(path.join(root, "restart-gateway.log"), `${line}\n`);
        }
        if (options.benchCase.publicationApiDelayMs !== undefined) {
          appendFileSync(path.join(root, "publication-gateway.log"), `${line}\n`);
        }
        if (
          line.includes("Plugin data/settings readiness could not be confirmed:") ||
          line.includes("Plugin data/settings upgrade awaits config repair:") ||
          line.includes("Refused plugin migrations that do not match the immutable action order") ||
          line.includes("failed to load doctor contract for ") ||
          /Plugin "[^"]+" data\/settings upgrade is blocked(?: in [^:]+)?:|Plugin \S+ is not prepared:|Failed detecting [^\r\n]+:/u.test(
            line,
          )
        ) {
          pluginMigrationWarnings++;
        }
        if (line.includes("AgentDatabaseAdmissionError")) {
          agentDatabaseAdmissionErrors++;
        }
        const gate = /\[slow-agent-bench\] (gate-start|gate-passed)/u.exec(line);
        if (gate) {
          integrityGateMs[gate[1]!] ??= nowMs;
        }
        const resumeSummary = /startup restart resume: (\[.*\])/u.exec(line);
        if (restartRecovery && resumeSummary) {
          for (const summary of JSON.parse(resumeSummary[1]!)) {
            restartRecovery.resumed += summary.resumed ?? 0;
            restartRecovery.skipped += summary.skipped ?? 0;
          }
          restartRecovery.completeMs = nowMs;
        }
        const readyLogKind = classifyGatewayReadyLog(line);
        if (readyLogKind === "http-listen" && httpListenLogMs == null) {
          httpListenLogMs = nowMs;
          httpListenLogLine = line;
          if (moduleCountPath) {
            moduleCountsAtHttpListen = summarizeGatewayModuleLoads(
              readFileSync(moduleCountPath, "utf8"),
            );
          }
        }
        if (readyLogKind === "gateway-ready" && gatewayReadyLogMs == null) {
          gatewayReadyLogMs = nowMs;
          gatewayReadyLogLine = line;
        }
        if (collectTraceLine(line, "startup trace", startupTrace)) {
          startupTraceLines.push(line);
        }
      };
      const onChunk = (stream: "stderr" | "stdout", chunk: Buffer) => {
        if (firstOutputMs == null) {
          firstOutputMs = performance.now() - startAt;
        }
        const text = chunk.toString("utf8");
        output.push(text);
        if (!options.snapshotCounts && output.length > 20) {
          output.splice(0, output.length - 20);
        }
        const parsed = collectOutputLines(outputBuffers[stream], text);
        outputBuffers[stream] = parsed.carry;
        const nowMs = performance.now() - startAt;
        for (const line of parsed.lines) {
          onLine(line, nowMs);
        }
      };
      startedChild.stdout.on("data", (chunk: Buffer) => onChunk("stdout", chunk));
      startedChild.stderr.on("data", (chunk: Buffer) => onChunk("stderr", chunk));

      const probe = (probePath: string) =>
        waitForProbe({
          deadlineAt,
          isDone: () => childExited,
          path: probePath,
          port,
          startAt,
        });
      const healthzProbe = probe("/healthz");
      const startupReadsWork = resumeProvider
        ? healthzProbe.then(async (health) => {
            if (health.status === 200) {
              startupReads = await probeStartupReads({
                port,
                token: TEAM_BOOT_AUTH_TOKEN,
                startAt,
                deadlineAt,
                isDone: () => childExited,
              });
            }
          })
        : undefined;
      const [healthz, readyz, firstSessionRpc] = await Promise.all([
        healthzProbe,
        probe("/readyz").then(async (readiness) => {
          if (
            readiness.status === 200 &&
            options.heapProfDir &&
            !options.exitListeners &&
            !resumeProvider
          ) {
            heapProfilePath = await captureStartupHeapProfile(
              startedChild,
              options.heapProfDir,
              Math.max(1, deadlineAt - performance.now()),
            );
          }
          return readiness;
        }),
        healthzProbe.then((health) =>
          health.status === 200
            ? waitForFirstSessionRpc({
                port,
                startAt,
                deadlineAt,
                isDone: () => childExited,
                requireSeededSession: options.benchCase.id === "teamBoot",
                ...(slowAgent ? { readyAgentId: SLOW_DATABASE_AGENT_IDS[0] } : {}),
                ...(fleetReader ? { agentId: fleetReader.agentId, fleetReader } : {}),
                ...(options.benchCase.id === "teamBoot" || slowAgent
                  ? { authToken: TEAM_BOOT_AUTH_TOKEN }
                  : {}),
              })
            : { ms: null, connectMs: null, attempts: 0, lastError: "Gateway never became healthy" },
        ),
        healthzProbe.then(async (health) => {
          if (!slowAgent || health.status !== 200) {
            return;
          }
          await Promise.all(
            SLOW_DATABASE_AGENT_IDS.map(async (agentId) => {
              const observation = await waitForFirstSessionRpc({
                port,
                startAt,
                deadlineAt,
                isDone: () => childExited,
                requireSeededSession: true,
                agentId,
                authToken: TEAM_BOOT_AUTH_TOKEN,
              });
              if (observation.ms !== null) {
                agentRecoveryMs[agentId] = observation.ms;
              }
            }),
          );
        }),
      ]);
      await startupReadsWork;
      if (resumeProvider && restartRecovery) {
        while (
          performance.now() < deadlineAt &&
          (restartRecovery.completeMs === undefined ||
            resumeProvider.resumes.length < options.benchCase.restartSessions!)
        ) {
          if (childExited) {
            break;
          }
          await delay(25);
        }
      }
      // Keep the recovered request alive through its real subprocess boundary even
      // when readyz and the first RPC complete before this optional work finishes.
      if (publicationMarker) {
        while (!existsSync(publicationMarker)) {
          if (childExited || performance.now() >= deadlineAt) {
            break;
          }
          await delay(25);
        }
      }
      if (options.benchCase.publicationApiDelayMs !== undefined) {
        await waitForStartupTracePhase({
          deadlineAt,
          isDone: () => childExited,
          phase: "sidecars.worker-environments.publications",
          startupTrace,
        });
      }
      // Compare CPU/RSS after the same optional startup work, even when publication
      // recovery overlaps that work on only one side of the comparison.
      const { gateway } = {
        ...options.benchCase.config,
        ...options.benchCase.bundledPluginFixture,
      };
      const lastGatewayDataPhase =
        isRecord(gateway) && isRecord(gateway.controlUi) && gateway.controlUi.enabled === false
          ? "memory-search"
          : "plugins";
      const postReadyCompletion =
        publicationMarker ||
        options.benchCase.publicationApiDelayMs !== undefined ||
        resumeProvider ||
        options.exitListeners
          ? await Promise.all(
              [
                "post-ready.startup-maintenance",
                `post-ready.gateway-data.${lastGatewayDataPhase}`,
              ].map((phase) =>
                waitForStartupTracePhase({
                  deadlineAt,
                  isDone: () => childExited,
                  phase,
                  startupTrace,
                }),
              ),
            )
          : [];
      let completionMs = postReadyCompletion.includes(null)
        ? null
        : options.benchCase.completionTracePhase
          ? await waitForStartupTracePhase({
              deadlineAt,
              isDone: () => childExited,
              phase: options.benchCase.completionTracePhase,
              startupTrace,
            })
          : performance.now() - startAt;
      if (options.benchCase.id === "teamBoot" && completionMs !== null) {
        // The trace stores a phase duration, not elapsed time from process spawn.
        completionMs = performance.now() - startAt;
      }
      const completedAt = performance.now();
      if (!heapProfilePath && heapExitPath && existsSync(heapExitPath)) {
        heapProfilePath = heapExitPath;
      }
      const cpuEndMs = readProcessTreeCpuMs(startedChild.pid);
      const cpuMs =
        cpuStartMs == null || cpuEndMs == null ? null : Math.max(0, cpuEndMs - cpuStartMs);
      const cpuCoreRatio = cpuMs == null ? null : cpuMs / Math.max(1, completedAt - startAt);
      if (options.heapProfDir && (options.exitListeners || resumeProvider) && !childExited) {
        heapProfilePath = await captureStartupHeapProfile(
          startedChild,
          options.heapProfDir,
          Math.max(1, deadlineAt - performance.now()),
        );
      }
      const exitListeners =
        options.exitListeners && !childExited
          ? await captureStartupExitListeners(
              startedChild,
              Math.max(1, deadlineAt - performance.now()),
            )
          : undefined;
      const shutdownStartedAt = performance.now();
      const moduleCounts = moduleCountPath
        ? summarizeGatewayModuleLoads(readFileSync(moduleCountPath, "utf8"))
        : undefined;
      let shutdownForced = false;
      const exit = await stopChild(startedChild, {
        ...(options.benchCase.id === "teamBoot" ? { teardownGraceMs: 30_000 } : {}),
        onForceKill: () => {
          shutdownForced = true;
        },
      });
      const shutdownMs = performance.now() - shutdownStartedAt;
      const maxRssMb = rssSampler.sample();
      child = undefined;
      flushOutputLineBuffers(outputBuffers, onLine, performance.now() - startAt);

      const snapshotEvents: Array<{
        kind: string;
        pathname?: string;
        bytes?: number;
        pid: number;
      }> = snapshotCountPath
        ? readFileSync(snapshotCountPath, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [];
      return {
        ...(moduleCounts ? { moduleCounts } : {}),
        ...(moduleCountsAtHttpListen ? { moduleCountsAtHttpListen } : {}),
        ...(snapshotCountPath
          ? {
              snapshotCounts: {
                directories: new Set(
                  snapshotEvents
                    .filter((event) => event.kind === "directory")
                    .map((event) => event.pathname),
                ).size,
                files: snapshotEvents.filter((event) => event.kind === "publication").length,
                bytes: snapshotEvents.reduce((bytes, event) => bytes + (event.bytes ?? 0), 0),
                processes: new Set(snapshotEvents.map((event) => event.pid)).size,
              },
            }
          : {}),
        ...(options.benchCase.id === "teamBoot"
          ? {
              pluginMigration: {
                ...(await inspectTeamBootPluginMigrations(root)),
                warnings: pluginMigrationWarnings,
              },
            }
          : {}),
        ...(publicationMarker && existsSync(publicationMarker)
          ? {
              publicationRecovery: JSON.parse(
                readFileSync(publicationMarker, "utf8"),
              ) as NonNullable<GatewaySample["publicationRecovery"]>,
            }
          : {}),
        ...(options.benchCase.publicationApiDelayMs !== undefined
          ? { publicationApi: await inspectPublicationApiFixture(root) }
          : {}),
        ...(slowAgent ? { agentRecoveryMs, integrityGateMs, agentDatabaseAdmissionErrors } : {}),
        ...(resumeProvider && restartRecovery
          ? {
              restartRecovery: {
                ...restartRecovery,
                inferenceMs: resumeProvider.resumes.map((at) => at - startAt),
                errors: resumeProvider.errors,
              },
              startupReads,
            }
          : {}),
        completionMs,
        cpuCoreRatio,
        cpuMs,
        exitedBeforeTeardown: exit.exitedBeforeTeardown,
        exitCode: exit.exitCode,
        exitMs,
        firstOutputMs,
        firstSessionRpc,
        ...(buildCommit ? { buildCommit } : {}),
        gatewayReadyLogLine,
        gatewayReadyLogMs,
        healthz,
        ...(heapProfilePath ? { heapProfilePath } : {}),
        ...(exitListeners ? { exitListeners } : {}),
        httpListenLogLine,
        httpListenLogMs,
        hostLoadBefore,
        hostLoadAfter: loadavg(),
        maxRssMb,
        outputTail: options.snapshotCounts
          ? output.join("")
          : output.join("").split(/\r?\n/u).slice(-20).join("\n"),
        readyz,
        shutdownForced,
        shutdownMs,
        signal: exit.signal,
        startupTrace,
        startupTraceLines,
      };
    } finally {
      rssSampler?.stop();
      await resumeProvider?.close();
      if (child) {
        await stopChild(child).catch(() => undefined);
      }
    }
  });
}

async function runCase(
  options: GatewayBenchRuntimeOptions & {
    benchCase: GatewayBenchCase;
    cpuProfDir?: string;
    entry: string;
    heapProfDir?: string;
    exitListeners?: boolean;
    snapshotCounts?: boolean;
    moduleCounts?: boolean;
    runs: number;
    timeoutMs: number;
    warmup: number;
    fixtureRoot?: string;
    startAt?: number;
  },
): Promise<CaseResult> {
  const samples: GatewaySample[] = [];
  const total = options.runs + options.warmup;
  for (let index = 0; index < total; index += 1) {
    const sample = await runGatewaySample({
      ...options,
      sampleIndex: index + 1,
    });
    if (index >= options.warmup) {
      samples.push(sample);
      const heapUsedMb = sample.startupTrace["memory.ready.heapUsedMb"] ?? null;
      console.log(
        `[gateway-startup-bench] ${options.benchCase.id} run ${samples.length}/${options.runs}: completion=${formatMs(sample.completionMs)} healthz=${formatMs(sample.healthz.ms)} readyz=${formatMs(sample.readyz.ms)} sessionsRpc=${formatMs(sample.firstSessionRpc.ms)} httpListen=${formatMs(sample.httpListenLogMs)} gatewayReady=${formatMs(sample.gatewayReadyLogMs)} cpu=${formatMs(sample.cpuMs)} cpuCore=${formatRatio(sample.cpuCoreRatio)} rss=${formatMb(sample.maxRssMb)} heap=${formatMb(heapUsedMb)}`,
      );
      if (
        sample.outputTail &&
        (sample.completionMs == null ||
          sample.healthz.status !== 200 ||
          sample.readyz.status !== 200 ||
          sample.firstSessionRpc.ms === null)
      ) {
        console.error(
          `[gateway-startup-bench] ${options.benchCase.id} output tail:\n${sample.outputTail}`,
        );
      }
    } else {
      const heapUsedMb = sample.startupTrace["memory.ready.heapUsedMb"] ?? null;
      console.log(
        `[gateway-startup-bench] ${options.benchCase.id} warmup ${index + 1}/${options.warmup}: healthz=${formatMs(sample.healthz.ms)} readyz=${formatMs(sample.readyz.ms)} cpu=${formatMs(sample.cpuMs)} cpuCore=${formatRatio(sample.cpuCoreRatio)} rss=${formatMb(sample.maxRssMb)} heap=${formatMb(heapUsedMb)}`,
      );
    }
  }
  return summarizeCase(options.benchCase, samples);
}

function printResult(result: CaseResult): void {
  console.log(`\n${result.name} (${result.id})`);
  console.log(`  completion:   ${formatStats(result.summary.completionMs)}`);
  console.log(`  first output: ${formatStats(result.summary.firstOutputMs)}`);
  console.log(`  CPU:          ${formatStats(result.summary.cpuMs)}`);
  console.log(`  CPU core:     ${formatStats(result.summary.cpuCoreRatio, formatRatio)}`);
  console.log(`  /healthz:     ${formatStats(result.summary.healthzMs)}`);
  console.log(`  http listen:  ${formatStats(result.summary.httpListenLogMs)}`);
  console.log(`  gateway ready: ${formatStats(result.summary.gatewayReadyLogMs)}`);
  console.log(`  /readyz:      ${formatStats(result.summary.readyzMs)}`);
  console.log(`  sessions RPC: ${formatStats(result.summary.firstSessionRpcMs)}`);
  console.log(`  shutdown:     ${formatStats(result.summary.shutdownMs)}`);
  console.log(`  max RSS:      ${formatStats(result.summary.maxRssMb, formatMb)}`);
  console.log(
    `  ready memory: rss=${formatStats(result.summary.startupTrace["memory.ready.rssMb"], formatMb)} heap=${formatStats(result.summary.startupTrace["memory.ready.heapUsedMb"], formatMb)} external=${formatStats(result.summary.startupTrace["memory.ready.externalMb"], formatMb)}`,
  );
  console.log(
    `  post-ready memory: rss=${formatStats(result.summary.startupTrace["memory.post-ready.rssMb"], formatMb)} heap=${formatStats(result.summary.startupTrace["memory.post-ready.heapUsedMb"], formatMb)} external=${formatStats(result.summary.startupTrace["memory.post-ready.externalMb"], formatMb)}`,
  );
  console.log(
    `  prepared runtime: agents=${formatStats(result.summary.startupTrace["sidecars.model-runtime-build.agentCount"], String)} workspaces=${formatStats(result.summary.startupTrace["sidecars.model-runtime-build.workspaceGroupCount"], String)} configuredGroups=${formatStats(result.summary.startupTrace["sidecars.model-runtime-build.configuredFactsGroupCount"], String)} configuredModels=${formatStats(result.summary.startupTrace["sidecars.model-runtime-build.configuredRuntimeModelCount"], String)} generatedPlugins=${formatStats(result.summary.startupTrace["sidecars.model-runtime-build.generatedCatalogPluginCount"], String)} generatedReads=${formatStats(result.summary.startupTrace["sidecars.model-runtime-build.generatedCatalogReadCount"], String)} sources=${formatStats(result.summary.startupTrace["sidecars.model-runtime-build.catalogSourceCount"], String)} credentials=${formatStats(result.summary.startupTrace["sidecars.model-runtime-build.credentialGroupCount"], String)} catalogs=${formatStats(result.summary.startupTrace["sidecars.model-runtime-build.catalogGroupCount"], String)} registries=${formatStats(result.summary.startupTrace["sidecars.model-runtime-build.runtimeRegistryCount"], String)} workspaceFacts=${formatStats(result.summary.startupTrace["sidecars.model-runtime-build.workspaceFactsMs"])} runtimePlugins=${formatStats(result.summary.startupTrace["sidecars.model-runtime-build.runtimePluginMs"])} metadata=${formatStats(result.summary.startupTrace["sidecars.model-runtime-build.pluginMetadataMs"])} staticProviders=${formatStats(result.summary.startupTrace["sidecars.model-runtime-build.staticProviderCatalogMs"])} ambientAuth=${formatStats(result.summary.startupTrace["sidecars.model-runtime-build.ambientCredentialsMs"])} agentFacts=${formatStats(result.summary.startupTrace["sidecars.model-runtime-build.agentFactsMs"])} configuredProjection=${formatStats(result.summary.startupTrace["sidecars.model-runtime-build.configuredProjectionMs"])} sourceMs=${formatStats(result.summary.startupTrace["sidecars.model-runtime-build.catalogSourceMs"])} registryMs=${formatStats(result.summary.startupTrace["sidecars.model-runtime-build.registryMs"])} sourceLimit=${formatStats(result.summary.startupTrace["sidecars.model-runtime-build.sourceConcurrencyLimitCount"], String)} fullCatalogLimit=${formatStats(result.summary.startupTrace["sidecars.model-runtime-build.fullCatalogConcurrencyLimitCount"], String)} staticCatalog=${formatStats(result.summary.startupTrace["benchmark.preparedRuntimeStaticCatalogCallCount"], String)} pluginLoader=${formatStats(result.summary.startupTrace["sidecars.plugin-loader.callsCount"], String)} eventLoopMax=${formatStats(result.summary.startupTrace["sidecars.model-runtime.eventLoopMax"])}`,
  );
  const trace = selectSlowStartupTraceDurations(result.summary.startupTrace, 8);
  if (trace.length > 0) {
    console.log("  trace top:");
    for (const [name, stats] of trace) {
      console.log(`    ${name}: ${formatStats(stats)}`);
    }
  }
}

async function main() {
  const argv = process.argv.slice(2);
  if (hasHelpFlag(argv)) {
    printUsage();
    return;
  }

  const options = parseOptions(argv);
  const slowAgent = options.cases.length === 1 && options.cases[0]?.id === "slowAgentDatabase";
  const teamBoot = options.cases.length === 1 && options.cases[0]?.id === "teamBoot";
  const fixtureFile = teamBoot ? "team-boot-fixture.json" : "slow-agent-fixture.json";
  const needsPreparedFixture = options.cases.some(
    ({ id }) => id === "slowAgentDatabase" || id === "teamBoot",
  );
  if (options.fixtureRoot || options.seedOnly || needsPreparedFixture) {
    if (
      (!slowAgent && !teamBoot) ||
      !options.fixtureRoot ||
      (!options.seedOnly && (options.runs !== 1 || options.warmup !== 0))
    ) {
      throw new CliArgumentError(
        "teamBoot and slowAgentDatabase require --fixture-root and either --seed-only or --runs 1 --warmup 0",
      );
    }
    if (options.seedOnly) {
      if (teamBoot) {
        await seedTeamBootFixture(path.resolve(options.fixtureRoot), options.cases[0]!);
        return;
      }
      await seedSlowAgentFixture(
        path.resolve(options.fixtureRoot),
        options.agentDatabaseMib,
        options.agentGateDelayMs,
      );
      return;
    }
    if (!existsSync(path.join(options.fixtureRoot, fixtureFile))) {
      throw new CliArgumentError("--fixture-root must first be prepared with --seed-only");
    }
    if (teamBoot) {
      const fixture = JSON.parse(
        readFileSync(path.join(options.fixtureRoot, "team-boot-fixture.json"), "utf8"),
      ) as {
        agentDatabaseMib?: number;
        bundledPluginFixture?: OpenClawConfig;
        publicationGitDelayMs?: number;
        publicationApiDelayMs?: number;
        teamScale?: boolean;
        heldAgentSchema?: boolean;
        pluginMigrationFixture?: GatewayBenchCase["pluginMigrationFixture"];
        restartSessions?: number;
      };
      if (fixture.restartSessions !== options.cases[0]?.restartSessions) {
        throw new CliArgumentError("--restart-sessions must match the prepared fixture");
      }
      if (fixture.agentDatabaseMib !== options.cases[0]?.agentDatabaseMib) {
        throw new CliArgumentError("--agent-database-mib must match the prepared fixture");
      }
      if (fixture.pluginMigrationFixture !== options.cases[0]?.pluginMigrationFixture) {
        throw new CliArgumentError("--plugin-migration-fixture must match the prepared fixture");
      }
      if (Boolean(fixture.teamScale) !== Boolean(options.cases[0]?.teamScale)) {
        throw new CliArgumentError("--team-scale must match the prepared fixture");
      }
      if (Boolean(fixture.heldAgentSchema) !== Boolean(options.cases[0]?.heldAgentSchema)) {
        throw new CliArgumentError("--held-agent-schema must match the prepared fixture");
      }
      if (
        JSON.stringify(fixture.bundledPluginFixture ?? {}) !==
        JSON.stringify(options.cases[0]?.bundledPluginFixture ?? {})
      ) {
        throw new CliArgumentError("--bundled-plugin-fixture must match the prepared fixture");
      }
      if (fixture.publicationApiDelayMs !== options.cases[0]?.publicationApiDelayMs) {
        throw new CliArgumentError("--publication-api-delay-ms must match the prepared fixture");
      }
      if (fixture.publicationGitDelayMs !== options.cases[0]?.publicationGitDelayMs) {
        throw new CliArgumentError("--publication-git-delay-ms must match the prepared fixture");
      }
    }
  }
  if (
    options.startAt !== undefined &&
    (options.cases.length !== 1 || options.runs !== 1 || options.warmup !== 0)
  ) {
    throw new CliArgumentError("--start-at requires one case with --runs 1 --warmup 0");
  }
  if (options.installedCohort) {
    const { runInstalledGatewayBenchmark } = await import("./lib/gateway-bench-installed.ts");
    process.exitCode = await runInstalledGatewayBenchmark({
      inputPath: options.installedCohort,
      outputPath: options.output!,
      child: options.installedChild,
      diagnostic: options.installedCpuDiagnostic,
      argv,
    });
    return;
  }
  if (options.cpuProfDir) {
    mkdirSync(options.cpuProfDir, { recursive: true });
  }
  if (options.heapProfDir) {
    mkdirSync(options.heapProfDir, { recursive: true });
  }
  const results: CaseResult[] = [];
  for (const benchCase of options.cases) {
    results.push(await runCase({ ...options, benchCase }));
  }

  const payload = {
    entry: options.entry,
    gatewayRuntime: options.gatewayRuntime,
    gatewayCpus: options.gatewayCpus,
    generatedAt: new Date().toISOString(),
    ...(teamBoot
      ? {
          fixture: JSON.parse(readFileSync(path.join(options.fixtureRoot!, fixtureFile), "utf8")),
        }
      : {}),
    results,
  };
  if (options.output) {
    writeBenchmarkJson(payload, options.output);
  }
  if (options.json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    for (const result of results) {
      printResult(result);
    }
  }

  const failures = collectResultFailures(results, options.assertExitListeners);
  if (failures.length > 0) {
    printBenchmarkFailures(failures);
    process.exitCode = 1;
  }
}

export const testing = {
  collectResultFailures,
  listIncidentPackagedPluginArtifacts,
  parseOptions,
  summarizeCase,
  waitForStartupTracePhase,
  withGatewayBenchRoot,
  writeIncidentFixture,
  writeConfig,
};

if (isMainModule({ currentFile: fileURLToPath(import.meta.url) })) {
  main().catch((err: unknown) => {
    if (err instanceof CliArgumentError) {
      console.error(err.message);
      process.exitCode = 1;
      return;
    }
    console.error(err instanceof Error ? err.stack : String(err));
    process.exitCode = 1;
  });
}
