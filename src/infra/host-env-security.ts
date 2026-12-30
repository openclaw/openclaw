import { AsyncLocalStorage } from "node:async_hooks";
import { sortUniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { resolveNodeServiceIdentityEnvironment } from "../daemon/constants.js";
import { HOST_ENV_SECURITY_POLICY } from "./host-env-security-policy.js";
import { markOpenClawExecEnv, SUBAGENT_EXEC_ENV_VAR } from "./openclaw-exec-env.js";

const PORTABLE_ENV_VAR_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const WINDOWS_COMPAT_OVERRIDE_ENV_VAR_KEY = /^[A-Za-z_][A-Za-z0-9_()]*$/;

const HOST_SHELL_WRAPPER_ALLOWED_OVERRIDE_ENV_KEYS = new Set([
  "TERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
  "COLORTERM",
  "NO_COLOR",
  "FORCE_COLOR",
  SUBAGENT_EXEC_ENV_VAR,
]);
const HOST_DANGEROUS_ENV_KEYS = new Set(HOST_ENV_SECURITY_POLICY.blockedKeys);
const HOST_DANGEROUS_INHERITED_ENV_KEYS = new Set(HOST_ENV_SECURITY_POLICY.blockedInheritedKeys);
const HOST_DANGEROUS_OVERRIDE_ENV_KEYS = new Set(
  HOST_ENV_SECURITY_POLICY.blockedOverrideOnlyKeys.map((key) => key.toUpperCase()),
);
const NODE_SERVICE_ENV_KEYS = new Set([
  ...Object.keys(resolveNodeServiceIdentityEnvironment()),
  "OPENCLAW_GATEWAY_SERVICE_PID",
]);
NODE_SERVICE_ENV_KEYS.delete("OPENCLAW_PROFILE");
const CARGO_TARGET_EXECUTABLE_OVERRIDE_ENV_KEY = /^CARGO_TARGET_[A-Z0-9_]+_(?:LINKER|RUNNER)$/;
const GIT_ALLOW_PROTOCOL_ENV_KEY = "GIT_ALLOW_PROTOCOL";
const GIT_PROTOCOL_FROM_USER_ENV_KEY = "GIT_PROTOCOL_FROM_USER";
const GIT_PROTOCOL_FROM_USER_DISABLED_VALUE = "0";
const GIT_DEFAULT_ALWAYS_ALLOWED_PROTOCOLS = new Set(["git", "http", "https", "ssh"]);
const scopedBlockedInheritedEnvKeys = new AsyncLocalStorage<ReadonlySet<string>>();
const gatewayCredentialEnvKeysByOwner = new Map<string, ReadonlySet<string>>();

export function setGatewayCredentialEnvKeys(owner: string, keys: Iterable<string>): void {
  const normalized = new Set<string>();
  for (const key of keys) {
    const trimmed = key.trim();
    if (trimmed) {
      normalized.add(trimmed.toUpperCase());
    }
  }
  if (normalized.size > 0) {
    gatewayCredentialEnvKeysByOwner.set(owner, normalized);
  } else {
    gatewayCredentialEnvKeysByOwner.delete(owner);
  }
}

export function isGatewayCredentialEnvVarName(key: string): boolean {
  const upper = key.toUpperCase();
  for (const keys of gatewayCredentialEnvKeysByOwner.values()) {
    if (keys.has(upper)) {
      return true;
    }
  }
  return false;
}

export function omitGatewayCredentialEnv<T extends Record<string, string | undefined>>(env: T): T {
  if (gatewayCredentialEnvKeysByOwner.size === 0) {
    return env;
  }
  let result = env;
  for (const [key, value] of Object.entries(env)) {
    if (isGatewayCredentialEnvVarName(key) && value !== undefined && value === process.env[key]) {
      if (result === env) {
        result = { ...env };
      }
      delete result[key];
    }
  }
  return result;
}

export function withHostExecInheritedEnvOmitted<T>(keys: Iterable<string>, run: () => T): T {
  const normalized = new Set(scopedBlockedInheritedEnvKeys.getStore() ?? []);
  for (const key of keys) {
    const trimmed = key.trim();
    if (trimmed) {
      normalized.add(trimmed.toUpperCase());
    }
  }
  return scopedBlockedInheritedEnvKeys.run(normalized, run);
}

function isScopedBlockedHostExecEnvVarName(key: string): boolean {
  return scopedBlockedInheritedEnvKeys.getStore()?.has(key.toUpperCase()) ?? false;
}

export function isNoPagerOverride(key: string, value: string): boolean {
  return (
    (key.toUpperCase() === "GIT_PAGER" || key.toUpperCase() === "PAGER") &&
    (value === "" || value === "cat")
  );
}

function isShellWrapperAllowedOverrideEnvVarName(key: string): boolean {
  const upper = key.toUpperCase();
  return HOST_SHELL_WRAPPER_ALLOWED_OVERRIDE_ENV_KEYS.has(upper) || upper.startsWith("LC_");
}

type HostExecEnvSanitizationResult = HostExecEnvOverrideDiagnostics & {
  env: Record<string, string>;
};

type HostExecEnvOverrideDiagnostics = {
  rejectedOverrideBlockedKeys: string[];
  rejectedOverrideInvalidKeys: string[];
};

export function normalizeEnvVarKey(
  rawKey: string,
  options?: { portable?: boolean },
): string | null {
  const key = rawKey.trim();
  if (!key) {
    return null;
  }
  if (options?.portable && !PORTABLE_ENV_VAR_KEY.test(key)) {
    return null;
  }
  return key;
}

export function normalizeHostOverrideEnvVarKey(rawKey: string): string | null {
  const key = normalizeEnvVarKey(rawKey);
  return key && WINDOWS_COMPAT_OVERRIDE_ENV_VAR_KEY.test(key) ? key : null;
}

export function isDangerousHostEnvVarName(rawKey: string): boolean {
  const upper = normalizeEnvVarKey(rawKey)?.toUpperCase();
  return (
    upper !== undefined &&
    (HOST_DANGEROUS_ENV_KEYS.has(upper) ||
      HOST_ENV_SECURITY_POLICY.blockedPrefixes.some((prefix) => upper.startsWith(prefix)))
  );
}

export function isDangerousHostInheritedEnvVarName(rawKey: string): boolean {
  const upper = normalizeEnvVarKey(rawKey)?.toUpperCase();
  return (
    upper !== undefined &&
    (HOST_DANGEROUS_INHERITED_ENV_KEYS.has(upper) ||
      HOST_ENV_SECURITY_POLICY.blockedInheritedPrefixes.some((prefix) => upper.startsWith(prefix)))
  );
}

/** Workspace dotenv and host requests cannot choose operator-owned settings. */
export function isBlockedHostRequestOverride(rawKey: string): boolean {
  return (
    HOST_ENV_SECURITY_POLICY.blockedRequestOnlyKeys.includes(rawKey.toUpperCase()) ||
    isDangerousHostEnvOverrideVarName(rawKey)
  );
}

export function isDangerousHostEnvOverrideVarName(rawKey: string): boolean {
  const upper = normalizeEnvVarKey(rawKey)?.toUpperCase();
  return (
    upper !== undefined &&
    (HOST_DANGEROUS_OVERRIDE_ENV_KEYS.has(upper) ||
      CARGO_TARGET_EXECUTABLE_OVERRIDE_ENV_KEY.test(upper) ||
      HOST_ENV_SECURITY_POLICY.blockedOverridePrefixes.some((prefix) => upper.startsWith(prefix)))
  );
}

const EXECUTION_OVERRIDES = new Set([
  "AWS_CONFIG_FILE",
  "KUBECONFIG",
  "CLASSPATH",
  "EDITOR",
  "VISUAL",
  "GOFLAGS",
  "GOENV",
  "CARGO_HOME",
  "GRADLE_USER_HOME",
  "RUSTUP_HOME",
  "RUSTUP_TOOLCHAIN",
  "GIT_PAGER",
  "MANPAGER",
  "PAGER",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_PROXY_COMMAND",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "PHPRC",
  "PHP_INI_SCAN_DIR",
  "PYTHONSTARTUP",
  "PYTHONUSERBASE",
  "XDG_CONFIG_HOME",
  "ZDOTDIR",
]);

export function isHostExecutionEnvVarName(name: string): boolean {
  return (
    isDangerousHostEnvVarName(name) ||
    CARGO_TARGET_EXECUTABLE_OVERRIDE_ENV_KEY.test(name) ||
    ((EXECUTION_OVERRIDES.has(name) || name.startsWith("GIT_CONFIG_")) &&
      isDangerousHostEnvOverrideVarName(name))
  );
}

function listNormalizedEnvEntries(
  source: Record<string, string | undefined>,
  options?: { portable?: boolean },
): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const [rawKey, value] of Object.entries(source)) {
    if (typeof value !== "string") {
      continue;
    }
    const key = normalizeEnvVarKey(rawKey, options);
    if (!key) {
      continue;
    }
    entries.push([key, value]);
  }
  return entries;
}

function isPermissiveGitProtocolFromUserValue(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return (
    normalized === "true" ||
    normalized === "yes" ||
    normalized === "on" ||
    (/^[+-]?\d+$/.test(normalized) && !/^[+-]?0+$/.test(normalized))
  );
}

function sanitizeInheritedGitAllowProtocolValue(value: string): string {
  return value
    .trim()
    .split(":")
    .filter((protocol) => GIT_DEFAULT_ALWAYS_ALLOWED_PROTOCOLS.has(protocol))
    .join(":");
}

function sanitizeHostInheritedEnvValue(key: string, value: string): string | undefined {
  if (key.toUpperCase() === GIT_ALLOW_PROTOCOL_ENV_KEY) {
    return sanitizeInheritedGitAllowProtocolValue(value);
  }
  if (key.toUpperCase() === GIT_PROTOCOL_FROM_USER_ENV_KEY) {
    return isPermissiveGitProtocolFromUserValue(value)
      ? GIT_PROTOCOL_FROM_USER_DISABLED_VALUE
      : value;
  }
  if (isDangerousHostInheritedEnvVarName(key)) {
    return undefined;
  }
  return value;
}

function sanitizeHostEnvOverridesWithDiagnostics(
  params?: {
    overrides?: Record<string, string> | null;
    blockPathOverrides?: boolean;
  },
  source: "request" | "configured" = "request",
): {
  acceptedOverrides: Record<string, string>;
  rejectedOverrideBlockedKeys: string[];
  rejectedOverrideInvalidKeys: string[];
} {
  const blockPathOverrides = params?.blockPathOverrides ?? true;
  const acceptedOverrides: Record<string, string> = {};
  const rejectedBlocked: string[] = [];
  const rejectedInvalid: string[] = [];

  for (const [rawKey, value] of Object.entries(params?.overrides ?? {})) {
    if (typeof value !== "string") {
      continue;
    }
    const normalized = normalizeHostOverrideEnvVarKey(rawKey);
    if (!normalized) {
      const candidate = rawKey.trim();
      rejectedInvalid.push(candidate || rawKey);
      continue;
    }
    const upper = normalized.toUpperCase();
    if (isScopedBlockedHostExecEnvVarName(upper) || (blockPathOverrides && upper === "PATH")) {
      rejectedBlocked.push(upper);
      continue;
    }
    if (isNoPagerOverride(upper, value)) {
      acceptedOverrides[normalized] = "";
      continue;
    }
    const blockedOverride =
      source === "configured"
        ? isDangerousHostEnvOverrideVarName(upper)
        : isBlockedHostRequestOverride(upper);
    if (isDangerousHostEnvVarName(upper) || blockedOverride) {
      rejectedBlocked.push(upper);
      continue;
    }
    acceptedOverrides[normalized] = value;
  }

  return {
    acceptedOverrides,
    rejectedOverrideBlockedKeys: sortUniqueStrings(rejectedBlocked),
    rejectedOverrideInvalidKeys: sortUniqueStrings(rejectedInvalid),
  };
}

type HostExecEnvInput = {
  baseEnv?: Record<string, string | undefined>;
  /** Operator-configured child settings, never workspace or command input. */
  configuredOverrides?: Record<string, string>;
  overrides?: Record<string, string> | null;
  blockPathOverrides?: boolean;
};

export function sanitizeHostExecEnvWithDiagnostics(
  params?: HostExecEnvInput,
): HostExecEnvSanitizationResult {
  const baseEnv = params?.baseEnv ?? process.env;

  const merged: Record<string, string> = {};
  for (const [key, value] of listNormalizedEnvEntries(baseEnv)) {
    if (baseEnv.OPENCLAW_SERVICE_KIND === "node" && NODE_SERVICE_ENV_KEYS.has(key.toUpperCase())) {
      continue;
    }
    if (isScopedBlockedHostExecEnvVarName(key) || isGatewayCredentialEnvVarName(key)) {
      continue;
    }
    const sanitized = sanitizeHostInheritedEnvValue(key, value);
    if (sanitized !== undefined) {
      merged[key] = sanitized;
    }
  }

  const configured = params?.configuredOverrides
    ? sanitizeHostEnvOverridesWithDiagnostics(
        { overrides: params.configuredOverrides, blockPathOverrides: true },
        "configured",
      )
    : undefined;
  if (configured) {
    Object.assign(merged, configured.acceptedOverrides);
  }
  const overrideResult = sanitizeHostEnvOverridesWithDiagnostics(params);
  for (const [key, value] of Object.entries(overrideResult.acceptedOverrides)) {
    merged[key] = value;
  }

  return {
    env: markOpenClawExecEnv(merged),
    rejectedOverrideBlockedKeys: configured
      ? sortUniqueStrings([
          ...configured.rejectedOverrideBlockedKeys,
          ...overrideResult.rejectedOverrideBlockedKeys,
        ])
      : overrideResult.rejectedOverrideBlockedKeys,
    rejectedOverrideInvalidKeys: configured
      ? sortUniqueStrings([
          ...configured.rejectedOverrideInvalidKeys,
          ...overrideResult.rejectedOverrideInvalidKeys,
        ])
      : overrideResult.rejectedOverrideInvalidKeys,
  };
}

export function inspectHostExecEnvOverrides(params?: {
  overrides?: Record<string, string> | null;
  blockPathOverrides?: boolean;
}): HostExecEnvOverrideDiagnostics {
  const result = sanitizeHostEnvOverridesWithDiagnostics(params);
  return {
    rejectedOverrideBlockedKeys: result.rejectedOverrideBlockedKeys,
    rejectedOverrideInvalidKeys: result.rejectedOverrideInvalidKeys,
  };
}

export function sanitizeHostExecEnv(params?: HostExecEnvInput): Record<string, string> {
  return sanitizeHostExecEnvWithDiagnostics(params).env;
}

export function sanitizeSystemRunEnvOverrides(params?: {
  overrides?: Record<string, string> | null;
  shellWrapper?: boolean;
}): Record<string, string> | undefined {
  const overrides = params?.overrides ?? undefined;
  if (!overrides) {
    return undefined;
  }
  if (!params?.shellWrapper) {
    return overrides;
  }
  const filtered: Record<string, string> = {};
  for (const [key, value] of listNormalizedEnvEntries(overrides, { portable: true })) {
    if (isNoPagerOverride(key, value) && !isScopedBlockedHostExecEnvVarName(key)) {
      filtered[key] = "";
      continue;
    }
    if (!isShellWrapperAllowedOverrideEnvVarName(key)) {
      continue;
    }
    filtered[key] = value;
  }
  return Object.keys(filtered).length > 0 ? filtered : undefined;
}
