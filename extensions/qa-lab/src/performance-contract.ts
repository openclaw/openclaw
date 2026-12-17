import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { summarizeLiveTransportRttSamples } from "./live-transports/shared/live-transport-rtt.js";
import { qaPerformanceFixtureIdentity } from "./performance-fixtures.js";
import {
  QA_PERFORMANCE_PROFILE_LIMITS,
  QA_PERFORMANCE_SCENARIO_LIMITS,
  QA_PERFORMANCE_SURFACE_LIMITS,
} from "./performance-policy.js";
import { qaPerformanceObservedCpuPercentMax } from "./performance-sampling.js";

export const QA_PERFORMANCE_SCHEMA = "qa-performance.v1" as const;
export const QA_PERFORMANCE_METHOD = "qa-owned-process-tree-v1" as const;
export const QA_PERFORMANCE_PROFILES = ["smoke", "diagnostic", "soak", "release"] as const;
export const QA_PERFORMANCE_LANES = [
  "mock-provider",
  "mock-deep-profile",
  "live-openai-candidate",
  "gateway-cold-turn-calibration",
] as const;
export type QaPerformanceProfile = (typeof QA_PERFORMANCE_PROFILES)[number];
export type QaPerformanceLane = (typeof QA_PERFORMANCE_LANES)[number];
export type QaPerformanceCell = {
  scenario: string;
  fixture: string;
  boundary: "gateway-process" | "local-cli" | "gateway-session";
};
export type QaPerformanceResource = {
  atMs: number;
  rootPid: number;
  rssBytes: number | null;
  cpuMs: number | null;
  rootRssBytes: number | null;
  rootCpuMs: number | null;
  collectionMs: number;
  harnessRssBytes: number;
};
export type QaPerformancePhase = {
  name: string;
  role: "gateway-tree" | "agent-cli-tree" | "command-tree";
  durationMs: number;
  metrics: Record<string, number | null>;
  resources: QaPerformanceResource[];
  sampling: {
    requestedIntervalMs: number;
    observedMaxGapMs: number | null;
    collectionMs: number;
    observedPeakRssBytes: number | null;
    observedMaxCpuMs: number | null;
  };
};
export type QaPerformanceSample = {
  scenario: string;
  fixture: string;
  fixtureSha256: string;
  configSha256: string;
  repeat: number;
  boundary: QaPerformanceCell["boundary"];
  instrumentation: "none" | "cpu-heap-trace";
  status: "pass" | "fail";
  cleanup: "confirmed" | "unconfirmed";
  assertions: Array<{ name: string; passed: boolean }>;
  phases: QaPerformancePhase[];
  artifacts: string[];
  errors: string[];
};
export type QaPerformanceReport = {
  schemaVersion: typeof QA_PERFORMANCE_SCHEMA;
  methodology: typeof QA_PERFORMANCE_METHOD;
  targetSha: string;
  harnessSha: string;
  targetRoot: string;
  startedAt: string;
  finishedAt: string;
  profile: QaPerformanceProfile;
  lane: QaPerformanceLane;
  repeat: number;
  model: string;
  host: {
    platform: string;
    arch: string;
    node: string;
    cpuModel: string;
    cpuCount: number;
    totalMemoryBytes: number;
    loadAverage: number[];
  };
  coverage: { expected: string[]; observed: string[]; missing: string[] };
  samples: QaPerformanceSample[];
  correctness: { status: "pass" | "fail"; reasons: string[] };
  regression: {
    status: "pass" | "fail" | "not-evaluated";
    reasons: string[];
  };
  status: "pass" | "fail";
  gate: boolean;
  errors: string[];
};

const measurement = z.number().finite().nonnegative();
const strings = z.array(z.string());
const verdict = z.enum(["pass", "fail"]);
const reportSchema: z.ZodType<QaPerformanceReport> = z.object({
  schemaVersion: z.literal(QA_PERFORMANCE_SCHEMA),
  methodology: z.literal(QA_PERFORMANCE_METHOD),
  targetSha: z.string().regex(/^[a-f0-9]{40}$/u),
  harnessSha: z.string().regex(/^[a-f0-9]{40}$/u),
  targetRoot: z.string().min(1),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime(),
  profile: z.enum(QA_PERFORMANCE_PROFILES),
  lane: z.enum(QA_PERFORMANCE_LANES),
  repeat: z.number().int().positive(),
  model: z.string().min(1),
  host: z.object({
    platform: z.string().min(1),
    arch: z.string().min(1),
    node: z.string().min(1),
    cpuModel: z.string().min(1),
    cpuCount: z.number().int().positive(),
    totalMemoryBytes: measurement.positive(),
    loadAverage: z.array(measurement),
  }),
  coverage: z.object({ expected: strings, observed: strings, missing: strings }),
  samples: z.array(
    z.object({
      scenario: z.string().min(1),
      fixture: z.string().min(1),
      fixtureSha256: z.string().regex(/^[a-f0-9]{64}$/u),
      configSha256: z.string().regex(/^[a-f0-9]{64}$/u),
      repeat: z.number().int().positive(),
      boundary: z.enum(["gateway-process", "local-cli", "gateway-session"]),
      instrumentation: z.enum(["none", "cpu-heap-trace"]),
      status: verdict,
      cleanup: z.enum(["confirmed", "unconfirmed"]),
      assertions: z.array(z.object({ name: z.string().min(1), passed: z.boolean() })),
      phases: z.array(
        z.object({
          name: z.string().min(1),
          role: z.enum(["gateway-tree", "agent-cli-tree", "command-tree"]),
          durationMs: measurement,
          metrics: z.record(z.string(), measurement.nullable()),
          resources: z.array(
            z.object({
              atMs: measurement,
              rootPid: z.number().int().positive(),
              rssBytes: measurement.nullable(),
              cpuMs: measurement.nullable(),
              rootRssBytes: measurement.nullable(),
              rootCpuMs: measurement.nullable(),
              collectionMs: measurement,
              harnessRssBytes: measurement,
            }),
          ),
          sampling: z.object({
            requestedIntervalMs: measurement.positive(),
            observedMaxGapMs: measurement.nullable(),
            collectionMs: measurement,
            observedPeakRssBytes: measurement.nullable(),
            observedMaxCpuMs: measurement.nullable(),
          }),
        }),
      ),
      artifacts: strings,
      errors: strings,
    }),
  ),
  correctness: z.object({ status: verdict, reasons: strings }),
  regression: z.object({
    status: z.enum(["pass", "fail", "not-evaluated"]),
    reasons: strings,
  }),
  status: verdict,
  gate: z.boolean(),
  errors: strings,
});

const fresh = (fixture = "fresh"): QaPerformanceCell => ({
  scenario: "fresh-install",
  fixture,
  boundary: "gateway-process",
});
const gateway = (fixture = "many-bundled-plugins"): QaPerformanceCell => ({
  scenario: "gateway-performance",
  fixture,
  boundary: "gateway-process",
});
const bundled: QaPerformanceCell = {
  scenario: "bundled-plugin-startup",
  fixture: "fresh",
  boundary: "gateway-process",
};
const local: QaPerformanceCell = {
  scenario: "agent-cold-warm-message",
  fixture: "mock-openai-provider",
  boundary: "local-cli",
};

export function selectQaPerformanceCells(
  profile: QaPerformanceProfile,
  lane: QaPerformanceLane,
): QaPerformanceCell[] {
  if (lane === "gateway-cold-turn-calibration") {
    return [
      {
        scenario: "gateway-cold-turn-calibration",
        fixture: "mock-openai-provider",
        boundary: "gateway-session",
      },
    ];
  }
  if (lane === "live-openai-candidate") {
    return [{ ...local, fixture: "live-openai-provider" }];
  }
  const cells =
    profile === "release"
      ? [fresh(), fresh("onboarded-user"), bundled, gateway(), local]
      : profile === "smoke"
        ? [fresh(), bundled, gateway(), local]
        : profile === "soak"
          ? [gateway(), gateway("slow-filesystem"), local]
          : [gateway(), local];
  return lane === "mock-deep-profile"
    ? cells.filter((cell) => cell.scenario !== bundled.scenario)
    : cells;
}

export function qaPerformanceSampleKey(
  cell: Pick<QaPerformanceSample, "scenario" | "fixture" | "repeat">,
) {
  return `${cell.scenario}:${cell.fixture}#${cell.repeat}`;
}

export function expectedQaPerformancePhases(cell: QaPerformanceCell): string[] {
  if (cell.boundary === "local-cli") {
    return ["cold-agent-turn", "warm-agent-turn", "status"];
  }
  if (cell.boundary === "gateway-session") {
    return ["cold-start", "settled", "cold-session-turn"];
  }
  return [
    "cold-start",
    "status",
    "plugins-list",
    "models-list",
    ...(cell.scenario === "fresh-install" ? ["plugins-update"] : ["warm-start"]),
    ...(cell.scenario === "bundled-plugin-startup" ? ["plugins-registry"] : []),
    "health-tail",
  ];
}

function requiredMetrics(name: string): string[] {
  if (name === "cold-agent-turn" || name === "warm-agent-turn") {
    return ["preProviderMs", "providerMs", "postProviderMs", "providerRequestCount"];
  }
  if (name === "settled") {
    return ["rssBytes", "elapsedMs"];
  }
  if (name === "cold-session-turn") {
    return ["firstStreamMs"];
  }
  if (name === "health-tail") {
    return ["healthP95Ms", "healthMaxMs"];
  }
  return [];
}

function validMeasurement(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function sameMeasurement(actual: number | null, expected: number | null) {
  return (
    actual === expected ||
    (actual !== null && expected !== null && Math.abs(actual - expected) <= 1e-6)
  );
}

function validateResources(phase: QaPerformancePhase, key: string, reasons: string[]) {
  const rss = phase.resources.flatMap((row) => (row.rssBytes === null ? [] : [row.rssBytes]));
  const cpu = phase.resources.flatMap((row) => (row.cpuMs === null ? [] : [row.cpuMs]));
  const gaps = phase.resources
    .slice(1)
    .map((row, index) => row.atMs - phase.resources[index]!.atMs);
  if (!phase.resources.some((row) => row.rssBytes !== null && row.cpuMs !== null)) {
    reasons.push(`no process-tree samples ${key}`);
  }
  if (phase.resources.some((row) => row.atMs > phase.durationMs) || gaps.some((gap) => gap < 0)) {
    reasons.push(`invalid resource timeline ${key}`);
  }
  if (
    !sameMeasurement(
      phase.metrics.cpuPercentMax ?? null,
      qaPerformanceObservedCpuPercentMax(
        phase.resources,
        "tree",
        phase.sampling.requestedIntervalMs,
      ),
    )
  ) {
    reasons.push(`CPU interval summary mismatch ${key}`);
  }
  if (
    !sameMeasurement(
      phase.metrics.rootCpuPercentMax ?? null,
      qaPerformanceObservedCpuPercentMax(
        phase.resources,
        "root",
        phase.sampling.requestedIntervalMs,
      ),
    )
  ) {
    reasons.push(`root CPU interval summary mismatch ${key}`);
  }
  const rootRss = phase.resources.flatMap((row) =>
    row.rootRssBytes === null ? [] : [row.rootRssBytes],
  );
  if (
    !sameMeasurement(
      phase.metrics.rootRssPeakBytes ?? null,
      rootRss.length ? Math.max(...rootRss) : null,
    )
  ) {
    reasons.push(`root RSS summary mismatch ${key}`);
  }
  const expected = {
    observedPeakRssBytes: rss.length ? Math.max(...rss) : null,
    observedMaxCpuMs: cpu.length ? Math.max(...cpu) : null,
    observedMaxGapMs: gaps.length ? Math.max(...gaps) : null,
    collectionMs: phase.resources.reduce((total, row) => total + row.collectionMs, 0),
  };
  for (const metric of [
    "observedPeakRssBytes",
    "observedMaxCpuMs",
    "observedMaxGapMs",
    "collectionMs",
  ] as const) {
    if (!sameMeasurement(phase.sampling[metric], expected[metric])) {
      reasons.push(`resource summary mismatch ${key}/${metric}`);
    }
  }
}

function diagnosticArtifactKinds(sample: QaPerformanceSample) {
  return [
    [".cpuprofile", sample.artifacts.some((file) => file.endsWith(".cpuprofile"))],
    [".heapsnapshot.gz", sample.artifacts.some((file) => /\.heapsnapshot(?:\.gz)?$/u.test(file))],
    ["trace JSON", sample.artifacts.some((file) => /(?:^|[/\\])trace-[^/\\]+\.json$/u.test(file))],
  ] as const;
}

function artifactPath(sample: QaPerformanceSample, artifact: string) {
  const normalized = artifact.replaceAll("\\", "/");
  const prefix = `raw/${sample.scenario}-${sample.fixture}/${sample.repeat}/`;
  return (
    normalized.startsWith(prefix) &&
    !normalized.split("/").some((part) => part === ".." || part === ".") &&
    !path.isAbsolute(artifact)
  );
}

export async function verifyQaPerformanceArtifacts(
  sample: QaPerformanceSample,
  outputDir: string,
): Promise<string[]> {
  const errors: string[] = [];
  for (const artifact of sample.artifacts) {
    if (!artifactPath(sample, artifact)) {
      errors.push(`invalid artifact reference ${artifact}`);
      continue;
    }
    try {
      const root = await fs.realpath(outputDir);
      const file = await fs.realpath(path.resolve(root, artifact));
      const relative = path.relative(root, file);
      if (relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error("artifact outside output directory");
      }
      const stat = await fs.stat(file);
      if (!stat.isFile() || stat.size === 0) {
        throw new Error("artifact is not a nonempty file");
      }
    } catch {
      errors.push(`missing or invalid artifact file ${artifact}`);
    }
  }
  if (sample.instrumentation === "cpu-heap-trace") {
    for (const [kind, present] of diagnosticArtifactKinds(sample)) {
      if (!present) {
        errors.push(`missing diagnostic artifact ${kind}`);
      }
    }
  }
  return errors;
}

type Thresholds = Record<string, unknown>;
function policyLimits(report: QaPerformanceReport, sample: QaPerformanceSample) {
  const scenarios: Record<string, Thresholds> = QA_PERFORMANCE_SCENARIO_LIMITS;
  const profiles: Record<
    string,
    {
      roles: Record<string, Thresholds>;
      surfaces: Record<
        string,
        { thresholds?: Thresholds; roleThresholds?: Record<string, Thresholds> }
      >;
    }
  > = QA_PERFORMANCE_PROFILE_LIMITS;
  const profile = profiles[report.profile]!;
  const surfaceId = sample.boundary === "local-cli" ? "agent-cli-local-turn" : sample.scenario;
  const surfaceDefinitions: Record<
    string,
    { thresholds?: Thresholds; roleThresholds?: Record<string, Thresholds> }
  > = QA_PERFORMANCE_SURFACE_LIMITS;
  const surface = surfaceDefinitions[surfaceId];
  const calibration = profile.surfaces[surfaceId];
  const roles: Record<string, Thresholds> = {};
  for (const layer of [profile.roles, surface?.roleThresholds, calibration?.roleThresholds]) {
    for (const [role, values] of Object.entries(layer ?? {})) {
      roles[role] = { ...roles[role], ...values };
    }
  }
  return {
    thresholds: {
      ...surface?.thresholds,
      ...calibration?.thresholds,
      ...scenarios[sample.scenario],
    },
    roles,
  };
}

function evaluateThresholds(
  report: QaPerformanceReport,
  sample: QaPerformanceSample,
  reasons: string[],
) {
  const { thresholds, roles } = policyLimits(report, sample);
  const limit = (key: string): number | undefined =>
    typeof thresholds[key] === "number" ? thresholds[key] : undefined;
  const check = (label: string, value: number | null | undefined, maximum: number | undefined) => {
    if (maximum !== undefined && validMeasurement(value) && value > maximum) {
      reasons.push(`${qaPerformanceSampleKey(sample)}/${label} ${value} exceeds ${maximum}`);
    }
  };
  const rssLimit = (value: unknown): number | undefined => {
    if (typeof value === "number") {
      return value;
    }
    if (
      !value ||
      typeof value !== "object" ||
      !("baselineByNodeMajor" in value) ||
      !("maxRegressionPercent" in value) ||
      !("absoluteCeilingMb" in value)
    ) {
      return undefined;
    }
    const major = /^v?(\d+)/u.exec(report.host.node)?.[1];
    const baseline =
      major && typeof value.baselineByNodeMajor === "object" && value.baselineByNodeMajor !== null
        ? Reflect.get(value.baselineByNodeMajor, major)
        : undefined;
    if (
      typeof baseline === "number" &&
      typeof value.maxRegressionPercent === "number" &&
      typeof value.absoluteCeilingMb === "number"
    ) {
      return Math.min(baseline * (1 + value.maxRegressionPercent / 100), value.absoluteCeilingMb);
    }
    reasons.push(
      `${qaPerformanceSampleKey(sample)} no RSS policy baseline for Node ${report.host.node}`,
    );
    return undefined;
  };
  const scenarioRss = rssLimit(thresholds.peakRssMb);
  for (const phase of sample.phases) {
    const durationKey =
      phase.name === "cold-start"
        ? limit("gatewayReadyMs") !== undefined
          ? "gatewayReadyMs"
          : "coldReadyMs"
        : phase.name === "warm-start"
          ? "warmReadyMs"
          : phase.name === "cold-agent-turn"
            ? "coldAgentTurnMs"
            : phase.name === "warm-agent-turn"
              ? "warmAgentTurnMs"
              : phase.name === "status"
                ? "statusMs"
                : phase.name === "plugins-list"
                  ? "pluginsListMs"
                  : phase.name === "models-list"
                    ? "modelsListMs"
                    : undefined;
    if (durationKey) {
      check(`${phase.name}/durationMs`, phase.durationMs, limit(durationKey));
    }
    if (phase.name.endsWith("agent-turn")) {
      check(
        `${phase.name}/preProviderMs`,
        phase.metrics.preProviderMs,
        limit(phase.name === "cold-agent-turn" ? "coldPreProviderMs" : "warmPreProviderMs") ??
          limit("preProviderMs"),
      );
      check(`${phase.name}/providerMs`, phase.metrics.providerMs, limit("providerFinalMs"));
    }
    check(`${phase.name}/healthP95Ms`, phase.metrics.healthP95Ms, limit("postReadyHealthP95Ms"));
    const role =
      phase.role === "gateway-tree"
        ? "gateway"
        : phase.role === "agent-cli-tree"
          ? "agent-cli"
          : phase.name === "status"
            ? "status-cli"
            : phase.name === "models-list"
              ? "model-cli"
              : "plugin-cli";
    const treeCpu = roles[phase.role]?.maxCpuPercent;
    check(
      `${phase.name}/tree/cpuPercentMax`,
      phase.metrics.cpuPercentMax,
      typeof treeCpu === "number" ? treeCpu : undefined,
    );
    const treeRss = rssLimit(roles[phase.role]?.peakRssMb);
    check(
      `${phase.name}/tree/observedPeakRssBytes`,
      phase.sampling.observedPeakRssBytes,
      treeRss === undefined ? undefined : treeRss * 1024 * 1024,
    );
    const roleCpu = roles[role]?.maxCpuPercent;
    const cpuLimits = [
      limit("cpuPercentMax"),
      typeof roleCpu === "number" ? roleCpu : undefined,
    ].filter((value): value is number => value !== undefined);
    if (cpuLimits.length) {
      check(`${phase.name}/cpuPercentMax`, phase.metrics.rootCpuPercentMax, Math.min(...cpuLimits));
    }
    check(`${phase.name}/eventLoopMaxMs`, phase.metrics.eventLoopMaxMs, limit("eventLoopMaxMs"));
    const roleRss = roles[role]?.peakRssMb;
    const rssLimits = [scenarioRss, rssLimit(roleRss)].filter(
      (value): value is number => value !== undefined,
    );
    if (rssLimits.length) {
      check(
        `${phase.name}/observedPeakRssBytes`,
        phase.metrics.rootRssPeakBytes,
        Math.min(...rssLimits) * 1024 * 1024,
      );
    }
  }
  const cold = sample.phases.find((phase) => phase.name === "cold-agent-turn");
  const warm = sample.phases.find((phase) => phase.name === "warm-agent-turn");
  if (cold && warm) {
    check(
      "coldWarmDeltaMs",
      Math.max(0, cold.durationMs - warm.durationMs),
      limit("coldWarmDeltaMs"),
    );
  }
}

export function validateQaPerformanceSampleMeasurements(
  sample: QaPerformanceSample,
  cell: QaPerformanceCell,
): string[] {
  const reasons: string[] = [];
  const key = qaPerformanceSampleKey(sample);
  const phaseNames = new Set<string>();
  const selectedPhases = expectedQaPerformancePhases(cell);
  for (const phase of sample.phases) {
    const phaseKey = `${key}/${phase.name}`;
    if (phaseNames.has(phase.name)) {
      reasons.push(`duplicate phase ${phaseKey}`);
    }
    phaseNames.add(phase.name);
    if (!selectedPhases.includes(phase.name)) {
      reasons.push(`unselected phase ${phaseKey}`);
    }
    const role = phase.name.endsWith("agent-turn")
      ? "agent-cli-tree"
      : ["status", "plugins-list", "models-list", "plugins-update", "plugins-registry"].includes(
            phase.name,
          )
        ? "command-tree"
        : "gateway-tree";
    if (phase.role !== role) {
      reasons.push(`wrong resource role ${phaseKey}`);
    }
    for (const metric of new Set([
      "cpuPercentMax",
      "rootCpuPercentMax",
      "rootRssPeakBytes",
      "eventLoopMaxMs",
      ...requiredMetrics(phase.name),
      ...Object.keys(phase.metrics),
    ])) {
      const shortCpuWindow =
        (metric === "cpuPercentMax" || metric === "rootCpuPercentMax") &&
        phase.metrics[metric] === null &&
        phase.durationMs < phase.sampling.requestedIntervalMs;
      if (!shortCpuWindow && !validMeasurement(phase.metrics[metric])) {
        reasons.push(`missing measurement ${phaseKey}/${metric}`);
      }
    }
    if (
      phase.name.endsWith("agent-turn") &&
      (!Number.isSafeInteger(phase.metrics.providerRequestCount) ||
        (phase.metrics.providerRequestCount ?? 0) < 1)
    ) {
      reasons.push(`no provider request ${phaseKey}`);
    }
    validateResources(phase, phaseKey, reasons);
    if (
      phase.name === "cold-session-turn" &&
      (phase.metrics.firstStreamMs ?? Infinity) > phase.durationMs
    ) {
      reasons.push(`first stream outside phase ${key}`);
    }
    if (
      phase.name === "settled" &&
      ((phase.metrics.elapsedMs ?? 0) < 120_000 ||
        (phase.metrics.elapsedMs ?? Infinity) > phase.durationMs)
    ) {
      reasons.push(`unsettled RSS ${key}`);
    }
    if (
      phase.name === "health-tail" &&
      (phase.metrics.healthP95Ms ?? Infinity) > (phase.metrics.healthMaxMs ?? -1)
    ) {
      reasons.push(`invalid health percentiles ${key}`);
    }
  }
  for (const name of selectedPhases) {
    if (!phaseNames.has(name)) {
      reasons.push(`missing phase ${key}/${name}`);
    }
  }

  return reasons;
}

export function validateQaPerformanceReport(value: unknown): QaPerformanceReport {
  return evaluateQaPerformanceReport(reportSchema.parse(value));
}

export function evaluateQaPerformanceReport(report: QaPerformanceReport): QaPerformanceReport {
  const parsed = reportSchema.safeParse(report);
  if (!parsed.success) {
    const expected =
      QA_PERFORMANCE_PROFILES.includes(report.profile) &&
      QA_PERFORMANCE_LANES.includes(report.lane) &&
      Number.isSafeInteger(report.repeat) &&
      report.repeat > 0
        ? selectQaPerformanceCells(report.profile, report.lane).flatMap((cell) =>
            Array.from({ length: report.repeat }, (_, index) =>
              qaPerformanceSampleKey({ ...cell, repeat: index + 1 }),
            ),
          )
        : [];
    const observed = report.samples.map(qaPerformanceSampleKey);
    report.coverage = {
      expected,
      observed,
      missing: expected.filter((key) => !observed.includes(key)),
    };
    report.correctness = {
      status: "fail",
      reasons: [
        ...report.errors,
        ...report.samples.flatMap((sample) => sample.errors),
        ...parsed.error.issues.map(
          (issue) => `invalid report ${issue.path.join(".")}: ${issue.message}`,
        ),
      ],
    };
    report.regression = { status: "not-evaluated", reasons: [] };
    report.status = "fail";
    return report;
  }
  const cells = selectQaPerformanceCells(report.profile, report.lane);
  const expected = cells.flatMap((cell) =>
    Array.from({ length: report.repeat }, (_, index) =>
      qaPerformanceSampleKey({ ...cell, repeat: index + 1 }),
    ),
  );
  const seen = new Set<string>();
  const reasons = [...report.errors];
  const regressions: string[] = [];
  if (Date.parse(report.finishedAt) < Date.parse(report.startedAt)) {
    reasons.push("invalid report chronology");
  }
  for (const sample of report.samples) {
    const key = qaPerformanceSampleKey(sample);
    if (seen.has(key)) {
      reasons.push(`duplicate sample ${key}`);
    }
    seen.add(key);
    const cell = cells.find(
      (candidate) => candidate.scenario === sample.scenario && candidate.fixture === sample.fixture,
    );
    if (!cell || !expected.includes(key)) {
      reasons.push(`unselected sample ${key}`);
      continue;
    }
    if (sample.boundary !== cell.boundary) {
      reasons.push(`wrong process boundary ${key}`);
    }
    if (sample.fixtureSha256 !== qaPerformanceFixtureIdentity(cell.fixture)) {
      reasons.push(`fixture identity mismatch ${key}`);
    }
    if (sample.status !== "pass" || sample.cleanup !== "confirmed" || sample.errors.length) {
      reasons.push(`failed sample or cleanup ${key}`);
    }
    if (!sample.assertions.length || sample.assertions.some((assertion) => !assertion.passed)) {
      reasons.push(`correctness assertion failed ${key}`);
    }
    if ((report.lane === "mock-deep-profile") !== (sample.instrumentation === "cpu-heap-trace")) {
      reasons.push(`wrong instrumentation ${key}`);
    }
    if (
      new Set(sample.artifacts).size !== sample.artifacts.length ||
      sample.artifacts.some((artifact) => !artifactPath(sample, artifact))
    ) {
      reasons.push(`invalid artifact references ${key}`);
    }
    if (sample.instrumentation === "cpu-heap-trace") {
      for (const [kind, present] of diagnosticArtifactKinds(sample)) {
        if (!present) {
          reasons.push(`missing diagnostic artifact ${key}/${kind}`);
        }
      }
    }
    reasons.push(...validateQaPerformanceSampleMeasurements(sample, cell));
    if (sample.instrumentation === "none" && report.lane !== "mock-deep-profile") {
      evaluateThresholds(report, sample, regressions);
    }
  }
  const missing = expected.filter((key) => !seen.has(key));
  reasons.push(...missing.map((key) => `missing selected sample ${key}`));
  report.coverage = { expected, observed: [...seen], missing };
  report.correctness = { status: reasons.length ? "fail" : "pass", reasons };
  report.regression = {
    status:
      report.lane === "mock-deep-profile" ? "not-evaluated" : regressions.length ? "fail" : "pass",
    reasons: regressions,
  };
  report.status =
    report.correctness.status === "fail" || (report.gate && report.regression.status === "fail")
      ? "fail"
      : "pass";
  return report;
}

export function renderQaPerformanceMarkdown(report: QaPerformanceReport) {
  const groups = new Map<string, QaPerformancePhase[]>();
  for (const sample of report.samples.filter((item) => item.status === "pass")) {
    for (const phase of sample.phases) {
      const key = `${sample.scenario}:${sample.fixture} / ${phase.name} (${sample.instrumentation})`;
      groups.set(key, [...(groups.get(key) ?? []), phase]);
    }
  }
  const timing = (values: number[]) =>
    summarizeLiveTransportRttSamples(values.map((rttMs) => ({ rttMs, status: "pass" as const })))
      .timing;
  const format = (value: number | undefined | null) =>
    value === undefined || value === null ? "unavailable" : value.toFixed(1);
  return [
    "# QA performance",
    "",
    `Status: **${report.status}** · correctness: ${report.correctness.status} · regression: ${report.regression.status}`,
    "",
    `Target: \`${report.targetSha}\` · harness: \`${report.harnessSha}\``,
    "",
    `Profile: ${report.profile} · lane: ${report.lane} · repeats: ${report.repeat}`,
    "",
    "| Workload | Repeat | Boundary | Status | Cleanup |",
    "| --- | ---: | --- | --- | --- |",
    ...report.samples.map(
      (sample) =>
        `| ${sample.scenario}:${sample.fixture} | ${sample.repeat} | ${sample.boundary} | ${sample.status} | ${sample.cleanup} |`,
    ),
    "",
    "## Measurements",
    "",
    "| Workload / phase | n | Median ms | p95 ms | Max ms | Observed tree RSS median / max MiB | Root RSS max MiB | Observed tree CPU max % | Sampler total ms |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...[...groups].map(([key, phases]) => {
      const durations = timing(phases.map((phase) => phase.durationMs));
      const rss = timing(
        phases.flatMap((phase) =>
          phase.sampling.observedPeakRssBytes === null
            ? []
            : [phase.sampling.observedPeakRssBytes / 1024 / 1024],
        ),
      );
      const rootRss = timing(
        phases.flatMap((phase) =>
          phase.metrics.rootRssPeakBytes === null || phase.metrics.rootRssPeakBytes === undefined
            ? []
            : [phase.metrics.rootRssPeakBytes / 1024 / 1024],
        ),
      );
      const cpu = timing(
        phases.flatMap((phase) =>
          phase.metrics.cpuPercentMax === null || phase.metrics.cpuPercentMax === undefined
            ? []
            : [phase.metrics.cpuPercentMax],
        ),
      );
      return `| ${key} | ${phases.length} | ${format(durations.p50Ms)} | ${format(durations.p95Ms)} | ${format(durations.maxMs)} | ${format(rss.p50Ms)} / ${format(rss.maxMs)} | ${format(rootRss.maxMs)} | ${format(cpu.maxMs)} | ${format(phases.reduce((sum, phase) => sum + phase.sampling.collectionMs, 0))} |`;
    }),
    "",
    "## Verdict reasons",
    ...[...report.correctness.reasons, ...report.regression.reasons].map((reason) => `- ${reason}`),
    "",
    "RSS peaks and CPU are periodically observed process-tree samples, not exhaustive OS high-water marks or exited-child CPU totals. Instrumented results are diagnostic only.",
    "",
  ].join("\n");
}
