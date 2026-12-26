import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { parse as parseYaml } from "yaml";
import { isRecord } from "../../packages/normalization-core/src/record-coerce.ts";
import { readProcessMachineIdentity } from "../../src/infra/current-machine-identity.ts";
import { runManagedCommand } from "../lib/managed-child-process.mts";
import { pnpmLockfileDocuments } from "../lib/pnpm-lockfile-documents.mjs";
import { parseStrictIntegerOption } from "../lib/strict-integer-option.ts";
import {
  resolveSrePreload,
  preloadEvidenceProblem,
  type SrePreload,
} from "./team-shape-preload.ts";
import {
  resolveRefusedCallStormOptions,
  stormEvidenceProblem,
  probeEvidenceProblem,
  usabilityMeasurementsForRun,
  type RefusedCallStormOptions,
} from "./team-shape-sre.ts";
import { TEAM_STRESS_PLUGIN_IDS } from "./team-shape-stress-fixture.ts";
import {
  summarizeStressRun,
  compareStressRuns,
  type StressRun,
} from "./team-shape-stress-report.ts";
import {
  formatUsabilityTargets,
  judgeUsabilityTargets,
  type UsabilityMeasurements,
  type UsabilityTargetRow,
} from "./team-shape-usability-targets.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const headlineMetrics = new Set([
  "mainThreadCpuPercent",
  "allocationMiBPerSecond",
  "sampledSurvivorMiBPerSecond",
  "gcSecondsPerMinute",
  "eventLoopP99Ms",
  "eventLoopP999Ms",
  "sessionsListP99Ms",
  "rssMiB",
  "heapMiB",
  "oldGenerationAfterGcMiB",
  "workerHeapMiB",
]);
const rounded = (value: number | null) => (value === null ? null : Number(value.toFixed(3)));

export function parseStressOptions(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      base: { type: "string" },
      candidate: { type: "string", default: root },
      output: { type: "string" },
      minutes: { type: "string", default: "10" },
      pairs: { type: "string", default: "2" },
      "aa-pairs": { type: "string", default: "0" },
      clients: { type: "string", default: "65" },
      runs: { type: "string", default: "4" },
      sessions: { type: "string", default: "10800" },
      agents: { type: "string", default: "4" },
      plugins: { type: "string", default: "40" },
      seed: { type: "string", default: "1711" },
      now: { type: "string", default: String(Date.now()) },
      "transcript-mib": { type: "string", default: "128" },
      "poll-ms": { type: "string", default: "25000" },
      "list-weight": { type: "string", default: "16" },
      "round-ms": { type: "string", default: "60000" },
      "churn-ms": { type: "string", default: "6000" },
      "warmup-ms": { type: "string", default: "60000" },
      mode: { type: "string", default: "both" },
      "smoke-seconds": { type: "string" },
      "fixture-only": { type: "boolean" },
      "operator-model-policy": { type: "boolean" },
      "gateway-preload": { type: "string" },
      "memory-limit-mib": { type: "string" },
      "worker-heap-snapshot": { type: "boolean" },
      "knowledge-worker-heap": { type: "boolean" },
      "worktree-tool-churn": { type: "boolean" },
      "oldgen-workload": { type: "boolean" },
      "auth-availability-storm": { type: "boolean" },
      "exec-io-storm": { type: "boolean" },
      "sre-targets": { type: "boolean" },
      "no-stress-cron": { type: "boolean" },
      "operator-token-auth": { type: "boolean" },
      "session-capability-clients": { type: "string" },
      "skip-foreground-fanout-check": { type: "boolean" },
      "sre-baseline": { type: "string" },
      "refused-call-storm-preset": { type: "string" },
      "refused-call-storm-connections": { type: "string" },
      "refused-call-storm-methods": { type: "string" },
      "refused-call-storm-interval-ms": { type: "string" },
      "refused-call-storm-scopes": { type: "string" },
      "refused-call-storm-multiplier": { type: "string" },
      port: { type: "string" },
      help: { type: "boolean" },
    },
  });
  const integer = (name: keyof typeof values, min: number) =>
    parseStrictIntegerOption({
      raw: String(values[name] ?? ""),
      label: `--${name}`,
      min,
      fallback: min,
    });
  if (!values.help && !values.output) {
    throw new Error("--output must name a new directory");
  }
  if (!["timing", "allocation", "retention", "both"].includes(values.mode)) {
    throw new Error("--mode must be timing, allocation, retention, or both");
  }
  const minutes = integer("minutes", 10);
  const pairs = integer("pairs", 1);
  const aaPairs = integer("aa-pairs", 0);
  if (aaPairs > pairs || (aaPairs > 0 && !values.base)) {
    throw new Error("--aa-pairs requires --base and must not exceed --pairs");
  }
  const smokeSeconds = values["smoke-seconds"] ? integer("smoke-seconds", 1) : undefined;
  const port = integer("port", 40000);
  const plugins = integer("plugins", 4);
  const listWeight = integer("list-weight", 1);
  if (listWeight > 64) {
    throw new Error("--list-weight must not exceed 64");
  }
  if (plugins > TEAM_STRESS_PLUGIN_IDS.length) {
    throw new Error(`--plugins must not exceed ${TEAM_STRESS_PLUGIN_IDS.length}`);
  }
  if (port > 65535) {
    throw new Error("--port must be between 40000 and 65535");
  }
  if (values["memory-limit-mib"] !== undefined && !values["memory-limit-mib"].trim()) {
    throw new Error("--memory-limit-mib must not be empty");
  }
  const memoryLimitBytes =
    values["memory-limit-mib"] !== undefined ? integer("memory-limit-mib", 1) * 1024 ** 2 : null;
  if (memoryLimitBytes !== null && !Number.isSafeInteger(memoryLimitBytes)) {
    throw new Error("--memory-limit-mib exceeds the safe byte range");
  }
  const gatewayPreload = values["gateway-preload"]
    ? realpathSync(values["gateway-preload"])
    : undefined;
  if (
    !values.help &&
    gatewayPreload === fileURLToPath(new URL("./sre-heap-ballast-preload.mjs", import.meta.url)) &&
    memoryLimitBytes === null
  ) {
    throw new Error("heap-limit requires --memory-limit-mib and a Linux systemd user manager");
  }
  return {
    base: values.base ? path.resolve(values.base) : undefined,
    candidate: path.resolve(values.candidate),
    output: path.resolve(values.output ?? "."),
    durationMs: smokeSeconds ? smokeSeconds * 1000 : minutes * 60_000,
    smoke: smokeSeconds !== undefined,
    pairs,
    aaPairs,
    clients: integer("clients", 4),
    runs: integer("runs", 1),
    sessions: integer("sessions", 100),
    agents: integer("agents", 1),
    plugins,
    seed: integer("seed", 0),
    now: integer("now", 1),
    transcriptMiB: integer("transcript-mib", 1),
    pollMs: integer("poll-ms", 1),
    listWeight,
    roundMs: integer("round-ms", 1),
    churnMs: integer("churn-ms", 1),
    warmupMs: integer("warmup-ms", 0),
    mode: values.mode,
    fixtureOnly: values["fixture-only"] ?? false,
    operatorModelPolicy: values["operator-model-policy"] ?? false,
    gatewayPreload,
    memoryLimitBytes,
    workerHeapSnapshot: values["worker-heap-snapshot"] ?? false,
    knowledgeWorkerHeap: values["knowledge-worker-heap"] ?? false,
    worktreeToolChurn: values["worktree-tool-churn"] ?? false,
    oldgenWorkload: values["oldgen-workload"] ?? false,
    authAvailabilityStorm: values["auth-availability-storm"] ?? false,
    execIoStorm: values["exec-io-storm"] ?? false,
    sreTargets: values["sre-targets"] ?? false,
    noStressCron: values["no-stress-cron"] ?? false,
    operatorTokenAuth: values["operator-token-auth"] ?? false,
    sessionCapabilityClients: values["session-capability-clients"] ?? null,
    skipForegroundFanoutCheck: values["skip-foreground-fanout-check"] ?? false,
    sreBaseline: values["sre-baseline"] ? path.resolve(values["sre-baseline"]) : undefined,
    refusedCallStorm: resolveRefusedCallStormOptions({
      preset: values["refused-call-storm-preset"],
      connections: values["refused-call-storm-connections"],
      methods: values["refused-call-storm-methods"],
      intervalMs: values["refused-call-storm-interval-ms"],
      scopes: values["refused-call-storm-scopes"],
      multiplier: values["refused-call-storm-multiplier"],
    }),
    port,
    help: values.help,
  };
}

type SreArm = Pick<StressRun, "mode" | "pair" | "side"> & { control: boolean };
type SreCampaign = {
  options: Record<string, unknown>;
  builds: Record<string, unknown>;
  hostFingerprint: string | null;
  harnessSourceTree: string | null;
  node: string;
};

const runKey = ({ mode, pair, side, control }: SreArm) =>
  `${mode}-${control ? "aa-" : ""}${pair}-${side}`;
const sha256 = (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const noFault = (options: Record<string, unknown>) =>
  options.refusedCallStorm === null &&
  options.gatewayPreload === null &&
  options.authAvailabilityStorm === false &&
  options.execIoStorm === false;
const shapeFields = [
  "durationMs",
  "memoryLimitBytes",
  "clients",
  "runs",
  "sessions",
  "agents",
  "plugins",
  "seed",
  "now",
  "transcriptMiB",
  "pollMs",
  "listWeight",
  "roundMs",
  "churnMs",
  "warmupMs",
  "operatorModelPolicy",
  "workerHeapSnapshot",
  "knowledgeWorkerHeap",
  "worktreeToolChurn",
  "oldgenWorkload",
  "noStressCron",
  "operatorTokenAuth",
  "sessionCapabilityClients",
  "skipForegroundFanoutCheck",
] as const satisfies readonly (keyof ReturnType<typeof parseStressOptions>)[];

function baselineLatency(value: unknown) {
  if (
    isRecord(value) &&
    typeof value.count === "number" &&
    Number.isSafeInteger(value.count) &&
    value.count > 0 &&
    typeof value.p99Ms === "number" &&
    Number.isFinite(value.p99Ms) &&
    value.p99Ms >= 0
  ) {
    return { count: value.count, p99Ms: value.p99Ms };
  }
  return undefined;
}

export function stressHarnessTree(directory: string): string | null {
  try {
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-C", directory, "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", ...args],
        {
          encoding: "utf8",
          timeout: 60_000,
          maxBuffer: 64 * 1024 ** 2,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    if (
      realpathSync(git("rev-parse", "--show-toplevel").trim()) !== realpathSync(directory) ||
      git("status", "--porcelain=v1", "--untracked-files=all").trim() ||
      git("ls-files", "-v", "-z")
        .split("\0")
        .some((row) => row && !row.startsWith("H "))
    ) {
      return null;
    }
    git("diff", "--no-ext-diff", "--no-textconv", "--exit-code", "HEAD", "--");
    const tree = git("rev-parse", "HEAD^{tree}").trim();
    return /^[a-f0-9]{40}$/u.test(tree) ? tree : null;
  } catch {
    return null;
  }
}

function validateStressOutputLocation(directory: string, output: string) {
  const relative = path.relative(
    realpathSync(directory),
    path.join(realpathSync(path.dirname(output)), path.basename(output)),
  );
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return;
  }
  try {
    execFileSync(
      "git",
      ["-C", directory, "check-ignore", "--quiet", "--no-index", "--", `${relative}/`],
      {
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60_000,
      },
    );
  } catch {
    throw new Error(
      "--output must be outside the harness checkout or in an ignored directory for a clean-tree run",
    );
  }
}

function sreProvenanceProblem(campaign: SreCampaign, arm: SreArm): string | undefined {
  if (
    !sha256(campaign.hostFingerprint) ||
    !campaign.node ||
    !/^[a-f0-9]{40}$/u.test(campaign.harnessSourceTree ?? "")
  ) {
    return "host, Node runtime or clean harness source tree is unverified";
  }
  const build = campaign.builds[arm.control ? "base" : arm.side];
  if (
    !isRecord(build) ||
    !sha256(build.entrySha256) ||
    !sha256(build.distSha256) ||
    !isRecord(build.buildInfo) ||
    typeof build.buildInfo.commit !== "string" ||
    !/^[a-f0-9]{40}$/u.test(build.buildInfo.commit) ||
    typeof build.buildInfo.buildId !== "string" ||
    !build.buildInfo.buildId.trim() ||
    typeof build.buildInfo.builtAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(build.buildInfo.builtAt) ||
    !Number.isFinite(Date.parse(build.buildInfo.builtAt))
  ) {
    return "Gateway distribution or build provenance is unverified";
  }
  return undefined;
}

function stressRunDurationProblem(run: unknown, requestedMs: unknown): string | undefined {
  if (
    typeof requestedMs !== "number" ||
    !Number.isSafeInteger(requestedMs) ||
    requestedMs <= 0 ||
    !isRecord(run) ||
    typeof run.durationMs !== "number" ||
    !Number.isFinite(run.durationMs) ||
    run.durationMs < requestedMs ||
    !isRecord(run.workloadWindow) ||
    typeof run.workloadWindow.start !== "number" ||
    typeof run.workloadWindow.end !== "number" ||
    !Number.isSafeInteger(run.workloadWindow.start) ||
    !Number.isSafeInteger(run.workloadWindow.end) ||
    run.workloadWindow.start <= 0 ||
    run.workloadWindow.end - run.workloadWindow.start < requestedMs
  ) {
    return "workload and telemetry do not cover the requested duration";
  }
  return undefined;
}

export function isUntracedStressTiming(options: { workerHeapSnapshot?: unknown }, mode: string) {
  return mode === "timing" && options.workerHeapSnapshot === false;
}

export function selectSreBaseline(
  source: unknown,
  current: SreCampaign,
  arm: SreArm,
): UsabilityMeasurements {
  const key = runKey(arm);
  if (!isUntracedStressTiming(current.options, arm.mode)) {
    throw new Error("--sre-baseline: timing anchors require an untraced timing arm");
  }
  const reject = (reason: string): never => {
    throw new Error(`--sre-baseline: ${key}: ${reason}`);
  };
  if (
    !isRecord(source) ||
    source.format !== "openclaw-team-stress-v1" ||
    !isRecord(source.options)
  ) {
    return reject("expected a team-stress campaign");
  }
  const provenanceProblem = sreProvenanceProblem(current, arm);
  if (provenanceProblem) {
    return reject(provenanceProblem);
  }
  const options = source.options;
  if (
    !isUntracedStressTiming(options, arm.mode) ||
    options.sreTargets !== true ||
    options.smoke !== false ||
    !noFault(options) ||
    options.sreBaseline !== undefined
  ) {
    return reject("expected a non-smoke, no-fault S0 campaign recorded with --sre-targets");
  }
  if (
    current.options.smoke !== false ||
    !sha256(current.hostFingerprint) ||
    source.hostFingerprint !== current.hostFingerprint ||
    source.node !== current.node ||
    source.harnessSourceTree !== current.harnessSourceTree
  ) {
    return reject("smoke status, host identity or Node runtime is incompatible or unverified");
  }
  for (const field of shapeFields) {
    if (current.options[field] === undefined || options[field] !== current.options[field]) {
      return reject(`fixture or workload mismatch: ${field}`);
    }
  }
  const buildSide = arm.control ? "base" : arm.side;
  const build = current.builds[buildSide];
  const anchor = isRecord(source.builds) ? source.builds[buildSide] : undefined;
  if (
    !isRecord(build) ||
    !isRecord(anchor) ||
    build.entrySha256 !== anchor.entrySha256 ||
    build.distSha256 !== anchor.distSha256 ||
    !isDeepStrictEqual(anchor.buildInfo, build.buildInfo)
  ) {
    return reject(
      `actual ${buildSide} build content or build-info provenance differs or is unverified`,
    );
  }
  if (
    options.mode !== arm.mode &&
    !(options.mode === "both" && ["timing", "allocation"].includes(arm.mode))
  ) {
    return reject("instrumentation mode differs");
  }
  const matches = Array.isArray(source.runs)
    ? source.runs.filter(
        (row: unknown): row is Record<string, unknown> =>
          isRecord(row) &&
          row.mode === arm.mode &&
          row.control === arm.control &&
          row.pair === arm.pair &&
          row.side === arm.side,
      )
    : [];
  const run = matches[0];
  if (
    matches.length !== 1 ||
    !run ||
    run.smoke !== false ||
    typeof run.durationMs !== "number" ||
    run.durationMs < 600_000 ||
    stressRunDurationProblem(run, options.durationMs) !== undefined
  ) {
    return reject("expected one completed non-smoke run for this mode, pair, side and control");
  }
  const m = isRecord(source.usabilityMeasurements) ? source.usabilityMeasurements[key] : undefined;
  if (
    !isRecord(m) ||
    m.invalidFault !== undefined ||
    m.healthUnavailable === true ||
    m.stopUnavailable === true
  ) {
    return reject("missing or invalid S0 measurements");
  }
  const chatSend = baselineLatency(m.chatSend);
  const health = baselineLatency(m.health);
  const stop = baselineLatency(m.stop);
  const loop = m.eventLoop;
  if (
    (m.chatSend !== undefined && !chatSend) ||
    !health ||
    !stop ||
    !isRecord(loop) ||
    typeof loop.p99Ms !== "number" ||
    !Number.isFinite(loop.p99Ms) ||
    loop.p99Ms < 0 ||
    typeof loop.busyPercent !== "number" ||
    !Number.isFinite(loop.busyPercent) ||
    loop.busyPercent < 0 ||
    typeof loop.scope !== "string" ||
    !loop.scope.trim()
  ) {
    return reject("missing or invalid S0 latency anchors");
  }
  return {
    ...(chatSend ? { chatSend } : {}),
    health,
    stop,
    eventLoop: { p99Ms: loop.p99Ms, busyPercent: loop.busyPercent, scope: loop.scope },
  };
}

export async function stressBuildDigest(
  directoryPath: string,
  workspacePath?: string,
): Promise<string | null> {
  try {
    const directory = realpathSync(workspacePath ?? directoryPath);
    const digest = createHash("sha256");
    const inside = (relative: string) =>
      relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    const lockFile = path.join(directory, "pnpm-lock.yaml");
    const workspaceInputs: string[] = [];
    if (workspacePath && existsSync(lockFile)) {
      if (!lstatSync(lockFile).isFile()) {
        return null;
      }
      const lock: unknown = parseYaml(
        pnpmLockfileDocuments(readFileSync(lockFile, "utf8")).dependencies,
      );
      if (!isRecord(lock) || !isRecord(lock.importers)) {
        return null;
      }
      for (const [key, importer] of Object.entries(lock.importers)) {
        if (
          !key ||
          !isRecord(importer) ||
          path.isAbsolute(key) ||
          key.split(/[\\/]/u).includes("..")
        ) {
          return null;
        }
        const input = path.normalize(key);
        if (input === ".") {
          continue;
        }
        const member = realpathSync(path.join(directory, input));
        const relative = path.relative(directory, member);
        if (
          !relative ||
          !inside(relative) ||
          !statSync(member).isDirectory() ||
          !lstatSync(path.join(member, "package.json")).isFile()
        ) {
          return null;
        }
        digest.update(JSON.stringify(["workspace-importer", input, relative]) + "\n");
        workspaceInputs.push(relative);
      }
    }
    const inputs = workspacePath
      ? [
          "dist",
          "dist-runtime",
          "node_modules",
          "packages",
          "src",
          "extensions",
          ...workspaceInputs,
          ...readdirSync(directory, { withFileTypes: true })
            .filter(
              (entry) => !entry.name.startsWith(".") && (entry.isFile() || entry.isSymbolicLink()),
            )
            .map((entry) => entry.name),
        ]
          .filter(
            (input, index, all) =>
              all.indexOf(input) === index &&
              !all.some((parent) => parent !== input && input.startsWith(`${parent}${path.sep}`)),
          )
          .toSorted()
      : [""];
    if (workspacePath && realpathSync(directoryPath) !== path.join(directory, "dist")) {
      return null;
    }
    const caches = new Set([".cache", ".unrun", ".vite", ".vite-temp"]);
    const excluded = (relative: string) => {
      const parts = relative.split(path.sep);
      return parts.some((part, i) => i > 0 && parts[i - 1] === "node_modules" && caches.has(part));
    };
    const covered = (relative: string) =>
      inside(relative) &&
      !excluded(relative) &&
      inputs.some(
        (input) => !input || relative === input || relative.startsWith(`${input}${path.sep}`),
      );
    async function visit(relative: string): Promise<boolean> {
      if (excluded(relative)) {
        return true;
      }
      const absolute = path.join(directory, relative);
      const entry = lstatSync(absolute);
      if (entry.isSymbolicLink()) {
        const link = readlinkSync(absolute);
        const resolved = realpathSync(absolute);
        const target = path.relative(directory, resolved);
        const rootPackage =
          workspacePath !== undefined &&
          target === "" &&
          path.basename(relative) === "openclaw" &&
          path.basename(path.dirname(relative)) === "node_modules";
        if (
          (path.isAbsolute(link) && !(workspacePath && process.platform === "win32")) ||
          (!covered(target) && !rootPackage)
        ) {
          return false;
        }
        const kind = statSync(resolved);
        if (!kind.isFile() && !kind.isDirectory()) {
          return false;
        }
        digest.update(JSON.stringify([relative, "link", link, target]) + "\n");
      } else if (entry.isDirectory()) {
        digest.update(JSON.stringify([relative, "directory", entry.mode & 0o111]) + "\n");
        for (const name of readdirSync(absolute).toSorted()) {
          if (!(await visit(path.join(relative, name)))) {
            return false;
          }
        }
      } else if (entry.isFile()) {
        const file = createHash("sha256");
        for await (const bytes of createReadStream(absolute)) {
          file.update(bytes);
        }
        digest.update(JSON.stringify([relative, file.digest("hex"), entry.mode & 0o111]) + "\n");
      } else {
        return false;
      }
      return true;
    }
    for (const input of inputs) {
      try {
        lstatSync(path.join(directory, input));
      } catch (error) {
        if (isRecord(error) && error.code === "ENOENT" && input !== "dist") {
          digest.update(JSON.stringify([input, "absent"]) + "\n");
          continue;
        }
        return null;
      }
      if (!(await visit(input))) {
        return null;
      }
    }
    return digest.digest("hex");
  } catch {
    return null;
  }
}

export async function stressBuildMatches(build: unknown): Promise<boolean> {
  if (
    !isRecord(build) ||
    typeof build.directory !== "string" ||
    typeof build.entry !== "string" ||
    !sha256(build.entrySha256) ||
    !sha256(build.distSha256)
  ) {
    return false;
  }
  try {
    if (
      (await stressBuildDigest(path.join(build.directory, "dist"), build.directory)) !==
      build.distSha256
    ) {
      return false;
    }
    const entry = realpathSync(path.join(build.directory, "dist/entry.js"));
    if (
      entry !== build.entry ||
      createHash("sha256").update(readFileSync(entry)).digest("hex") !== build.entrySha256
    ) {
      return false;
    }
    const metadata = path.join(build.directory, "dist/build-info.json");
    return isDeepStrictEqual(
      existsSync(metadata) ? JSON.parse(readFileSync(metadata, "utf8")) : null,
      build.buildInfo,
    );
  } catch {
    return false;
  }
}

export function comparisonProblem(
  run: Pick<StressRun, "resultDir" | "workloadWindow">,
  storm: RefusedCallStormOptions | undefined,
  preload?: SrePreload,
  probes = false,
  requestedDurationMs?: number,
): string | undefined {
  const durationProblem =
    requestedDurationMs === undefined
      ? undefined
      : stressRunDurationProblem(run, requestedDurationMs);
  if (durationProblem) {
    return durationProblem;
  }
  const preloadProblem = preloadEvidenceProblem(run, preload, probes);
  if (preloadProblem) {
    return preloadProblem;
  }
  if (!storm && !probes) {
    return undefined;
  }
  let evidence: unknown;
  try {
    evidence = JSON.parse(readFileSync(path.join(run.resultDir, "sre-faults.json"), "utf8"));
  } catch {
    return "missing or unreadable fault evidence";
  }
  if (!isRecord(evidence) || evidence.format !== "openclaw-team-sre-faults-v1") {
    return "invalid fault evidence";
  }
  return (
    (storm ? stormEvidenceProblem(evidence.storm, storm, run.workloadWindow) : undefined) ??
    (probes ? probeEvidenceProblem(evidence.probes, run.workloadWindow) : undefined)
  );
}

export function evaluateStressRun(
  run: StressRun,
  requested: {
    storm?: RefusedCallStormOptions;
    preload?: SrePreload;
    probes?: boolean;
    durationMs?: number;
  },
) {
  const evidenceProblem = comparisonProblem(
    run,
    requested.storm,
    requested.preload,
    requested.probes,
    requested.durationMs,
  );
  const measurements = requested.probes ? usabilityMeasurementsForRun(run, requested) : undefined;
  const problem =
    [
      ...new Set(
        [evidenceProblem, run.mode === "timing" ? measurements?.invalidFault : undefined].filter(
          (value): value is string => Boolean(value),
        ),
      ),
    ].join("; ") || undefined;
  if (problem && measurements) {
    measurements.invalidFault = problem;
  }
  return { comparisonIssue: problem, measurements };
}

async function freePort(excluded: Set<number>) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const server = createServer();
    const port = await new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") {
          reject(new Error("No loopback port"));
        } else {
          resolve(address.port);
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    if (port >= 40000 && !excluded.has(port)) {
      excluded.add(port);
      return port;
    }
  }
  throw new Error("No free loopback port >=40000 found");
}

async function command(args: string[], logPath: string, memoryLimitBytes?: number) {
  const env = { ...process.env };
  delete env.OPENCLAW_MANAGED_MEMORY_SCOPE;
  const fd = openSync(logPath, "wx", 0o600);
  try {
    const exit = await runManagedCommand({
      bin: process.execPath,
      args,
      cwd: root,
      env,
      memoryLimitBytes,
      stdio: ["ignore", fd, fd],
    });
    if (exit !== 0) {
      throw new Error(`Stress command exited ${exit}; see ${logPath}`);
    }
  } finally {
    closeSync(fd);
  }
}

async function main() {
  const options = parseStressOptions(process.argv.slice(2));
  if (options.help) {
    console.log(`Usage: node --import ./scripts/tsx.mjs scripts/perf/team-shape-stress.ts
  --base <built-repo> --candidate <built-repo> --output <new-dir>
  [--minutes 10 --pairs 2 --clients 65 --runs 4 --sessions 10800 --agents 4 --plugins 40]
  [--mode both|timing|allocation|retention --poll-ms 25000 --list-weight 16 --round-ms 60000 --churn-ms 6000]
  [--warmup-ms 60000 --seed 1711 --transcript-mib 128]
  [--memory-limit-mib N: contain each measurement and its descendants; required for heap-limit]
  [--aa-pairs 0: insert a baseline/baseline control after each of the first N pairs]
  [--operator-model-policy --auth-availability-storm --oldgen-workload]
  [--operator-token-auth: authenticated operators via Gateway token auth (needed on current main)]
  [--skip-foreground-fanout-check: skip only the per-client foreground fan-out parity check]
  [--session-capability-clients L,D,F: legacy, row-delta and Control UI (field-reference) client counts totaling --clients]
  [--no-stress-cron: skip the synthetic cron job when the build refuses it]
  [--sre-baseline <S0 campaign.json>: judge latency targets against that no-fault run]
  [--sre-targets: probe health and Stop, print usability targets T1 to T5 with PASS or FAIL]
  [--refused-call-storm-preset workboard-forbidden --refused-call-storm-multiplier 1
   or --refused-call-storm-connections N --refused-call-storm-methods a,b
   --refused-call-storm-interval-ms 2000 --refused-call-storm-scopes operator.sessions.read]
  --smoke-seconds 30 is setup proof only, never performance evidence.
Timing and allocation are separate fresh-fixture passes. Pairs run AB then BA.
Without --base, run candidate once per mode. See team-shape-stress.md.`);
    return;
  }
  if (options.fixtureOnly) {
    const { generateTeamShapeStressFixture } = await import("./team-shape-stress-fixture.ts");
    const { summary } = await generateTeamShapeStressFixture({
      ...options,
      stateDir: options.output,
    });
    console.log(JSON.stringify(summary));
    return;
  }
  const preload = resolveSrePreload(options.gatewayPreload);
  if (options.sreBaseline && !options.sreTargets) {
    throw new Error("--sre-baseline requires --sre-targets");
  }
  const builds = Object.fromEntries(
    await Promise.all(
      Object.entries({ base: options.base, candidate: options.candidate })
        .filter((entry): entry is [string, string] => entry[1] !== undefined)
        .map(async ([label, directory]) => {
          const distSha256 = await stressBuildDigest(path.join(directory, "dist"), directory);
          if (!distSha256) {
            throw new Error(`Unverifiable ${label} Gateway distribution`);
          }
          const entry = realpathSync(path.join(directory, "dist/entry.js"));
          const metadata = path.join(directory, "dist/build-info.json");
          return [
            label,
            {
              directory: realpathSync(directory),
              entry,
              entrySha256: createHash("sha256").update(readFileSync(entry)).digest("hex"),
              distSha256,
              buildInfo: existsSync(metadata) ? JSON.parse(readFileSync(metadata, "utf8")) : null,
            },
          ];
        }),
    ),
  );
  mkdirSync(path.dirname(options.output), { recursive: true });
  if (!options.smoke) {
    validateStressOutputLocation(root, options.output);
  }
  mkdirSync(options.output, { mode: 0o700 });
  const runs: StressRun[] = [];
  const targets: Record<string, UsabilityTargetRow[]> = {};
  const measurements: Record<string, UsabilityMeasurements> = {};
  const baselineSource: unknown = options.sreBaseline
    ? JSON.parse(readFileSync(options.sreBaseline, "utf8"))
    : undefined;
  if (
    isRecord(baselineSource) &&
    isRecord(baselineSource.options) &&
    typeof baselineSource.options.now === "number" &&
    Number.isSafeInteger(baselineSource.options.now) &&
    baselineSource.options.now > 0 &&
    !process.argv.slice(2).some((arg) => arg === "--now" || arg.startsWith("--now="))
  ) {
    options.now = baselineSource.options.now;
  }
  const harnessSourceTree = !options.smoke ? stressHarnessTree(root) : null;
  if (!options.smoke && harnessSourceTree === null) {
    throw new Error("Non-smoke comparisons require a clean, identifiable harness source tree");
  }
  const machine = options.sreTargets ? readProcessMachineIdentity() : null;
  const comparisonIssues: Record<string, string> = {};
  const baselineIssues: Record<string, string> = {};
  const manifest = {
    format: "openclaw-team-stress-v1",
    harnessSourceTree,
    comparisonIssues,
    baselineIssues,
    options: {
      ...options,
      refusedCallStorm: options.refusedCallStorm ?? null,
      gatewayPreload: options.gatewayPreload ?? null,
    },
    builds,
    hostFingerprint: machine
      ? createHash("sha256")
          .update(`openclaw:team-stress:v1\0${process.arch}\0${machine}`)
          .digest("hex")
      : null,
    node: process.version,
    order: "serial counterbalanced AB/BA; no CPU affinity on macOS",
    runs,
    ...(options.sreTargets
      ? { usabilityMeasurements: measurements, usabilityTargets: targets }
      : {}),
  };
  writeFileSync(path.join(options.output, "campaign.json"), JSON.stringify(manifest, null, 2));
  const modes = options.mode === "both" ? ["timing", "allocation"] : [options.mode];
  for (const mode of modes) {
    const schedule = Array.from({ length: options.base ? options.pairs : 1 }, (_, pair) => [
      { pair, control: false },
      ...(pair < options.aaPairs ? [{ pair, control: true }] : []),
    ]).flat();
    for (const { pair, control } of schedule) {
      const order: Array<"base" | "candidate"> = options.base
        ? pair % 2
          ? ["candidate", "base"]
          : ["base", "candidate"]
        : ["candidate"];
      for (const side of order) {
        const arm = { mode, control, pair: pair + 1, side };
        const untracedTiming = isUntracedStressTiming(options, mode);
        const runName = runKey(arm);
        const selectedBuild = builds[control ? "base" : side]!;
        if (!(await stressBuildMatches(selectedBuild))) {
          throw new Error(`Gateway build is unverifiable or changed before ${runName}`);
        }
        if (options.sreTargets && !options.smoke && untracedTiming) {
          const problem = sreProvenanceProblem(manifest, arm);
          if (problem) {
            throw new Error(`SRE provenance preflight: ${problem}`);
          }
        }
        let baseline =
          baselineSource !== undefined && untracedTiming
            ? selectSreBaseline(baselineSource, manifest, arm)
            : options.smoke || !noFault(manifest.options)
              ? {}
              : undefined;
        const state = path.join(options.output, runName);
        const ports = new Set<number>();
        const port = await freePort(ports);
        ports.add(port + 1);
        const mockPort = await freePort(ports);
        console.log(`PREPARE ${runName}: ${options.sessions} sessions, ${options.clients} clients`);
        await command(
          [
            "--import",
            "./scripts/tsx.mjs",
            "scripts/perf/team-shape-stress.ts",
            "--fixture-only",
            ...(options.oldgenWorkload ? ["--oldgen-workload"] : []),
            ...(options.authAvailabilityStorm ? ["--auth-availability-storm"] : []),
            "--output",
            state,
            "--port",
            String(port),
            "--seed",
            String(options.seed),
            "--now",
            String(options.now),
            "--sessions",
            String(options.sessions),
            "--agents",
            String(options.agents),
            "--transcript-mib",
            String(options.transcriptMiB),
          ],
          path.join(options.output, `${runName}-fixture.log`),
        );
        console.log(`RUN ${runName}: ${options.durationMs / 60_000} minutes, port ${port}`);
        await command(
          [
            "--import",
            "./scripts/tsx.mjs",
            "scripts/perf/transcript-broadcast-measure.ts",
            "--state-dir",
            state,
            "--entry",
            builds[control ? "base" : side]!.entry,
            "--port",
            String(port),
            "--mock-port",
            String(mockPort),
            "--scenario",
            "memory-soak",
            "--team-stress",
            ...(options.knowledgeWorkerHeap ? ["--knowledge-worker-heap"] : []),
            ...(options.gatewayPreload ? ["--gateway-preload", options.gatewayPreload] : []),
            "--mixed-rpc",
            "--stress-tools",
            ...(options.oldgenWorkload ? ["--oldgen-workload", "--stress-tool-search"] : []),
            "--stress-subagents",
            ...(options.execIoStorm ? ["--exec-io-storm"] : []),
            ...(options.sreTargets ? ["--usability-probes"] : []),
            ...(options.noStressCron ? ["--no-stress-cron"] : []),
            ...(options.operatorTokenAuth ? ["--operator-token-auth"] : []),
            ...(options.sessionCapabilityClients !== null
              ? ["--session-capability-clients", options.sessionCapabilityClients]
              : []),
            ...(options.skipForegroundFanoutCheck ? ["--skip-foreground-fanout-check"] : []),
            ...(options.refusedCallStorm
              ? [
                  "--refused-call-storm-connections",
                  String(options.refusedCallStorm.baseConnections),
                  "--refused-call-storm-multiplier",
                  String(options.refusedCallStorm.multiplier),
                  "--refused-call-storm-methods",
                  options.refusedCallStorm.methods.join(","),
                  "--refused-call-storm-interval-ms",
                  String(options.refusedCallStorm.intervalMs),
                  "--refused-call-storm-scopes",
                  options.refusedCallStorm.scopes.join(","),
                  ...(options.refusedCallStorm.preset
                    ? ["--refused-call-storm-preset", options.refusedCallStorm.preset]
                    : []),
                ]
              : []),
            ...(options.authAvailabilityStorm ? ["--auth-availability-storm"] : []),
            ...(options.worktreeToolChurn ? ["--worktree-tool-churn"] : []),
            ...(options.operatorModelPolicy ? ["--operator-model-policy"] : []),
            "--clients",
            String(options.clients),
            "--exact-clients",
            String(options.clients - 1),
            "--runs",
            String(options.runs),
            "--plugins",
            String(options.plugins),
            "--duration-ms",
            String(options.durationMs),
            "--warmup-ms",
            String(options.warmupMs),
            "--round-interval-ms",
            String(options.roundMs),
            "--list-interval-ms",
            String(options.pollMs),
            "--team-stress-churn-ms",
            String(options.churnMs),
            "--team-stress-list-weight",
            String(options.listWeight),
            "--poll-seed",
            String(options.seed),
            "--memory-interval-ms",
            "60000",
            "--retained-profile-ms",
            "0",
            "--reset-every-rounds",
            "0",
            "--chunks",
            "30",
            "--chunk-interval-ms",
            "20",
            "--prompt-kib",
            "8",
            "--worker-memory",
            ...(options.workerHeapSnapshot
              ? ["--worker-retained-heap", "--worker-heap-snapshot"]
              : []),
            "--diagnostics",
            ...(mode !== "timing" ? ["--team-stress-allocation-sampling"] : []),
            ...(mode === "retention" ? ["--team-stress-retention-sampling"] : []),
          ],
          path.join(options.output, `${runName}.log`),
          options.memoryLimitBytes ?? undefined,
        );
        if (!(await stressBuildMatches(selectedBuild))) {
          throw new Error(`Gateway build changed during ${runName}; evidence is not reusable`);
        }
        if (
          manifest.harnessSourceTree !== null &&
          stressHarnessTree(root) !== manifest.harnessSourceTree
        ) {
          throw new Error("Harness source changed during measurement; evidence is not reusable");
        }
        const outputs = readdirSync(state).filter((name) => name.startsWith("broadcast-measure-"));
        if (outputs.length !== 1) {
          throw new Error(`Expected one measurement output in ${state}`);
        }
        const resultDir = path.join(state, outputs[0]!);
        runs.push(
          summarizeStressRun({
            resultDir,
            side,
            pair: pair + 1,
            mode,
            control,
            smoke: options.smoke,
          }),
        );
        const { comparisonIssue: issue, measurements: runMeasurements } = evaluateStressRun(
          runs.at(-1)!,
          {
            storm: options.refusedCallStorm,
            preload,
            probes: options.sreTargets,
            durationMs: !options.smoke && mode === "timing" ? options.durationMs : undefined,
          },
        );
        if (issue) {
          comparisonIssues[runName] = issue;
          console.log(`INVALID FAULT ${runName}: ${issue}; measurements retained`);
        }
        writeFileSync(
          path.join(options.output, "campaign.json"),
          JSON.stringify(manifest, null, 2),
        );
        console.table(
          Object.entries(runs.at(-1)!.metrics)
            .filter(([metric]) => headlineMetrics.has(metric))
            .map(([metric, value]) => ({ metric, value: rounded(value) })),
        );
        if (runMeasurements) {
          measurements[runName] = runMeasurements;
          if (!options.smoke && untracedTiming) {
            if (baseline === undefined) {
              try {
                selectSreBaseline(manifest, manifest, arm);
              } catch (error) {
                const problem = error instanceof Error ? error.message : "S0 is not reusable";
                baselineIssues[runName] = problem;
                console.log(`S0 NOT REUSABLE ${runName}: ${problem}; measured verdicts retained`);
                baseline = {};
              }
            }
            targets[runName] = judgeUsabilityTargets(measurements[runName], baseline);
          }
          writeFileSync(
            path.join(options.output, "campaign.json"),
            JSON.stringify(manifest, null, 2),
          );
          if (options.smoke || !untracedTiming) {
            console.log(`OBSERVATIONS ONLY ${runName}: smoke or profiled run; no timing verdict`);
          } else {
            console.log(formatUsabilityTargets(`USABILITY TARGETS ${runName}`, targets[runName]!));
          }
        }
      }
    }
  }
  if (Object.keys(comparisonIssues).length) {
    console.log("Comparison withheld; see comparisonIssues in campaign.json");
    return;
  }
  const comparison = compareStressRuns(runs);
  writeFileSync(path.join(options.output, "comparison.json"), JSON.stringify(comparison, null, 2));
  console.table(
    comparison
      .filter((row) => headlineMetrics.has(row.metric))
      .map((row) => ({
        metric: row.metric,
        mode: row.mode,
        control: row.control,
        base: rounded(row.base),
        candidate: rounded(row.candidate),
        delta: rounded(row.absolute),
        percent: rounded(row.percent),
        pairs: row.pairs,
      })),
  );
  console.log(`RESULT ${path.join(options.output, "campaign.json")}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--restart-chaos")) {
    const { runRestartStress } = await import("./team-shape-restart-stress.ts");
    await runRestartStress(process.argv.slice(2));
  } else {
    await main();
  }
}
