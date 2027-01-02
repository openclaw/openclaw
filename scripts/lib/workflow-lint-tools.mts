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
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep, win32 } from "node:path";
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

export function matchesCachedZizmor(platform: WheelPlatform, digest: string) {
  return (
    digest === wheels[platform].binary ||
    // Pre-commit's Python and Node can run under different architectures on the same Mac.
    // Only cached candidates may cross architectures. Both execution paths still probe --version.
    (platform === "macosx_11_0_arm64" && digest === wheels.macosx_10_12_x86_64.binary) ||
    (platform === "macosx_10_12_x86_64" && digest === wheels.macosx_11_0_arm64.binary) ||
    (platform === "win_amd64" && digest === wheels.win32.binary)
  );
}

export function probeCachedZizmor(file: string) {
  const platform = zizmorWheel();
  if (platform && !matchesCachedZizmor(platform, sha256(readFileSync(file)))) {
    return false;
  }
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
      name === "PREK_BINARY" ||
      name === "PREK_SKIP" ||
      (kind === "stock" && (name === "SKIP" || name === "PREK_HOME"))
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

export function withPrivateHookUmask<T>(platform: NodeJS.Platform, run: () => T): T {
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
  return withPrivateHookUmask(platform, () =>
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
    const result = probeVersion(file, `zizmor ${ZIZMOR_VERSION}`);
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

const pythonLauncher = /^(?:python|pypy)(?:\d+(?:\.\d+)?)?t?$/u;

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

function protectedVenvLink(checkout: string, file: string) {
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

function protectedCacheTree(dir: string, allowVenv = false) {
  const pending = [dir];
  while (pending.length) {
    const file = pending.pop()!;
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (allowVenv && stat?.isSymbolicLink() && protectedVenvLink(dir, file)) {
      continue;
    }
    if (!stat || !cacheEntryAllowed(file, stat, "execute")) {
      return false;
    }
    if (stat.isDirectory()) {
      for (const name of readdirSync(file)) {
        pending.push(join(file, name));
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
  const digest = sha256(bytes);
  return matchesCachedZizmor(platform, digest)
    ? { native: digest === wheels[platform].binary, run: privateZizmor(file, bytes) }
    : undefined;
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

type GoHook = Pick<HookCache, "repo" | "revision">;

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

function protectedGoCommands(dir: string) {
  if (dir.includes(delimiter)) {
    return false;
  }
  const suffixes =
    process.platform === "win32" ? windowsGoCommandSuffixes(process.env.PATHEXT) : [""];
  if (!suffixes) {
    return false;
  }
  const names = ["actionlint", "shellcheck", "pyflakes"];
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
      !Array.isArray(info.dependencies) ||
      info.dependencies.length > 0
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
      protectedGoCommands(dirname(toolchain));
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
      if (!protectedCacheEntry(bin) || !protectedGoCommands(bin)) {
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

type PreCommitPlan = {
  hook: HookCache;
  check: CheckHook;
};

function privateHookHome() {
  return ownCacheDirectory(join(cacheHome(), "openclaw", "hooks"));
}

function privateStockLocation(contents: string) {
  if (!existsSync(join(cacheHome(), "openclaw", "hooks"))) {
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
  return { home: dir, root };
}

export function canInheritPreCommitHome(hook: HookCache) {
  if (hook.tool === "zizmor" && zizmorWheel()) {
    return false;
  }
  return withHookIndex(hook, "pinned-input", (db, root) => {
    const row = indexedCheckout(db, root, hook.repo, hook.revision, "pinned-input");
    return row && row !== "uncloned" && Boolean(readCachedHook(row, root, hook, "pinned-input"));
  });
}

export function cachedPreCommitHome(contents: string, plan: PreCommitPlan) {
  const external = stockPreCommitHome(plan);
  if (external) {
    return { home: external, root: external };
  }
  const location = privateStockLocation(contents);
  return location && stockPreCommitHome(plan, location.home) ? location : undefined;
}

function usableHookConfig(file: string, preCommit: boolean) {
  return preCommit && process.platform === "win32"
    ? windowsPreCommitConfigFits(process.cwd(), file)
    : onCheckoutDrive(file);
}

export function withStockHook<T>(
  contents: string,
  preCommit: PreCommitPlan | "installed" | undefined,
  run: (location: { home: string; file: string }) => T,
  warmed = preCommit && preCommit !== "installed"
    ? cachedPreCommitHome(contents, preCommit)
    : undefined,
) {
  const bytes = Buffer.from(contents);
  const file = tryToolInstall(() => {
    const root = warmed && onCheckoutDrive(warmed.root) ? warmed.root : privateHookHome();
    return writeHookConfig(root, bytes);
  });
  if (file !== undefined) {
    let home = warmed?.home ?? (file ? ownCacheDirectory(dirname(file)) : undefined);
    if (
      !warmed &&
      preCommit &&
      preCommit !== "installed" &&
      home &&
      lstatSync(join(home, "db.db"), { throwIfNoEntry: false })
    ) {
      home = stockPreCommitHome(preCommit, home, "allow-install");
    }
    if (home && file && usableHookConfig(file, Boolean(preCommit))) {
      return run({ home, file });
    }
    return withTemporaryHookConfig(bytes, preCommit ? "pre-commit" : "prek", (copy) =>
      run({ home: home ?? dirname(copy), file: copy }),
    );
  }
  throw new Error("Cannot stage the stock workflow hook in a private directory.");
}

function withTemporaryHookConfig<T>(
  bytes: Buffer,
  runner: "pre-commit" | "prek",
  run: (file: string) => T,
) {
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
      if (copy && usableHookConfig(copy, runner === "pre-commit")) {
        return run(copy);
      }
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }
  throw new Error("Cannot stage the workflow hook config in a private directory.");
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
  let storeRejected = false;
  let verificationFailed = false;
  let warmHome: string | undefined;
  for (const dir of new Set(prekHomes(Boolean(accept)))) {
    const store = tryToolInstall(() => protectedPrekHome(dir, hook, Boolean(accept && !warmHome)));
    if (!store) {
      storeRejected ||= store === undefined;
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
  if (!accept && verificationFailed) {
    throw new Error("Cannot verify the pinned Go hook configuration in the prek cache.");
  }
  return storeRejected ? undefined : null;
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
  return selectPrekConfig(contents, hook, rejected);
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
  const home = hook.home ?? (process.env.PRE_COMMIT_HOME || cacheHome() + sep + "pre-commit");
  try {
    const root = realpathSync.native(home);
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

function completedHook(dir: string, root: string, mode: CacheUse) {
  const current = join(dir, ".install_state_v2");
  if (cachePathAllowed(current, root, mode) && lstatSync(current).isFile()) {
    return true;
  }
  const state = join(dir, ".install_state_v1");
  if (!cachePathAllowed(state, root, mode) || !lstatSync(state).isFile()) {
    return false;
  }
  try {
    return (
      JSON.stringify(JSON.parse(readFileSync(state, "utf8"))) ===
      JSON.stringify({ additional_dependencies: [] })
    );
  } catch (error) {
    if (error instanceof SyntaxError) {
      return false;
    }
    throw error;
  }
}

function hookEnvironments(checkout: string, hook: HookCache) {
  const prefix = hook.tool === "actionlint" ? "golangenv-" : "py_env-";
  const entries = readdirSync(checkout, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && entry.name.length > prefix.length && entry.name.startsWith(prefix),
    )
    .map((entry) => entry.name);
  if (hook.languageVersion) {
    return entries.filter((name) => name === prefix + hook.languageVersion);
  }
  const releasedRunner = hook.tool === "actionlint" ? "system" : "python3.14";
  const preferred = prefix + releasedRunner;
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
    if (paths.some((path) => !protectedGoDirectory(path) || !protectedGoCommands(path))) {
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

export function resolveCachedHook(
  hook: HookCache,
  usable?: CheckHook,
  contents?: string,
): HookSelection | undefined {
  const external = readIndexedHook(hook, usable);
  if (!contents || external?.command || (!usable && external)) {
    return external;
  }
  const readPrivate = () => {
    const location = privateStockLocation(contents);
    return location && readIndexedHook({ ...hook, home: location.home }, usable);
  };
  if (external?.runPinnedZizmor) {
    const staged = external.runPinnedZizmor;
    // We can only test a shared binary after staging. A failed launch must not
    // hide a working private installation. Lint failures still propagate.
    return {
      ...external,
      runPinnedZizmor: (lint) => staged(lint) || runCachedHook(readPrivate(), lint),
    };
  }
  return readPrivate() ?? external;
}

function readIndexedHook(hook: HookCache, usable?: CheckHook) {
  const mode = hook.tool === "zizmor" ? "pinned-input" : "execute";
  return withHookIndex(hook, mode, (db, root) => {
    const row = indexedCheckout(db, root, hook.repo, hook.revision, mode);
    return row && row !== "uncloned" ? readCachedHook(row, root, hook, mode, usable) : undefined;
  });
}

function indexedCheckout(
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

  const trusted =
    cachePathAllowed(join(root, "db.db"), root) &&
    cachePathAllowed(checkout, root) &&
    protectedGitMetadata(checkout);
  if (trusted) {
    const head = hookGit(checkout, ["rev-parse", "--verify", "HEAD^{commit}"]);
    if (head.status !== 0 || head.stdout.trim() !== revision) {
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
  return { checkout, recordedPath: row.path, trusted };
}

function hasHookInstallation(dir: string) {
  return [".install_state_v1", ".install_state_v2"].some((marker) =>
    lstatSync(join(dir, marker), { throwIfNoEntry: false }),
  );
}

function stockPreCommitHome(
  { hook, check }: PreCommitPlan,
  home?: string,
  mode: "cached" | "allow-install" = "cached",
) {
  return withHookIndex({ ...hook, home }, "execute", (db, root) => {
    const row = indexedCheckout(db, root, hook.repo, hook.revision, "execute");
    if (!row) {
      return undefined;
    }
    if (row === "uncloned") {
      return mode === "allow-install" ? root : undefined;
    }
    const { checkout } = row;
    const manifest = join(checkout, ".pre-commit-hooks.yaml");
    if (
      row.recordedPath !== checkout ||
      !cachePathAllowed(manifest, root) ||
      !lstatSync(manifest).isFile() ||
      !protectedCacheTree(checkout, hook.tool === "zizmor")
    ) {
      return undefined;
    }
    const selected =
      hook.tool === "actionlint" ? { ...hook, languageVersion: systemToolVersion("go") } : hook;
    let installed = false;
    for (const name of hookEnvironments(checkout, selected)) {
      if (!hasHookInstallation(join(checkout, name))) {
        continue;
      }
      if (!readCachedHook(row, root, hook, "execute", check, [name])?.command) {
        return undefined;
      }
      installed = true;
    }
    if (!installed && mode === "cached") {
      accessSync(checkout, constants.W_OK);
    }
    return root;
  });
}

function readCachedHook(
  row: { checkout: string; trusted: boolean },
  root: string,
  hook: HookCache,
  mode: CacheUse,
  usable?: CheckHook,
  names = hookEnvironments(row.checkout, hook),
): HookSelection | undefined {
  const { tool } = hook;
  const { checkout, trusted } = row;
  const bin = process.platform === "win32" && tool === "zizmor" ? "Scripts" : "bin";
  let hookPath: string | undefined;
  let runPinnedZizmor: HookSelection["runPinnedZizmor"];
  let alternate: HookSelection["runPinnedZizmor"];
  for (const name of names) {
    const dir = join(checkout, name);
    const exe = join(dir, bin, process.platform === "win32" ? tool + ".exe" : tool);
    try {
      if (
        !completedHook(dir, root, mode) ||
        !cachePathAllowed(exe, root, mode) ||
        !lstatSync(exe).isFile()
      ) {
        continue;
      }
      hookPath ??= exe;
      if (!usable) {
        return { hookPath };
      }
      if (trusted && cachePathAllowed(exe, root) && completedHook(dir, root, "execute")) {
        const env = cachedEnvironment(dirname(exe), hook);
        const result = env && usable(exe, checkout);
        if (result === true) {
          return { command: exe, hookPath, runPinnedZizmor, env };
        }
        if (result !== "denied") {
          continue;
        }
      }
      if (mode === "pinned-input" && !runPinnedZizmor) {
        // Translation may be absent. Prefer a native copy over an untested alternate.
        const staged = privateZizmorFromPinnedBytes(exe);
        if (staged?.native) {
          runPinnedZizmor = staged.run;
        } else {
          alternate ??= staged?.run;
        }
      }
    } catch (error) {
      if (!unreadableCacheEntry(error)) {
        throw error;
      }
    }
  }
  return hookPath ? { hookPath, runPinnedZizmor: runPinnedZizmor ?? alternate } : undefined;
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
