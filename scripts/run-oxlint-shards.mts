// Splits oxlint into resource-aware shards with heartbeat and timeout handling.
import { randomUUID } from "node:crypto";
import fs, { type Dirent } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureKyselyTypes } from "./generate-kysely-types.mts";
import {
  distArtifactEntryArgs,
  withDistArtifactOwnership,
} from "./lib/dist-artifact-ownership.mts";
import { runWithFailedTrailer } from "./lib/failed-trailer.mts";
import {
  CI_PARALLEL_MIN_MEMORY_BYTES,
  isConstrainedCiCheckHost,
  resolveCheckMemoryCapacityBytes,
  resolveLocalCheckEnv,
} from "./lib/local-check-runtime.mts";
import { runManagedCommand } from "./lib/managed-child-process.mts";
import { readProcessMemoryCapacity } from "./lib/process-memory.mts";
import {
  shouldPrepareExtensionPackageBoundaryArtifacts,
  shouldPrepareOxlintArtifacts,
} from "./run-oxlint.mts";

const DEFAULT_EXTENSION_CHUNK_SIZE = 8;
const LARGE_CI_EXTENSION_CHUNK_SIZE = 16;
const LARGE_CI_EXTENSION_MIN_MEMORY_BYTES = 15 * 1024 ** 3;
const DEFAULT_CONSTRAINED_CORE_STRIPES = 5;
const DEFAULT_SHARD_HEARTBEAT_MS = 30_000;
const DEFAULT_SHARD_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_SHARD_KILL_GRACE_MS = 5_000;
const DEFAULT_SPLIT_CORE_SHARD_CONCURRENCY = 4;
const FAST_LOCAL_CHECK_MIN_CPUS = 12;
const FAST_LOCAL_CHECK_MIN_MEMORY_BYTES = 48 * 1024 ** 3;
const EXTENSION_TS_CONFIG = "extensions/tsconfig.json";
const EXTENSIONS_DIR = "extensions";
const OXLINT_SOURCE_FILE_PATTERN = /\.[cm]?[jt]sx?$/;

type OxlintShard = { name: string; args: string[]; canonicalTargets?: readonly string[] };
type ShardStripe = { index: number; total: number };
type HostResources = {
  logicalCpuCount: number;
  totalMemoryBytes: number;
  memoryCapacityBytes?: number | null;
};
type ReadDirectoryEntries = (target: string, options: { withFileTypes: true }) => Dirent[];
type DirectoryOptions = { cwd?: string; readDir?: ReadDirectoryEntries };
type DirectoryLookup = Required<DirectoryOptions>;
type ShardOptions = DirectoryOptions & { env?: NodeJS.ProcessEnv };
type PlatformOptions = { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform };
type PlatformShardOptions = ShardOptions &
  ResourceOptions & { splitCore?: boolean; splitExtensions?: boolean; only?: ReadonlySet<string> };
type ResourceOptions = PlatformOptions & { hostResources?: HostResources };
type RunnerOptions = {
  env: NodeJS.ProcessEnv;
  extraArgs: string[];
  runner: string;
};
type ShardRunnerOptions = RunnerOptions & {
  shard: OxlintShard;
  onCompleted?: () => void;
  ownsArtifacts?: boolean;
};
type ShardBatchOptions = RunnerOptions & {
  concurrency: number;
  entries: OxlintShard[];
  evidenceId?: string;
};
let parentTerminationSignal: NodeJS.Signals | null = null;

const CORE_SHARD = {
  name: "core",
  args: ["--tsconfig", "config/tsconfig/oxlint.core.json", "src", "ui", "packages"],
};
const CORE_TS_CONFIG = "config/tsconfig/oxlint.core.json";
const CORE_SPLIT_TARGETS = ["ui", "packages"];
// Combining these targets with neighbors exceeds hosted RAM despite Go's soft heap limit.
const ISOLATED_CORE_TARGETS = new Set(["src/agents", "src/gateway", "src/infra", "ui"]);
const EXTENSIONS_SHARD = {
  name: "extensions",
  args: ["--tsconfig", EXTENSION_TS_CONFIG, EXTENSIONS_DIR],
};
const SCRIPTS_SHARD = {
  name: "scripts",
  args: ["--tsconfig", "config/tsconfig/oxlint.scripts.json", "scripts"],
};

const LINT_SOURCE_PATH = /^(?:src|ui|packages|extensions|scripts)\/.+\.[cm]?[jt]sx?$/u;

export function isOxlintSourcePath(file: string, cwd: string) {
  return (
    file === file.trim() &&
    !file.split("/").includes("..") &&
    LINT_SOURCE_PATH.test(file) &&
    !/\.d\.[cm]?ts$/u.test(file) &&
    fs.existsSync(path.join(cwd, file))
  );
}

/** Filtering follows canonical stripe assignment, so a narrowed row cannot steal another row's files. */
export function createOxlintFileScope(files: readonly string[], cwd = process.cwd()) {
  if (
    new Set(files).size !== files.length ||
    !files.every((file) => isOxlintSourcePath(file, cwd))
  ) {
    throw new Error("Oxlint file selection requires unique, present canonical source paths");
  }
  const selected = files.toSorted((left, right) => left.localeCompare(right));
  return {
    files: selected,
    selectShards(shards: readonly OxlintShard[]) {
      return shards.flatMap((shard) => {
        const targets = selected.filter((file) =>
          shard.args.slice(2).some((root) => file === root || file.startsWith(`${root}/`)),
        );
        return targets.length
          ? [
              {
                ...shard,
                args: [...shard.args.slice(0, 2), ...targets],
                canonicalTargets: shard.canonicalTargets ?? shard.args.slice(2),
              },
            ]
          : [];
      });
    },
  };
}

/** Package roots narrow reported targets after their canonical stripe and chunk ownership. */
export function createOxlintExtensionRootScope(roots: readonly string[], cwd = process.cwd()) {
  const available = new Set(
    listOxlintRootEntries(EXTENSIONS_DIR, { cwd, readDir: fs.readdirSync }).dirs,
  );
  if (
    roots.length === 0 ||
    new Set(roots).size !== roots.length ||
    !roots.every(
      (root) => /^extensions\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(root) && available.has(root),
    )
  ) {
    throw new Error("Oxlint extension selection requires unique, present canonical package roots");
  }
  const selected = new Set(roots);
  return {
    roots: [...selected].toSorted((left, right) => left.localeCompare(right)),
    selectShards(shards: readonly OxlintShard[]) {
      return shards.flatMap((shard) => {
        if (!shard.name.startsWith("extensions:")) {
          throw new Error("Oxlint extension roots require canonical extension-only chunks");
        }
        const targets = shard.args.slice(2).filter((target) => selected.has(target));
        return targets.length
          ? [
              {
                ...shard,
                args: [...shard.args.slice(0, 2), ...targets],
                canonicalTargets: shard.canonicalTargets ?? shard.args.slice(2),
              },
            ]
          : [];
      });
    },
  };
}

export function createOxlintShards({
  cwd = process.cwd(),
  env = process.env,
  platform = process.platform,
  hostResources = resolveHostResources(),
  readDir = fs.readdirSync,
  splitCore = false,
  splitExtensions = false,
  only,
}: PlatformShardOptions = {}) {
  const constrainedSerial =
    resolveCheckMemoryCapacityBytes(hostResources) < CI_PARALLEL_MIN_MEMORY_BYTES &&
    shouldRunOxlintShardsSerial({ env, platform, hostResources });
  const coreGroups =
    splitCore || constrainedSerial ? createCoreOxlintShards({ cwd, readDir }) : [CORE_SHARD];
  // Bound semantic checker caches without rebuilding the full type graph for every directory.
  const coreShards =
    constrainedSerial && !splitCore
      ? Array.from({ length: DEFAULT_CONSTRAINED_CORE_STRIPES }, (_, index) =>
          selectCoreOxlintStripe(
            coreGroups,
            {
              index: index + 1,
              total: DEFAULT_CONSTRAINED_CORE_STRIPES,
            },
            {
              isolateLargeTargets:
                env.OPENCLAW_TESTBOX_REMOTE_RUN === "1" || Boolean(env.CRABBOX_LEASE_ID),
            },
          ),
        ).flat()
      : coreGroups;
  // Core-only jobs do not need inventories for the discarded shard families.
  if (only?.size === 1 && only.has("core")) {
    return coreShards;
  }
  // Unsplit plugin lint can exceed small-host RAM even with a single lint thread.
  // Chunk serial runs; explicit stripes use independently bounded Programs that stay serial.
  const chunkExtensions = splitExtensions || platform === "win32" || constrainedSerial;
  // Larger serial Programs amortize type-graph startup on the measured Linux CI
  // class. Unknown/ancestor-constrained memory and explicit stripes retain eight.
  const extensionChunkSize =
    !splitExtensions && isLargeExtensionCiHost({ env, platform, hostResources })
      ? LARGE_CI_EXTENSION_CHUNK_SIZE
      : DEFAULT_EXTENSION_CHUNK_SIZE;
  const extensionShards = chunkExtensions
    ? createExtensionOxlintShards({ cwd, env, platform, readDir, chunkSize: extensionChunkSize })
    : [EXTENSIONS_SHARD];

  // CI retains --only=scripts even when hosted jobs own core/extension stripes.
  // Keep test and root-script resource safety there without a second full type-aware lint pass.
  const rootFiles = listOxlintRootEntries(".", { cwd, readDir }).rootFiles;
  const resourceTargets = ["test", ...rootFiles];
  const resourceSafety = {
    name: "scripts:resource-safety",
    args: [
      "--config",
      "config/oxlint/resource-safety.json",
      "--openclaw-focused-config",
      "--ignore-pattern=test/fixtures/oxlint-boundary-guards/**",
      ...resourceTargets,
    ],
    canonicalTargets: resourceTargets,
  };
  return [...coreShards, ...extensionShards, SCRIPTS_SHARD, resourceSafety];
}

function createCoreOxlintShards({
  cwd = process.cwd(),
  readDir = fs.readdirSync,
}: DirectoryOptions = {}) {
  const sourceShards = listSourceRootTargetGroups({ cwd, readDir }).map((targets) => ({
    name: targets.length === 1 ? `core:${targets.join("").replaceAll("/", ":")}` : "core:src:root",
    args: ["--tsconfig", CORE_TS_CONFIG, ...targets],
  }));
  const sourceEntries = sourceShards.length > 0 ? sourceShards : [createCoreShard("src")];

  return [...sourceEntries, ...CORE_SPLIT_TARGETS.map((target) => createCoreShard(target))];
}

function createCoreShard(target: string) {
  return {
    name: `core:${target}`,
    args: ["--tsconfig", CORE_TS_CONFIG, target],
  };
}

/**
 * Chunks plugin lint targets for Windows and memory-constrained serial runs.
 */
export function createExtensionOxlintShards({
  cwd = process.cwd(),
  env = process.env,
  platform = process.platform,
  readDir = fs.readdirSync,
  chunkSize: requestedChunkSize = DEFAULT_EXTENSION_CHUNK_SIZE,
}: ShardOptions & PlatformOptions & { chunkSize?: number } = {}) {
  const entries = listOxlintRootEntries(EXTENSIONS_DIR, { cwd, readDir });
  if (entries.dirs.length === 0 && entries.rootFiles.length === 0) {
    return [EXTENSIONS_SHARD];
  }

  const chunkSize =
    platform === "win32" ? resolveWindowsExtensionChunkSize(env) : requestedChunkSize;
  const shards: OxlintShard[] = [];

  if (entries.rootFiles.length > 0) {
    shards.push({
      name: "extensions:root",
      args: ["--tsconfig", EXTENSION_TS_CONFIG, ...entries.rootFiles],
    });
  }

  for (let index = 0; index < entries.dirs.length; index += chunkSize) {
    const chunk = entries.dirs.slice(index, index + chunkSize);
    const chunkNumber = String(index / chunkSize + 1).padStart(2, "0");
    shards.push({
      name: `extensions:${chunkNumber}`,
      args: ["--tsconfig", EXTENSION_TS_CONFIG, ...chunk],
    });
  }
  return shards;
}

export function resolveWindowsExtensionChunkSize(env: NodeJS.ProcessEnv = process.env) {
  return (
    resolvePositiveEnvInt(env, "OPENCLAW_OXLINT_WINDOWS_EXTENSION_CHUNK_SIZE") ??
    DEFAULT_EXTENSION_CHUNK_SIZE
  );
}

export function shouldRunOxlintShardsSerial({
  env = process.env,
  platform = process.platform,
  hostResources,
}: ResourceOptions = {}) {
  const explicitMode = env.OPENCLAW_OXLINT_SHARDS_SERIAL?.trim();
  if (explicitMode === "1") {
    return true;
  }
  if (platform === "win32") {
    return true;
  }
  if (explicitMode === "0") {
    return false;
  }
  const localCheckMode = env.OPENCLAW_LOCAL_CHECK_MODE?.trim().toLowerCase();
  if (!isRemoteChangedGateEnv(env)) {
    if (localCheckMode === "full" || localCheckMode === "fast") {
      return false;
    }
    if (localCheckMode === "throttled" || localCheckMode === "low-memory") {
      return true;
    }
  }
  const resources = resolveHostResources(hostResources);
  if (env.CI === "true" || env.GITHUB_ACTIONS === "true") {
    return isConstrainedCiCheckHost(resources);
  }
  return (
    resolveCheckMemoryCapacityBytes(resources) < FAST_LOCAL_CHECK_MIN_MEMORY_BYTES ||
    resources.logicalCpuCount < FAST_LOCAL_CHECK_MIN_CPUS
  );
}

function isRemoteChangedGateEnv(env: NodeJS.ProcessEnv) {
  return (
    env.OPENCLAW_CHECK_CHANGED_REMOTE_CHILD === "1" || env.OPENCLAW_CHANGED_LANES_RAW_SYNC === "1"
  );
}

function readDirectoryEntries(readDir: ReadDirectoryEntries, target: string) {
  try {
    return readDir(target, { withFileTypes: true });
  } catch {
    return [];
  }
}

function listOxlintRootEntries(root: string, { cwd, readDir }: DirectoryLookup) {
  const entries = readDirectoryEntries(readDir, path.join(cwd, root));

  const dirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => `${root}/${entry.name}`)
    .toSorted((left, right) => left.localeCompare(right));
  const rootFiles = entries
    .filter((entry) => entry.isFile() && OXLINT_SOURCE_FILE_PATTERN.test(entry.name))
    .map((entry) => `${root}/${entry.name}`)
    .toSorted((left, right) => left.localeCompare(right));

  return {
    dirs,
    rootFiles,
  };
}

function listSourceRootTargetGroups(options: DirectoryLookup) {
  const { dirs, rootFiles } = listOxlintRootEntries("src", options);
  return [...dirs.map((target) => [target]), ...(rootFiles.length > 0 ? [rootFiles] : [])];
}

export async function main(
  extraArgs: string[] = process.argv.slice(2),
  runtimeEnv: NodeJS.ProcessEnv = process.env,
) {
  const runner = path.resolve("scripts", "run-oxlint.mts");
  const shardArgs = parseShardRunnerArgs(extraArgs);
  const env = resolveLocalCheckEnv(runtimeEnv);
  const hostResources = resolveHostResources();
  const splitExtensions =
    shardArgs.extensionStripe !== undefined || shardArgs.extensionRoots !== undefined;
  const shards = createOxlintShards({
    cwd: process.cwd(),
    env,
    platform: process.platform,
    hostResources,
    splitCore: shardArgs.splitCore,
    splitExtensions,
    only: shardArgs.only,
  });
  const shardConcurrency = resolveOxlintShardConcurrency({
    env,
    platform: process.platform,
    hostResources,
    splitCore: shardArgs.splitCore,
    splitExtensions,
  });
  const stripedShards = selectExtensionOxlintStripe(
    selectCoreOxlintStripe(filterOxlintShards(shards, shardArgs.only), shardArgs.coreStripe, {
      isolateLargeTargets: true,
      splitGateway:
        process.platform === "linux" &&
        env.GITHUB_ACTIONS === "true" &&
        shardConcurrency === 1 &&
        !shardArgs.files &&
        shardArgs.oxlintArgs.length === 1 &&
        shardArgs.oxlintArgs[0] === "--threads=1",
    }),
    shardArgs.extensionStripe,
  );
  const scopedShards = shardArgs.extensionRoots
    ? createOxlintExtensionRootScope(shardArgs.extensionRoots).selectShards(stripedShards)
    : shardArgs.files
      ? createOxlintFileScope(shardArgs.files).selectShards(stripedShards)
      : stripedShards;
  const selectedShards = shardArgs.extensionStripe
    ? compactExtensionOxlintShards(scopedShards, {
        env,
        platform: process.platform,
        hostResources,
      })
    : scopedShards;

  const needsArtifacts = shouldPrepareExtensionPackageBoundaryArtifactsForShards(
    selectedShards,
    shardArgs.oxlintArgs,
  );
  const evidenceId = env.OPENCLAW_CI_STATIC_EVIDENCE === "1" ? randomUUID() : undefined;
  let completed = 0;
  const run = async () => {
    // Children skip preparation; generate shared types once before any core stripe starts.
    if (
      selectedShards.some((shard) =>
        shouldPrepareOxlintArtifacts([...shard.args, ...shardArgs.oxlintArgs]),
      )
    ) {
      await ensureKyselyTypes(process.cwd(), false, { allowPartialCheckout: true });
    }
    if (needsArtifacts) {
      const code = await runManagedCommand({
        bin: process.execPath,
        shell: false,
        args: distArtifactEntryArgs(
          path.resolve("scripts/prepare-extension-package-boundary-artifacts.mts"),
          ["--mode=package-boundary"],
        ),
        env,
        requireProcessTreeExit: process.platform !== "win32",
      });
      if (code !== 0) {
        return code;
      }
    }
    // stderr: stdout may carry machine-readable oxlint output for callers.
    console.error(
      `[oxlint] shard concurrency ${Math.max(1, Math.min(shardConcurrency, selectedShards.length))} ` +
        `(cpus=${hostResources.logicalCpuCount}, memGB=${Math.round(hostResources.totalMemoryBytes / 1024 ** 3)})`,
    );
    const results = await runShards({
      concurrency: Math.max(1, Math.min(shardConcurrency, selectedShards.length)),
      entries: selectedShards,
      env,
      extraArgs: shardArgs.oxlintArgs,
      runner,
      evidenceId,
    });
    completed = results.completed;
    return results.statuses.find((status) => status !== 0) ?? 0;
  };
  // One batch owner lets lint children overlap without exposing their transient
  // configuration files to a concurrent compiler's input snapshot.
  const status = await withDistArtifactOwnership(process.cwd(), run);
  if (evidenceId && completed === selectedShards.length && !isParentTerminationRequested()) {
    console.log(
      `[ci-static:oxlint:completion] ${JSON.stringify({
        version: 1,
        id: evidenceId,
        planned: selectedShards.length,
        completed,
        leaves: selectedShards.map((_, index) => `${evidenceId}:${index}`),
      })}`,
    );
  }
  return status;
}

if (import.meta.main) {
  // Imported batches leave final reporting to their outer pipeline, after ownership settles.
  await runWithFailedTrailer("oxlint", async () => {
    process.exitCode = await main();
  });
}

function resolveHostResources(hostResources?: HostResources) {
  if (hostResources) {
    return hostResources;
  }

  return {
    totalMemoryBytes: os.totalmem(),
    memoryCapacityBytes: readProcessMemoryCapacity({}).capacityBytes,
    logicalCpuCount:
      typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length,
  };
}

export function parseShardRunnerArgs(args: string[]) {
  const only = new Set<string>();
  const oxlintArgs: string[] = [];
  let coreStripe: ShardStripe | undefined;
  let extensionStripe: ShardStripe | undefined;
  let splitCore = false;
  let files: string[] | undefined;
  let extensionRoots: string[] | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) {
      break;
    }
    if (arg === "--files-json") {
      const value: unknown = JSON.parse(args[index + 1] ?? "null");
      if (
        !Array.isArray(value) ||
        value.length === 0 ||
        !value.every((root) => typeof root === "string")
      ) {
        throw new Error("--files-json requires a nonempty JSON string array");
      }
      files = value;
      index += 1;
      continue;
    }
    if (arg === "--extension-roots-json") {
      const value: unknown = JSON.parse(args[index + 1] ?? "null");
      if (
        !Array.isArray(value) ||
        value.length === 0 ||
        !value.every((root) => typeof root === "string")
      ) {
        throw new Error("--extension-roots-json requires a nonempty JSON string array");
      }
      extensionRoots = value;
      index += 1;
      continue;
    }
    if (arg === "--split-core") {
      splitCore = true;
      continue;
    }
    if (arg === "--core-stripe") {
      coreStripe = parseShardStripe(args[index + 1], "--core-stripe");
      index += 1;
      continue;
    }
    if (arg.startsWith("--core-stripe=")) {
      coreStripe = parseShardStripe(arg.slice("--core-stripe=".length), "--core-stripe");
      continue;
    }
    if (arg === "--extension-stripe") {
      extensionStripe = parseShardStripe(args[index + 1], "--extension-stripe");
      index += 1;
      continue;
    }
    if (arg.startsWith("--extension-stripe=")) {
      extensionStripe = parseShardStripe(
        arg.slice("--extension-stripe=".length),
        "--extension-stripe",
      );
      continue;
    }
    if (arg === "--only") {
      only.add(requireShardSelector(args[index + 1]));
      index += 1;
      continue;
    }
    if (arg.startsWith("--only=")) {
      only.add(requireShardSelector(arg.slice("--only=".length)));
      continue;
    }
    oxlintArgs.push(arg);
  }

  if (coreStripe && !splitCore) {
    throw new Error("--core-stripe requires --split-core");
  }
  if (extensionRoots && (files || only.size !== 1 || !only.has("extensions"))) {
    throw new Error("--extension-roots-json requires --only=extensions without --files-json");
  }
  return {
    coreStripe,
    extensionStripe,
    only,
    oxlintArgs,
    splitCore,
    ...(files ? { files } : {}),
    ...(extensionRoots ? { extensionRoots } : {}),
  };
}

function parseShardStripe(value: string | undefined, flag: string): ShardStripe {
  const match = /^(\d+)\/(\d+)$/u.exec(value ?? "");
  const index = Number(match?.[1]);
  const total = Number(match?.[2]);
  if (
    !Number.isSafeInteger(index) ||
    !Number.isSafeInteger(total) ||
    index < 1 ||
    total < 1 ||
    index > total
  ) {
    throw new Error(`${flag} requires INDEX/TOTAL with 1 <= INDEX <= TOTAL; got: ${value}`);
  }
  return { index, total };
}

export function filterOxlintShards<T extends { name: string }>(shards: T[], only: Set<string>) {
  if (only.size === 0) {
    return shards;
  }

  const selectors = [...only];
  const unknownSelectors = selectors.filter(
    (selector) => !shards.some((shard) => matchesShardSelector(shard, selector)),
  );
  if (unknownSelectors.length > 0) {
    throw new Error(
      `Unknown oxlint shard selector${unknownSelectors.length === 1 ? "" : "s"}: ${unknownSelectors.join(", ")}`,
    );
  }

  return shards.filter((shard) =>
    selectors.some((selector) => matchesShardSelector(shard, selector)),
  );
}

/** Keep stripe coverage stable while bounding the largest targets' semantic caches. */
export function selectCoreOxlintStripe(
  shards: OxlintShard[],
  stripe: ShardStripe | undefined,
  {
    isolateLargeTargets = false,
    splitGateway = false,
  }: { isolateLargeTargets?: boolean; splitGateway?: boolean } = {},
) {
  if (!stripe) {
    return shards;
  }
  if (shards.length === 0 || shards.some((shard) => !shard.name.startsWith("core:"))) {
    throw new Error("--core-stripe requires a non-empty core-only shard selection");
  }
  const targets = shards
    // The five-row CI plan otherwise puts both Gateway and UI on its longest row.
    .filter((shard, index) =>
      stripe.total === 5 && shard.name === "core:ui"
        ? stripe.index === 4
        : index % stripe.total === stripe.index - 1,
    )
    .flatMap((shard) => shard.args.slice(2));
  // Remote full gates and explicit CI stripes can run large targets separately.
  // Published Git updaters keep full lint aggregated under their fixed command deadline.
  const isolatedTargets = isolateLargeTargets
    ? targets.filter((target) => ISOLATED_CORE_TARGETS.has(target))
    : [];
  const sharedTargets = targets.filter((target) => !isolatedTargets.includes(target));
  return [
    ...(sharedTargets.length > 0
      ? [
          {
            name: `core:stripe:${stripe.index}`,
            args: ["--tsconfig", CORE_TS_CONFIG, ...sharedTargets],
          },
        ]
      : []),
    ...isolatedTargets.flatMap((target) => {
      const name = `core:stripe:${stripe.index}:${target.replaceAll("/", ":")}`;
      const args = ["--tsconfig", CORE_TS_CONFIG, target];
      if (target !== "src/gateway" || !splitGateway) {
        return [{ name, args }];
      }
      // Keep native directory traversal and nested ignores in both smaller checker processes.
      const subtrees = ["src/gateway/server-methods", "src/gateway/worker-environments"];
      return [
        {
          name,
          args: [...args, ...subtrees.map((dir) => `--ignore-pattern=${dir}/**`)],
          canonicalTargets: [target],
        },
        { name: `${name}:subtrees`, args: ["--tsconfig", CORE_TS_CONFIG, ...subtrees] },
      ];
    }),
  ];
}

/** Select one deterministic, disjoint stripe of independently bounded extension Programs. */
export function selectExtensionOxlintStripe(
  shards: OxlintShard[],
  stripe: ShardStripe | undefined,
) {
  if (!stripe) {
    return shards;
  }
  if (shards.length === 0) {
    return [];
  }
  if (shards.some((shard) => !shard.name.startsWith("extensions:"))) {
    throw new Error("--extension-stripe requires an extension-only shard selection");
  }
  return shards.filter((_, index) => index % stripe.total === stripe.index - 1);
}

function isLargeExtensionCiHost({ env, platform, hostResources }: Required<ResourceOptions>) {
  return (
    platform === "linux" &&
    (env.CI === "true" || env.GITHUB_ACTIONS === "true") &&
    !env.OPENCLAW_OXLINT_SHARDS_SERIAL?.trim() &&
    resolveCheckMemoryCapacityBytes(hostResources) < CI_PARALLEL_MIN_MEMORY_BYTES &&
    shouldRunOxlintShardsSerial({ env, platform, hostResources }) &&
    hostResources.logicalCpuCount >= 4 &&
    (hostResources.memoryCapacityBytes ?? 0) >= LARGE_CI_EXTENSION_MIN_MEMORY_BYTES
  );
}

/** Fill the root stripe's existing eight-target Programs after canonical selection. */
export function compactExtensionOxlintShards(
  shards: OxlintShard[],
  {
    env = process.env,
    platform = process.platform,
    hostResources = resolveHostResources(),
  }: ResourceOptions = {},
) {
  if (
    !isLargeExtensionCiHost({ env, platform, hostResources }) ||
    shards[0]?.name !== "extensions:root" ||
    shards.some((shard) => !shard.name.startsWith("extensions:") || shard.canonicalTargets)
  ) {
    return shards;
  }
  const targets = shards.flatMap((shard) => shard.args.slice(2));
  if (Math.ceil(targets.length / DEFAULT_EXTENSION_CHUNK_SIZE) >= shards.length) {
    return shards;
  }
  const result: OxlintShard[] = [];
  for (let index = 0; index < targets.length; index += DEFAULT_EXTENSION_CHUNK_SIZE) {
    result.push({
      name: `extensions:packed-${String(result.length + 1).padStart(2, "0")}`,
      args: [
        "--tsconfig",
        EXTENSION_TS_CONFIG,
        ...targets.slice(index, index + DEFAULT_EXTENSION_CHUNK_SIZE),
      ],
    });
  }
  return result;
}

export function shouldPrepareExtensionPackageBoundaryArtifactsForShards(
  shards: readonly OxlintShard[],
  extraArgs: readonly string[] = [],
) {
  return shards.some((shard) =>
    shouldPrepareExtensionPackageBoundaryArtifacts([...shard.args, ...extraArgs]),
  );
}

function requireShardSelector(value: string | undefined) {
  if (!value || value.startsWith("-")) {
    throw new Error("--only requires a shard name");
  }
  return value;
}

function matchesShardSelector(shard: { name: string }, selector: string) {
  return selector === shard.name || selector === shard.name.split(":")[0];
}

export function resolveOxlintShardConcurrency({
  env = process.env,
  platform = process.platform,
  hostResources,
  splitCore = false,
  splitExtensions = false,
}: ResourceOptions & { splitCore?: boolean; splitExtensions?: boolean } = {}) {
  if (splitExtensions || shouldRunOxlintShardsSerial({ env, platform, hostResources })) {
    return 1;
  }

  const explicitConcurrency = resolvePositiveEnvInt(env, "OPENCLAW_OXLINT_SHARD_CONCURRENCY");
  if (explicitConcurrency !== null) {
    return explicitConcurrency;
  }

  if (!splitCore) {
    return Number.MAX_SAFE_INTEGER;
  }

  const resources = resolveHostResources(hostResources);
  return Math.max(
    1,
    Math.min(DEFAULT_SPLIT_CORE_SHARD_CONCURRENCY, Math.floor(resources.logicalCpuCount / 4)),
  );
}

async function runShards({
  concurrency,
  entries,
  env,
  extraArgs,
  runner,
  evidenceId,
}: ShardBatchOptions) {
  // Dependency-less worktrees establish their primary-checkout toolchain link
  // before this lazy import, avoiding a top-level package-resolution failure.
  const { default: pMap } = await import("p-map");
  let completed = 0;
  const results = await pMap(
    entries,
    async (shard, index) => {
      if (isParentTerminationRequested()) {
        return undefined;
      }
      // File projection must retain the measured parent Program's resource bounds.
      const targets = shard.canonicalTargets ?? shard.args.slice(2);
      const boundedTargets =
        (shard.name.startsWith("core:") &&
          (targets.length === 1 ||
            targets.every((target) => !ISOLATED_CORE_TARGETS.has(target)))) ||
        (shard.name.startsWith("extensions:") && targets.length <= DEFAULT_EXTENSION_CHUNK_SIZE);
      const boundedArgs =
        boundedTargets &&
        extraArgs.every((arg) => /^--(?:threads=[12]|format=(?:json|stylish))$/u.test(arg));
      return await runShard({
        env: {
          ...env,
          ...(evidenceId ? { OPENCLAW_CI_STATIC_EVIDENCE_ID: `${evidenceId}:${index}` } : {}),
          OPENCLAW_OXLINT_BATCH_CONCURRENCY: String(concurrency),
          OPENCLAW_OXLINT_BOUNDED_SHARD_ARGS: boundedArgs
            ? JSON.stringify([...shard.args, ...extraArgs])
            : "",
        },
        extraArgs,
        runner,
        shard,
        ownsArtifacts: true,
        onCompleted: () => {
          completed++;
        },
      });
    },
    { concurrency, stopOnError: false },
  );
  return { statuses: results.filter((status) => status !== undefined), completed };
}

export async function runShard({
  env,
  extraArgs,
  runner,
  shard,
  onCompleted,
  ownsArtifacts,
}: ShardRunnerOptions) {
  console.error(`[oxlint:${shard.name}] starting`);
  const startedAt = Date.now();
  const heartbeatMs = resolveShardHeartbeatMs(env);
  const timeoutMs = resolveShardTimeoutMs(env);
  const killGraceMs = resolveShardKillGraceMs(env);
  // The batch owns reporting and artifacts; the managed runner joins nested
  // compiler owners before releasing the shard and its artifact claim.
  const args =
    runner === path.resolve("scripts", "run-oxlint.mts")
      ? ownsArtifacts || shouldPrepareExtensionPackageBoundaryArtifactsForShards([shard], extraArgs)
        ? distArtifactEntryArgs(runner, [...shard.args, ...extraArgs])
        : [
            "--import",
            new URL("./tsx.mjs", import.meta.url).href,
            runner,
            ...shard.args,
            ...extraArgs,
          ]
      : [runner, ...shard.args, ...extraArgs];
  const collectEvidence = env.OPENCLAW_CI_STATIC_EVIDENCE === "1";
  let output = "";
  let outputOverflow = false;
  let status = 1;
  const heartbeat =
    heartbeatMs > 0
      ? setInterval(() => {
          const elapsedSeconds = Math.round((Date.now() - startedAt) / 1000);
          console.error(`[oxlint:${shard.name}] still running after ${elapsedSeconds}s`);
        }, heartbeatMs)
      : undefined;
  heartbeat?.unref();
  try {
    status = await runManagedCommand({
      bin: process.execPath,
      args,
      stdio: ["inherit", "pipe", "pipe"],
      env: { ...env, OPENCLAW_OXLINT_SKIP_PREPARE: "1" },
      timeoutMs: timeoutMs > 0 ? timeoutMs : undefined,
      timeoutKillGraceMs: killGraceMs,
      signalKillGraceMs: killGraceMs,
      requireProcessTreeExit: process.platform !== "win32",
      onSignal(signal) {
        parentTerminationSignal = signal;
      },
      onReady(child) {
        if (!child.stdout || !child.stderr) {
          throw new Error("Oxlint shard output pipes are unavailable");
        }
        if (collectEvidence) {
          // Concurrent shards publish each native JSON report and receipt together.
          child.stdout.setEncoding("utf8");
          child.stdout.on("data", (chunk: string) => {
            if (!outputOverflow && output.length + chunk.length > 16 * 1024 * 1024) {
              outputOverflow = true;
              process.stdout.write(output);
              output = "";
              console.error(`[oxlint:${shard.name}] evidence output exceeded its limit`);
            }
            if (outputOverflow) {
              process.stdout.write(chunk);
            } else {
              output += chunk;
            }
          });
        } else {
          child.stdout.pipe(process.stdout, { end: false });
        }
        child.stderr.pipe(process.stderr, { end: false });
      },
    });
    if (!parentTerminationSignal && !outputOverflow && (status === 0 || status === 1)) {
      onCompleted?.();
    }
  } catch (error) {
    if (!isNodeErrorCode(error, "ETIMEDOUT")) {
      throw error;
    }
    status = parentTerminationSignal ? getSignalExitCode(parentTerminationSignal) : 124;
    const elapsedSeconds = Math.round((Date.now() - startedAt) / 1000);
    console.error(`[oxlint:${shard.name}] timed out after ${elapsedSeconds}s`);
  } finally {
    clearInterval(heartbeat);
    if (collectEvidence && output) {
      process.stdout.write(output);
    }
    console.error(`[oxlint:${shard.name}] ${status === 0 ? "passed" : `failed (exit ${status})`}`);
  }
  return status;
}

export function resolveShardHeartbeatMs(env: NodeJS.ProcessEnv) {
  return resolveNonNegativeEnvInt(
    env,
    "OPENCLAW_OXLINT_SHARD_HEARTBEAT_MS",
    DEFAULT_SHARD_HEARTBEAT_MS,
  );
}

export function resolveShardTimeoutMs(env: NodeJS.ProcessEnv) {
  return resolveNonNegativeEnvInt(
    env,
    "OPENCLAW_OXLINT_SHARD_TIMEOUT_MS",
    DEFAULT_SHARD_TIMEOUT_MS,
  );
}

export function resolveShardKillGraceMs(env: NodeJS.ProcessEnv) {
  return resolveNonNegativeEnvInt(
    env,
    "OPENCLAW_OXLINT_SHARD_KILL_GRACE_MS",
    DEFAULT_SHARD_KILL_GRACE_MS,
  );
}

function resolveNonNegativeEnvInt(env: NodeJS.ProcessEnv, key: string, defaultValue: number) {
  const rawValue = env[key];
  if (rawValue === undefined || rawValue === "") {
    return defaultValue;
  }

  const text = rawValue.trim();
  if (!/^\d+$/u.test(text)) {
    throw new Error(`${key} must be a non-negative integer; got: ${rawValue}`);
  }
  const parsedValue = Number(text);
  if (!Number.isSafeInteger(parsedValue)) {
    throw new Error(`${key} must be a non-negative integer; got: ${rawValue}`);
  }
  return parsedValue;
}

function resolvePositiveEnvInt(env: NodeJS.ProcessEnv, key: string) {
  const rawValue = env[key];
  if (rawValue === undefined || rawValue === "") {
    return null;
  }

  return parsePositiveEnvInt(rawValue, key);
}

function parsePositiveEnvInt(rawValue: string, key: string) {
  const text = rawValue.trim();
  if (!/^\d+$/u.test(text)) {
    throw new Error(`${key} must be a positive integer; got: ${rawValue}`);
  }
  const parsedValue = Number(text);
  if (!Number.isSafeInteger(parsedValue) || parsedValue <= 0) {
    throw new Error(`${key} must be a positive integer; got: ${rawValue}`);
  }
  return parsedValue;
}

function isParentTerminationRequested() {
  return parentTerminationSignal !== null;
}

function getSignalExitCode(signal: NodeJS.Signals) {
  return signal === "SIGINT" ? 130 : 143;
}

function isNodeErrorCode(error: unknown, code: string) {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === code);
}
