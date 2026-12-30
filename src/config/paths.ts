import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  normalizeProfileName,
  resolveProfileGatewayPort,
  resolveProfileStateDir,
} from "../cli/profile-utils.js";
import { resolveGatewayNativeServiceIdentityConflict } from "../daemon/constants.js";
import {
  resolveHomeRelativePath,
  resolveRequiredHomeDir,
  resolveRequiredOsHomeDir,
  resolveUserPath,
} from "../infra/home-dir.js";
import { parseTcpPort } from "../infra/tcp-port.js";
import { resolveNewStateDir, resolveStateDir } from "./state-dir.js";
import type { OpenClawConfig } from "./types.js";
export { resolveLegacyStateDirs, resolveNewStateDir, resolveStateDir } from "./state-dir.js";

export function resolveIsNixMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OPENCLAW_NIX_MODE === "1";
}

export let isNixMode = resolveIsNixMode();

export function resolveIsConfigReadOnly(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OPENCLAW_CONFIG_READONLY === "1" || resolveIsNixMode(env);
}
const CONFIG_FILENAME = "openclaw.json";

export function isNamedProfile(env: NodeJS.ProcessEnv = process.env): boolean {
  const profile = env.OPENCLAW_PROFILE?.trim();
  return Boolean(profile && profile.toLowerCase() !== "default");
}

export function resolveSystemAccountHomeDir(): string {
  return os.userInfo().homedir;
}

function envHomedir(env: NodeJS.ProcessEnv): () => string {
  return () => resolveRequiredHomeDir(env, os.homedir);
}

export function normalizePathForComparison(candidate: string): string {
  const resolved = path.resolve(candidate);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

export function isDefaultStateDir(
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = envHomedir(env),
): boolean {
  const override = env.OPENCLAW_STATE_DIR?.trim();
  if (!override) {
    return !normalizeProfileName(env.OPENCLAW_PROFILE);
  }
  const effectiveHomedir = () => resolveRequiredHomeDir(env, homedir);
  return (
    normalizePathForComparison(resolveStateDir(env, effectiveHomedir)) ===
    normalizePathForComparison(resolveNewStateDir(effectiveHomedir))
  );
}

export function resolveNativeServiceProfileConflict(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== "darwin" && platform !== "win32") {
    return null;
  }
  const profile = env.OPENCLAW_PROFILE?.trim();
  if (!profile || profile.toLowerCase() === "default") {
    return null;
  }
  if (profile !== profile.toLowerCase()) {
    return profile;
  }
  if (platform !== "darwin") {
    return null;
  }
  return profile === "gateway" || profile === "node" ? profile : null;
}

export function isDefaultInstallIdentity(
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = resolveSystemAccountHomeDir,
  platform: NodeJS.Platform = process.platform,
  checkDeadline?: () => void,
): boolean {
  const normalize = (candidate: string) => {
    checkDeadline?.();
    const resolved = normalizePathForComparison(candidate);
    checkDeadline?.();
    return resolved;
  };
  const accountHome = normalize(resolveRequiredHomeDir({}, homedir));
  if (
    normalize(resolveRequiredOsHomeDir(env, homedir)) !== accountHome ||
    normalize(resolveRequiredHomeDir(env, homedir)) !== accountHome
  ) {
    return false;
  }
  if (
    resolveNativeServiceProfileConflict(env, platform) ||
    resolveGatewayNativeServiceIdentityConflict(env, platform)
  ) {
    return false;
  }
  let canonicalStateDir: string;
  try {
    canonicalStateDir = resolveProfileStateDir(env.OPENCLAW_PROFILE ?? "default", env, homedir);
  } catch {
    return false;
  }
  if (normalize(resolveStateDir(env, envHomedir(env))) !== normalize(canonicalStateDir)) {
    return false;
  }
  if (!isNamedProfile(env) && !env.OPENCLAW_CONFIG_PATH?.trim()) {
    return true;
  }
  return (
    normalize(resolveConfigPathCandidate(env, envHomedir(env))) ===
    normalize(path.join(canonicalStateDir, CONFIG_FILENAME))
  );
}

export function allowsProcessHomeSessionScan(
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = resolveSystemAccountHomeDir,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return !isNamedProfile(env) && isDefaultInstallIdentity(env, homedir, platform);
}

export function normalizeStateDirEnv(env: NodeJS.ProcessEnv = process.env): void {
  const effectiveHomedir = () => resolveRequiredHomeDir(env, envHomedir(env));
  const openclawOverride = env.OPENCLAW_STATE_DIR?.trim();
  if (openclawOverride) {
    env.OPENCLAW_STATE_DIR = resolveUserPath(openclawOverride, env, effectiveHomedir);
  }
}

export function resolveIncludeRoots(
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = envHomedir(env),
): string[] {
  const raw = env.OPENCLAW_INCLUDE_ROOTS?.trim();
  if (!raw) {
    return [];
  }
  const effectiveHomedir = () => resolveRequiredHomeDir(env, homedir);
  const seen = new Set<string>();
  const roots: string[] = [];
  for (const entry of raw.split(path.delimiter)) {
    const trimmed = entry.trim();
    if (!trimmed) {
      continue;
    }
    const resolved = path.resolve(
      resolveHomeRelativePath(trimmed, { env, homedir: effectiveHomedir }),
    );
    if (seen.has(resolved)) {
      continue;
    }
    seen.add(resolved);
    roots.push(resolved);
  }
  return roots;
}

export let STATE_DIR = resolveStateDir();
type TemporaryExecSandbox = { stateDir: string; lifetime: AsyncDisposableStack };
export let TEMPORARY_EXEC_SANDBOX: TemporaryExecSandbox | undefined;

export function resolveCanonicalConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  stateDir?: string,
): string {
  return resolveConfigPath(env, stateDir);
}

export function resolveConfigPathCandidate(
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = envHomedir(env),
): string {
  return resolveConfigPath(env, undefined, homedir);
}

export function resolveConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  stateDir?: string,
  homedir: () => string = envHomedir(env),
): string {
  const override = env.OPENCLAW_CONFIG_PATH?.trim();
  if (override) {
    return resolveUserPath(override, env, homedir);
  }
  return path.join(stateDir ?? resolveStateDir(env, homedir), CONFIG_FILENAME);
}

export let CONFIG_PATH = resolveConfigPathCandidate();

export function pinRuntimePaths(
  env: NodeJS.ProcessEnv = process.env,
  temporaryExecSandbox?: TemporaryExecSandbox,
): {
  configPath: string;
  stateDir: string;
} {
  normalizeStateDirEnv(env);
  isNixMode = resolveIsNixMode(env);
  STATE_DIR = resolveStateDir(env);
  TEMPORARY_EXEC_SANDBOX = temporaryExecSandbox;
  CONFIG_PATH = resolveConfigPathCandidate(env);
  return { configPath: CONFIG_PATH, stateDir: STATE_DIR };
}

export function captureRuntimeStateEnvironment(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    OPENCLAW_STATE_DIR: process.env.OPENCLAW_STATE_DIR?.trim() || STATE_DIR,
  };
}

export function resolveDefaultConfigCandidates(
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = envHomedir(env),
): string[] {
  const effectiveHomedir = () => resolveRequiredHomeDir(env, homedir);
  return [resolveConfigPath(env, undefined, effectiveHomedir)];
}

export const DEFAULT_GATEWAY_PORT = 18789;

export function resolveGatewayLockDir(
  stateDir: string = resolveStateDir(),
  uid: number | undefined = typeof process.getuid === "function" ? process.getuid() : undefined,
): string {
  return resolveGatewayLockDirForCanonicalStateDir(normalizePathForComparison(stateDir), uid);
}

export function resolveGatewayLockDirForCanonicalStateDir(
  stateDir: string,
  uid: number | undefined = typeof process.getuid === "function" ? process.getuid() : undefined,
): string {
  const suffix = uid != null ? `openclaw-${uid}` : "openclaw";
  return path.join(stateDir, "tmp", suffix);
}

export function resolveDeliveryQueueMediaDir(stateDir?: string): string {
  return path.join(stateDir ?? resolveStateDir(), "delivery-queue-media");
}

export function resolveOAuthDir(
  env: NodeJS.ProcessEnv = process.env,
  stateDir: string = resolveStateDir(env, envHomedir(env)),
): string {
  const override = env.OPENCLAW_OAUTH_DIR?.trim();
  if (override) {
    return resolveUserPath(override, env, envHomedir(env));
  }
  return path.join(stateDir, "credentials");
}

export function parseGatewayPortEnvValue(raw: string | undefined): number | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return null;
  }
  if (/^\d+$/.test(trimmed)) {
    return parseTcpPort(trimmed);
  }

  const bracketedIpv6Match = trimmed.match(/^\[[^\]]+\]:(\d+)$/);
  if (bracketedIpv6Match?.[1]) {
    return parseTcpPort(bracketedIpv6Match[1]);
  }

  const firstColon = trimmed.indexOf(":");
  const lastColon = trimmed.lastIndexOf(":");
  if (firstColon <= 0 || firstColon !== lastColon) {
    return null;
  }
  const suffix = trimmed.slice(firstColon + 1);
  if (!/^\d+$/.test(suffix)) {
    return null;
  }
  return parseTcpPort(suffix);
}

export function resolveGatewayPort(
  cfg?: OpenClawConfig,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const envPort = parseGatewayPortEnvValue(env.OPENCLAW_GATEWAY_PORT);
  if (envPort !== null) {
    return envPort;
  }
  const configPort = cfg?.gateway?.port;
  if (typeof configPort === "number" && Number.isFinite(configPort) && configPort > 0) {
    return configPort;
  }
  const profile = normalizeProfileName(env.OPENCLAW_PROFILE);
  return profile ? resolveProfileGatewayPort(profile) : DEFAULT_GATEWAY_PORT;
}
