import fs from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasErrnoCode } from "../infra/errno.js";
import { resolveExecutablePathAsync } from "../infra/executable-path.js";
import { mergeProcessEnv, resolveEnvironmentValue } from "../infra/process-env.js";
import { createStaleWhileRevalidateCache } from "../infra/stale-while-revalidate-cache.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { runCommandBuffered } from "../process/exec.js";
import { withGitProcessOperation } from "../process/spawn-diagnostics.js";
import type { GitHubCredentialReader } from "./github-credential-reader.js";
import { resolveGitHubHost } from "./github-host-runtime.js";
import { resolveGitHubHeadlessBusEnv } from "./github-session-bus.js";

const getGithubIdentityCommandTimeoutMs = () =>
  resolveTimeoutMs("agents.github-identity-command", 15_000);
export const GITHUB_IDENTITY_OUTPUT_LIMIT_BYTES = 32 * 1024;

const NATIVE_GITHUB_TOKEN_TTL_MS = 60_000;
const nativeTokens = createStaleWhileRevalidateCache<string | undefined>({
  maxEntries: 32,
  ttlMs: NATIVE_GITHUB_TOKEN_TTL_MS,
  cacheable: (token) => token !== undefined,
});
const absentNativeTokens = new Map<string, number>();

type NativeGitHubConfiguration = "configured" | "unconfigured" | "unknown";
let nativeConfiguration:
  | { host: string; state: NativeGitHubConfiguration; hostsStamp?: string }
  | undefined;

export function readNativeGitHubConfiguration(host: string): NativeGitHubConfiguration {
  return nativeConfiguration?.host === host ? nativeConfiguration.state : "unknown";
}

export async function refreshNativeGitHubConfiguration(): Promise<void> {
  const host = resolveGitHubHost();
  const previous = nativeConfiguration;
  const current: NonNullable<typeof nativeConfiguration> = {
    host,
    state: readNativeGitHubConfiguration(host),
  };
  nativeConfiguration = current;
  current.hostsStamp = await readGitHubHostsStamp();
  if (
    previous?.host === host &&
    previous.state !== "unknown" &&
    current.hostsStamp !== undefined &&
    previous.hostsStamp === current.hostsStamp
  ) {
    return;
  }
  let state: NativeGitHubConfiguration = "unknown";
  try {
    state = (await readNativeGitHubToken({}, true, host)) ? "configured" : "unconfigured";
  } catch {}
  if (nativeConfiguration === current) {
    current.state = state;
  }
}

export const githubIdentityChanges: { onChange?: () => void } = {};

export function clearNativeGitHubTokenCache(): void {
  nativeTokens.clear();
  absentNativeTokens.clear();
  nativeConfiguration = undefined;
  try {
    githubIdentityChanges.onChange?.();
  } catch {}
}

function ambientGitHubCredential(env: NodeJS.ProcessEnv, host = resolveGitHubHost()) {
  const names =
    host === "github.com"
      ? (["GH_TOKEN", "GITHUB_TOKEN"] as const)
      : (["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"] as const);
  const token = resolveEnvironmentValue(env, names[0]) || resolveEnvironmentValue(env, names[1]);
  if (
    token &&
    host !== "github.com" &&
    resolveEnvironmentValue(env, "GH_HOST")?.trim().toLowerCase() !== host
  ) {
    throw new GitHubIdentityError("unverified");
  }
  return { host, token };
}

export async function readCachedNativeGitHubToken(
  env: NodeJS.ProcessEnv,
  requireAbsentProof = false,
  githubHost = resolveGitHubHost(),
  display?: { onStale: () => void },
): Promise<string | undefined> {
  const effectiveEnv = mergeProcessEnv([process.env, env]);
  const { host, token } = ambientGitHubCredential(effectiveEnv, githubHost);
  if (token) {
    return normalizeGitHubToken(token);
  }
  const cwd = process.cwd();
  const key = sha256Hex(
    JSON.stringify([
      host,
      cwd,
      Object.entries(effectiveEnv).toSorted(([left], [right]) => left.localeCompare(right)),
      requireAbsentProof,
    ]),
  );
  if (!requireAbsentProof) {
    const absentUntil = absentNativeTokens.get(key);
    if (absentUntil !== undefined) {
      if (
        absentUntil > Date.now() &&
        (await readGitHubHostsStamp(effectiveEnv, cwd)) === "absent"
      ) {
        return undefined;
      }
      absentNativeTokens.delete(key);
    }
  }
  const { value, stale } = await nativeTokens.read(
    key,
    async () => {
      const resolved = await readNativeGitHubTokenOutcome(env, requireAbsentProof, host);
      if (resolved.token !== undefined) {
        absentNativeTokens.delete(key);
        return resolved.token;
      }
      if (
        !requireAbsentProof &&
        resolved.deterministicAbsence &&
        (await readGitHubHostsStamp(effectiveEnv, cwd)) === "absent"
      ) {
        if (absentNativeTokens.size >= 32) {
          const oldest = absentNativeTokens.keys().next().value;
          if (oldest !== undefined) {
            absentNativeTokens.delete(oldest);
          }
        }
        absentNativeTokens.set(key, Date.now() + NATIVE_GITHUB_TOKEN_TTL_MS);
      }
      return undefined;
    },
    { allowStale: display !== undefined },
  );
  if (stale) {
    display?.onStale();
  }
  return value;
}

async function runGitHubIdentityCommand(
  argv: string[],
  env?: NodeJS.ProcessEnv,
  cwd?: string,
  timeoutMs = getGithubIdentityCommandTimeoutMs(),
) {
  const commandEnv = {
    ...env,
    ...(argv[0] === "gh" ? resolveGitHubHeadlessBusEnv(mergeProcessEnv([process.env, env])) : {}),
  };
  return await withGitProcessOperation(
    "github.identity",
    () =>
      runCommandBuffered(argv, {
        env: commandEnv,
        cwd,
        timeoutMs,
        maxOutputBytes: GITHUB_IDENTITY_OUTPUT_LIMIT_BYTES,
      }),
    "default",
  );
}

export function normalizeGitHubToken(token: string): string {
  const normalized = token.trim();
  if (!normalized || normalized.length > 2048 || /\s/u.test(normalized)) {
    throw new Error("Managed GitHub credential must be one non-empty line.");
  }
  registerSecretValueForRedaction(normalized);
  return normalized;
}

function resolveGitHubCliConfigDir(env: NodeJS.ProcessEnv, cwd: string): string | undefined {
  const value = (name: string) => resolveEnvironmentValue(env, name);
  const windows = process.platform === "win32";
  const nativePath = windows ? path.win32 : path.posix;
  const home = value(windows ? "USERPROFILE" : "HOME");
  const xdg = value("XDG_CONFIG_HOME");
  const appData = value("APPDATA");
  const configured =
    value("GH_CONFIG_DIR") ||
    (xdg ? nativePath.join(xdg, "gh") : undefined) ||
    (windows && appData ? nativePath.join(appData, "GitHub CLI") : undefined) ||
    (home ? nativePath.join(home, ".config", "gh") : undefined);
  return configured ? nativePath.resolve(cwd, configured) : undefined;
}

async function readGitHubHostsStamp(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): Promise<string | undefined> {
  const directory = resolveGitHubCliConfigDir(env, cwd);
  if (!directory) {
    return undefined;
  }
  try {
    const stat = await fs.stat(path.join(directory, "hosts.yml"), { bigint: true });
    return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (error) {
    return hasErrnoCode(error, "ENOENT") ? "absent" : undefined;
  }
}

async function assertNoNativeGitHubConfiguration(env: NodeJS.ProcessEnv, cwd: string) {
  const directory = resolveGitHubCliConfigDir(env, cwd);
  if (!directory) {
    throw new GitHubIdentityError("unverified");
  }
  const nativePath = process.platform === "win32" ? path.win32 : path.posix;
  for (const file of [
    directory,
    nativePath.join(directory, "config.yml"),
    nativePath.join(directory, "hosts.yml"),
  ]) {
    try {
      const stat = await fs.lstat(file);
      if (file !== directory || !stat.isDirectory() || stat.isSymbolicLink()) {
        throw new GitHubIdentityError("unavailable");
      }
    } catch (error) {
      if (error instanceof GitHubIdentityError) {
        throw error;
      }
      if (!hasErrnoCode(error, "ENOENT")) {
        throw new GitHubIdentityError("unverified");
      }
    }
  }
}

export async function readNativeGitHubToken(
  env: NodeJS.ProcessEnv,
  requireAbsentProof = false,
  githubHost = resolveGitHubHost(),
): Promise<string | undefined> {
  return (await readNativeGitHubTokenOutcome(env, requireAbsentProof, githubHost)).token;
}

async function readNativeGitHubTokenOutcome(
  env: NodeJS.ProcessEnv,
  requireAbsentProof = false,
  githubHost = resolveGitHubHost(),
): Promise<{ token: string | undefined; deterministicAbsence: boolean }> {
  const effectiveEnv = mergeProcessEnv([process.env, env]);
  const { token } = ambientGitHubCredential(effectiveEnv, githubHost);
  if (token) {
    return { token: normalizeGitHubToken(token), deterministicAbsence: false };
  }
  const commandEnv = {
    ...env,
    GH_HOST: githubHost,
    GH_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    GH_ENTERPRISE_TOKEN: undefined,
    GITHUB_ENTERPRISE_TOKEN: undefined,
  };
  const startedAt = performance.now();
  const result = await runGitHubIdentityCommand(
    ["gh", "auth", "token", "--hostname", githubHost],
    commandEnv,
  );
  try {
    if (result.code === 0) {
      return {
        token: normalizeGitHubToken(result.stdout.toString("utf8")),
        deterministicAbsence: false,
      };
    }
  } finally {
    result.stdout.fill(0);
    result.stderr.fill(0);
  }
  if (!requireAbsentProof) {
    return {
      token: undefined,
      deterministicAbsence:
        result.termination === "exit" ||
        (result.termination === "error" && hasErrnoCode(result.error, "ENOENT")),
    };
  }
  if (result.termination === "error") {
    try {
      const cwd = process.cwd();
      if (
        !hasErrnoCode(result.error, "ENOENT") ||
        !(await fs.stat(cwd)).isDirectory() ||
        (await resolveExecutablePathAsync("gh", { env: effectiveEnv, cwd, useCache: false }))
      ) {
        throw new GitHubIdentityError("unverified");
      }
      await assertNoNativeGitHubConfiguration(effectiveEnv, cwd);
      return { token: undefined, deterministicAbsence: true };
    } catch (error) {
      throw error instanceof GitHubIdentityError ? error : new GitHubIdentityError("unverified");
    }
  }
  if (result.termination !== "exit") {
    throw new GitHubIdentityError("unverified");
  }
  const remainingMs =
    getGithubIdentityCommandTimeoutMs() - Math.ceil(performance.now() - startedAt);
  if (remainingMs <= 0) {
    throw new GitHubIdentityError("unverified");
  }
  const observed = await runGitHubIdentityCommand(
    ["gh", "auth", "status", "--active", "--hostname", githubHost, "--json", "hosts"],
    { ...commandEnv, GH_HOST: undefined },
    undefined,
    remainingMs,
  );
  try {
    if (observed.code !== 0) {
      throw new GitHubIdentityError("unverified");
    }
    let value: unknown;
    try {
      value = JSON.parse(observed.stdout.toString("utf8"));
    } catch {
      throw new GitHubIdentityError("unverified");
    }
    if (!isRecord(value) || !isRecord(value.hosts) || Object.keys(value).length !== 1) {
      throw new GitHubIdentityError("unverified");
    }
    if (Object.keys(value.hosts).length !== 0) {
      throw new GitHubIdentityError("unavailable");
    }
    return { token: undefined, deterministicAbsence: true };
  } finally {
    observed.stdout.fill(0);
    observed.stderr.fill(0);
  }
}

export type GitHubIdentityPreparation = {
  config: OpenClawConfig;
  sourceConfig?: OpenClawConfig;
  readNativeCredential?: GitHubCredentialReader;
  agentId: string;
  env?: NodeJS.ProcessEnv;
};
export type GitHubReadIdentityStarter = <T>(start: () => T) => Promise<Awaited<T>>;

export type GitHubReadIdentityPreparation = GitHubIdentityPreparation & {
  issuer?: "github.com";
  allowAppInstallation?: boolean;
  requestedRepository?: string;
  allowStale?: boolean;
  getCurrentConfig: () => OpenClawConfig;
  assertActive: () => void;
  startActive?: GitHubReadIdentityStarter;
  refresh: () => Promise<void>;
};

export function startGitHubIdentityOperation<T>(
  operation: () => T,
  authority: { assertCurrent?: () => void; startCurrent?: GitHubReadIdentityStarter },
): T | Promise<Awaited<T>> {
  authority.assertCurrent?.();
  return authority.startCurrent
    ? authority.startCurrent(() => {
        authority.assertCurrent?.();
        return operation();
      })
    : operation();
}

export class GitHubIdentityError extends Error {
  constructor(readonly reason: "unavailable" | "changed" | "rate_limited" | "unverified") {
    super(
      reason === "changed"
        ? "GitHub identity changed; reload the dashboard and retry."
        : reason === "rate_limited"
          ? "GitHub identity verification is rate limited; wait and retry."
          : reason === "unverified"
            ? "The effective GitHub identity could not be verified; retry or reconnect the agent's GitHub identity."
            : "The selected GitHub credential is unavailable; reconnect the agent's GitHub identity in Settings.",
    );
  }
}

export type GitHubReadIdentitySelection = Readonly<{
  source: "system-detected" | "system-configured" | "agent-override";
  profileId?: string;
  accountId: number;
}>;
type GitHubReadAuthority = {
  revoke?: () => Promise<void>;
  stale?: true;
  cacheScope: string;
  assertSelected: () => void;
  revalidate: () => Promise<void>;
  start: GitHubReadIdentityStarter;
};
export type PreparedGitHubReadIdentity = GitHubReadAuthority & {
  token: string;
  selection: GitHubReadIdentitySelection;
};
export type PreparedGitHubSourceReadIdentity =
  | PreparedGitHubReadIdentity
  | (GitHubReadAuthority & { token: undefined; selection: Readonly<{ source: "anonymous" }> });

export function createGitHubReadIdentity(
  params: {
    assertSelected: () => void;
    startActive?: GitHubReadIdentityStarter;
    readToken: () => Promise<string | undefined>;
    stale?: true;
  } & (
    | { token: string; selection: GitHubReadIdentitySelection }
    | { token: undefined; selection: Readonly<{ source: "anonymous" }> }
  ),
): PreparedGitHubSourceReadIdentity {
  const { token, selection, assertSelected, startActive, readToken } = params;
  const caller = { assertCurrent: assertSelected, startCurrent: startActive };
  const start = async <T>(operation: () => T): Promise<Awaited<T>> => {
    const current = await startGitHubIdentityOperation(readToken, caller);
    return await startGitHubIdentityOperation(() => {
      if (current !== token) {
        throw new GitHubIdentityError("changed");
      }
      return operation();
    }, caller);
  };
  const authority: GitHubReadAuthority = {
    ...(params.stale ? { stale: true } : {}),
    cacheScope:
      selection.source === "anonymous"
        ? "anonymous"
        : sha256Hex(
            JSON.stringify([selection.source, selection.profileId, selection.accountId, token]),
          ),
    assertSelected,
    revalidate: () => start(() => undefined),
    start,
  };
  return params.token === undefined
    ? { ...authority, token: undefined, selection: Object.freeze(params.selection) }
    : { ...authority, token: params.token, selection: Object.freeze(params.selection) };
}

export async function readGitAuthor(env: NodeJS.ProcessEnv, cwd: string) {
  const result = await runGitHubIdentityCommand(
    ["git", "config", "--null", "--get-regexp", "^user\\.(name|email)$"],
    { ...env, GIT_NO_LAZY_FETCH: "1" },
    cwd,
  );
  const author: { name: string | null; email: string | null } = { name: null, email: null };
  if (result.code !== 0) {
    return author;
  }
  for (const entry of result.stdout.toString("utf8").split("\0")) {
    const separator = entry.indexOf("\n");
    if (separator < 0) {
      continue;
    }
    const key = entry.slice(0, separator);
    const value = readNonBlankString(entry.slice(separator + 1))?.trim() ?? null;
    if (key === "user.name") {
      author.name = value;
    } else if (key === "user.email") {
      author.email = value;
    }
  }
  return author;
}
