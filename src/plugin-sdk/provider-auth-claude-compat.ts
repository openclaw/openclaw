import { execSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import { hasNodeErrorCode } from "@openclaw/fs-safe/path";
import { asNonArrayRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "../../packages/normalization-core/src/string-coerce.js";
import { resolveOsHomeRelativePath } from "../infra/home-dir.js";
import { loadJsonFileThroughSymlink } from "../infra/json-file.js";
import { isWSL2Sync, isWSLEnv } from "../infra/wsl.js";

const CLAUDE_CLI_CREDENTIALS_FILE = ".credentials.json";
const CLAUDE_CLI_USER_SETTINGS_FILE = "settings.json";
const CLAUDE_MANAGED_SETTINGS_FILE = "managed-settings.json";
const CLAUDE_MANAGED_SETTINGS_DROP_IN_DIR = "managed-settings.d";
const CLAUDE_CLI_KEYCHAIN_SERVICE = "Claude Code-credentials";
const CLAUDE_CLI_KEYCHAIN_TIMEOUT_MS = 2_000;
const CLAUDE_CLI_KEYCHAIN_ACCOUNT_FALLBACK = "claude-code-user";
const MACOS_SECURITY_PATH = "/usr/bin/security";
const CLAUDE_NON_NATIVE_AUTH_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_API_TOKEN",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
  "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "ANTHROPIC_UNIX_SOCKET",
] as const;
// Provider selectors and proxy routes that can make a launch answer with another credential. Only
// the launch check reads these; history attestation keeps its established list so existing
// session history boundaries are not rewritten.
const CLAUDE_LAUNCH_ROUTE_ENV_KEYS = [
  ...CLAUDE_NON_NATIVE_AUTH_ENV_KEYS,
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "CLAUDE_CODE_USE_MANTLE",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
] as const;
// Claude Code's cache of server-managed settings, which can set credentials and are refetched at
// every start, so OpenClaw cannot know what applies to the next launch.
const CLAUDE_CLI_REMOTE_SETTINGS_FILE = "remote-settings.json";
const SAFE_KEYCHAIN_ACCOUNT_PATTERN = /^[a-zA-Z0-9._-]+$/u;

type ClaudeCliCredential =
  | {
      type: "oauth";
      provider: "anthropic";
      access: string;
      refresh: string;
      expires: number;
      subscriptionType?: string;
      rateLimitTier?: string;
      email?: string;
    }
  | {
      type: "token";
      provider: "anthropic";
      token: string;
      expires: number;
      subscriptionType?: string;
      rateLimitTier?: string;
      email?: string;
    }
  | {
      type: "api_key_helper";
      provider: "anthropic";
      helperHash: string;
    };

type ClaudeCliCredentialReadOptions = {
  allowKeychainPrompt?: boolean;
  tryKeychainWithoutPrompt?: boolean;
  onStoredCredentialUnreadable?: () => void;
  ttlMs?: number;
  platform?: NodeJS.Platform;
  homeDir?: string;
  execSync?: typeof execSync;
};

type ClaudeCliCache = {
  value: ClaudeCliCredential | null;
  readAt: number;
  cacheKey: string;
  sourceFingerprint: string;
};

let claudeCliCache: ClaudeCliCache | null = null;

function resolveClaudeCliConfigDir(homeDir?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (homeDir !== undefined) {
    return path.join(resolveOsHomeRelativePath(homeDir, { env }), ".claude");
  }
  const configuredDir = env.CLAUDE_CONFIG_DIR;
  return configuredDir
    ? path.resolve(configuredDir)
    : path.join(resolveOsHomeRelativePath("~", { env }), ".claude");
}

function resolveClaudeCliPath(
  homeDir: string | undefined,
  fileName: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return path.join(resolveClaudeCliConfigDir(homeDir, env), fileName);
}

function resolveClaudeCliCredentialsPath(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (homeDir !== undefined) {
    return path.join(resolveClaudeCliConfigDir(homeDir, env), CLAUDE_CLI_CREDENTIALS_FILE);
  }
  const secureStorageDir = env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  if (secureStorageDir === undefined) {
    return resolveClaudeCliPath(undefined, CLAUDE_CLI_CREDENTIALS_FILE, env);
  }
  const credentialDir = secureStorageDir
    ? path.resolve(secureStorageDir)
    : path.join(resolveOsHomeRelativePath("~", { env }), ".claude");
  return path.join(credentialDir, CLAUDE_CLI_CREDENTIALS_FILE);
}

function resolveClaudeCliAccountPath(homeDir?: string): string {
  if (homeDir !== undefined) {
    return path.join(resolveOsHomeRelativePath(homeDir), ".claude.json");
  }
  const configuredDir = process.env.CLAUDE_CONFIG_DIR;
  return configuredDir
    ? path.join(path.resolve(configuredDir), ".claude.json")
    : path.join(resolveOsHomeRelativePath("~"), ".claude.json");
}

function resolveClaudeCliKeychainService(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (homeDir !== undefined) {
    return CLAUDE_CLI_KEYCHAIN_SERVICE;
  }
  const secureStorageDir = env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  const configDir = env.CLAUDE_CONFIG_DIR;
  const selectedDir = secureStorageDir !== undefined ? secureStorageDir : configDir;
  if (!selectedDir) {
    return CLAUDE_CLI_KEYCHAIN_SERVICE;
  }
  const suffix = createHash("sha256")
    .update(selectedDir.normalize("NFC"))
    .digest("hex")
    .slice(0, 8);
  return `${CLAUDE_CLI_KEYCHAIN_SERVICE}-${suffix}`;
}

function readFileMtimeMs(filePath: string): number | null {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

function parseClaudeCliOauthCredential(value: unknown): ClaudeCliCredential | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const data = asNonArrayRecord(value);
  const accessToken = data.accessToken;
  const refreshToken = data.refreshToken;
  const expiresAt = data.expiresAt;
  if (
    typeof accessToken !== "string" ||
    !accessToken ||
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= 0
  ) {
    return null;
  }
  const subscriptionType = normalizeOptionalString(data.subscriptionType);
  const rateLimitTier = normalizeOptionalString(data.rateLimitTier);
  const plan = {
    ...(subscriptionType ? { subscriptionType } : {}),
    ...(rateLimitTier ? { rateLimitTier } : {}),
  };
  return typeof refreshToken === "string" && refreshToken
    ? {
        type: "oauth",
        provider: "anthropic",
        access: accessToken,
        refresh: refreshToken,
        expires: expiresAt,
        ...plan,
      }
    : {
        type: "token",
        provider: "anthropic",
        token: accessToken,
        expires: expiresAt,
        ...plan,
      };
}

function readClaudeAccountEmail(homeDir?: string): string | undefined {
  const raw = loadJsonFileThroughSymlink(resolveClaudeCliAccountPath(homeDir));
  const account = asNonArrayRecord(raw).oauthAccount;
  const email = asNonArrayRecord(account).emailAddress;
  return normalizeOptionalString(email);
}

type ClaudeNativeLoginOptions = {
  homeDir?: string;
  platform?: NodeJS.Platform;
  execSync?: typeof execSync;
  env?: NodeJS.ProcessEnv;
};

const CLAUDE_OAUTH_PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
const CLAUDE_OAUTH_PROFILE_TIMEOUT_MS = 3_000;
const CLAUDE_NATIVE_LOGIN_ATTESTATION_LIMIT = 64;
const claudeNativeLoginAttestationKey = randomBytes(32);
const claudeNativeLoginAttestations = new Map<string, string>();

function fingerprintClaudeNativeLoginToken(token: string): string {
  return createHmac("sha256", claudeNativeLoginAttestationKey).update(token).digest("hex");
}

export async function attestClaudeNativeLoginOwner(
  options: ClaudeNativeLoginOptions & {
    fetchFn?: typeof fetch;
  } = {},
): Promise<{ owner?: string }> {
  const token = readClaudeNativeLoginCredential(options);
  if (!token) {
    return {};
  }
  const fingerprint = fingerprintClaudeNativeLoginToken(token.value);
  const attested = claudeNativeLoginAttestations.get(fingerprint);
  if (attested || token.expires <= Date.now()) {
    return attested ? { owner: attested } : {};
  }
  let owner: string | undefined;
  try {
    const response = await (options.fetchFn ?? globalThis.fetch)(CLAUDE_OAUTH_PROFILE_URL, {
      headers: {
        Authorization: `Bearer ${token.value}`,
        Accept: "application/json",
        "User-Agent": "openclaw",
      },
      redirect: "error",
      signal: AbortSignal.timeout(CLAUDE_OAUTH_PROFILE_TIMEOUT_MS),
    });
    if (response.ok) {
      const account = asNonArrayRecord(asNonArrayRecord(await response.json()).account);
      const uuid = normalizeOptionalString(account.uuid);
      owner = uuid ? `uuid:${uuid}` : undefined;
    }
  } catch {
    owner = undefined;
  }
  if (owner) {
    claudeNativeLoginAttestations.set(fingerprint, owner);
    if (claudeNativeLoginAttestations.size > CLAUDE_NATIVE_LOGIN_ATTESTATION_LIMIT) {
      const oldest = claudeNativeLoginAttestations.keys().next().value;
      if (oldest !== undefined) {
        claudeNativeLoginAttestations.delete(oldest);
      }
    }
  }
  return owner ? { owner } : {};
}

/**
 * Settings reader for a decision that must not guess: a missing file is undefined, but an
 * unreadable or malformed one throws instead of passing as "no override".
 */
function readSettingsStrict(file: string): unknown {
  let resolved: string;
  try {
    resolved = fs.realpathSync(file);
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].some((code) => hasNodeErrorCode(error, code))) {
      return undefined;
    }
    throw error;
  }
  return JSON.parse(fs.readFileSync(resolved, "utf8"));
}

function usesClaudeNativeLogin(options: ClaudeNativeLoginOptions, strict = false): boolean {
  const { homeDir } = options;
  const env = options.env ?? process.env;
  const keys = strict ? CLAUDE_LAUNCH_ROUTE_ENV_KEYS : CLAUDE_NON_NATIVE_AUTH_ENV_KEYS;
  return !(
    keys.some((key) => Boolean(env[key]?.trim())) ||
    [env.CLAUDE_CONFIG_DIR, env.CLAUDE_SECURESTORAGE_CONFIG_DIR].some(
      (dir) => dir && !path.isAbsolute(dir),
    ) ||
    path.dirname(resolveClaudeCliCredentialsPath(homeDir, env)) !==
      resolveClaudeCliConfigDir(homeDir, env) ||
    readClaudeApiKeyHelper(homeDir, env, strict) ||
    userSettingsSelectNonNativeAuth(homeDir, env, strict) ||
    managedSettingsSelectNonNativeAuth(options.platform ?? process.platform, strict) ||
    (strict && hasServerManagedSettings(homeDir, env))
  );
}

const CLAUDE_SETTINGS_FLAGS = new Set(["--settings", "--managed-settings"]);

/** Settings passed on the command line, which Claude Code applies over the standard files. */
function readClaudeArgSettings(args: readonly string[]): string[] {
  return args.flatMap((arg, index) => {
    const equals = arg.indexOf("=");
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    return CLAUDE_SETTINGS_FLAGS.has(flag)
      ? [equals < 0 ? (args[index + 1] ?? "") : arg.slice(equals + 1)]
      : [];
  });
}

/** Inline JSON settings that leave the native login in place; any file path is unknown. */
function argSettingsKeepNativeLogin(value: string): boolean {
  try {
    const settings: unknown = JSON.parse(value);
    return (
      typeof settings === "object" &&
      settings !== null &&
      !Array.isArray(settings) &&
      !("apiKeyHelper" in settings) &&
      !settingsEnvSelectsNonNativeAuth(settings, CLAUDE_LAUNCH_ROUTE_ENV_KEYS)
    );
  } catch {
    return false;
  }
}

/**
 * The file holding the native login a Claude launch with these arguments uses, or undefined when
 * that cannot be established: only on Linux, where no Keychain entry or registry policy can take
 * precedence, and only when every local settings file was read and none selects another credential.
 * WSL is excluded because Claude Code there can inherit Windows managed policy OpenClaw cannot read.
 */
export function resolveClaudeNativeLoginFile(
  options: ClaudeNativeLoginOptions & { args: () => readonly string[] },
): string | undefined {
  try {
    return (options.platform ?? process.platform) === "linux" &&
      !isWSLEnv(options.env ?? process.env) &&
      !isWSLEnv(process.env) &&
      !isWSL2Sync() &&
      usesClaudeNativeLogin(options, true) &&
      readClaudeArgSettings(options.args()).every(argSettingsKeepNativeLogin)
      ? resolveClaudeCliCredentialsPath(options.homeDir, options.env)
      : undefined;
  } catch {
    return undefined;
  }
}

function readClaudeNativeLoginCredential(
  options: ClaudeNativeLoginOptions,
): { value: string; expires: number } | undefined {
  if (!usesClaudeNativeLogin(options)) {
    return undefined;
  }
  const { homeDir } = options;
  const env = options.env ?? process.env;
  const execSyncImpl = options.execSync ?? execSync;
  const service = resolveClaudeCliKeychainService(homeDir, env);
  let stored: ClaudeCliCredential | null = null;
  if ((options.platform ?? process.platform) === "darwin") {
    const password = readClaudeKeychain(execSyncImpl, CLAUDE_CLI_KEYCHAIN_TIMEOUT_MS, service, env);
    if (password.state === "ok") {
      stored = parseClaudeCliOauthCredential(password.value.claudeAiOauth);
      if (!stored) {
        return undefined;
      }
    } else if (
      (password.state === "absent"
        ? "absent"
        : probeClaudeKeychainItem(execSyncImpl, service, env)) !== "absent"
    ) {
      return undefined;
    }
  }
  stored ??= parseClaudeCliOauthCredential(
    asNonArrayRecord(loadJsonFileThroughSymlink(resolveClaudeCliCredentialsPath(homeDir, env)))
      .claudeAiOauth,
  );
  if (!stored || stored.type === "api_key_helper") {
    return undefined;
  }
  return { value: stored.type === "oauth" ? stored.access : stored.token, expires: stored.expires };
}

function withClaudeAccountEmail(
  credential: ClaudeCliCredential | null,
  homeDir?: string,
): ClaudeCliCredential | null {
  if (!credential || credential.type === "api_key_helper") {
    return credential;
  }
  if (
    path.dirname(resolveClaudeCliCredentialsPath(homeDir)) !== resolveClaudeCliConfigDir(homeDir)
  ) {
    return credential;
  }
  const email = readClaudeAccountEmail(homeDir);
  return email ? { ...credential, email } : credential;
}

function userSettingsSelectNonNativeAuth(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
  strict = false,
) {
  const file = resolveClaudeCliPath(homeDir, CLAUDE_CLI_USER_SETTINGS_FILE, env);
  return strict
    ? settingsEnvSelectsNonNativeAuth(readSettingsStrict(file), CLAUDE_LAUNCH_ROUTE_ENV_KEYS)
    : settingsEnvSelectsNonNativeAuth(loadJsonFileThroughSymlink(file));
}

function settingsEnvSelectsNonNativeAuth(
  settings: unknown,
  keys: readonly string[] = CLAUDE_NON_NATIVE_AUTH_ENV_KEYS,
): boolean {
  const settingsEnv = asNonArrayRecord(asNonArrayRecord(settings).env);
  return keys.some((key) => {
    const value = settingsEnv[key];
    return typeof value === "string" && value.trim() !== "";
  });
}

/** Whether Claude Code has cached server-managed settings, or the cache's presence is unknown. */
function hasServerManagedSettings(homeDir: string | undefined, env: NodeJS.ProcessEnv): boolean {
  try {
    fs.lstatSync(resolveClaudeCliPath(homeDir, CLAUDE_CLI_REMOTE_SETTINGS_FILE, env));
    return true;
  } catch (error) {
    return !["ENOENT", "ENOTDIR"].some((code) => hasNodeErrorCode(error, code));
  }
}

function resolveClaudeManagedSettingsDir(platform: NodeJS.Platform): string {
  return platform === "darwin"
    ? "/Library/Application Support/ClaudeCode"
    : platform === "win32"
      ? "C:\\Program Files\\ClaudeCode"
      : "/etc/claude-code";
}

function managedSettingsSelectNonNativeAuth(platform: NodeJS.Platform, strict = false): boolean {
  const dir = resolveClaudeManagedSettingsDir(platform);
  const dropInDir = path.join(dir, CLAUDE_MANAGED_SETTINGS_DROP_IN_DIR);
  let dropIns: string[] = [];
  try {
    dropIns = fs
      .readdirSync(dropInDir)
      .filter((name) => name.endsWith(".json") && !name.startsWith("."));
  } catch (error) {
    if (strict && !["ENOENT", "ENOTDIR"].some((code) => hasNodeErrorCode(error, code))) {
      throw error;
    }
  }
  return [
    path.join(dir, CLAUDE_MANAGED_SETTINGS_FILE),
    ...dropIns.map((name) => path.join(dropInDir, name)),
  ].some((file) => {
    let settings: Record<string, unknown>;
    if (strict) {
      settings = asNonArrayRecord(readSettingsStrict(file));
    } else {
      try {
        settings = asNonArrayRecord(loadJsonFileThroughSymlink(file));
      } catch {
        return false;
      }
    }
    const helper = settings.apiKeyHelper;
    return (
      (typeof helper === "string" && helper.trim() !== "") ||
      // A policy helper computes managed settings, possibly a credential, when Claude Code starts.
      // Its output is unknown without running it, which OpenClaw must not do.
      (strict && settings.policyHelper != null) ||
      settingsEnvSelectsNonNativeAuth(
        settings,
        strict ? CLAUDE_LAUNCH_ROUTE_ENV_KEYS : CLAUDE_NON_NATIVE_AUTH_ENV_KEYS,
      )
    );
  });
}

function readClaudeApiKeyHelper(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
  strict = false,
): ClaudeCliCredential | null {
  const file = resolveClaudeCliPath(homeDir, CLAUDE_CLI_USER_SETTINGS_FILE, env);
  const raw = strict ? readSettingsStrict(file) : loadJsonFileThroughSymlink(file);
  const helper = asNonArrayRecord(raw).apiKeyHelper;
  return typeof helper === "string" && helper.trim()
    ? {
        type: "api_key_helper",
        provider: "anthropic",
        helperHash: createHash("sha256").update(helper.trim()).digest("hex"),
      }
    : null;
}

const SECURITY_ITEM_NOT_FOUND_STATUS = 44;

function isKeychainItemNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    error.status === SECURITY_ITEM_NOT_FOUND_STATUS
  );
}

type KeychainPasswordProbe =
  | { state: "ok"; value: Record<string, unknown> }
  | { state: "absent" }
  | { state: "unknown" };

function readClaudeKeychain(
  execSyncImpl: typeof execSync,
  timeout: number | undefined,
  service: string,
  env: NodeJS.ProcessEnv = process.env,
): KeychainPasswordProbe {
  let result: string;
  try {
    const account = resolveClaudeCliKeychainAccount(env);
    result = execSyncImpl(
      `${MACOS_SECURITY_PATH} find-generic-password -a "${account}" -w -s "${service}"`,
      {
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
        ...(timeout === undefined ? {} : { timeout }),
      },
    );
  } catch (error) {
    return isKeychainItemNotFound(error) ? { state: "absent" } : { state: "unknown" };
  }
  try {
    const parsed: unknown = JSON.parse(result.trim());
    return isRecord(parsed) ? { state: "ok", value: parsed } : { state: "unknown" };
  } catch {
    return { state: "unknown" };
  }
}

function probeClaudeKeychainItem(
  execSyncImpl: typeof execSync,
  service: string,
  env: NodeJS.ProcessEnv = process.env,
): "present" | "absent" | "unknown" {
  try {
    execSyncImpl(
      `${MACOS_SECURITY_PATH} find-generic-password -a "${resolveClaudeCliKeychainAccount(env)}" -s "${service}"`,
      {
        encoding: "utf8",
        timeout: CLAUDE_CLI_KEYCHAIN_TIMEOUT_MS,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    return "present";
  } catch (error) {
    return isKeychainItemNotFound(error) ? "absent" : "unknown";
  }
}

function resolveClaudeCliKeychainAccount(env: NodeJS.ProcessEnv = process.env): string {
  let account: string | undefined;
  try {
    account = env.USER || userInfo().username;
  } catch {
    account = undefined;
  }
  return account && SAFE_KEYCHAIN_ACCOUNT_PATTERN.test(account)
    ? account
    : CLAUDE_CLI_KEYCHAIN_ACCOUNT_FALLBACK;
}

function readClaudeCliCredentials(
  options: ClaudeCliCredentialReadOptions,
): ClaudeCliCredential | null {
  const helper = readClaudeApiKeyHelper(options.homeDir);
  if (helper) {
    return helper;
  }

  const platform = options.platform ?? process.platform;
  const execSyncImpl = options.execSync ?? execSync;
  const keychainService = resolveClaudeCliKeychainService(options.homeDir);
  const tryKeychain = platform === "darwin" && options.allowKeychainPrompt !== false;
  if (tryKeychain) {
    const keychain = readClaudeKeychain(
      execSyncImpl,
      options.tryKeychainWithoutPrompt ? CLAUDE_CLI_KEYCHAIN_TIMEOUT_MS : undefined,
      keychainService,
    );
    const credential = parseClaudeCliOauthCredential(
      keychain.state === "ok" ? keychain.value.claudeAiOauth : undefined,
    );
    if (credential) {
      return withClaudeAccountEmail(credential, options.homeDir);
    }
  }

  const credentialsPath = resolveClaudeCliCredentialsPath(options.homeDir);
  const raw = loadJsonFileThroughSymlink(credentialsPath);
  const credential = withClaudeAccountEmail(
    parseClaudeCliOauthCredential(asNonArrayRecord(raw).claudeAiOauth),
    options.homeDir,
  );
  if (credential) {
    return credential;
  }
  if (
    options.onStoredCredentialUnreadable &&
    options.tryKeychainWithoutPrompt &&
    (fs.existsSync(credentialsPath) ||
      (platform === "darwin" &&
        probeClaudeKeychainItem(execSyncImpl, keychainService) === "present"))
  ) {
    options.onStoredCredentialUnreadable();
  }
  return null;
}

/**
 * @deprecated Claude CLI owns native login. Kept functional for shipped Plugin SDK callers only.
 * Scheduled for removal after v2026.10.
 */
export function readClaudeCliCredentialsCached(
  options: ClaudeCliCredentialReadOptions = {},
): ClaudeCliCredential | null {
  const platform = options.platform ?? process.platform;
  const ttlMs = options.ttlMs ?? 0;
  const credentialsPath = resolveClaudeCliCredentialsPath(options.homeDir);
  const settingsPath = resolveClaudeCliPath(options.homeDir, CLAUDE_CLI_USER_SETTINGS_FILE);
  const accountPath = resolveClaudeCliAccountPath(options.homeDir);
  const keychainService = resolveClaudeCliKeychainService(options.homeDir);
  const keychainIntent =
    platform !== "darwin"
      ? "file"
      : options.allowKeychainPrompt === false
        ? options.tryKeychainWithoutPrompt
          ? "keychain-presence"
          : "file"
        : options.tryKeychainWithoutPrompt
          ? "keychain-bounded"
          : "keychain";
  const unreadableIntent =
    options.onStoredCredentialUnreadable && options.tryKeychainWithoutPrompt ? "notify" : "silent";
  const cacheKey = `${credentialsPath}:${settingsPath}:${accountPath}:${keychainIntent}:${keychainService}:${unreadableIntent}`;
  const sourceFingerprint = `${readFileMtimeMs(credentialsPath) ?? "missing"}:${readFileMtimeMs(settingsPath) ?? "missing"}:${readFileMtimeMs(accountPath) ?? "missing"}`;
  const now = Date.now();
  if (
    ttlMs > 0 &&
    claudeCliCache?.cacheKey === cacheKey &&
    claudeCliCache.sourceFingerprint === sourceFingerprint &&
    now - claudeCliCache.readAt < ttlMs
  ) {
    return claudeCliCache.value;
  }

  const value = readClaudeCliCredentials({ ...options, platform });
  claudeCliCache = ttlMs > 0 ? { value, readAt: now, cacheKey, sourceFingerprint } : null;
  return value;
}
