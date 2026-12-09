#!/usr/bin/env node
// Builds the canonical OpenClaw package artifact used by Docker E2E.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveTimerTimeoutMs } from "../packages/normalization-core/src/number-coercion.ts";
import {
  booleanFlag,
  parseFlagArgs,
  stringFlag,
  stringListFlag,
} from "./lib/arg-utils.runtime.mjs";
import { DOCKER_SELECTED_PLUGIN_BUILD_IDS_ENV } from "./lib/bundled-plugin-build-entries.mjs";
import { toErrorObject } from "./lib/error-format.mts";
import { terminateManagedChild } from "./lib/managed-child-process.mts";
import { resolveNpmJsonEntries } from "./lib/npm-json-output.mts";
import { assertRealOutputRoot } from "./lib/output-root-guard.mjs";
import {
  LEGACY_PACKAGE_INSTALL_GUARD_RELATIVE_PATH,
  PACKAGE_LIFECYCLE_PENDING_RELATIVE_PATH,
} from "./lib/package-lifecycle-marker.mjs";
import {
  cleanPackedOpenClawTarballs,
  DEFAULT_PACKAGE_PACK_TIMEOUT_MS,
  newestOpenClawTarball,
  validatePackedTarballOutputName,
} from "./lib/packed-openclaw-tarballs.mts";
import { isRecord } from "./lib/record-shared.mjs";
import { resolveNpmRunner } from "./npm-runner.mts";
import { preparePackageChangelog, restorePackageChangelog } from "./package-changelog.mjs";
import { validateBundledPackageDependencyAlignment } from "./package-source-dependencies.mjs";
import { resolvePnpmRunner } from "./pnpm-runner.mts";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_PACKAGE_BUILD_TIMEOUT_MS = 45 * 60 * 1000;
const DEFAULT_PACKAGE_INVENTORY_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_PACKAGE_TARBALL_CHECK_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_TIMEOUT_KILL_AFTER_MS = 5_000;
const PROCESS_GROUP_EXIT_POLL_MS = 25;
const POST_FORCE_KILL_WAIT_MS = 1_000;
const DEFAULT_CAPTURED_STDOUT_MAX_BYTES = 1024 * 1024;
const AI_RUNTIME_PACKAGE = "@openclaw/ai";
const AI_RUNTIME_BACKUP_DIR = ".openclaw-ai-package-backup";

type KillChild = (signal: NodeJS.Signals) => void;
type RunOptions = {
  captureStdout?: boolean;
  env?: NodeJS.ProcessEnv;
  killAfterMs?: unknown;
  maxCapturedStdoutBytes?: number;
  stdinFilePath?: string;
  stdoutFilePath?: string;
  timeoutMs?: unknown;
};
type CommandRunnerOptions = {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
};
type CommandRunner = (
  command: string,
  args: string[],
  cwd: string,
  options: CommandRunnerOptions,
) => Promise<unknown>;
type RunImpl = (
  command: string,
  args: string[],
  cwd: string,
  options: RunOptions,
) => Promise<string>;
type PackageOptions = RunOptions & {
  bundlePlugins?: string[];
  allowUnreleasedChangelog?: unknown;
  extractAiRuntime?: (tarballPath: string, destination: string) => Promise<unknown>;
  normalizeTarballModes?: (tarballPath: string) => Promise<unknown>;
  onCleanupFailure?: (error: unknown) => void;
  outputName?: string;
  packJsonPath?: string;
  pnpmPack?: boolean;
  runtimeOnly?: boolean;
  prepareBundledAiRuntime?: typeof prepareBundledAiRuntimePackage;
  prepareChangelog?: (cwd: string) => Promise<unknown>;
  prepareDocsMap?: (cwd: string) => Promise<unknown>;
  prepareManifest?: (cwd: string) => Promise<unknown>;
  prepareWorkerBundle?: (cwd: string) => Promise<unknown>;
  restoreChangelog?: (cwd: string) => Promise<unknown>;
  restoreDocsMap?: (cwd: string) => Promise<unknown>;
  restoreManifest?: (cwd: string) => Promise<unknown>;
  restoreWorkerBundle?: (cwd: string) => Promise<unknown>;
  runCaptureImpl?: RunImpl;
  runImpl?: CommandRunner;
};
type MutableJsonRecord = Record<string, unknown>;

function hasPackageLifecycleMethods<Method extends string>(
  value: unknown,
  methods: Method[],
): value is Record<Method, (cwd: string) => Promise<unknown>> {
  return isRecord(value) && methods.every((method) => typeof value[method] === "function");
}

function hasErrorCode(error: unknown, code: string) {
  return isRecord(error) && error.code === code;
}

const ACTIVE_CHILD_KILLERS = new Set<KillChild>();
const PACKAGE_BUILD_PLUGIN_SELECTION_ENV_NAMES = [
  "OPENCLAW_EXTENSIONS",
  "OPENCLAW_DOCKER_BUILD_EXTENSIONS",
  DOCKER_SELECTED_PLUGIN_BUILD_IDS_ENV,
  // Public package builds must not inherit a smoke lane's private QA entrypoints.
  "OPENCLAW_BUILD_PRIVATE_QA",
];
const SIGNAL_EXIT_CODES = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGTERM: 143,
} satisfies Partial<Record<NodeJS.Signals, number>>;
let forwardedSignalExitCode: number | undefined;

class ForwardedSignalExitError extends Error {
  exitCode: number;

  constructor(exitCode: number) {
    super(`forwarded signal requested exit ${exitCode}`);
    this.exitCode = exitCode;
  }
}

for (const signal of Object.keys(SIGNAL_EXIT_CODES) as Array<keyof typeof SIGNAL_EXIT_CODES>) {
  process.on(signal, () => {
    forwardedSignalExitCode ??= SIGNAL_EXIT_CODES[signal];
    if (ACTIVE_CHILD_KILLERS.size === 0) {
      process.exit(forwardedSignalExitCode);
    }
    for (const killChild of ACTIVE_CHILD_KILLERS) {
      killChild(signal);
    }
    setTimeout(() => {
      for (const killChild of ACTIVE_CHILD_KILLERS) {
        killChild("SIGKILL");
      }
      process.exit(forwardedSignalExitCode);
    }, DEFAULT_TIMEOUT_KILL_AFTER_MS);
  });
}

function resolveTimeoutMs(envName: string, defaultValue: number) {
  const raw = process.env[envName];
  if (raw === undefined || raw === "") {
    return defaultValue;
  }
  if (!/^[0-9]+$/u.test(raw)) {
    throw new Error(`${envName} must be a positive timeout in milliseconds`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${envName} must be a positive timeout in milliseconds`);
  }
  return parsed;
}

function resolveOptionalTimerTimeoutMs(valueMs: unknown) {
  return valueMs === undefined ? undefined : resolveTimerTimeoutMs(Number(valueMs), 1);
}

export function parseArgs(argv: string[]) {
  const options = parseFlagArgs(
    argv,
    {
      bundlePlugins: [] as string[],
      allowUnreleasedChangelog: false,
      outputDir: "",
      outputName: "",
      packJson: "",
      pnpmPack: false,
      runtimeOnly: false,
      skipBuild: false,
      sourceDir: ROOT_DIR,
    },
    [
      booleanFlag("--allow-unreleased-changelog", "allowUnreleasedChangelog"),
      stringListFlag("--bundle-plugin", "bundlePlugins", { rejectShortOptions: true }),
      stringFlag("--output-dir", "outputDir", { rejectShortOptions: true }),
      stringFlag("--output-name", "outputName", { rejectShortOptions: true }),
      stringFlag("--pack-json", "packJson", { rejectShortOptions: true }),
      booleanFlag("--pnpm-pack", "pnpmPack"),
      booleanFlag("--runtime-only", "runtimeOnly"),
      booleanFlag("--skip-build", "skipBuild"),
      stringFlag("--source-dir", "sourceDir", { rejectShortOptions: true }),
    ],
    {
      ignoreDoubleDash: false,
      onUnhandledArg(arg: string) {
        throw new Error(`unknown argument: ${arg}`);
      },
    },
  );
  if (options.outputName) {
    validatePackedTarballOutputName(options.outputName);
  }
  if (options.packJson && options.pnpmPack) {
    throw new Error("--pack-json cannot be combined with --pnpm-pack");
  }
  return options;
}

function run(command: string, args: string[], cwd: string, options: RunOptions = {}) {
  const setupError =
    options.captureStdout && options.stdoutFilePath
      ? new Error("captureStdout and stdoutFilePath cannot be combined")
      : forwardedSignalExitCode && new ForwardedSignalExitError(forwardedSignalExitCode);
  if (setupError) {
    return Promise.reject(setupError);
  }
  return new Promise<string>((resolve, reject) => {
    const resolvedTimeoutMs = resolveOptionalTimerTimeoutMs(options.timeoutMs);
    const resolvedKillAfterMs = resolveTimerTimeoutMs(
      Number(options.killAfterMs),
      DEFAULT_TIMEOUT_KILL_AFTER_MS,
    );
    const useProcessGroup = process.platform !== "win32";
    const env = options.env ?? process.env;
    // POSIX callers own PATH; retain that selection while supporting Corepack-only builders.
    const npmExecPath = process.platform === "win32" ? env.npm_execpath : "";
    const invocation: {
      args: string[];
      command: string;
      env?: NodeJS.ProcessEnv;
      shell: boolean;
      windowsVerbatimArguments?: boolean;
    } =
      command === "pnpm"
        ? resolvePnpmRunner({ cwd, env, npmExecPath, pnpmArgs: args })
        : process.platform === "win32" && command === "npm"
          ? resolveNpmRunner({ env, npmArgs: args })
          : { args, command, shell: false };
    let stdinFd: number | undefined;
    let stdoutFd: number | undefined;
    let child: ReturnType<typeof spawn>;
    try {
      stdinFd = options.stdinFilePath ? openSync(options.stdinFilePath, "r") : undefined;
      stdoutFd = options.stdoutFilePath ? openSync(options.stdoutFilePath, "wx") : undefined;
      child = spawn(invocation.command, invocation.args, {
        cwd,
        stdio: [stdinFd ?? "ignore", stdoutFd ?? "pipe", "pipe"],
        env: invocation.env ?? env,
        detached: useProcessGroup,
        shell: invocation.shell,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      });
    } finally {
      if (stdinFd !== undefined) {
        closeSync(stdinFd);
      }
      if (stdoutFd !== undefined) {
        closeSync(stdoutFd);
      }
    }
    let timedOut = false;
    let outputLimitExceeded = false;
    let stdout = "";
    let stderrTail = "";
    let stdoutBytes = 0;
    let settled = false;
    let forceKillTimeout: ReturnType<typeof setTimeout> | undefined;
    const maxCapturedStdoutBytes = Math.max(
      1,
      options.maxCapturedStdoutBytes ?? DEFAULT_CAPTURED_STDOUT_MAX_BYTES,
    );
    const finish = (error: unknown, value = ""): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeout) {
        clearTimeout(timeout);
      }
      ACTIVE_CHILD_KILLERS.delete(killChild);
      if (forwardedSignalExitCode !== undefined && ACTIVE_CHILD_KILLERS.size === 0) {
        process.exit(forwardedSignalExitCode);
      }
      if (error) {
        reject(toErrorObject(error, "Non-Error rejection"));
        return;
      }
      resolve(value);
    };
    const killChild: KillChild = (signal) => {
      terminateManagedChild(child, signal);
    };
    const processGroupAlive = () => {
      if (!useProcessGroup || !child.pid) {
        return false;
      }
      try {
        process.kill(-child.pid, 0);
        return true;
      } catch (error) {
        return error instanceof Error && "code" in error && error.code === "EPERM";
      }
    };
    const waitForProcessGroupExit = async (timeoutMs: number): Promise<boolean> => {
      const deadlineAt = Date.now() + timeoutMs;
      while (Date.now() < deadlineAt) {
        if (!processGroupAlive()) {
          return true;
        }
        await new Promise((resolvePoll) => {
          setTimeout(resolvePoll, PROCESS_GROUP_EXIT_POLL_MS);
        });
      }
      return !processGroupAlive();
    };
    const terminateChild = (): void => {
      killChild("SIGTERM");
      forceKillTimeout = setTimeout(() => {
        forceKillTimeout = undefined;
        if (settled && !processGroupAlive()) {
          return;
        }
        killChild("SIGKILL");
      }, resolvedKillAfterMs);
      forceKillTimeout.unref?.();
    };
    ACTIVE_CHILD_KILLERS.add(killChild);
    const timeout =
      resolvedTimeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            terminateChild();
          }, resolvedTimeoutMs);
    timeout?.unref?.();
    const finishAfterTeardown = async (error: unknown, value = ""): Promise<void> => {
      if (processGroupAlive()) {
        await waitForProcessGroupExit(resolvedKillAfterMs);
      }
      if (processGroupAlive()) {
        killChild("SIGKILL");
        await waitForProcessGroupExit(POST_FORCE_KILL_WAIT_MS);
      }
      finish(error, value);
    };
    if (options.captureStdout) {
      child.stdout?.on("data", (chunk) => {
        if (outputLimitExceeded) {
          return;
        }
        const chunkText = String(chunk);
        const chunkBytes = Buffer.byteLength(chunkText);
        if (stdoutBytes + chunkBytes > maxCapturedStdoutBytes) {
          outputLimitExceeded = true;
          terminateChild();
          return;
        }
        stdout += chunkText;
        stdoutBytes += chunkBytes;
      });
    } else if (!options.stdoutFilePath) {
      child.stdout?.pipe(process.stderr, { end: false });
    }
    child.stderr?.pipe(process.stderr, { end: false });
    if (command === "npm" && args[0] === "pack") {
      child.stderr?.on("data", (chunk) => {
        stderrTail = (stderrTail + String(chunk)).slice(-4096);
      });
    }
    child.on("error", (error) => finish(error));
    child.on("close", (status, signal) => {
      if (timedOut) {
        void finishAfterTeardown(
          new Error(`${command} ${args.join(" ")} timed out after ${resolvedTimeoutMs}ms`),
        );
        return;
      }
      if (outputLimitExceeded) {
        void finishAfterTeardown(
          new Error(
            `${command} ${args.join(" ")} exceeded captured stdout limit (${maxCapturedStdoutBytes} bytes)`,
          ),
        );
        return;
      }
      if (status === 0) {
        finish(undefined, stdout);
        return;
      }
      finish(
        new Error(
          `${command} ${args.join(" ")} failed with ${status ?? signal}${status === 1 && stderrTail ? `\n${stderrTail.trimEnd()}` : ""}`,
        ),
      );
    });
  });
}

export async function buildPackageArtifacts(
  sourceDir: string,
  packageOptions: PackageOptions = {},
) {
  const runImpl = packageOptions.runImpl ?? run;
  const buildEnv: NodeJS.ProcessEnv = {
    ...process.env,
    OPENCLAW_BUILD_ALL_NO_PNPM: "1",
    OPENCLAW_RUN_NODE_SKIP_DTS_BUILD: packageOptions.runtimeOnly ? "1" : "0",
  };
  for (const envName of PACKAGE_BUILD_PLUGIN_SELECTION_ENV_NAMES) {
    delete buildEnv[envName];
  }
  if (packageOptions.bundlePlugins?.length) {
    // Default frozen-ref harnesses must load without source-only composition dependencies.
    const { resolvePackageBundledPlugins } = await import("./lib/package-bundled-plugins.mts");
    const selectedPlugins = resolvePackageBundledPlugins(sourceDir, packageOptions.bundlePlugins);
    buildEnv[DOCKER_SELECTED_PLUGIN_BUILD_IDS_ENV] = selectedPlugins.map(({ id }) => id).join(",");
  }
  const timeoutMs = resolveTimeoutMs(
    "OPENCLAW_DOCKER_PACKAGE_BUILD_TIMEOUT_MS",
    DEFAULT_PACKAGE_BUILD_TIMEOUT_MS,
  );
  const distDir = path.join(sourceDir, "dist");
  assertRealOutputRoot(distDir);
  console.error("==> Cleaning OpenClaw package artifacts");
  await fs.rm(distDir, { force: true, recursive: true });

  // Frozen sources own their build entrypoint and may predate clean:dist.
  console.error("==> Building OpenClaw package artifacts");
  await runImpl("pnpm", ["run", "build"], sourceDir, { env: buildEnv, timeoutMs });
}

async function runCapture(command: string, args: string[], cwd: string, options: RunOptions = {}) {
  return await run(command, args, cwd, { ...options, captureStdout: !options.stdoutFilePath });
}

export { run as runCommandForTest, runCapture as runCaptureForTest };

async function writePackJson(
  packOutput: string,
  tarball: string,
  packJsonPath: string,
  sourceDir: string,
) {
  let parsed;
  try {
    parsed = JSON.parse(packOutput);
  } catch (error) {
    throw new Error("npm pack --json output was not valid JSON", { cause: error });
  }
  const entries = resolveNpmJsonEntries(parsed);
  if (entries.length === 0 || !entries.every(isRecord)) {
    throw new Error("npm pack --json output did not contain package results");
  }
  const filename = path.basename(tarball);
  for (const entry of entries) {
    if (typeof entry.filename === "string") {
      entry.filename = filename;
    }
  }
  const target = path.resolve(sourceDir, packJsonPath);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, `${JSON.stringify(entries, null, 2)}\n`);
}

function isPackedAiRuntimeTarball(filename: string) {
  return /^openclaw-ai-[A-Za-z0-9._-]+\.tgz$/u.test(filename);
}

function runPackageTar(
  operation: "extract" | "create",
  tarballPath: string,
  directory: string,
  args: string[] = [],
) {
  // Frozen-source harnesses use system tar. Stream archives to avoid drive-as-host
  // parsing without changing cwd/PATH for tar or gzip; -C uses forward slashes
  // because Windows directory separators can become backslash escapes.
  const creating = operation === "create";
  const flags = creating ? ["--no-xattrs", "-czf"] : ["-xzf"];
  return run(
    "tar",
    [...flags, "-", "-C", directory.replaceAll(path.sep, "/"), ...args],
    process.cwd(),
    {
      ...(creating
        ? {
            stdoutFilePath: tarballPath,
            // BSD tar has separate PAX xattr and AppleDouble (._*) metadata paths.
            env: { ...process.env, COPYFILE_DISABLE: "1" },
          }
        : { stdinFilePath: tarballPath }),
      timeoutMs: resolveTimeoutMs(
        "OPENCLAW_DOCKER_PACKAGE_PACK_TIMEOUT_MS",
        DEFAULT_PACKAGE_PACK_TIMEOUT_MS,
      ),
    },
  );
}

type AiRuntimeCleanup = {
  packageJsonPath: string;
  originalPackageJson: string;
  aiRuntimePath: string;
  aiRuntimeBackupPath: string;
  packedAiTarballs: string[];
  packageJsonChanged: boolean;
  originalAiRuntimeMoved: boolean;
  stagedAiRuntimeCreated: boolean;
};

// Preparation and post-exit recovery settle the same obligations. A failed step
// stays pending; in particular, never rename the original over an unsettled stage.
async function settleBundledAiRuntime(state: AiRuntimeCleanup) {
  const errors: unknown[] = [];
  const attempt = async (action: () => Promise<void>) => {
    try {
      await action();
    } catch (error) {
      errors.push(error);
    }
  };
  if (state.packageJsonChanged) {
    await attempt(async () => {
      await fs.writeFile(state.packageJsonPath, state.originalPackageJson);
      state.packageJsonChanged = false;
    });
  }
  if (state.stagedAiRuntimeCreated) {
    await attempt(async () => {
      await fs.rm(state.aiRuntimePath, { force: true, recursive: true });
      state.stagedAiRuntimeCreated = false;
    });
  }
  if (state.originalAiRuntimeMoved && !state.stagedAiRuntimeCreated) {
    await attempt(async () => {
      await fs.rename(state.aiRuntimeBackupPath, state.aiRuntimePath);
      state.originalAiRuntimeMoved = false;
    });
  }
  if (!state.packageJsonChanged && !state.stagedAiRuntimeCreated && !state.originalAiRuntimeMoved) {
    for (const filename of state.packedAiTarballs) {
      await attempt(async () => {
        await fs.rm(filename, { force: true });
        state.packedAiTarballs = state.packedAiTarballs.filter((entry) => entry !== filename);
      });
    }
  }
  if (errors.length) {
    throw new AggregateError(errors, "Package cleanup failed.");
  }
}

type PackageFileIdentity = { dev: number; ino: number; mode: number };
type PackageTreeEntry = PackageFileIdentity & {
  path: string;
  kind: "directory" | "file";
  sha256?: string;
};
export type InterruptedBundledAiRuntimeRecovery = {
  sourceDir: string;
  outputDir: string;
  expected: {
    sourceIdentity: PackageFileIdentity;
    outputIdentity: PackageFileIdentity;
    manifestReceipt: string;
    selectedManifestSha256: string;
    lifecycleReceiptSha256: string;
    packedAiManifest: string;
    bundledManifestSha256: string;
    originalWorkspaceLink: PackageFileIdentity & { target: string };
    stagedRuntime: PackageFileIdentity & { entries: PackageTreeEntry[] };
    packedTarballs: Array<PackageFileIdentity & { name: string; sha256: string }>;
  };
};

const packageDigest = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

function composeAiRuntimePackage(original: string, packed: string) {
  const root = JSON.parse(original) as MutableJsonRecord & {
    dependencies: Record<string, string>;
    bundleDependencies?: unknown;
  };
  const ai = JSON.parse(packed) as {
    version?: unknown;
    dependencies?: Record<string, unknown>;
    peerDependencies?: Record<string, unknown>;
    peerDependenciesMeta?: Record<string, unknown>;
  };
  if (typeof ai.version !== "string" || !ai.version) {
    throw new Error("packed @openclaw/ai package must declare a version");
  }
  for (const [name, version] of validateBundledPackageDependencyAlignment({
    bundledDependencies: ai.dependencies,
    bundledPackageLabel: "packed @openclaw/ai",
    rootDependencies: root.dependencies,
  })) {
    root.dependencies[name] = version;
  }
  const bundles = root.bundleDependencies ?? [];
  if (!Array.isArray(bundles)) {
    throw new Error("root package.json bundleDependencies must be an array when present");
  }
  // Root owns aligned dependencies; the staged workspace package must not
  // recursively bundle another copy or turn required root edges into peers.
  delete ai.dependencies;
  for (const peer of ["@opentelemetry/api", ...Object.keys(root.dependencies)]) {
    delete ai.peerDependencies?.[peer];
    delete ai.peerDependenciesMeta?.[peer];
  }
  root.dependencies[AI_RUNTIME_PACKAGE] = ai.version;
  root.bundleDependencies = [...new Set([...bundles, AI_RUNTIME_PACKAGE])];
  return {
    rootManifest: `${JSON.stringify(root, null, 2)}\n`,
    stagedManifest: `${JSON.stringify(ai, null, 2)}\n`,
  };
}

async function packageLstat(filename: string) {
  try {
    return await fs.lstat(filename);
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return null;
    }
    throw error;
  }
}

function samePackageIdentity(actual: PackageFileIdentity, expected: PackageFileIdentity) {
  return (
    actual.dev === expected.dev &&
    actual.ino === expected.ino &&
    (actual.mode & 0o777) === expected.mode
  );
}

async function exactPackageFile(root: string, relative: string) {
  if (path.isAbsolute(relative) || relative.split(/[\\/]/u).includes("..")) {
    throw new Error(`Package recovery path escapes its owner: ${relative}`);
  }
  const filename = path.join(root, relative);
  for (let parent = path.dirname(filename); parent !== root; parent = path.dirname(parent)) {
    const entry = await fs.lstat(parent);
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      throw new Error(`Package recovery ancestor is not a directory: ${parent}`);
    }
  }
  const entry = await fs.lstat(filename);
  if (!entry.isFile() || entry.isSymbolicLink()) {
    throw new Error(`Package recovery input is not a regular file: ${filename}`);
  }
  return fs.readFile(filename);
}

/** Reacquires only an independently captured, exact interrupted AI pack generation. */
export async function recoverInterruptedBundledAiRuntimePackage({
  sourceDir,
  outputDir,
  expected,
}: InterruptedBundledAiRuntimeRecovery): Promise<{ state: "restored" | "already-restored" }> {
  for (const [directory, identity] of [
    [sourceDir, expected.sourceIdentity],
    [outputDir, expected.outputIdentity],
  ] as const) {
    const entry = await fs.lstat(directory);
    if (
      !entry.isDirectory() ||
      entry.isSymbolicLink() ||
      path.resolve(directory) !== directory ||
      (await fs.realpath(directory)) !== directory ||
      !samePackageIdentity(entry, identity)
    ) {
      throw new Error(`Package recovery root changed: ${directory}`);
    }
  }
  const receipt = JSON.parse(expected.manifestReceipt) as {
    original?: unknown;
    prepared?: unknown;
  };
  if (
    Object.keys(receipt).toSorted().join(",") !== "original,prepared" ||
    typeof receipt.original !== "string" ||
    typeof receipt.prepared !== "string" ||
    packageDigest(receipt.original) !== expected.selectedManifestSha256
  ) {
    throw new Error("Invalid captured package manifest receipt");
  }
  const { rootManifest: bundled, stagedManifest } = composeAiRuntimePackage(
    receipt.prepared,
    expected.packedAiManifest,
  );
  if (packageDigest(bundled) !== expected.bundledManifestSha256) {
    throw new Error("Captured AI bundle does not match its source manifest");
  }
  const packageJsonPath = path.join(sourceDir, "package.json");
  const current = (await exactPackageFile(sourceDir, "package.json")).toString("utf8");
  if (![receipt.original, receipt.prepared, bundled].includes(current)) {
    throw new Error("Package recovery manifest changed after preparation");
  }
  const aiRuntimePath = path.join(sourceDir, "node_modules", "@openclaw", "ai");
  const aiRuntimeBackupPath = path.join(
    sourceDir,
    "node_modules",
    "@openclaw",
    AI_RUNTIME_BACKUP_DIR,
  );
  for (const directory of [
    path.join(sourceDir, "node_modules"),
    path.dirname(aiRuntimePath),
    path.join(sourceDir, "packages"),
    path.join(sourceDir, "packages", "ai"),
  ]) {
    const entry = await fs.lstat(directory);
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      throw new Error(`Package recovery directory changed: ${directory}`);
    }
  }
  if (
    expected.originalWorkspaceLink.target !==
    path.relative(path.dirname(aiRuntimePath), path.join(sourceDir, "packages", "ai"))
  ) {
    throw new Error("Package recovery original link is not the selected AI workspace");
  }
  if (
    expected.stagedRuntime.entries.find((entry) => entry.path === "package.json")?.sha256 !==
    packageDigest(stagedManifest)
  ) {
    throw new Error("Captured staged AI manifest does not match its archive");
  }
  const installed = await packageLstat(aiRuntimePath);
  const backup = await packageLstat(aiRuntimeBackupPath);
  const originalLink = async (filename: string, entry: NonNullable<typeof installed>) =>
    entry.isSymbolicLink() &&
    samePackageIdentity(entry, expected.originalWorkspaceLink) &&
    (await fs.readlink(filename)) === expected.originalWorkspaceLink.target;
  const restored = installed !== null && (await originalLink(aiRuntimePath, installed));
  if (backup && !(await originalLink(aiRuntimeBackupPath, backup))) {
    throw new Error("Package recovery original AI backup changed");
  }
  if (
    (!backup && !restored) ||
    (backup && restored) ||
    (current === receipt.original && (!restored || backup))
  ) {
    throw new Error("Package recovery cannot establish original AI ownership");
  }
  if (current !== receipt.original) {
    const actualReceipt = await exactPackageFile(
      sourceDir,
      ".artifacts/package-manifest/package.json.prepack-backup",
    );
    const lifecycle = await exactPackageFile(sourceDir, ".artifacts/package-docs-map/receipt.json");
    if (
      actualReceipt.toString("utf8") !== expected.manifestReceipt ||
      packageDigest(lifecycle) !== expected.lifecycleReceiptSha256
    ) {
      throw new Error("Package recovery lifecycle receipt changed");
    }
  }
  const staged = installed !== null && !restored;
  if (staged) {
    if (
      !backup ||
      !installed.isDirectory() ||
      installed.isSymbolicLink() ||
      !samePackageIdentity(installed, expected.stagedRuntime)
    ) {
      throw new Error("Package recovery staged AI root changed");
    }
    const entries = new Map(expected.stagedRuntime.entries.map((entry) => [entry.path, entry]));
    if (
      entries.size !== expected.stagedRuntime.entries.length ||
      [...entries.keys()].some(
        (name) => !name || path.isAbsolute(name) || name.split(/[\\/]/u).includes(".."),
      )
    ) {
      throw new Error("Invalid captured staged AI tree");
    }
    const seen = new Set<string>();
    const visit = async (relative: string): Promise<void> => {
      for (const name of (await fs.readdir(path.join(aiRuntimePath, relative))).toSorted()) {
        const key = path.posix.join(relative, name);
        const entry = await fs.lstat(path.join(aiRuntimePath, key));
        const wanted = entries.get(key);
        if (
          !wanted ||
          !samePackageIdentity(entry, wanted) ||
          entry.isSymbolicLink() ||
          (wanted.kind === "directory" ? !entry.isDirectory() : !entry.isFile())
        ) {
          throw new Error(`Package recovery staged AI entry changed: ${key}`);
        }
        seen.add(key);
        if (entry.isDirectory()) {
          await visit(key);
        } else if (
          packageDigest(await fs.readFile(path.join(aiRuntimePath, key))) !== wanted.sha256
        ) {
          throw new Error(`Package recovery staged AI content changed: ${key}`);
        }
      }
    };
    await visit("");
    if (current === bundled && seen.size !== entries.size) {
      throw new Error("Package recovery AI tree is incomplete before settlement");
    }
  } else if (!restored && (current !== receipt.prepared || !backup)) {
    throw new Error("Package recovery missing staged AI generation");
  }
  const packedAiTarballs: string[] = [];
  for (const tarball of expected.packedTarballs) {
    if (path.basename(tarball.name) !== tarball.name || !isPackedAiRuntimeTarball(tarball.name)) {
      throw new Error("Package recovery archive path changed");
    }
    const filename = path.join(outputDir, tarball.name);
    const entry = await packageLstat(filename);
    if (!entry) {
      if (!restored || current === bundled) {
        throw new Error("Package recovery archive missing before settlement");
      }
      continue;
    }
    if (
      !entry.isFile() ||
      entry.isSymbolicLink() ||
      !samePackageIdentity(entry, tarball) ||
      packageDigest(await fs.readFile(filename)) !== tarball.sha256
    ) {
      throw new Error("Package recovery archive changed");
    }
    const { list } = await import("tar/raw");
    let manifest: string | undefined;
    await list({
      file: filename,
      async onEntry(archiveEntry) {
        if (archiveEntry.path !== "package/package.json") {
          return;
        }
        if (manifest !== undefined) {
          throw new Error("Duplicate packed AI manifest");
        }
        const chunks: Uint8Array[] = [];
        for await (const chunk of archiveEntry.body) {
          chunks.push(chunk);
        }
        manifest = Buffer.concat(chunks).toString("utf8");
      },
    });
    if (manifest !== expected.packedAiManifest) {
      throw new Error("Packed AI manifest differs from captured source");
    }
    packedAiTarballs.push(filename);
  }
  if (expected.packedTarballs.length !== 1) {
    throw new Error("Expected one captured AI archive");
  }
  const state: AiRuntimeCleanup = {
    packageJsonPath,
    originalPackageJson: receipt.prepared,
    aiRuntimePath,
    aiRuntimeBackupPath,
    packedAiTarballs,
    packageJsonChanged: current === bundled,
    originalAiRuntimeMoved: backup !== null,
    stagedAiRuntimeCreated: staged,
  };
  await settleBundledAiRuntime(state);
  return {
    state:
      restored && current !== bundled && packedAiTarballs.length === 0
        ? "already-restored"
        : "restored",
  };
}

export async function prepareBundledAiRuntimePackage(
  sourceDir: string,
  outputDir: string,
  runCaptureImpl: RunImpl = runCapture,
  packageOptions: PackageOptions = {},
) {
  const packageJsonPath = path.join(sourceDir, "package.json");
  const aiRuntimePackageJsonPath = path.join(sourceDir, "packages", "ai", "package.json");
  const aiRuntimeSourceDir = path.dirname(aiRuntimePackageJsonPath);
  const aiRuntimePath = path.join(sourceDir, "node_modules", "@openclaw", "ai");
  const aiRuntimeBackupPath = path.join(
    sourceDir,
    "node_modules",
    "@openclaw",
    AI_RUNTIME_BACKUP_DIR,
  );
  const extractAiRuntime =
    packageOptions.extractAiRuntime ??
    ((tarballPath: string, destination: string) =>
      runPackageTar("extract", tarballPath, destination, ["--strip-components=1"]));
  const prepareManifest = packageOptions.prepareManifest ?? (async () => false);
  const restoreManifest = packageOptions.restoreManifest ?? (async () => false);
  const originalPackageJson = await fs.readFile(packageJsonPath, "utf8");
  let packageJson: MutableJsonRecord & {
    bundleDependencies?: unknown;
    dependencies?: Record<string, unknown>;
  };
  try {
    packageJson = JSON.parse(originalPackageJson) as typeof packageJson;
  } catch (error) {
    throw new Error(`failed to parse ${packageJsonPath}`, { cause: error });
  }
  const aiRuntimeDependency = packageJson.dependencies?.[AI_RUNTIME_PACKAGE];
  let hasAiRuntimeWorkspace = false;
  try {
    await fs.access(aiRuntimePackageJsonPath);
    hasAiRuntimeWorkspace = true;
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) {
      throw error;
    }
  }
  // Release checks can package refs from before the AI runtime was split into a workspace package.
  if (!hasAiRuntimeWorkspace && aiRuntimeDependency === undefined) {
    return async () => {};
  }
  if (!hasAiRuntimeWorkspace) {
    throw new Error("@openclaw/ai dependency requires the packages/ai workspace");
  }
  if (typeof aiRuntimeDependency !== "string") {
    throw new Error("root package.json must declare @openclaw/ai as a dependency");
  }

  try {
    await fs.access(aiRuntimeBackupPath);
    throw new Error(`refusing to overwrite existing ${aiRuntimeBackupPath}`);
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) {
      throw error;
    }
  }

  const cleanupState: AiRuntimeCleanup = {
    packageJsonPath,
    originalPackageJson,
    aiRuntimePath,
    aiRuntimeBackupPath,
    packedAiTarballs: [],
    packageJsonChanged: false,
    originalAiRuntimeMoved: false,
    stagedAiRuntimeCreated: false,
  };
  const cleanup = async () => {
    try {
      await settleBundledAiRuntime(cleanupState);
    } catch (error) {
      packageOptions.onCleanupFailure?.(error);
      throw error;
    }
  };

  try {
    let packError: Error | undefined;
    await prepareManifest(aiRuntimeSourceDir);
    try {
      await runCaptureImpl(
        "pnpm",
        [
          "--dir",
          "packages/ai",
          "pack",
          "--loglevel=error",
          "--use-stderr",
          "--pack-destination",
          outputDir,
        ],
        sourceDir,
        {
          timeoutMs: resolveTimeoutMs(
            "OPENCLAW_DOCKER_PACKAGE_PACK_TIMEOUT_MS",
            DEFAULT_PACKAGE_PACK_TIMEOUT_MS,
          ),
        },
      );
    } catch (error) {
      packError = toErrorObject(error, "AI runtime package failed.");
    }
    try {
      await restoreManifest(aiRuntimeSourceDir);
    } catch (restoreError) {
      packageOptions.onCleanupFailure?.(restoreError);
      throw packError ? packagePreparationRestoreError(packError, restoreError) : restoreError;
    }
    if (packError) {
      throw packError;
    }
    cleanupState.packedAiTarballs = (await fs.readdir(outputDir))
      .filter(isPackedAiRuntimeTarball)
      .map((filename) => path.join(outputDir, filename));
    if (cleanupState.packedAiTarballs.length !== 1) {
      throw new Error(
        `expected one packed @openclaw/ai tarball in ${outputDir}, found ${cleanupState.packedAiTarballs.length}`,
      );
    }

    try {
      await fs.lstat(aiRuntimePath);
      await fs.rename(aiRuntimePath, aiRuntimeBackupPath);
      cleanupState.originalAiRuntimeMoved = true;
    } catch (error) {
      if (!hasErrorCode(error, "ENOENT")) {
        throw error;
      }
    }
    await fs.mkdir(aiRuntimePath, { recursive: true });
    cleanupState.stagedAiRuntimeCreated = true;
    await extractAiRuntime(cleanupState.packedAiTarballs[0]!, aiRuntimePath);

    const stagedPackageJsonPath = path.join(aiRuntimePath, "package.json");
    const composed = composeAiRuntimePackage(
      originalPackageJson,
      await fs.readFile(stagedPackageJsonPath, "utf8"),
    );
    await fs.writeFile(stagedPackageJsonPath, composed.stagedManifest);
    cleanupState.packageJsonChanged = true;
    await fs.writeFile(packageJsonPath, composed.rootManifest);
    return cleanup;
  } catch (error) {
    await cleanup();
    throw error;
  }
}

async function normalizeOpenClawTarballModes(
  tarballPath: string,
  sourceDir: string,
  normalizeModes: boolean,
  bundleOwners: ReadonlyMap<string, string>,
) {
  // npm can retain restrictive source read bits. Normalize those for non-root
  // installers while preserving the archive's executable intent.
  const stageDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-package-modes-"));
  try {
    await runPackageTar("extract", tarballPath, stageDir);
    const { materializeMissingBundledDependencies } =
      await import("./lib/package-bundled-links.mts");
    const repaired = await materializeMissingBundledDependencies(
      sourceDir,
      path.join(stageDir, "package"),
      resolveTimeoutMs("OPENCLAW_DOCKER_PACKAGE_PACK_TIMEOUT_MS", DEFAULT_PACKAGE_PACK_TIMEOUT_MS),
      bundleOwners,
    );
    if (!normalizeModes && !repaired) {
      return;
    }
    let stagedFileCount = 0;
    const normalizeStagedModes = async (dir: string): Promise<void> => {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const entryPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await fs.chmod(entryPath, 0o755);
          await normalizeStagedModes(entryPath);
        } else if (entry.isFile()) {
          const stats = await fs.stat(entryPath);
          // npm preserves hardlinked dependency assets; tar must repack each as a regular file.
          if (stats.nlink > 1) {
            const copyDir = await fs.mkdtemp(path.join(stageDir, ".regular-file-"));
            const copyPath = path.join(copyDir, "file");
            await fs.copyFile(entryPath, copyPath);
            await fs.rename(copyPath, entryPath);
            await fs.rm(copyDir, { recursive: true });
          }
          // Umask masking on extraction only clears group/other bits, so the
          // owner exec bit still says whether the packed entry was executable.
          const executable = (stats.mode & 0o100) !== 0;
          await fs.chmod(entryPath, executable ? 0o755 : 0o644);
          stagedFileCount += 1;
        }
      }
    };
    await normalizeStagedModes(stageDir);
    if (stagedFileCount === 0) {
      throw new Error(`packed OpenClaw tarball has no file entries: ${tarballPath}`);
    }
    const stageRootEntries = await fs.readdir(stageDir);
    const normalizedPath = `${tarballPath}.modes-tmp`;
    await fs.rm(normalizedPath, { force: true });
    await runPackageTar("create", normalizedPath, stageDir, stageRootEntries);
    await fs.rename(normalizedPath, tarballPath);
  } finally {
    await fs.rm(stageDir, { force: true, recursive: true });
  }
}

async function restorePackageSourceArtifacts(
  sourceDir: string,
  restoreDocsMap: (cwd: string) => Promise<unknown>,
  restoreManifest: (cwd: string) => Promise<unknown>,
  restoreWorkerBundle: (cwd: string) => Promise<unknown>,
  restoreChangelog: (cwd: string) => Promise<unknown>,
) {
  await restoreChangelog(sourceDir);
  await restoreManifest(sourceDir);
  await restoreWorkerBundle(sourceDir);
  await Promise.all(
    [PACKAGE_LIFECYCLE_PENDING_RELATIVE_PATH, LEGACY_PACKAGE_INSTALL_GUARD_RELATIVE_PATH].map(
      (relativePath) => fs.rm(path.join(sourceDir, relativePath), { force: true }),
    ),
  );
  // Release the lifecycle receipt only after every other source mutation settles.
  await restoreDocsMap(sourceDir);
}

async function loadSourcePackageLifecycle<Method extends string>(
  sourceDir: string,
  moduleName: string,
  methods: Method[],
) {
  const modulePath = path.join(sourceDir, "scripts", moduleName);
  try {
    await fs.access(modulePath);
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return null;
    }
    throw error;
  }
  const lifecycle: unknown = await import(pathToFileURL(modulePath).href);
  if (!hasPackageLifecycleMethods(lifecycle, methods)) {
    throw new Error(`source package lifecycle is invalid: ${modulePath}`);
  }
  return lifecycle;
}

function packagePreparationRestoreError(error: unknown, restoreError: unknown) {
  return new AggregateError([error, restoreError], "Package operation and cleanup both failed.", {
    cause: error,
  });
}

export async function packOpenClawPackageForDocker(
  sourcePath: string,
  outputPath: string,
  packageOptions: PackageOptions = {},
) {
  const runCaptureImpl = packageOptions.runCaptureImpl ?? runCapture;
  const prepareChangelog =
    packageOptions.prepareChangelog ??
    ((cwd: string) =>
      preparePackageChangelog(cwd, {
        allowUnreleased: packageOptions.allowUnreleasedChangelog,
      }));
  const restoreChangelog = packageOptions.restoreChangelog ?? restorePackageChangelog;
  // Frozen refs own their package contents. Only refs carrying this lifecycle ship a generated map.
  const sourceDocsMapLifecycle =
    packageOptions.prepareDocsMap && packageOptions.restoreDocsMap
      ? null
      : await loadSourcePackageLifecycle(sourcePath, "package-docs-map.mjs", [
          "preparePackageDocsMap",
          "restorePackageDocsMap",
        ]);
  const prepareDocsMap =
    packageOptions.prepareDocsMap ??
    sourceDocsMapLifecycle?.preparePackageDocsMap ??
    (async () => false);
  const restoreDocsMap =
    packageOptions.restoreDocsMap ??
    sourceDocsMapLifecycle?.restorePackageDocsMap ??
    (async () => false);
  const manifestPrepareMethod = packageOptions.runtimeOnly
    ? "prepareRuntimePackageManifest"
    : "preparePackageManifest";
  const sourceManifestLifecycle =
    !packageOptions.runtimeOnly && packageOptions.prepareManifest && packageOptions.restoreManifest
      ? null
      : await loadSourcePackageLifecycle(sourcePath, "package-manifest.mjs", [
          manifestPrepareMethod,
          "restorePackageManifest",
        ]);
  const prepareTypedManifest =
    packageOptions.prepareManifest ??
    sourceManifestLifecycle?.preparePackageManifest ??
    (async () => false);
  const prepareManifest = packageOptions.runtimeOnly
    ? sourceManifestLifecycle?.prepareRuntimePackageManifest
    : prepareTypedManifest;
  if (typeof prepareManifest !== "function") {
    throw new Error("Source package lifecycle does not support private runtime-only packaging.");
  }
  const restoreManifest =
    packageOptions.restoreManifest ??
    sourceManifestLifecycle?.restorePackageManifest ??
    (async () => false);
  const sourcePluginAssets = await loadSourcePackageLifecycle(
    sourcePath,
    "package-plugin-assets.mts",
    ["preparePackagedPluginAssets"],
  );
  const sourceWorkerBundlePrepareLifecycle = packageOptions.prepareWorkerBundle
    ? null
    : await loadSourcePackageLifecycle(sourcePath, "package-worker-bundle.mts", [
        "preparePackagedWorkerBundle",
      ]);
  const sourceWorkerBundleRestoreLifecycle = packageOptions.restoreWorkerBundle
    ? null
    : await loadSourcePackageLifecycle(sourcePath, "package-worker-bundle-lifecycle.mjs", [
        "restorePackagedWorkerBundle",
      ]);
  const prepareWorkerBundle =
    packageOptions.prepareWorkerBundle ??
    sourceWorkerBundlePrepareLifecycle?.preparePackagedWorkerBundle ??
    (async () => false);
  const restoreWorkerBundle =
    packageOptions.restoreWorkerBundle ??
    sourceWorkerBundleRestoreLifecycle?.restorePackagedWorkerBundle ??
    (async () => false);
  const prepareBundledAiRuntime =
    packageOptions.prepareBundledAiRuntime ?? prepareBundledAiRuntimePackage;
  const packTool = packageOptions.pnpmPack ? "pnpm" : "npm";
  if (packageOptions.packJsonPath && packageOptions.pnpmPack) {
    throw new Error("packJsonPath cannot be combined with pnpmPack");
  }
  console.error("==> Packing OpenClaw package");
  // This receipt is the package lifecycle lock; acquire it before touching CHANGELOG.md.
  await prepareDocsMap(sourcePath);
  const deferSignalExit: KillChild = () => {};
  ACTIVE_CHILD_KILLERS.add(deferSignalExit);
  const releaseSignalExit = () => {
    ACTIVE_CHILD_KILLERS.delete(deferSignalExit);
    if (forwardedSignalExitCode !== undefined) {
      throw new ForwardedSignalExitError(forwardedSignalExitCode);
    }
  };
  try {
    await prepareWorkerBundle(sourcePath);
    await sourcePluginAssets?.preparePackagedPluginAssets(sourcePath);
    console.error("==> Writing OpenClaw package inventory");
    await writePackageInventoryForDocker(sourcePath, packageOptions.runImpl ?? run);

    await prepareManifest(sourcePath);
    await prepareChangelog(sourcePath);
  } catch (error) {
    try {
      await restorePackageSourceArtifacts(
        sourcePath,
        restoreDocsMap,
        restoreManifest,
        restoreWorkerBundle,
        restoreChangelog,
      );
    } catch (restoreError) {
      releaseSignalExit();
      throw packagePreparationRestoreError(error, restoreError);
    }
    releaseSignalExit();
    throw error;
  }
  let packOutput: string;
  let packageError: unknown;
  let packReceiptDir: string | undefined;
  try {
    let cleanupBundledAiRuntime = async () => {};
    let cleanupBundledPlugins = async () => {};
    let bundledPluginOwners: ReadonlyMap<string, string> = new Map();
    const cleanupFailures = new Set<unknown>();
    const onCleanupFailure = (error: unknown) => void cleanupFailures.add(error);
    try {
      await cleanPackedOpenClawTarballs(outputPath);
      if (packageOptions.bundlePlugins?.length) {
        const { preparePackageBundledPlugins } = await import("./lib/package-bundled-plugins.mts");
        const prepared = await preparePackageBundledPlugins(
          sourcePath,
          packageOptions.bundlePlugins,
          onCleanupFailure,
        );
        cleanupBundledPlugins = prepared.cleanup;
        bundledPluginOwners = prepared.bundleOwners;
      }
      cleanupBundledAiRuntime = await prepareBundledAiRuntime(
        sourcePath,
        outputPath,
        runCaptureImpl,
        {
          prepareManifest,
          restoreManifest,
          onCleanupFailure,
        },
      );
      // AI staging materializes the bundled tree; pack must not inherit the
      // source workspace's isolated linker setting for that prepared bundle.
      // npm's silent level hides failure causes as well as routine notices.
      const packArgs = [
        "pack",
        packTool === "npm" ? "--loglevel=error" : "--silent",
        ...(packTool === "pnpm"
          ? ["--config.ignore-scripts=true", "--config.node-linker=hoisted"]
          : ["--ignore-scripts"]),
        "--pack-destination",
        outputPath,
        ...(packTool === "npm" ? ["--json=false"] : []),
      ];
      const timeoutMs = resolveTimeoutMs(
        "OPENCLAW_DOCKER_PACKAGE_PACK_TIMEOUT_MS",
        DEFAULT_PACKAGE_PACK_TIMEOUT_MS,
      );
      const runPack = async () => {
        const pack = (directory: string) =>
          runCaptureImpl(
            packTool,
            directory === sourcePath ? packArgs : [...packArgs, directory],
            sourcePath,
            {
              timeoutMs,
            },
          );
        if (packTool !== "npm") {
          return pack(sourcePath);
        }
        const { withNpmPackSource } = await import("./lib/package-bundled-links.mts");
        return withNpmPackSource(sourcePath, pack, {
          timeoutMs,
          bundleOwners: bundledPluginOwners,
        });
      };
      try {
        packOutput = await runPack();
      } catch (error) {
        if (
          packTool !== "npm" ||
          !(error instanceof Error) ||
          !error.message.includes("Exit handler never called!")
        ) {
          throw error;
        }
        // npm can exit before settling its pack promise; keep the prepared source locked for one retry.
        console.error("==> npm exited before completing pack; retrying once");
        await cleanPackedOpenClawTarballs(outputPath);
        packOutput = await runPack();
      }
    } catch (error) {
      packageError = error;
      throw error;
    } finally {
      // Restore shared manifests in reverse preparation order. A helper can
      // fail restoring during preparation, before its cleanup handle returns.
      for (const cleanup of [cleanupBundledAiRuntime, cleanupBundledPlugins]) {
        try {
          await cleanup();
        } catch (error) {
          onCleanupFailure(error);
        }
      }
      await restorePackageSourceArtifacts(
        sourcePath,
        async (cwd) => {
          if (cleanupFailures.size) {
            throw new AggregateError(
              new Set([...(packageError === undefined ? [] : [packageError]), ...cleanupFailures]),
              "Package source cleanup failed; packaging receipt retained.",
              { cause: packageError },
            );
          }
          await restoreDocsMap(cwd);
        },
        restoreManifest,
        restoreWorkerBundle,
        restoreChangelog,
      );
    }
    // Scan the emptied pnpm destination instead of trusting its absolute-path output.
    let tarball = await newestOpenClawTarball(
      outputPath,
      packageOptions.pnpmPack ? "" : packOutput,
    );
    if (packageOptions.outputName) {
      const target = path.join(outputPath, packageOptions.outputName);
      if (target !== tarball) {
        await fs.rm(target, { force: true });
        await fs.rename(tarball, target);
        tarball = target;
      }
    }
    const { hasMissingBundledDependencies } = await import("./lib/package-bundled-links.mts");
    // Complete selected plugin bundles from their owners, even when the packer
    // found a same-version root copy. Other complete pnpm archives stay unchanged.
    if (
      !packageOptions.pnpmPack ||
      packageOptions.bundlePlugins?.length ||
      (await hasMissingBundledDependencies(tarball))
    ) {
      if (packageOptions.normalizeTarballModes) {
        await packageOptions.normalizeTarballModes(tarball);
      } else {
        await normalizeOpenClawTarballModes(
          tarball,
          sourcePath,
          !packageOptions.pnpmPack,
          bundledPluginOwners,
        );
      }
    }
    if (packageOptions.packJsonPath) {
      // npm's original receipt predates normalization. Inspect the finished bytes;
      // dry-run preserves the archive while npm owns hashes, modes, and inventory.
      // npm streams a file spec through its cache while extracting it, so give this
      // inspection a private cache that leaves with the receipt instead of copying
      // the artifact into, and waiting on, the caller's shared npm cache.
      packReceiptDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-npm-pack-receipt-"));
      const packReceiptPath = path.join(packReceiptDir, "pack.json");
      await runCaptureImpl(
        "npm",
        [
          "pack",
          tarball,
          "--dry-run",
          "--json",
          "--ignore-scripts",
          "--offline",
          "--silent",
          "--cache",
          path.join(packReceiptDir, "npm-cache"),
        ],
        sourcePath,
        {
          stdoutFilePath: packReceiptPath,
          timeoutMs: resolveTimeoutMs(
            "OPENCLAW_DOCKER_PACKAGE_PACK_TIMEOUT_MS",
            DEFAULT_PACKAGE_PACK_TIMEOUT_MS,
          ),
        },
      );
      await writePackJson(
        await fs.readFile(packReceiptPath, "utf8"),
        tarball,
        packageOptions.packJsonPath,
        sourcePath,
      );
    }
    return tarball;
  } catch (error) {
    packageError = error;
    throw error;
  } finally {
    try {
      if (packReceiptDir) {
        try {
          await fs.rm(packReceiptDir, { force: true, recursive: true });
        } catch (cleanupError) {
          // oxlint-disable-next-line eslint/no-unsafe-finally -- Preserve primary and cleanup failures.
          throw packageError
            ? packagePreparationRestoreError(packageError, cleanupError)
            : cleanupError;
        }
      }
    } finally {
      releaseSignalExit();
    }
  }
}

export async function writePackageInventoryForDocker(
  sourceDir: string,
  runImpl: CommandRunner = run,
) {
  // Frozen release refs own their inventory shape; run their writer instead of importing current-main helpers.
  // Resolve the loader from that checkout too: the workflow harness may install production deps only.
  const sourceRequire = createRequire(path.join(sourceDir, "package.json"));
  const tsxModuleUrl = pathToFileURL(sourceRequire.resolve("tsx")).href;
  await runImpl(
    "node",
    ["--import", tsxModuleUrl, path.join(sourceDir, "scripts/write-package-dist-inventory.ts")],
    sourceDir,
    {
      timeoutMs: resolveTimeoutMs(
        "OPENCLAW_DOCKER_PACKAGE_INVENTORY_TIMEOUT_MS",
        DEFAULT_PACKAGE_INVENTORY_TIMEOUT_MS,
      ),
    },
  );
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const sourceDir = path.resolve(ROOT_DIR, options.sourceDir || ROOT_DIR);
  const outputDir = path.resolve(
    ROOT_DIR,
    options.outputDir || path.join(".artifacts", "docker-e2e-package"),
  );
  await fs.mkdir(outputDir, { recursive: true });

  if (!options.skipBuild) {
    await buildPackageArtifacts(sourceDir, {
      bundlePlugins: options.bundlePlugins,
      runtimeOnly: options.runtimeOnly,
    });
  }

  const tarball = await packOpenClawPackageForDocker(sourceDir, outputDir, {
    bundlePlugins: options.bundlePlugins,
    allowUnreleasedChangelog: options.allowUnreleasedChangelog,
    outputName: options.outputName,
    packJsonPath: options.packJson,
    pnpmPack: options.pnpmPack,
    runtimeOnly: options.runtimeOnly,
  });

  console.error("==> Checking OpenClaw package tarball");
  const checkStartedAt = Date.now();
  await run(
    "node",
    [
      path.join(ROOT_DIR, "scripts/check-openclaw-package-tarball.mjs"),
      "--require-bundled-workspace-deps",
      tarball,
    ],
    sourceDir,
    {
      timeoutMs: resolveTimeoutMs(
        "OPENCLAW_DOCKER_PACKAGE_TARBALL_CHECK_TIMEOUT_MS",
        DEFAULT_PACKAGE_TARBALL_CHECK_TIMEOUT_MS,
      ),
    },
  );
  console.error(
    `==> OpenClaw package tarball check finished in ${Math.round((Date.now() - checkStartedAt) / 1000)}s`,
  );

  process.stdout.write(`${tarball}\n`);
}

if (
  process.argv[1] &&
  (await fs.realpath(process.argv[1])) === (await fs.realpath(fileURLToPath(import.meta.url)))
) {
  await main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    const exitCode =
      error && typeof error === "object" && "exitCode" in error ? error.exitCode : undefined;
    process.exit(typeof exitCode === "number" && Number.isInteger(exitCode) ? exitCode : 1);
  });
}
