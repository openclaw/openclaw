import fs from "node:fs";
import path from "node:path";

/** Primary Antigravity CLI executable name. */
export const ANTIGRAVITY_CLI_BIN = "agy";
/** Default ACP subcommand arguments for the Antigravity CLI. */
export const ANTIGRAVITY_ACP_ARGS = ["acp"] as const;
/** Legacy standalone Antigravity ACP server binary name. */
export const ANTIGRAVITY_ACP_SERVER_BIN = "agy_acp_server";

const ANTIGRAVITY_ACP_OPENCLAW_PREFIX = /^(?:acp-antigravity|google-antigravity)\//i;

const ANTIGRAVITY_ACP_THINKING_ALIASES = new Map<string, string>([
  ["off", "off"],
  ["minimal", "minimal"],
  ["low", "low"],
  ["medium", "medium"],
  ["high", "high"],
  ["xhigh", "xhigh"],
  ["x-high", "xhigh"],
  ["x_high", "xhigh"],
  ["extra-high", "xhigh"],
  ["extra_high", "xhigh"],
  ["extra high", "xhigh"],
]);

const ANTIGRAVITY_THINKING_CONFIG_KEYS = new Set([
  "thinking",
  "effort",
  "reasoning_effort",
  "thought_level",
]);

function resolveExecutableOnPath(
  bin: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  const pathValue = env.PATH ?? env.Path ?? "";
  if (!pathValue) {
    return undefined;
  }
  const delimiter = platform === "win32" ? ";" : ":";
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const candidates = platform === "win32" ? [`${bin}.exe`, `${bin}.cmd`, bin] : [bin];
  for (const dir of pathValue.split(delimiter)) {
    const trimmedDir = dir.trim();
    if (!trimmedDir) {
      continue;
    }
    for (const candidate of candidates) {
      const fullPath = pathApi.join(trimmedDir, candidate);
      if (fs.existsSync(fullPath)) {
        return fullPath;
      }
    }
  }
  return undefined;
}

function resolveWindowsLocalAppDataAgy(env: NodeJS.ProcessEnv): string | undefined {
  const localAppData = env.LOCALAPPDATA?.trim();
  if (!localAppData) {
    return undefined;
  }
  const candidates = [
    path.win32.join(localAppData, "Programs", "agy", "bin", "agy.exe"),
    path.win32.join(localAppData, "agy", "bin", "agy.exe"),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate));
}

/**
 * Resolves the default `agy acp` command when the Antigravity CLI is installed.
 * Returns `undefined` when `agy` is not found so `acpx` falls back to its built-in
 * `agy_acp_server` registry definition.
 */
export function resolveAntigravityAcpDefaultCommand(params?: {
  resolveExecutable?: (bin: string) => string | undefined;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): string[] | undefined {
  const env = params?.env ?? process.env;
  const platform = params?.platform ?? process.platform;

  if (params?.resolveExecutable) {
    const resolved =
      params.resolveExecutable(ANTIGRAVITY_CLI_BIN) ??
      (platform === "win32" ? params.resolveExecutable(`${ANTIGRAVITY_CLI_BIN}.exe`) : undefined);
    return resolved ? [resolved, ...ANTIGRAVITY_ACP_ARGS] : undefined;
  }

  const onPath = resolveExecutableOnPath(ANTIGRAVITY_CLI_BIN, env, platform);
  if (onPath) {
    return [onPath, ...ANTIGRAVITY_ACP_ARGS];
  }

  if (platform === "win32") {
    const localAppDataAgy = resolveWindowsLocalAppDataAgy(env);
    if (localAppDataAgy) {
      return [localAppDataAgy, ...ANTIGRAVITY_ACP_ARGS];
    }
  }

  return undefined;
}

/**
 * Strips OpenClaw provider prefixes (`acp-antigravity/` or `google-antigravity/`)
 * while keeping raw advertised Antigravity model IDs intact.
 */
export function normalizeAntigravityAcpModelOverride(model: string | undefined): string | undefined {
  const raw = model?.trim();
  if (!raw) {
    return undefined;
  }
  const prefix = raw.match(ANTIGRAVITY_ACP_OPENCLAW_PREFIX);
  if (!prefix) {
    return raw;
  }
  return raw.slice(prefix[0].length).trim() || undefined;
}

/**
 * Maps OpenClaw thinking level aliases to normalized Antigravity ACP values.
 */
export function normalizeAntigravityAcpThinkingValue(value: string | undefined): string | undefined {
  const raw = value?.trim();
  if (!raw) {
    return undefined;
  }
  const normalized = raw.toLowerCase();
  return ANTIGRAVITY_ACP_THINKING_ALIASES.get(normalized) ?? raw;
}

/** Returns `true` when `key` is a thinking/effort config option alias. */
export function isAntigravityThinkingConfigKey(key: string): boolean {
  return ANTIGRAVITY_THINKING_CONFIG_KEYS.has(key.trim().toLowerCase());
}
