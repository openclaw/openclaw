import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
  win32,
} from "node:path";
import { DatabaseSync } from "node:sqlite";
import { stripVTControlCharacters, types } from "node:util";
import type { OwnerAndDaclResult } from "@openclaw/fs-safe/permissions";
import { valid as validSemver } from "semver";
import { z } from "zod";
import {
  createPnpmRunnerSpawnSpec,
  findExecutableOnPath,
  isExecutableFile,
} from "../pnpm-runner.mts";
import { resolvePathEnvKey } from "../windows-cmd-helpers.mjs";
import { parseStrictIntegerOption } from "./strict-integer-option.ts";

export const PREK_VERSION = "0.6.2";
export const PREK_BUILDS = [`prek ${PREK_VERSION}`, `prek ${PREK_VERSION} (8b60ba11d 2026-12-21)`];
function securityFastPins() {
  const installer = readFileSync(
    new URL("../../.github/actions/install-security-scanners.sh", import.meta.url),
    "utf8",
  );
  const versions = [
    ...installer.matchAll(
      /^zizmor_wheel="zizmor-(\d+\.\d+\.\d+)-py3-none-\$wheel_platform\.whl"$/gmu,
    ),
  ];
  const version = versions[0]?.[1];
  const digests = new Map<string, string>();
  for (const [, platform, digest] of installer.matchAll(
    /^[ \t]+wheel_platform=(\w+)\r?\n[ \t]+zizmor_digest=([a-f0-9]{64}) ;;/gmu,
  )) {
    if (!platform || !digest || digests.has(platform)) {
      throw new Error("Expected one security-fast wheel digest per platform");
    }
    digests.set(platform, digest);
  }
  const arm64 = digests.get("manylinux_2_24_aarch64");
  const x64 = digests.get("manylinux_2_28_x86_64");
  if (versions.length !== 1 || !version || !arm64 || !x64) {
    throw new Error("Missing or ambiguous zizmor pins in install-security-scanners.sh");
  }
  return { version, arm64, x64 };
}

const securityFast = securityFastPins();
export const ZIZMOR_VERSION = securityFast.version;
const wheels = {
  macosx_10_12_x86_64: {
    wheel: "9696d3c10919a3a2eb086c102f1bc10717f53ef3700a0d6c55a709c274995476",
    binary: "171595997a5d0542f787779cadc2ef7321f54fc50a2e3ed3261d07406cdf1525",
  },
  macosx_11_0_arm64: {
    wheel: "4a70ee3c2721122aff04d5bbad5e448d15384f45de2ecb3c9493fe9dac2bc95f",
    binary: "6308a392298bd5161bc78ec6a8e5d54d20fb84284bd845088fa52eaa341fbe83",
  },
  manylinux_2_24_aarch64: {
    wheel: securityFast.arm64,
    binary: "3739db83f215bf243ebf162af1627188164582eb76bb8c46aaaab3558e967c65",
  },
  manylinux_2_28_armv7l: {
    wheel: "d8a5f86fbf93e65e9d42de9eb4c1855d195c5e9cdeef4f228093ad6711bd8ee4",
    binary: "1c7a7e3d81d663786d460c36b6fbd4f4da692719acbd86518757b60bfca330ba",
  },
  manylinux_2_28_x86_64: {
    wheel: securityFast.x64,
    binary: "5c7ded5347e2f3c96046457668405dffbceda2ad065a26abd59717252c51686f",
  },
  musllinux_1_2_aarch64: {
    wheel: "c5ccb17fd820bb1ddc63cc9a715e97c063025487e585f640389a86d9dfc97cda",
    binary: "8bad31a558322de5de0a3ba78d6443fe60c8f680ced2c19c479e213f6971a0b6",
  },
  musllinux_1_2_armv7l: {
    wheel: "385732e55ca152a013b0863213b67be32f94157775354b8ad23cc9c5d70cdc82",
    binary: "2686639dfb6420213ed18602dcaf96facc69a4cf34fa72f0441ba7aea50fb3b4",
  },
  musllinux_1_2_x86_64: {
    wheel: "e7fdf82d31cc67eb1d5030bf2372b25ee2a1c3ad05017e18da70ed138c4accd6",
    binary: "1531663bb46f0e48370ce46277df632d49d79b29c795e7aae820c90e5e633aaf",
  },
  win32: {
    wheel: "d1d2cdc23e7b11f2d6cbda0df3bee62ee7993a60647650f51c316ccd33365469",
    binary: "053d4a86a733c088c24c2367ad2c5beeef31201feefd20ed87876b3f61cb467b",
  },
  win_amd64: {
    wheel: "3b35b393e8d437e275c7e399047c9892ccc290f3fc5e6aeb9f65a5d3b2a470e0",
    binary: "1c7de768b09fe70d7099049f37ed6eaae1416499d1987ff8292209ae17e466a3",
  },
} as const;

type WheelPlatform = keyof typeof wheels;

function runtimeReport(): { glibc?: string; musl?: string } {
  const { header, sharedObjects } = process.report.getReport() as {
    header: { glibcVersionRuntime?: string };
    sharedObjects?: string[];
  };
  if (header.glibcVersionRuntime) {
    return { glibc: header.glibcVersionRuntime };
  }
  const loader = sharedObjects?.find((file) =>
    /^\/(?:usr\/)?lib(?:64)?\/ld-musl-[\w-]+\.so\.1$/u.test(file),
  );
  if (!loader) {
    return {};
  }
  const { stderr } = spawnSync(loader, [], { encoding: "utf8" });
  return { musl: /^Version (\d+\.\d+)/mu.exec(stderr ?? "")?.[1] };
}

export function hostArgumentLimit() {
  const result = spawnSync("getconf", ["ARG_MAX"], {
    encoding: "utf8",
    env: { PATH: [process.env.PATH, "/usr/bin", "/bin"].filter(Boolean).join(delimiter) },
  });
  const max = Number(result.stdout);
  if (result.status === 0 && Number.isSafeInteger(max) && max > 0) {
    return max;
  }
  if (process.platform === "linux") {
    const minimum = 128 * 1024;
    if (runtimeReport().glibc) {
      const stack = /^Max stack size\s+(\d+|unlimited)\s/mu.exec(
        readFileSync("/proc/self/limits", "utf8"),
      )?.[1];
      if (stack) {
        const bytes = stack === "unlimited" ? Infinity : Number(stack);
        return Math.min(6 * 1024 * 1024, Math.max(minimum, Math.floor(bytes / 4)));
      }
    }
    return minimum;
  }
  if (process.platform === "darwin") {
    const query = spawnSync("/usr/sbin/sysctl", ["-n", "kern.argmax"], { encoding: "utf8" });
    const bytes = Number(query.stdout);
    if (query.status === 0 && Number.isSafeInteger(bytes) && bytes > 0) {
      return bytes;
    }
  }
  throw new Error(
    "Cannot determine ARG_MAX for workflow audits. Restore the system getconf utility.",
  );
}

function supportsLibc(version: string, minimumMajor: number, minimumMinor: number) {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major > minimumMajor || (major === minimumMajor && minor >= minimumMinor);
}

export function hasPrekPackage(
  platform = process.platform,
  arch = process.arch,
  report = runtimeReport,
) {
  const common = arch === "x64" || arch === "arm64";
  if (platform !== "linux") {
    return (platform === "win32" || platform === "darwin") && common;
  }
  if (!common && arch !== "riscv64") {
    return false;
  }
  const { glibc, musl } = report();
  if (!glibc) {
    return common && musl !== undefined;
  }
  return supportsLibc(glibc, 2, arch === "riscv64" ? 31 : arch === "arm64" ? 28 : 17);
}

export function zizmorWheel(
  platform = process.platform,
  arch = process.arch,
  report = runtimeReport,
): WheelPlatform | undefined {
  if (platform === "darwin") {
    if (arch === "arm64") {
      return "macosx_11_0_arm64";
    }
    if (arch === "x64") {
      return "macosx_10_12_x86_64";
    }
  }
  if (platform === "win32") {
    if (arch === "x64") {
      return "win_amd64";
    }
    if (arch === "ia32") {
      return "win32";
    }
  }
  if (platform !== "linux" || !["x64", "arm64", "arm"].includes(arch)) {
    return undefined;
  }
  const { glibc, musl } = report();
  if (glibc) {
    const minimumMinor = arch === "arm64" ? 24 : 28;
    if (!supportsLibc(glibc, 2, minimumMinor)) {
      return undefined;
    }
    if (arch === "arm64") {
      return "manylinux_2_24_aarch64";
    }
    if (arch === "arm") {
      return "manylinux_2_28_armv7l";
    }
    return "manylinux_2_28_x86_64";
  }
  if (musl && supportsLibc(musl, 1, 2)) {
    if (arch === "arm64") {
      return "musllinux_1_2_aarch64";
    }
    if (arch === "arm") {
      return "musllinux_1_2_armv7l";
    }
    return "musllinux_1_2_x86_64";
  }
  return undefined;
}

function cacheHome() {
  return process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
}

function workflowToolCache() {
  return join(cacheHome(), "openclaw", "check-workflows");
}

function sha256(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

type CacheUse = "execute" | "pinned-input";

const nativePermissions =
  process.platform === "win32" || process.platform === "darwin"
    ? await import("@openclaw/fs-safe/permissions")
    : undefined;
const WINDOWS_WRITE_RIGHTS = 0x500d0156;
const WINDOWS_REPLACEMENT_RIGHTS = 0x520d0040;
const WINDOWS_DELETE_SELF = 0x10000;
const WINDOWS_OWNER_RIGHTS = "S-1-3-4";
const TRUSTED_INSTALLER = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";

export function workflowCacheAclAllowed(acl: OwnerAndDaclResult, ancestor: boolean) {
  if (acl.status !== "supported" || !acl.complete || !acl.isLocal || !acl.daclPresent) {
    return false;
  }
  const trusted = (sid: string) =>
    sid === acl.currentUserSid.toUpperCase() ||
    sid === "S-1-5-18" ||
    sid === "S-1-5-32-544" ||
    (ancestor && sid === TRUSTED_INSTALLER);
  const prohibited = ancestor
    ? WINDOWS_REPLACEMENT_RIGHTS & ~(acl.isVolumeRoot ? WINDOWS_DELETE_SELF : 0)
    : WINDOWS_WRITE_RIGHTS;
  return (
    trusted(acl.ownerSid.toUpperCase()) &&
    !acl.aces.some(
      (ace) =>
        ace.aceType === "allow" &&
        !ace.flags.inheritOnly &&
        ace.sid.toUpperCase() !== WINDOWS_OWNER_RIGHTS &&
        !trusted(ace.sid.toUpperCase()) &&
        (ace.mask & prohibited) !== 0,
    )
  );
}

function windowsCacheEntryAllowed(file: string, ancestor = false) {
  if (!nativePermissions) {
    return false;
  }
  try {
    return workflowCacheAclAllowed(nativePermissions.readOwnerAndDacl(file), ancestor);
  } catch {
    return false;
  }
}

const readableMacRights = new Set([
  "read",
  "list",
  "search",
  "execute",
  "readattr",
  "readextattr",
  "readsecurity",
  "synchronize",
]);

function macCacheEntryAllowed(file: string) {
  if (process.platform !== "darwin") {
    return true;
  }
  const acl = nativePermissions?.inspectDarwinAcl(file);
  if (acl?.kind !== "present") {
    return acl?.kind === "none";
  }
  const details = spawnSync("/bin/ls", ["-lden", "--", file], {
    encoding: "utf8",
    env: { LC_ALL: "C" },
  });
  if (details.status !== 0) {
    return false;
  }
  const entries = details.stdout.trimEnd().split("\n").slice(1);
  return (
    entries.length > 0 &&
    entries.every((line) => {
      const entry = /^\s*\d+:\s+.+\s+(allow|deny)\s+([a-z_,]+)$/u.exec(line);
      if (!entry?.[2]) {
        return false;
      }
      return (
        entry[1] === "deny" || entry[2].split(",").every((right) => readableMacRights.has(right))
      );
    })
  );
}

function cacheParentsAllowed(root: string) {
  for (let current = root; dirname(current) !== current;) {
    current = dirname(current);
    const parent = lstatSync(current, { throwIfNoEntry: false });
    if (!parent?.isDirectory()) {
      return false;
    }
    if (process.platform === "win32") {
      if (!windowsCacheEntryAllowed(current, true)) {
        return false;
      }
    } else if (
      (parent.uid !== 0 && parent.uid !== process.getuid?.()) ||
      ((parent.mode & 0o022) !== 0 && (parent.mode & 0o1000) === 0) ||
      !macCacheEntryAllowed(current)
    ) {
      return false;
    }
  }
  return true;
}

function cacheEntryAllowed(file: string, stat: Stats, use: CacheUse) {
  if (stat.isSymbolicLink()) {
    return false;
  }
  if (process.platform === "win32") {
    return use === "pinned-input" || windowsCacheEntryAllowed(file);
  }
  const forbiddenWrites = use === "execute" ? 0o022 : 0o002;
  const uid = process.getuid?.();
  return (
    uid !== undefined &&
    (stat.uid === uid || stat.uid === 0) &&
    (stat.mode & forbiddenWrites) === 0 &&
    (use === "pinned-input" || macCacheEntryAllowed(file))
  );
}

function cachePathAllowed(file: string, root: string, use: CacheUse = "execute") {
  for (let current = file; ; current = dirname(current)) {
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat || !cacheEntryAllowed(current, stat, use)) {
      return false;
    }
    if (current === root) {
      return use === "pinned-input" || cacheParentsAllowed(root);
    }
    if (dirname(current) === current) {
      return false;
    }
  }
}

class CacheUnavailableError extends Error {}

function ownCacheDirectory(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const resolved = realpathSync(dir);
  if (
    !cachePathAllowed(resolved, realpathSync(cacheHome())) ||
    (process.getuid && statSync(resolved).uid !== process.getuid())
  ) {
    throw new CacheUnavailableError(
      "The workflow lint executable cache must be owned by the current user and private",
    );
  }
  return resolved;
}

/** Report denied launches separately because X_OK only checks existence on Windows. */
export function probeVersion(
  command: string,
  output: string | string[] | ((output: string) => boolean),
  env = process.env,
  args: string[] = [],
) {
  const probe = spawnSync(command, [...args, "--version"], { encoding: "utf8", env });
  if (
    probe.status === null &&
    probe.signal === null &&
    probe.error &&
    "code" in probe.error &&
    (probe.error.code === "EPERM" || probe.error.code === "EACCES")
  ) {
    return "denied" as const;
  }
  if (probe.error || probe.status !== 0) {
    return false;
  }
  if (typeof output === "function") {
    return output(probe.stdout);
  }
  const actual = probe.stdout.trim();
  return typeof output === "string" ? actual === output : output.includes(actual);
}

export function matchesVersion(...args: Parameters<typeof probeVersion>): boolean {
  return probeVersion(...args) === true;
}

export function probeCachedZizmor(file: string) {
  return probeVersion(file, `zizmor ${ZIZMOR_VERSION}`);
}

export function workflowHookEnv(
  source: NodeJS.ProcessEnv,
  kind: "stock" | "configured",
  platform = process.platform,
) {
  const env = { ...source };
  let countKey = "GIT_CONFIG_COUNT";
  for (const key of Object.keys(env)) {
    const name = platform === "win32" ? key.toUpperCase() : key;
    if (name === "GIT_CONFIG_COUNT") {
      countKey = key;
    }
    if (name === "OPENCLAW_INSTALL_PROBE_TIMEOUT_SECONDS" && name !== key) {
      env[name] = env[key];
      delete env[key];
    }
    if (
      ["PREK_BINARY", "PREK_HOME", "PREK_SKIP"].includes(name) ||
      (kind === "stock" && name === "SKIP")
    ) {
      delete env[key];
    }
  }
  if (platform === "win32") {
    const count = parseStrictIntegerOption({
      label: "GIT_CONFIG_COUNT",
      raw: env[countKey],
      min: 0,
      fallback: 0,
    });
    env[countKey] = String(count + 1);
    env[`GIT_CONFIG_KEY_${count}`] = "core.longpaths";
    env[`GIT_CONFIG_VALUE_${count}`] = "true";
  }
  return env;
}

export function installedPrek(env: NodeJS.ProcessEnv, platform = process.platform) {
  if (matchesVersion("prek", PREK_BUILDS, env)) {
    return { command: "prek", args: [] };
  }
  if (platform === "win32") {
    const path = env[resolvePathEnvKey(env)] ?? "";
    for (const prefix of path.split(delimiter)) {
      if (!isAbsolute(prefix) || !existsSync(join(prefix, "prek.cmd"))) {
        continue;
      }
      const entry = join(prefix, "node_modules", "@j178", "prek", "bin", "prek.js");
      if (existsSync(entry) && matchesVersion(process.execPath, PREK_BUILDS, env, [entry])) {
        return { command: process.execPath, args: [entry] };
      }
    }
  }
  return undefined;
}

export function prekSpawnSpec(
  env: NodeJS.ProcessEnv,
  args: string[],
  local: ReturnType<typeof installedPrek>,
  offline = true,
  platform = process.platform,
) {
  if (local) {
    return { command: local.command, args: [...local.args, ...args], options: { env } };
  }
  return createPnpmRunnerSpawnSpec({
    env,
    platform,
    pnpmArgs: [...(offline ? ["--offline"] : []), "dlx", `@j178/prek@${PREK_VERSION}`, ...args],
  });
}

export function withPrekUmask<T>(platform: NodeJS.Platform, run: () => T): T {
  const mask = platform === "win32" ? undefined : process.umask(0o077);
  try {
    return run();
  } finally {
    if (mask !== undefined) {
      process.umask(mask);
    }
  }
}

function probePrek(
  env: NodeJS.ProcessEnv,
  args: string[],
  local: ReturnType<typeof installedPrek>,
  offline: boolean,
  platform: NodeJS.Platform,
) {
  let spec: ReturnType<typeof prekSpawnSpec>;
  try {
    spec = prekSpawnSpec({ ...env, PREK_QUIET: "0" }, args, local, offline, platform);
  } catch {
    return undefined;
  }
  return withPrekUmask(platform, () =>
    spawnSync(spec.command, spec.args, {
      ...spec.options,
      stdio: "pipe",
      encoding: "utf8",
    }),
  );
}

function isPinnedPrek(output: string) {
  return PREK_BUILDS.includes(output.split(/\r?\n/u, 1)[0]?.trim() ?? "");
}

export function acquireNpmPrek(env: NodeJS.ProcessEnv) {
  const version = probePrek(env, ["--version"], undefined, false, process.platform);
  if (version?.signal) {
    throw new Error(`prek acquisition stopped by ${version.signal}`);
  }
  if (!version || version.status !== 0) {
    return false;
  }
  if (!isPinnedPrek(version.stdout)) {
    throw new Error(`Expected prek ${PREK_VERSION} from pnpm.`);
  }
  return true;
}

type PrekConfig = { home: string; file: string };

export function probeCachedPrek(
  env: NodeJS.ProcessEnv,
  { home, file }: PrekConfig,
  platform = process.platform,
  local?: ReturnType<typeof installedPrek>,
): "ready" | "rejected" | "unavailable" {
  const probe = (...args: string[]) =>
    probePrek({ ...env, PREK_HOME: home }, args, local, true, platform);
  if (!local) {
    const version = probe("--version");
    if (version?.status !== 0 || !isPinnedPrek(version.stdout)) {
      return "unavailable";
    }
  }
  const config = probe("validate-config", file);
  if (config?.status !== 0) {
    return config?.status == null ? "unavailable" : "rejected";
  }
  const output = stripVTControlCharacters(config.stderr);
  return /^success: All configs are valid$/mu.test(output) &&
    !/^warning: Skipped hooks /mu.test(output)
    ? "ready"
    : "unavailable";
}

function cacheExecutable<T extends string | undefined>(
  file: string,
  mismatch: string,
  verify: (file: string) => boolean,
  prepare: (stage: string) => T,
): string | T {
  const root = ownCacheDirectory(dirname(file));
  const installed = join(root, basename(file));
  const matches = (candidate: string) => {
    if (!cachePathAllowed(candidate, root)) {
      throw new CacheUnavailableError("The cached executable must be private");
    }
    return statSync(candidate).isFile() && verify(candidate);
  };
  if (existsSync(installed)) {
    if (!matches(installed)) {
      throw new Error(mismatch);
    }
    return installed;
  }
  const stage = mkdtempSync(join(root, ".install-"));
  try {
    const staged = prepare(stage);
    if (!staged) {
      return staged;
    }
    if (!matches(staged)) {
      throw new Error(mismatch);
    }
    try {
      renameSync(staged, installed);
    } catch (error) {
      if (!matches(installed)) {
        throw error;
      }
    }
    return installed;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function buildPath(tool: "actionlint" | "prek" | "zizmor", version: string) {
  return join(
    workflowToolCache(),
    tool === "actionlint" ? "go" : "cargo",
    process.platform,
    process.arch,
    tool,
    version,
    "bin",
    process.platform === "win32" ? tool + ".exe" : tool,
  );
}

function toolStage(parent: string, tool: "actionlint" | "zizmor" | "prek" | "pre-commit") {
  try {
    return mkdtempSync(join(realpathSync(parent), `openclaw-${tool}-`));
  } catch (error) {
    if (types.isNativeError(error) && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function stagedBuild(dir: string, destination: string) {
  const built = join(dir, basename(destination));
  if (process.platform !== "win32" && lstatSync(built).isFile()) {
    chmodSync(built, 0o700);
  }
  return built;
}

function tryToolInstall<T>(prepare: () => T, cached = false) {
  try {
    return prepare();
  } catch (error) {
    if (error instanceof CacheUnavailableError) {
      return null;
    }
    if (
      types.isNativeError(error) &&
      "code" in error &&
      (error.code === "EACCES" ||
        error.code === "EROFS" ||
        error.code === "EPERM" ||
        error.code === "EDQUOT" ||
        error.code === "ENOTDIR" ||
        error.code === "EEXIST" ||
        error.code === "ENOSPC") &&
      (!cached || ("syscall" in error && error.syscall === "access"))
    ) {
      return null;
    }
    throw error;
  }
}

function runCompiledTool<T>(
  tool: "actionlint" | "prek" | "zizmor",
  version: string,
  validate: CheckHook,
  build: (stage: string) => string | undefined,
  run: (file: string) => T,
  beforeBuild?: () => T | undefined,
) {
  const file = buildPath(tool, version);
  const verify = (exe: string) => {
    accessSync(exe, constants.X_OK);
    const result = validate(exe);
    if (result === "denied") {
      throw new CacheUnavailableError(`Cannot launch ${tool} at ${exe}`);
    }
    return result;
  };
  const mismatch = `Expected ${tool} ${version} at ${file}`;
  const cached = existsSync(file);
  if (cached) {
    const installed = tryToolInstall(
      () => cacheExecutable(file, mismatch, verify, () => undefined),
      true,
    );
    if (installed) {
      return run(installed);
    }
  }
  const alternative = beforeBuild?.();
  if (alternative !== undefined) {
    return alternative;
  }
  let stage: string | undefined;
  try {
    const temporary = tryToolInstall(() => {
      stage = toolStage(tmpdir(), tool);
      if (!stage || !cachePathAllowed(stage, stage)) {
        return undefined;
      }
      const bin = build(stage);
      if (!bin) {
        return undefined;
      }
      const executable = stagedBuild(bin, file);
      if (!cachePathAllowed(executable, stage)) {
        return undefined;
      }
      if (!statSync(executable).isFile() || !verify(executable)) {
        throw new Error(`Expected ${tool} ${version} at ${executable}`);
      }
      return executable;
    });
    if (!temporary) {
      return undefined;
    }
    const installed =
      !cached &&
      tryToolInstall(() =>
        cacheExecutable(file, mismatch, verify, (dir) => {
          copyFileSync(temporary, join(dir, basename(file)), constants.COPYFILE_EXCL);
          return stagedBuild(dir, file);
        }),
      );
    if (!installed) {
      console.warn(
        `[check-workflows] Cannot use the ${tool} cache. Using the private ${tool === "actionlint" ? "Go" : "Cargo"} build.`,
      );
    }
    return run(temporary);
  } finally {
    if (stage) {
      rmSync(stage, { recursive: true, force: true });
    }
  }
}

/** Run a verified Go build once even if the cache refuses to execute its copy. */
export function goActionlint<T>(revision: string, validate: CheckHook, lint: (file: string) => T) {
  return runCompiledTool(
    "actionlint",
    revision,
    validate,
    (stage) => {
      if (spawnSync("go", ["version"], { stdio: "ignore" }).status !== 0) {
        return undefined;
      }
      const result = spawnSync(
        "go",
        ["install", `github.com/rhysd/actionlint/cmd/actionlint@${revision}`],
        { stdio: "inherit", env: { ...process.env, GOBIN: stage } },
      );
      if (result.status !== 0) {
        console.warn(
          "[check-workflows] Go could not acquire pinned actionlint. Trying the pinned hook.",
        );
        return undefined;
      }
      return stage;
    },
    lint,
  );
}

export function runCargoTool(
  tool: "prek" | "zizmor",
  version: string,
  run: (file: string) => void,
  beforeBuild: () => true | undefined,
) {
  const expected = `${tool} ${version}`;
  let unavailable: string | undefined;
  const ran = runCompiledTool(
    tool,
    version,
    (exe) => probeVersion(exe, expected),
    (stage) => {
      const bin = join(stage, "bin");
      mkdirSync(bin, { mode: 0o700 });
      const result = spawnSync(
        "cargo",
        ["install", "--locked", "--version", `=${version}`, "--root", stage, tool],
        { cwd: stage, stdio: "inherit" },
      );
      if (result.status !== 0) {
        const missing =
          result.error &&
          "code" in result.error &&
          result.error.code === "ENOENT" &&
          !findExecutableOnPath(
            "cargo",
            process.env.PATH ?? (process.platform === "win32" ? undefined : "/usr/bin:/bin"),
            process.platform,
            { PATHEXT: ".COM;.EXE" },
            stage,
          );
        const reason = `Could not build ${expected} (${result.error?.message ?? result.signal ?? result.status}).`;
        if (!missing && (result.error || result.signal || result.status === null)) {
          throw new Error(reason);
        }
        unavailable = missing
          ? `${reason} Install ${expected} on PATH or install Rust and Cargo.`
          : reason;
        return undefined;
      }
      return bin;
    },
    (file) => {
      run(file);
      return true;
    },
    beforeBuild,
  );
  if (!ran && !unavailable) {
    throw new Error(
      `Cannot stage ${expected}. Use a private, writable, executable temporary directory.`,
    );
  }
  return unavailable;
}

function executableZizmor(file: string, bytes: Buffer) {
  if (process.platform === "win32") {
    const result = probeCachedZizmor(file);
    if (result === "denied") {
      return privateZizmor(file, bytes);
    }
    if (!result) {
      throw new Error(`Expected zizmor ${ZIZMOR_VERSION} at ${file}`);
    }
    return file;
  }
  return (
    tryToolInstall(() => {
      accessSync(file, constants.X_OK);
      return file;
    }) ?? privateZizmor(file, bytes)
  );
}

export function installZizmorBinary(file: string, bytes: Buffer, digest: string) {
  if (sha256(bytes) !== digest) {
    throw new Error(`SHA-256 mismatch for ${basename(file)}`);
  }
  const installed = tryToolInstall(() =>
    cacheExecutable(
      file,
      `SHA-256 or ownership mismatch for ${basename(file)}`,
      (exe) => sha256(readFileSync(exe)) === digest,
      (stage) => {
        const staged = join(stage, basename(file));
        writeFileSync(staged, bytes, { mode: 0o700 });
        return staged;
      },
    ),
  );
  return installed ? executableZizmor(installed, bytes) : privateZizmor(file, bytes);
}

const gitRepositoryLocalVariables = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR",
]);

function protectedGitMetadata(checkout: string) {
  const dir = join(checkout, ".git");
  if (
    !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ||
    !lstatSync(join(dir, "HEAD"), { throwIfNoEntry: false })?.isFile() ||
    existsSync(join(dir, "commondir"))
  ) {
    return false;
  }
  return protectedCacheTree(dir);
}

export function withPreCommitStage<T>(use: (stage: string) => T) {
  const stage = tryToolInstall(() => toolStage(tmpdir(), "pre-commit"));
  if (!stage) {
    return undefined;
  }
  try {
    if (!cachePathAllowed(stage, stage)) {
      return undefined;
    }
    return use(stage);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function windowsPreCommitInterpreter(command: string, env: NodeJS.ProcessEnv) {
  if (
    command === "python3" ||
    (win32.isAbsolute(command) && win32.basename(command).toLowerCase() === "python.exe")
  ) {
    return command;
  }
  return withPreCommitStage((stage) => {
    const template = spawnSync(command, ["init-templatedir", "-t", "pre-commit", stage], {
      env: { ...env, PRE_COMMIT_HOME: stage, PYTHONUTF8: "1" },
      stdio: "ignore",
    });
    const hook = join(stage, "hooks", "pre-commit");
    if (template.status !== 0 || !cachePathAllowed(hook, stage)) {
      return undefined;
    }
    const line = /^INSTALL_PYTHON=(.+)$/mu.exec(readFileSync(hook, "utf8"))?.[1];
    const path =
      line?.startsWith("'") && line.endsWith("'")
        ? line.slice(1, -1).replaceAll(`'"'"'`, "'")
        : line;
    if (!path || !win32.isAbsolute(path)) {
      return undefined;
    }
    return /^(?:python|pypy)[\d.]*t?\.exe$/iu.test(win32.basename(path)) ? path : undefined;
  });
}

function installProbeTimeoutMs(env: NodeJS.ProcessEnv, fallbackMs: number) {
  const value = env.OPENCLAW_INSTALL_PROBE_TIMEOUT_SECONDS?.trim();
  if (!value) {
    return fallbackMs;
  }
  const seconds = Number(value);
  if (!(seconds >= 0.001 && seconds <= 2_147_483.647)) {
    throw new Error("OPENCLAW_INSTALL_PROBE_TIMEOUT_SECONDS must be 0.001 to 2147483.647 seconds");
  }
  return Math.round(seconds * 1000);
}

export function probePythonRuntime(executable: string, env: NodeJS.ProcessEnv) {
  const version = spawnSync(executable, ["-I", "-S", "--version"], {
    encoding: "utf8",
    env,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: installProbeTimeoutMs(env, 5_000),
    killSignal: "SIGKILL",
    maxBuffer: 4096,
  });
  if (version.status !== 0 || version.error) {
    return undefined;
  }
  const banner = version.stdout.trim();
  const minor = /^Python (\d+\.\d+)\.\d+(?:(?:a|b|rc)\d+)?\+?$/u.exec(banner)?.[1];
  if (minor) {
    return { prefix: "python", minor };
  }
  const pypy = /^Python (\d+\.\d+)\.\d+ [^\r\n]+\r?\n\[PyPy [^\r\n]+\]$/u.exec(banner);
  return pypy ? { prefix: "pypy", minor: pypy[1]! } : undefined;
}

export function windowsPreCommitPython(command: string, env: NodeJS.ProcessEnv) {
  const executable = windowsPreCommitInterpreter(command, env);
  return executable ? preCommitPythonVersion(executable, env, "win32") : undefined;
}

const pythonLauncher = /^(?:python|pypy)(?:\d+(?:\.\d+)?)?t?$/u;

export function preCommitPythonVersion(
  executable: string,
  env: NodeJS.ProcessEnv,
  platform = process.platform,
) {
  const windows = platform === "win32";
  const absolute = windows ? win32.isAbsolute(executable) : isAbsolute(executable);
  const stem = (file: string) =>
    (windows ? win32.basename(file) : basename(file)).toLowerCase().split(".exe", 1)[0]!;
  const launcherName = stem(executable);
  let resolved = launcherName;
  if (absolute) {
    try {
      resolved = stem(realpathSync.native(executable));
    } catch {
      if (!windows) {
        return undefined;
      }
    }
  }
  if (!windows && (!pythonLauncher.test(launcherName) || !pythonLauncher.test(resolved))) {
    return undefined;
  }

  const named = !windows && /^(python|pypy)(\d+\.\d+)t?$/u.exec(resolved);
  const runtime = named
    ? { prefix: named[1]!, minor: named[2]! }
    : probePythonRuntime(executable, env);
  if (!runtime) {
    return undefined;
  }
  const { prefix, minor } = runtime;
  const path = env[resolvePathEnvKey(env)];
  const locate = (name: string) => findExecutableOnPath(name, path, platform, env, process.cwd());
  const candidates = [prefix + minor, prefix + minor.split(".")[0]];
  if (absolute) {
    candidates.push(launcherName, resolved);
  }
  const selected = candidates.find(
    (name) => name !== "python" && name !== "pythonw" && locate(name),
  );
  if (selected || !windows) {
    return selected ?? "default";
  }
  const launcher = locate("py");
  if (!launcher) {
    return "default";
  }
  const probe = spawnSync(launcher, ["-" + minor, "-c", "import sys; print(sys.executable)"], {
    encoding: "utf8",
    env: { ...env, PYTHONIOENCODING: "UTF-8" },
  });
  return probe.status === 0 && probe.stdout.trim() ? "python" + minor : "default";
}

export function isWindowsVenvLauncherLink(file: string) {
  const dir = dirname(file);
  const launcher = join(dir, "pythonw.exe");
  return (
    basename(dir) === "Scripts" &&
    /^pythonw3(?:\.\d+t)?\.exe$/u.test(basename(file)) &&
    readlinkSync(file) === "pythonw.exe" &&
    lstatSync(launcher, { throwIfNoEntry: false })?.isFile() === true &&
    realpathSync(file) === launcher
  );
}

function protectedNodeBinLink(checkout: string, file: string, selected?: string) {
  const [name] = relative(checkout, file).split(sep);
  if (!name?.startsWith("node_env-")) {
    return false;
  }
  const env = join(checkout, name);
  const bin = dirname(file);
  const link = readlinkSync(file);
  const target = resolve(bin, link);
  if (link !== relative(bin, target)) {
    return false;
  }
  const windows = process.platform === "win32";
  const launcher = bin === join(env, windows ? "Scripts" : "bin");
  const alias =
    launcher &&
    basename(file) === (windows ? "nodejs.exe" : "nodejs") &&
    link === (windows ? "node.exe" : "node");
  if (!alias) {
    const modules = join(env, "lib", "node_modules");
    if (windows || !target.startsWith(modules + sep)) {
      return false;
    }
    if (
      !launcher &&
      (basename(bin) !== ".bin" ||
        basename(dirname(bin)) !== "node_modules" ||
        !target.startsWith(dirname(bin) + sep))
    ) {
      return false;
    }
  }
  if (selected && !lstatSync(target, { throwIfNoEntry: false })) {
    const active = join(checkout, selected, basename(bin), basename(file));
    return (
      alias ||
      (lstatSync(active, { throwIfNoEntry: false })?.isSymbolicLink() &&
        readlinkSync(active) === link)
    );
  }
  if (!cachePathAllowed(target, env)) {
    return false;
  }
  const stat = lstatSync(target);
  return stat.isFile() && (windows || (stat.mode & 0o111) !== 0);
}

function protectedPyPyLibrary(env: string, file: string) {
  const directory = basename(dirname(file));
  const name = basename(file);
  const shared =
    directory === "bin" && /^libpypy3(?:\.\d+)?-c\.(?:so|dylib)(?:\.debug)?$/u.test(name);
  const portable =
    directory === "lib" &&
    /^(?:lib[\w.+-]+\.(?:so(?:\.\d+)*|dylib)|t(?:cl|k)\d+\.\d+)$/u.test(name);
  if (!shared && !portable) {
    return false;
  }
  const runtime = realpathSync(join(env, "bin", "python"));
  const prefix = dirname(dirname(runtime));
  const source = join(prefix, directory, name);
  return (
    /^pypy(?:\d+(?:\.\d+)?)?$/u.test(basename(runtime)) &&
    basename(dirname(runtime)) === "bin" &&
    readlinkSync(file) === source &&
    cachePathAllowed(source, prefix) &&
    protectedCacheTree(source)
  );
}

function protectedVenvLink(checkout: string, file: string, interrupted: boolean) {
  const bin = dirname(file);
  const env = dirname(bin);
  if (dirname(env) !== checkout || !basename(env).startsWith("py_env-")) {
    return false;
  }
  if (process.platform === "win32") {
    return isWindowsVenvLauncherLink(file);
  }
  if (basename(bin) !== "bin" || !pythonLauncher.test(basename(file))) {
    return protectedPyPyLibrary(env, file);
  }
  const link = readlinkSync(file);
  if (
    interrupted &&
    (isAbsolute(link) || pythonLauncher.test(link)) &&
    !statSync(file, { throwIfNoEntry: false })
  ) {
    return true;
  }
  const target = realpathSync(file);
  const stat = lstatSync(target);
  if (!stat.isFile() || !cacheEntryAllowed(target, stat, "execute")) {
    return false;
  }
  if (!isAbsolute(link)) {
    return link === basename(link);
  }
  const name = basename(link);
  if (!pythonLauncher.test(name)) {
    return false;
  }
  const linkDir = dirname(link);
  if (
    cachePathAllowed(link, linkDir) ||
    (dirname(target) === linkDir &&
      pythonLauncher.test(basename(target)) &&
      lstatSync(link).isSymbolicLink() &&
      readlinkSync(link) === basename(target) &&
      cachePathAllowed(target, linkDir))
  ) {
    return true;
  }
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    const installed = join(directory, name);
    if (isAbsolute(directory) && existsSync(installed)) {
      return realpathSync(installed) === target;
    }
  }
  return false;
}

function systemToolVersion(...commands: string[]) {
  const home = userHome();
  if (!home || !isAbsolute(home)) {
    return undefined;
  }
  const user = process.platform === "win32" ? home : home.replace(/\/+$/u, "");
  const dirs = (process.env.PATH ?? "").split(delimiter);
  const suffixes = [...(process.env.PATHEXT?.split(delimiter) ?? []), ""];
  const system = commands.every((command) => {
    for (const dir of dirs) {
      const prefix = dir && !dir.endsWith(sep) ? dir + sep : dir;
      for (const suffix of suffixes) {
        const file = prefix + command + suffix;
        if (!isExecutableFile(file)) {
          continue;
        }
        if (/[/\\]shims[/\\]/u.test(file)) {
          return false;
        }
        if (!user || dirname(user) === user || !isAbsolute(file)) {
          return true;
        }
        const parts = (process.platform === "win32" ? file.replaceAll("/", sep) : file)
          .split(sep)
          .filter((part) => part && part !== ".");
        const path = (process.platform === "win32" ? "" : sep) + parts.join(sep);
        return !path.startsWith(user + sep);
      }
    }
    return false;
  });
  return system ? "system" : "default";
}

const preCommitEnvironmentPrefixes = new Map([
  ["conda", "conda-"],
  ["coursier", "coursier-"],
  ["dart", "dartenv-"],
  ["docker", "docker-"],
  ["dotnet", "dotnetenv-"],
  ["golang", "golangenv-"],
  ["haskell", "hs_env-"],
  ["julia", "juliaenv-"],
  ["lua", "lua_env-"],
  ["node", "node_env-"],
  ["perl", "perl_env-"],
  ["python", "py_env-"],
  ["r", "renv-"],
  ["ruby", "rbenv-"],
  ["rust", "rustenv-"],
  ["swift", "swift_env-"],
]);
const environmentPrefixes = [...preCommitEnvironmentPrefixes.values()];

function defaultHookVersion(language: string, python: PreCommitPlan["defaultPython"]) {
  switch (language) {
    case "python":
      return python();
    case "golang":
      return systemToolVersion("go");
    case "node":
      return process.platform === "win32" ? "default" : systemToolVersion("node", "npm");
    case "ruby":
      return systemToolVersion("ruby", "gem");
    case "rust": {
      const probe = spawnSync("cargo", ["--version"], {
        cwd: "/",
        stdio: "ignore",
        timeout: installProbeTimeoutMs(process.env, 5_000),
        killSignal: "SIGKILL",
      });
      if (probe.error && "code" in probe.error && probe.error.code !== "ENOENT") {
        return undefined;
      }
      return probe.status === 0 ? "system" : "default";
    }
    default:
      return "default";
  }
}

function hookEnvironment(
  { tool, languageVersion, repo, dependencies }: HookCache,
  prefix = tool === "actionlint" ? "golangenv-" : "py_env-",
) {
  const name =
    languageVersion && !/[\\/]/u.test(languageVersion) ? prefix + languageVersion : undefined;
  return { prefix, name, local: repo === "local", dependencies };
}

function isHookEnvironment(name: string, prefix: string) {
  return name.length > prefix.length && name.startsWith(prefix);
}

type ScriptCheckout = Pick<HookSettings, "dependencies"> & { script: string };
type HookTree = ReturnType<typeof hookEnvironment> | ScriptCheckout;

function repositoryScript(
  root: string,
  { entry, dependencies }: HookSettings,
): ScriptCheckout | undefined {
  const first = /^[ \t\r\n]*(?:'([^']+)'|"([^"\\]+)"|([^ \t\r\n"'\\]+))(?=[ \t\r\n]|$)/u.exec(
    entry ?? "",
  );
  const command = first?.[1] ?? first?.[2] ?? first?.[3];
  if (!command || isAbsolute(command) || command.split(/[\\/]/u).includes("..")) {
    return undefined;
  }
  const path = join(root, command);
  if (!cachePathAllowed(path, root) || !lstatSync(path).isFile()) {
    return undefined;
  }
  let resolved: string;
  try {
    resolved = realpathSync.native(path);
  } catch {
    return undefined;
  }
  if (!resolved.startsWith(root + sep)) {
    return undefined;
  }
  return { script: relative(root, resolved).split(sep, 1)[0]!, dependencies };
}

function isInactiveHookSibling(root: string, name: string, selection: HookTree) {
  if ("script" in selection) {
    if (selection.script === name) {
      return false;
    }
  } else {
    if (isHookEnvironment(name, selection.prefix) && (!selection.name || name === selection.name)) {
      return false;
    }
    if (selection.local) {
      return true;
    }
  }
  const tracked = hookGit(root, [
    "--literal-pathspecs",
    "ls-files",
    "--cached",
    "--with-tree=HEAD",
    "-z",
    "--",
    name,
  ]);
  return tracked.status === 0 && tracked.stdout === "";
}

function protectedCacheTree(dir: string, environment?: HookTree | "all") {
  const selected =
    environment && environment !== "all" && !("script" in environment) ? environment : undefined;
  const interruptedBins = new Set<string>();
  const pending = [dir];
  while (pending.length > 0) {
    const file = pending.pop()!;
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if ((selected || environment === "all") && stat?.isSymbolicLink()) {
      const interrupted = interruptedBins.has(dirname(file));
      if (
        protectedVenvLink(dir, file, interrupted) ||
        protectedNodeBinLink(dir, file, interrupted ? selected?.name : undefined)
      ) {
        continue;
      }
    }
    if (!stat || !cacheEntryAllowed(file, stat, "execute")) {
      return false;
    }
    if (stat.isDirectory()) {
      for (const name of readdirSync(file)) {
        const child = join(file, name);
        if (
          file === dir &&
          environment &&
          environment !== "all" &&
          environmentPrefixes.some((prefix) => isHookEnvironment(name, prefix))
        ) {
          const entry = lstatSync(child);
          if (!cacheEntryAllowed(child, entry, "execute")) {
            return false;
          }
          if (!entry.isDirectory() && (selected?.local || name === selected?.name)) {
            return false;
          }
          if (entry.isDirectory() && isInactiveHookSibling(dir, name, environment)) {
            if (selected?.local || completedHook(child, dir, "execute", environment.dependencies)) {
              continue;
            }
            if (
              selected &&
              isHookEnvironment(name, selected.prefix) &&
              !hasHookInstallation(child)
            ) {
              interruptedBins.add(join(child, process.platform === "win32" ? "Scripts" : "bin"));
            }
          }
        }
        pending.push(child);
      }
    } else if (!stat.isFile()) {
      return false;
    }
  }
  return true;
}

function hookGit(checkout: string, args: string[]) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (gitRepositoryLocalVariables.has(key.toUpperCase())) {
      delete env[key];
    }
  }
  const trust = ["-c", `safe.directory=${checkout.split(sep).join("/")}`];
  return spawnSync("git", [...trust, "-C", checkout, ...args], {
    encoding: "utf8",
    env: { ...env, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" },
  });
}

export function pinnedActionlintBuild(version: string, revision: string, checkout?: string) {
  const parsed = /^v\d+\.\d+\.\d+-(?:\d+\.)?\d{14}-([a-f0-9]{12})(\+dirty)?$/u.exec(version);
  if (parsed?.[1] !== revision.slice(0, 12)) {
    return false;
  }
  if (!parsed[2]) {
    return true;
  }
  if (checkout === undefined) {
    return false;
  }
  const trackedStatus = hookGit(checkout, [
    "status",
    "--porcelain=v2",
    "--branch",
    "--no-ahead-behind",
    "--untracked-files=no",
  ]);
  if (trackedStatus.status !== 0) {
    return false;
  }
  const entries = trackedStatus.stdout.trimEnd().split(/\r?\n/u);
  return (
    entries.includes(`# branch.oid ${revision}`) && entries.every((line) => line.startsWith("# "))
  );
}

export type HookCache = {
  repo: string;
  revision: string;
  tool: "actionlint" | "zizmor";
  languageVersion?: string;
  dependencies?: readonly string[];
  args?: readonly string[];
  home?: string;
};

type HookSelection = {
  hookPath: string;
  command?: string;
  env?: NodeJS.ProcessEnv;
  runPinnedZizmor?: (lint: (command: string) => void) => boolean;
};
type CheckHook = (file: string, verifiedCheckout?: string) => boolean | "denied";

export function runCachedHook(
  selection: HookSelection | undefined,
  lint: (command: string, env?: NodeJS.ProcessEnv) => void,
) {
  if (selection?.runPinnedZizmor?.(lint)) {
    return true;
  }
  if (!selection?.command) {
    return false;
  }
  lint(selection.command, selection.env && { ...process.env, ...selection.env });
  return true;
}

function privateZizmorFromPinnedBytes(file: string) {
  const platform = zizmorWheel();
  if (!platform) {
    return undefined;
  }
  const bytes = readFileSync(file);
  return sha256(bytes) === wheels[platform].binary ? privateZizmor(file, bytes) : undefined;
}

function privateZizmor(file: string, bytes: Buffer) {
  return (lint: (command: string) => void) => {
    const toolCache = () => ownCacheDirectory(workflowToolCache());
    for (const parent of [tmpdir, toolCache]) {
      let stage: string | undefined;
      try {
        const command = tryToolInstall(() => {
          stage = toolStage(parent(), "zizmor");
          if (!stage || !cachePathAllowed(stage, stage)) {
            return undefined;
          }
          const target = join(stage, basename(file));
          writeFileSync(target, bytes, { flag: "wx", mode: 0o700 });
          if (!cachePathAllowed(target, stage)) {
            return undefined;
          }
          accessSync(target, constants.X_OK);
          if (!matchesVersion(target, `zizmor ${ZIZMOR_VERSION}`)) {
            return undefined;
          }
          return target;
        });
        if (command) {
          lint(command);
          return true;
        }
      } finally {
        if (stage) {
          rmSync(stage, { recursive: true, force: true });
        }
      }
    }
    return false;
  };
}

type GoHook = Pick<HookCache, "repo" | "revision" | "dependencies" | "args">;

function protectedGoDirectory(dir: string) {
  let parent = nearestCacheParent(dir);
  if (process.platform !== "win32" && lstatSync(parent).isSymbolicLink()) {
    const folder = dirname(parent);
    if (!cachePathAllowed(folder, folder)) {
      return false;
    }
    const target = readlinkSync(parent);
    parent = nearestCacheParent(isAbsolute(target) ? target : folder + sep + target);
  }
  return lstatSync(parent).isDirectory() && cachePathAllowed(parent, parent);
}

function sameHookDirectory(saved: unknown, dir: string) {
  if (saved === dir) {
    return true;
  }
  if (typeof saved !== "string" || !isAbsolute(saved)) {
    return false;
  }
  const home = dirname(dirname(saved));
  return (
    saved === join(home, "hooks", basename(dir)) &&
    protectedGoDirectory(home) &&
    realpathSync.native(home) === dirname(dirname(dir))
  );
}

export function windowsGoCommandSuffixes(pathExt?: string) {
  const suffixes = new Set(["", ".exe"]);
  for (const ext of (pathExt || ".com;.exe;.bat;.cmd").toLowerCase().split(";")) {
    if (/[\\/:]/u.test(ext)) {
      return undefined;
    }
    if (ext) {
      suffixes.add(ext.startsWith(".") ? ext : "." + ext);
    }
  }
  return suffixes;
}

function protectedGoCommands(dir: string, { args = [] }: GoHook) {
  if (dir.includes(delimiter)) {
    return false;
  }
  const suffixes =
    process.platform === "win32" ? windowsGoCommandSuffixes(process.env.PATHEXT) : [""];
  if (!suffixes) {
    return false;
  }
  const names = new Set(["actionlint", "shellcheck", "pyflakes"]);
  for (const [i, arg] of args.entries()) {
    const flag = /^--?(?:shellcheck|pyflakes)(?:=([\s\S]*))?$/u.exec(arg);
    if (!flag) {
      continue;
    }
    const helper = flag[1] ?? args[i + 1];
    if (!helper) {
      continue;
    }
    if (!/^[\w.+-]+$/u.test(helper)) {
      return (
        !lstatSync(dir, { throwIfNoEntry: false }) ||
        readdirSync(dir).every((name) => protectedCacheEntry(join(dir, name)))
      );
    }
    names.add(helper);
  }
  for (const ext of suffixes) {
    for (const name of names) {
      if (!protectedCacheEntry(join(dir, name + ext))) {
        return false;
      }
    }
  }
  return true;
}

const goInstallDetails = z.object({
  language_version: z
    .string()
    .refine(
      (version) =>
        /^\d/u.test(version) && version.trimEnd() === version && validSemver(version) !== null,
    ),
  extra: z.record(z.string(), z.string()),
});

function goHookState(dir: string, hook: GoHook) {
  const file = join(dir, ".prek-hook.json");
  const marker = lstatSync(file, { throwIfNoEntry: false });
  if (!marker) {
    return "cold";
  }
  if (!marker.isFile() || !cacheEntryAllowed(file, marker, "execute")) {
    return "unsafe";
  }
  try {
    const info: {
      schema_version?: unknown;
      language?: unknown;
      repo?: { url?: unknown; rev?: unknown };
      dependencies?: unknown;
      env_path?: unknown;
      toolchain?: unknown;
    } | null = JSON.parse(readFileSync(file, "utf8"));
    if (
      info?.schema_version !== 1 ||
      info.language !== "golang" ||
      info.repo?.url !== hook.repo ||
      info.repo.rev !== hook.revision ||
      JSON.stringify(info.dependencies) !== JSON.stringify(hook.dependencies ?? [])
    ) {
      return "cold";
    }
    if (typeof info.toolchain !== "string") {
      return "unsafe";
    }
    const toolchain =
      process.platform === "win32"
        ? info.toolchain
        : info.toolchain.replaceAll(/\/(?:\.?\/)+/g, "/");
    const trusted =
      sameHookDirectory(info.env_path, dir) &&
      isAbsolute(toolchain) &&
      resolve(toolchain) === toolchain &&
      protectedGoDirectory(dirname(toolchain)) &&
      protectedGoCommands(dirname(toolchain), hook);
    if (!trusted) {
      return "unsafe";
    }
    if (!goInstallDetails.safeParse(info).success) {
      return "cold";
    }
    const scanner = join(
      dir,
      "bin",
      process.platform === "win32" ? "actionlint.exe" : "actionlint",
    );
    if (!lstatSync(scanner, { throwIfNoEntry: false })?.isFile()) {
      return "cold";
    }
    accessSync(scanner, constants.X_OK);
    return "ready";
  } catch (error) {
    return error instanceof SyntaxError ? "cold" : "unsafe";
  }
}

function protectedCacheEntry(file: string) {
  const entry = lstatSync(file, { throwIfNoEntry: false });
  return !entry || cacheEntryAllowed(file, entry, "execute");
}

function nearestCacheParent(dir: string) {
  let parent = dir;
  while (!lstatSync(parent, { throwIfNoEntry: false }) && dirname(parent) !== parent) {
    parent = dirname(parent);
  }
  return parent;
}

function hasPrekCheckout(home: string, hook: GoHook) {
  const repos = join(home, "repos");
  if (!lstatSync(repos, { throwIfNoEntry: false })?.isDirectory()) {
    return false;
  }
  return readdirSync(repos, { withFileTypes: true }).some((entry) => {
    if (!entry.isDirectory()) {
      return false;
    }
    const dir = join(repos, entry.name);
    const marker = join(dir, ".prek-repo.json");
    if (!lstatSync(marker, { throwIfNoEntry: false })?.isFile()) {
      return false;
    }
    try {
      const source: { repo?: unknown; rev?: unknown } | null = JSON.parse(
        readFileSync(marker, "utf8"),
      );
      return (
        source?.repo === hook.repo &&
        source.rev === hook.revision &&
        lstatSync(join(dir, ".pre-commit-hooks.yaml"), { throwIfNoEntry: false })?.isFile() === true
      );
    } catch (error) {
      if (error instanceof SyntaxError) {
        return false;
      }
      throw error;
    }
  });
}

function protectedPrekHome(dir: string, hook: GoHook, cachedOnly: boolean) {
  if (cachedOnly && !existsSync(join(dir, "hooks"))) {
    return undefined;
  }
  const parent = nearestCacheParent(dir);
  if (parent !== dir) {
    if (!cacheParentsAllowed(join(realpathSync.native(parent), basename(dir)))) {
      return undefined;
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const home = realpathSync.native(dir);
  const stat = lstatSync(home);
  if (
    !stat.isDirectory() ||
    (process.getuid && stat.uid !== process.getuid()) ||
    !cachePathAllowed(home, home)
  ) {
    return undefined;
  }
  const stateFiles = new Set(["prek.log", "config-tracking.json", ".lock", ".write.lock"]);
  for (const entry of readdirSync(home, { withFileTypes: true })) {
    const file = join(home, entry.name);
    if (!protectedCacheEntry(file)) {
      return undefined;
    }
    if (stateFiles.has(entry.name)) {
      if (!entry.isFile()) {
        return undefined;
      }
      accessSync(file, constants.W_OK);
    }
  }
  for (const tree of [join(home, "repos"), join(home, "tools", "go"), join(home, "cache", "go")]) {
    if (lstatSync(tree, { throwIfNoEntry: false }) && !protectedCacheTree(tree)) {
      return undefined;
    }
  }
  const hooks = join(home, "hooks");
  let ready = false;
  if (existsSync(hooks)) {
    for (const entry of readdirSync(hooks, { withFileTypes: true })) {
      const child = join(hooks, entry.name);
      if (!protectedCacheEntry(child)) {
        return undefined;
      }
      if (!entry.isDirectory()) {
        continue;
      }
      const bin = join(child, "bin");
      if (!protectedCacheEntry(bin) || !protectedGoCommands(bin, hook)) {
        return undefined;
      }
      const state = goHookState(child, hook);
      if (state === "unsafe") {
        return undefined;
      }
      ready ||= state === "ready";
    }
  }
  const warm = ready && hasPrekCheckout(home, hook);
  if (cachedOnly && !warm) {
    return undefined;
  }
  accessSync(home, constants.W_OK);
  return { home, warm };
}

const hookConfigFile = ".pre-commit-config.yaml";

function hookConfigDirectory(home: string, bytes: Buffer) {
  return join(home, "openclaw-" + createHash("sha256").update(bytes).digest("base64url"));
}

function writeHookConfig(home: string, bytes: Buffer, mode: "cached" | "temporary" = "cached") {
  const dir = mode === "temporary" ? home : hookConfigDirectory(home, bytes);
  const name = hookConfigFile;
  const file = join(dir, name);
  const directory = lstatSync(dir, { throwIfNoEntry: false });
  if (mode === "temporary") {
    writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
  } else if (
    !directory ||
    (directory.isDirectory() &&
      cachePathAllowed(dir, home) &&
      !lstatSync(file, { throwIfNoEntry: false }))
  ) {
    const stage = mkdtempSync(join(directory ? dir : home, "openclaw-"));
    const staged = join(stage, name);
    try {
      writeFileSync(staged, bytes, { mode: 0o600, flag: "wx" });
      if (directory) {
        linkSync(staged, file);
      } else {
        renameSync(stage, dir);
      }
    } catch (error) {
      if (!lstatSync(file, { throwIfNoEntry: false })) {
        if (
          types.isNativeError(error) &&
          "code" in error &&
          (error.code === "ENOTSUP" ||
            error.code === "EOPNOTSUPP" ||
            error.code === "ENOSYS" ||
            error.code === "EMLINK")
        ) {
          throw new CacheUnavailableError("Cannot atomically publish the hook config");
        }
        throw error;
      }
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }
  if (
    cachePathAllowed(file, home) &&
    lstatSync(file).isFile() &&
    readFileSync(file).equals(bytes)
  ) {
    return file;
  }
  return undefined;
}

function userHome() {
  try {
    return homedir();
  } catch (error) {
    if (types.isNativeError(error) && "code" in error && error.code === "ERR_SYSTEM_ERROR") {
      return undefined;
    }
    throw error;
  }
}

export function sameWindowsVolume(left: string, right: string) {
  const root = (path: string) => win32.parse(win32.resolve(path)).root.toLowerCase();
  return root(left) === root(right);
}

export function windowsPreCommitConfigFits(checkout: string, file: string) {
  const cwd = win32.resolve(checkout);
  const prefixLength = cwd.length + Number(!cwd.endsWith("\\"));
  return sameWindowsVolume(cwd, file) && prefixLength + win32.relative(cwd, file).length < 260;
}

function onCheckoutDrive(path: string) {
  return process.platform !== "win32" || sameWindowsVolume(process.cwd(), path);
}

type HookSettings = {
  language: string;
  requirement: "checkout" | "script" | "environment";
  entry?: string;
  languageVersion?: unknown;
  dependencies?: readonly string[];
};

export type ConfiguredHook = Pick<HookCache, "tool" | "repo" | "revision" | "args"> & {
  settings: HookSettings | ((manifest: string) => HookSettings | undefined);
};

type PreCommitPlan = {
  hooks: readonly ConfiguredHook[];
  defaultPython: () => string | undefined;
  check?: CheckHook;
  completedOnly?: boolean;
};

function privateHookHome() {
  return ownCacheDirectory(join(cacheHome(), "openclaw", "hooks"));
}

export function cachedPreCommitHome(contents: string, plan: PreCommitPlan) {
  const external = configuredPreCommitHome(plan);
  if (external) {
    return { home: external, root: external };
  }
  if (plan.completedOnly && !existsSync(join(cacheHome(), "openclaw", "hooks"))) {
    return undefined;
  }
  const root = tryToolInstall(privateHookHome);
  if (!root) {
    return undefined;
  }
  const dir = hookConfigDirectory(root, Buffer.from(contents));
  if (!existsSync(join(dir, "db.db")) || !cachePathAllowed(dir, root)) {
    return undefined;
  }
  const home = configuredPreCommitHome(plan, dir);
  return home ? { home, root } : undefined;
}

export function withConfiguredHook<T>(
  contents: string,
  preCommit: PreCommitPlan | undefined,
  run: (location: { home: string; file: string }) => T,
  warmed = preCommit && cachedPreCommitHome(contents, preCommit),
) {
  const bytes = Buffer.from(contents);
  const usableConfig = (file: string) =>
    preCommit && process.platform === "win32"
      ? windowsPreCommitConfigFits(process.cwd(), file)
      : onCheckoutDrive(file);
  const file = tryToolInstall(() => {
    const root = warmed && onCheckoutDrive(warmed.root) ? warmed.root : privateHookHome();
    return writeHookConfig(root, bytes);
  });
  if (file !== undefined) {
    let home = warmed?.home ?? (file ? ownCacheDirectory(dirname(file)) : undefined);
    if (!warmed && preCommit && home && lstatSync(join(home, "db.db"), { throwIfNoEntry: false })) {
      home = configuredPreCommitHome(preCommit, home, "allow-install");
    }
    if (home && file && usableConfig(file)) {
      return run({ home, file });
    }
    const parents = process.platform === "win32" ? [tmpdir(), process.cwd()] : [tmpdir()];
    for (const parent of parents) {
      const stage = onCheckoutDrive(parent) && tryToolInstall(() => toolStage(parent, "prek"));
      if (!stage) {
        continue;
      }
      try {
        const copy =
          onCheckoutDrive(stage) &&
          cachePathAllowed(stage, stage) &&
          tryToolInstall(() => writeHookConfig(stage, bytes, "temporary"));
        if (copy && usableConfig(copy)) {
          return run({ home: home ?? stage, file: copy });
        }
      } finally {
        rmSync(stage, { recursive: true, force: true });
      }
    }
  }
  throw new Error("Cannot stage the configured workflow hook in a private directory.");
}

function* prekHomes(searchWarm: boolean) {
  const configured = process.env.PREK_HOME;
  if (configured) {
    if (/^~(?:[\\/]|$)/u.test(configured)) {
      const home = userHome();
      if (home) {
        yield home + configured.slice(1);
      }
    } else {
      yield configured;
    }
  }
  if (!configured || searchWarm) {
    const cache =
      process.platform === "win32"
        ? process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local")
        : cacheHome();
    yield cache + sep + "prek";
  }
  yield resolve(workflowToolCache(), "prek");
  const home = process.env.XDG_CACHE_HOME && userHome();
  if (home) {
    yield join(home, ".cache", "openclaw", "check-workflows", "prek");
  }
}

function selectPrekConfig(
  contents: string,
  hook: GoHook,
  rejected: ReadonlySet<string> | undefined,
  accept?: (config: PrekConfig) => boolean,
) {
  const bytes = Buffer.from(contents);
  let verificationFailed = false;
  let warmHome: string | undefined;
  for (const dir of new Set(prekHomes(Boolean(accept)))) {
    const store = tryToolInstall(() => protectedPrekHome(dir, hook, Boolean(accept && !warmHome)));
    if (!store) {
      verificationFailed ||= store === undefined;
      continue;
    }
    if (rejected?.has(store.home)) {
      continue;
    }
    let file = tryToolInstall(() => writeHookConfig(store.home, bytes));
    if (store.warm && !warmHome && file === null) {
      warmHome = store.home;
      file = tryToolInstall(() => writeHookConfig(privateHookHome(), bytes));
    }
    if (file) {
      const config = { home: warmHome ?? store.home, file };
      if (!accept || accept(config)) {
        return config;
      }
      warmHome = undefined;
    }
    verificationFailed ||= file === undefined;
  }
  return verificationFailed ? undefined : null;
}

export function cachedPrekConfig(
  contents: string,
  hook: GoHook,
  env: NodeJS.ProcessEnv,
  rejected: Set<string>,
  local?: ReturnType<typeof installedPrek>,
) {
  return selectPrekConfig(contents, hook, rejected, (config) => {
    const result = probeCachedPrek(env, config, process.platform, local);
    if (result === "rejected") {
      rejected.add(config.home);
    }
    return result === "ready";
  });
}

/** Keep the normalized hook config registered so prek GC preserves its offline environment. */
export function preparePrekConfig(contents: string, hook: GoHook, rejected?: ReadonlySet<string>) {
  const config = selectPrekConfig(contents, hook, rejected);
  if (config !== undefined) {
    return config;
  }
  throw new Error(
    "Cannot prepare the pinned Go hook. Set PREK_HOME to a private writable directory.",
  );
}

function unreadableCacheEntry(error: unknown) {
  return (
    types.isNativeError(error) &&
    "code" in error &&
    (error.code === "EACCES" || error.code === "EPERM" || error.code === "ENOTDIR")
  );
}

function withHookIndex<T>(
  hook: HookCache,
  mode: CacheUse,
  read: (db: DatabaseSync, root: string) => T,
): T | undefined {
  const home = hook.home ?? (process.env.PRE_COMMIT_HOME || join(cacheHome(), "pre-commit"));
  try {
    const root = realpathSync(home);
    const index = join(root, "db.db");
    if (!cachePathAllowed(index, root, mode) || !lstatSync(index).isFile()) {
      return undefined;
    }
    const db = new DatabaseSync(index, {
      readOnly: true,
      timeout: installProbeTimeoutMs(process.env, 250),
    });
    try {
      return read(db, root);
    } finally {
      db.close();
    }
  } catch (error) {
    if (types.isNativeError(error)) {
      if ("code" in error && error.code === "ENOENT") {
        return undefined;
      }
      if (
        "errcode" in error ||
        unreadableCacheEntry(error) ||
        ("code" in error && error.code === "EROFS")
      ) {
        console.warn(`[check-workflows] Ignoring unreadable pre-commit cache for ${hook.tool}.`);
        return undefined;
      }
    }
    throw error;
  }
}

function completedHook(
  dir: string,
  root: string,
  mode: CacheUse,
  dependencies: readonly string[] = [],
) {
  const current = join(dir, ".install_state_v2");
  if (
    !dependencies.length &&
    cachePathAllowed(current, root, mode) &&
    lstatSync(current).isFile()
  ) {
    return true;
  }
  const state = join(dir, ".install_state_v1");
  if (!cachePathAllowed(state, root, mode) || !lstatSync(state).isFile()) {
    return false;
  }
  try {
    return (
      JSON.stringify(JSON.parse(readFileSync(state, "utf8"))) ===
      JSON.stringify({ additional_dependencies: dependencies })
    );
  } catch (error) {
    if (error instanceof SyntaxError) {
      return false;
    }
    throw error;
  }
}

function environmentNames(checkout: string, selection: ReturnType<typeof hookEnvironment> | "all") {
  return readdirSync(checkout, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        (selection === "all" ||
          (selection.name
            ? entry.name === selection.name
            : isHookEnvironment(entry.name, selection.prefix))),
    )
    .map((entry) => entry.name);
}

function hookEnvironments(checkout: string, hook: HookCache) {
  const selection = hookEnvironment(hook);
  const entries = environmentNames(checkout, selection);
  if (selection.name) {
    return entries;
  }
  const releasedRunner = hook.tool === "actionlint" ? "system" : "python3.14";
  const preferred = selection.prefix + releasedRunner;
  return entries.toSorted(
    (a, b) =>
      Number(b === preferred) - Number(a === preferred) ||
      b.localeCompare(a, "en", { numeric: true }),
  );
}

function cachedEnvironment(bin: string, hook: HookCache) {
  const env: NodeJS.ProcessEnv = {};
  const key = process.platform === "win32" ? resolvePathEnvKey(process.env) : "PATH";
  const dir = dirname(bin);
  const paths = [bin];
  if (hook.tool === "actionlint") {
    if (basename(dir) !== "golangenv-system") {
      env.GOROOT = join(dir, ".go");
      env.GOTOOLCHAIN = "local";
      paths.push(join(env.GOROOT, "bin"));
    }
    if (paths.some((path) => !protectedGoDirectory(path) || !protectedGoCommands(path, hook))) {
      return undefined;
    }
  } else {
    if (bin.includes(delimiter)) {
      return undefined;
    }
    env.PIP_DISABLE_PIP_VERSION_CHECK = "1";
    env.PYTHONHOME = undefined;
    env.VIRTUAL_ENV = dir;
  }
  if (process.env[key]) {
    paths.push(process.env[key]);
  }
  env[key] = paths.join(delimiter);
  return env;
}

export function resolveCachedHook(hook: HookCache, usable?: CheckHook) {
  const mode = hook.tool === "zizmor" && !hook.dependencies?.length ? "pinned-input" : "execute";
  return withHookIndex(hook, mode, (db, root) => {
    const row = hookCheckout(db, root, hook, mode);
    return row && row !== "uncloned" ? readCachedHook(row, root, hook, mode, usable) : undefined;
  });
}

function matchesHookRevision(checkout: string, revision: string) {
  const commit = (ref: string) => {
    const result = hookGit(checkout, ["rev-parse", "--verify", ref + "^{commit}"]);
    return result.status === 0 ? result.stdout.trim() : undefined;
  };
  const head = commit("HEAD");
  if (!head) {
    return false;
  }
  if (head === revision) {
    return true;
  }
  if (
    revision.length < head.length &&
    /^[a-f0-9]{4,}$/iu.test(revision) &&
    head.startsWith(revision.toLowerCase())
  ) {
    const matches = hookGit(checkout, ["rev-parse", "--disambiguate=" + revision]);
    if (matches.status === 0 && matches.stdout.trim() === head && commit(revision) === head) {
      return true;
    }
  }
  const tag = revision.replace(/^refs\/tags\//u, "");
  const ref = "refs/tags/" + tag;
  if (
    (revision.length === head.length && /^[a-f0-9]+$/u.test(revision)) ||
    hookGit(checkout, ["check-ref-format", ref]).status !== 0
  ) {
    return false;
  }
  const local = commit(ref);
  if (local) {
    return local === head;
  }
  const fetched = join(checkout, ".git", "FETCH_HEAD");
  if (!lstatSync(fetched, { throwIfNoEntry: false })?.isFile()) {
    return false;
  }
  const [object, flag, description] = readFileSync(fetched, "utf8").split("\n", 1)[0]!.split("\t");
  return (
    flag === "" &&
    description?.startsWith("tag '" + tag + "' of ") === true &&
    object !== undefined &&
    object.length === head.length &&
    /^[a-f0-9]+$/u.test(object) &&
    commit(object) === head
  );
}

function indexedDirectory(
  db: DatabaseSync,
  root: string,
  repoKey: string,
  revision: string,
  mode: CacheUse,
) {
  const row = db
    .prepare("SELECT path FROM repos WHERE repo = ? AND ref = ?")
    .get(repoKey, revision);
  if (!row) {
    return "uncloned" as const;
  }
  if (typeof row.path !== "string") {
    return undefined;
  }
  const checkout = realpathSync(row.path);
  if (dirname(checkout) !== root || !cachePathAllowed(checkout, root, mode)) {
    return undefined;
  }
  return { checkout, recordedPath: row.path, trusted: false };
}

function indexedCheckout(
  db: DatabaseSync,
  root: string,
  repoKey: string,
  revision: string,
  mode: CacheUse,
) {
  const entry = indexedDirectory(db, root, repoKey, revision, mode);
  if (!entry || entry === "uncloned") {
    return entry;
  }
  const { checkout } = entry;
  const trusted =
    cachePathAllowed(join(root, "db.db"), root) &&
    cachePathAllowed(checkout, root) &&
    protectedGitMetadata(checkout);
  if (trusted) {
    if (!matchesHookRevision(checkout, revision)) {
      return undefined;
    }
  } else {
    const head = join(checkout, ".git", "HEAD");
    if (
      mode !== "pinned-input" ||
      !cachePathAllowed(head, root, mode) ||
      !lstatSync(head).isFile() ||
      readFileSync(head, "utf8").trim() !== revision
    ) {
      return undefined;
    }
  }
  return { ...entry, trusted };
}

function hasHookInstallation(dir: string) {
  return [".install_state_v1", ".install_state_v2"].some((marker) =>
    lstatSync(join(dir, marker), { throwIfNoEntry: false }),
  );
}

function configuredPreCommitHome(
  { hooks, defaultPython, check, completedOnly }: PreCommitPlan,
  home?: string,
  mode: "cached" | "allow-install" = "cached",
) {
  const first = hooks[0];
  if (!first) {
    return undefined;
  }
  return withHookIndex({ ...first, home }, "execute", (db, root) => {
    const bases = new Map<string, NonNullable<ReturnType<typeof indexedCheckout>>>();
    const checkedTrees = new Set<string>();
    const defaults = new Map<string, string | undefined>();
    for (const request of hooks) {
      const key = JSON.stringify([request.repo, request.revision]);
      const local = request.repo === "local";
      let base = local ? ("uncloned" as const) : bases.get(key);
      if (!base) {
        base = indexedCheckout(db, root, request.repo, request.revision, "execute");
        if (!base || (mode === "cached" && base === "uncloned")) {
          return undefined;
        }
        if (base !== "uncloned") {
          const manifest = join(base.checkout, ".pre-commit-hooks.yaml");
          if (
            base.recordedPath !== base.checkout ||
            !cachePathAllowed(manifest, root) ||
            !lstatSync(manifest).isFile()
          ) {
            return undefined;
          }
        }
        bases.set(key, base);
      }
      const { settings } = request;
      const inherited = typeof settings === "function";
      const effective = !inherited
        ? settings
        : base === "uncloned"
          ? undefined
          : settings(readFileSync(join(base.checkout, ".pre-commit-hooks.yaml"), "utf8"));
      if (!effective) {
        return undefined;
      }
      const { language, requirement, dependencies } = effective;
      const configured = effective.languageVersion;
      if (configured !== undefined && typeof configured !== "string") {
        return undefined;
      }
      let version = configured;
      if (requirement === "environment" && (!version || version === "default")) {
        if (!defaults.has(language)) {
          defaults.set(language, defaultHookVersion(language, defaultPython));
        }
        version = defaults.get(language);
      }
      const hook: HookCache = { ...request, dependencies, languageVersion: version };
      const row =
        local || hook.dependencies?.length ? hookCheckout(db, root, hook, "execute") : base;
      if (!row || ((completedOnly || (!local && mode === "cached")) && row === "uncloned")) {
        return undefined;
      }
      if (row === "uncloned") {
        if (local) {
          accessSync(root, constants.W_OK);
        }
        continue;
      }
      if (row.recordedPath !== row.checkout) {
        return undefined;
      }
      if (requirement === "checkout") {
        continue;
      }
      const prefix = preCommitEnvironmentPrefixes.get(language);
      const environment =
        requirement === "script"
          ? repositoryScript(row.checkout, effective)
          : prefix
            ? hookEnvironment(hook, prefix)
            : "all";
      const tree = JSON.stringify([row.checkout, environment]);
      if (!checkedTrees.has(tree)) {
        if (!protectedCacheTree(row.checkout, environment)) {
          return undefined;
        }
        checkedTrees.add(tree);
      }
      if (!environment || (environment !== "all" && "script" in environment)) {
        continue;
      }
      let installed = false;
      for (const name of environmentNames(row.checkout, environment)) {
        const dir = join(row.checkout, name);
        if (!hasHookInstallation(dir)) {
          continue;
        }
        const ready =
          local || inherited
            ? completedHook(dir, root, "execute", dependencies)
            : readCachedHook(row, root, hook, "execute", check ?? (() => true), [name])?.command;
        if (!ready) {
          return undefined;
        }
        installed = true;
      }
      if (!installed && completedOnly) {
        return undefined;
      }
      if (!installed && mode === "cached") {
        accessSync(row.checkout, constants.W_OK);
      }
    }
    return root;
  });
}

function hookCheckout(db: DatabaseSync, root: string, hook: HookCache, mode: CacheUse) {
  const { repo, revision, dependencies } = hook;
  const repoKey = dependencies?.length ? repo + ":" + dependencies.join(",") : repo;
  const lookup = repo === "local" ? indexedDirectory : indexedCheckout;
  return lookup(db, root, repoKey, revision, mode);
}

function readCachedHook(
  row: { checkout: string; trusted: boolean },
  root: string,
  hook: HookCache,
  mode: CacheUse,
  usable?: CheckHook,
  names = hookEnvironments(row.checkout, hook),
): HookSelection | undefined {
  const { tool, dependencies } = hook;
  const { checkout, trusted } = row;
  const bin = process.platform === "win32" && tool === "zizmor" ? "Scripts" : "bin";
  let hookPath: string | undefined;
  let runPinnedZizmor: HookSelection["runPinnedZizmor"];
  for (const name of names) {
    const dir = join(checkout, name);
    const exe = join(dir, bin, process.platform === "win32" ? tool + ".exe" : tool);
    try {
      if (
        !completedHook(dir, root, mode, dependencies) ||
        !cachePathAllowed(exe, root, mode) ||
        !lstatSync(exe).isFile()
      ) {
        continue;
      }
      hookPath ??= exe;
      if (!usable) {
        return { hookPath };
      }
      if (
        trusted &&
        cachePathAllowed(exe, root) &&
        completedHook(dir, root, "execute", dependencies)
      ) {
        const env = cachedEnvironment(dirname(exe), hook);
        const result = env && usable(exe, checkout);
        if (result === true) {
          return { command: exe, hookPath, runPinnedZizmor, env };
        }
        if (result !== "denied") {
          continue;
        }
      }
      if (mode === "pinned-input") {
        runPinnedZizmor ??= privateZizmorFromPinnedBytes(exe);
      }
    } catch (error) {
      if (!unreadableCacheEntry(error)) {
        throw error;
      }
    }
  }
  return hookPath ? { hookPath, runPinnedZizmor } : undefined;
}

export async function stageZizmor(platform: WheelPlatform, downloadTimeoutMs: () => number) {
  const filename = `zizmor-${ZIZMOR_VERSION}-py3-none-${platform}.whl`;
  const cache = workflowToolCache();
  const name = platform.startsWith("win") ? "zizmor.exe" : "zizmor";
  const exe = join(cache, ZIZMOR_VERSION, platform, name);
  const digests = wheels[platform];
  if (existsSync(exe)) {
    const installed = join(realpathSync(dirname(exe)), name);
    const root = realpathSync(cacheHome());
    const bytes =
      cachePathAllowed(installed, root, "pinned-input") && lstatSync(installed).isFile()
        ? readFileSync(installed)
        : undefined;
    if (!bytes || sha256(bytes) !== digests.binary) {
      throw new Error(`SHA-256 or ownership mismatch for ${name}`);
    }
    return cachePathAllowed(installed, root)
      ? executableZizmor(installed, bytes)
      : privateZizmor(installed, bytes);
  }
  const cached = join(cache, filename);
  const cachedWheel = existsSync(cached);
  let bytes: Buffer;
  if (cachedWheel) {
    bytes = readFileSync(cached);
  } else {
    const url = `https://files.pythonhosted.org/packages/py3/z/zizmor/${filename}`;
    const timeoutMs = downloadTimeoutMs();
    const { EnvHttpProxyAgent, fetch } = await import("undici");
    const signal = AbortSignal.timeout(timeoutMs);
    const dispatcher = new EnvHttpProxyAgent({
      connectTimeout: timeoutMs,
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
    });
    let payload: ArrayBuffer;
    try {
      const response = await fetch(url, { dispatcher, signal });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Could not download ${filename}: HTTP ${response.status}`);
      }
      payload = await response.arrayBuffer();
    } catch (downloadError) {
      return { downloadError };
    } finally {
      await dispatcher.destroy();
    }
    bytes = Buffer.from(payload);
  }
  if (sha256(bytes) !== digests.wheel) {
    throw new Error(`SHA-256 mismatch for ${filename}`);
  }
  const { default: JSZip } = await import("jszip");
  const archive = await JSZip.loadAsync(bytes);
  const entry = archive.file(`zizmor-${ZIZMOR_VERSION}.data/scripts/${name}`);
  if (!entry) {
    throw new Error(`Missing native executable in ${filename}`);
  }
  return installZizmorBinary(exe, await entry.async("nodebuffer"), digests.binary);
}
