import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import type { BedrockRuntimeClientConfig } from "@aws-sdk/client-bedrock-runtime";
import type { DefaultProviderInit, defaultProvider } from "@aws-sdk/credential-provider-node";
import type { AwsCredentialIdentity } from "@smithy/types";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

type BedrockCredentialProviderOptions = Parameters<ReturnType<typeof defaultProvider>>[0];
type BedrockRetryPolicy = {
  name: "runtime" | "probe";
  maxAttempts: number;
  maxWindowMs: number;
};
type CachedCredentialEntry = {
  credentials?: AwsCredentialIdentity;
  inFlight: Map<string, Promise<AwsCredentialIdentity>>;
  nextRefreshAttemptAt?: number;
};
type CredentialResolutionContext = {
  key: string;
  skipMetadataRetry: boolean;
  canUsePersistentMetadataCache: boolean;
};

const REFRESH_WINDOW_MS = 5 * 60_000;
const REFRESH_FAILURE_COOLDOWN_MS = 30_000;
const MAX_CACHE_ENTRIES = 16;
const IMDS_TIMEOUT_MS = 2_000;
const IMDS_RETRY_BASE_DELAY_MS = 150;
const RUNTIME_RETRY_POLICY: BedrockRetryPolicy = {
  name: "runtime",
  maxAttempts: 4,
  maxWindowMs: 10_000,
};
const PROBE_RETRY_POLICY: BedrockRetryPolicy = {
  name: "probe",
  maxAttempts: 3,
  maxWindowMs: 4_500,
};
const REMOTE_METADATA_CREDENTIAL_SOURCES = new Set([
  "CREDENTIALS_IMDS",
  "CREDENTIALS_HTTP",
  "CREDENTIALS_ECS",
]);
const INI_SECTION_TYPES = new Set(["profile", "sso-session", "services"]);
const INI_PREFIX_KEY_RE = /^([\w-]+)\s(["'])?([\w-@+.%:/]+)\2$/;
const INI_BLOCKED_SECTIONS = new Set(["__proto__", "profile __proto__"]);
const NON_METADATA_PROFILE_KEYS = new Set([
  "aws_access_key_id",
  "credential_process",
  "source_profile",
  "sso_start_url",
  "sso_session",
  "sso_account_id",
  "sso_region",
  "sso_role_name",
  "web_identity_token_file",
  "login_session",
]);

const CREDENTIAL_ENV_KEYS = [
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_CREDENTIAL_EXPIRATION",
  "AWS_ACCOUNT_ID",
  "AWS_PROFILE",
  "AWS_SHARED_CREDENTIALS_FILE",
  "AWS_CONFIG_FILE",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  "AWS_ROLE_ARN",
  "AWS_ROLE_SESSION_NAME",
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN",
  "AWS_EC2_METADATA_DISABLED",
  "AWS_EC2_METADATA_V1_DISABLED",
  "AWS_EC2_METADATA_SERVICE_ENDPOINT",
  "AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE",
  "AWS_ENDPOINT_URL",
  "AWS_ENDPOINT_URL_STS",
  "AWS_STS_REGIONAL_ENDPOINTS",
  "HOME",
  "USERPROFILE",
  "HOMEPATH",
  "HOMEDRIVE",
] as const;

const sharedCredentialCache = new Map<string, CachedCredentialEntry>();
let defaultProviderModulePromise: Promise<typeof defaultProvider | null> | undefined;

function loadDefaultProvider(): Promise<typeof defaultProvider | null> {
  return (defaultProviderModulePromise ??= import("@aws-sdk/credential-provider-node")
    .then((mod) => mod.defaultProvider)
    .catch(() => null));
}

function resolveAwsFilePath(configured: string | undefined, fileName: string): string {
  const { HOME, USERPROFILE, HOMEPATH, HOMEDRIVE = `C:${sep}` } = process.env;
  const home = HOME || USERPROFILE || (HOMEPATH ? `${HOMEDRIVE}${HOMEPATH}` : homedir());
  const raw = configured || join(home, ".aws", fileName);
  return raw.startsWith("~/") ? join(home, raw.slice(2)) : raw;
}

async function readConfigRegion(
  config: { region?: string | (() => Promise<string>) } | undefined,
): Promise<string | undefined> {
  if (!config) {
    return undefined;
  }
  if (typeof config.region === "string") {
    return config.region;
  }
  if (typeof config.region === "function") {
    const value = await config.region().catch(() => "");
    return typeof value === "string" ? value : "";
  }
  return undefined;
}

async function resolveRegionKey(
  init: DefaultProviderInit,
  options: BedrockCredentialProviderOptions | undefined,
): Promise<string> {
  return (
    (await readConfigRegion(options?.callerClientConfig)) ??
    (await readConfigRegion(init.parentClientConfig)) ??
    process.env.AWS_REGION ??
    process.env.AWS_DEFAULT_REGION ??
    ""
  );
}

function parseAwsIniSections(bytes: Buffer | null): Map<string, Map<string, string>> {
  const sections = new Map<string, Map<string, string>>();
  if (!bytes || bytes.length === 0) {
    return sections;
  }
  let currentSection: string | undefined;
  let currentSubSection: string | undefined;
  for (const rawLine of bytes.toString("utf8").split(/\r?\n/)) {
    const line = rawLine.split(/(^|\s)[;#]/)[0]?.trim() ?? "";
    if (line.startsWith("[") && line.endsWith("]")) {
      currentSection = undefined;
      currentSubSection = undefined;
      const sectionName = line.slice(1, -1);
      if (INI_BLOCKED_SECTIONS.has(sectionName)) {
        return new Map();
      }
      const match = INI_PREFIX_KEY_RE.exec(sectionName);
      if (match) {
        const [, prefix, , name] = match;
        if (prefix && name && INI_SECTION_TYPES.has(prefix)) {
          currentSection = `${prefix}.${name}`;
        }
      } else {
        currentSection = sectionName;
      }
      continue;
    }
    if (!currentSection) {
      continue;
    }
    const sepIndex = line.indexOf("=");
    if (sepIndex <= 0) {
      continue;
    }
    const name = line.slice(0, sepIndex).trim();
    const value = line.slice(sepIndex + 1).trim();
    if (!value) {
      currentSubSection = name;
      continue;
    }
    if (currentSubSection && rawLine.trimStart() === rawLine) {
      currentSubSection = undefined;
    }
    let section = sections.get(currentSection);
    if (!section) {
      section = new Map();
      sections.set(currentSection, section);
    }
    section.set(currentSubSection ? `${currentSubSection}.${name}` : name, value);
  }
  return sections;
}

function resolveEffectiveProfileDirectives(
  profileName: string,
  credentialsBytes: Buffer | null,
  configBytes: Buffer | null,
): Map<string, string> {
  const configSections = parseAwsIniSections(configBytes);
  const credentialsSections = parseAwsIniSections(credentialsBytes);
  const configProfile =
    configSections.get(`profile.${profileName}`) ??
    (profileName === "default" ? configSections.get("default") : undefined);
  const merged = new Map<string, string>(configProfile);
  for (const [key, value] of credentialsSections.get(profileName) ?? []) {
    merged.set(key, value);
  }
  return merged;
}

function hasNonMetadataProfileDirective(directives: Map<string, string>): boolean {
  for (const key of directives.keys()) {
    if (NON_METADATA_PROFILE_KEYS.has(key)) {
      return true;
    }
  }
  const credentialSource = directives.get("credential_source");
  return (
    credentialSource !== undefined &&
    credentialSource !== "Ec2InstanceMetadata" &&
    credentialSource !== "EcsContainer"
  );
}

async function resolveCredentialContext(
  init: DefaultProviderInit,
  options: BedrockCredentialProviderOptions | undefined,
): Promise<CredentialResolutionContext> {
  const credentialsPath = resolveAwsFilePath(
    init.filepath ?? process.env.AWS_SHARED_CREDENTIALS_FILE,
    "credentials",
  );
  const configPath = resolveAwsFilePath(
    init.configFilepath ?? process.env.AWS_CONFIG_FILE,
    "config",
  );
  const tokenFilePath = process.env.AWS_WEB_IDENTITY_TOKEN_FILE;
  const readOptional = (filePath: string) => readFile(filePath).catch(() => null);
  const [credentialsBytes, configBytes, tokenBytes] = await Promise.all([
    readOptional(credentialsPath),
    readOptional(configPath),
    tokenFilePath ? readOptional(tokenFilePath) : Promise.resolve(null),
  ]);
  const explicitProfile =
    init.profile || options?.callerClientConfig?.profile || process.env.AWS_PROFILE || undefined;
  const effectiveProfile = explicitProfile ?? "default";
  const region =
    (configBytes !== null && configBytes.length > 0) || Boolean(process.env.AWS_ROLE_ARN)
      ? await resolveRegionKey(init, options)
      : "";
  const hash = createHash("sha256");
  hash.update(
    JSON.stringify({
      profile: explicitProfile,
      region,
      credentialsPath,
      configPath,
      ec2MetadataV1Disabled: init.ec2MetadataV1Disabled ?? false,
      ssoStartUrl: init.ssoStartUrl,
      ssoAccountId: init.ssoAccountId,
      ssoRegion: init.ssoRegion,
      ssoRoleName: init.ssoRoleName,
      ssoSession: init.ssoSession,
      env: CREDENTIAL_ENV_KEYS.map((key) => process.env[key] ?? null),
    }),
  );
  for (const bytes of [credentialsBytes, configBytes, tokenBytes]) {
    if (bytes === null) {
      hash.update("\0missing");
    } else {
      hash.update(`\0len:${bytes.length}:`);
      hash.update(bytes);
    }
  }
  const directives = resolveEffectiveProfileDirectives(
    effectiveProfile,
    credentialsBytes,
    configBytes,
  );
  const hasInitSso = Boolean(
    init.ssoStartUrl || init.ssoAccountId || init.ssoRegion || init.ssoRoleName || init.ssoSession,
  );
  const hasWebIdentityEnv = Boolean(
    process.env.AWS_WEB_IDENTITY_TOKEN_FILE && process.env.AWS_ROLE_ARN,
  );
  const hasStaticEnvCreds =
    !explicitProfile && Boolean(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY);
  const skipMetadataRetry =
    hasNonMetadataProfileDirective(directives) ||
    hasInitSso ||
    hasWebIdentityEnv ||
    hasStaticEnvCreds;
  return {
    key: hash.digest("hex"),
    skipMetadataRetry,
    canUsePersistentMetadataCache: !skipMetadataRetry && !directives.has("role_arn"),
  };
}

function isUnexpired(credentials: AwsCredentialIdentity, now: number): boolean {
  return !(credentials.expiration instanceof Date) || credentials.expiration.getTime() > now;
}

function needsPreExpiryRefresh(credentials: AwsCredentialIdentity, now: number): boolean {
  return (
    credentials.expiration instanceof Date &&
    credentials.expiration.getTime() - now < REFRESH_WINDOW_MS
  );
}

function isCacheableMetadataCredential(credentials: AwsCredentialIdentity): boolean {
  if (!(credentials.expiration instanceof Date)) {
    return false;
  }
  const source = asOptionalRecord(asOptionalRecord(credentials)?.$source);
  if (!source) {
    return true;
  }
  return Object.keys(source).every((key) => REMOTE_METADATA_CREDENTIAL_SOURCES.has(key));
}

function canRetryCredentialError(error: unknown, skipMetadataRetry: boolean): boolean {
  if (skipMetadataRetry) {
    return false;
  }
  const imdsDisabled = process.env.AWS_EC2_METADATA_DISABLED;
  if (
    imdsDisabled &&
    imdsDisabled !== "false" &&
    !process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI &&
    !process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI
  ) {
    return false;
  }
  return (
    error instanceof Error &&
    error.name === "CredentialsProviderError" &&
    error.message === "Could not load credentials from any providers"
  );
}

async function resolveDefaultProviderWithRetry(
  defaultProviderFn: typeof defaultProvider,
  init: DefaultProviderInit,
  options: BedrockCredentialProviderOptions | undefined,
  policy: BedrockRetryPolicy,
  skipMetadataRetry: boolean,
): Promise<AwsCredentialIdentity> {
  const startedAt = performance.now();
  const timeout = init.timeout ?? IMDS_TIMEOUT_MS;
  const providerInit: DefaultProviderInit = {
    ...init,
    ignoreCache: true,
    timeout,
    maxRetries: init.maxRetries ?? 0,
  };
  let lastError: unknown;
  for (let attempt = 0; attempt < policy.maxAttempts; attempt += 1) {
    try {
      // Fresh chain per attempt resets Smithy's IMDSv2 token state so token PUT retries cleanly.
      return await defaultProviderFn(providerInit)(options);
    } catch (error) {
      lastError = error;
      if (attempt + 1 >= policy.maxAttempts || !canRetryCredentialError(error, skipMetadataRetry)) {
        throw error;
      }
      const delayMs = IMDS_RETRY_BASE_DELAY_MS * 2 ** attempt;
      if (performance.now() - startedAt + delayMs + timeout > policy.maxWindowMs) {
        throw error;
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delayMs);
      });
    }
  }
  throw lastError;
}

async function resolveSharedBedrockCredentials(
  init: DefaultProviderInit,
  options: BedrockCredentialProviderOptions | undefined,
  policy: BedrockRetryPolicy,
): Promise<AwsCredentialIdentity | null> {
  const defaultProviderFn = await loadDefaultProvider();
  if (!defaultProviderFn) {
    return null;
  }
  if (
    init.mfaCodeProvider ||
    init.roleAssumer ||
    init.roleAssumerWithWebIdentity ||
    init.clientConfig ||
    init.clientPlugins
  ) {
    return await resolveDefaultProviderWithRetry(defaultProviderFn, init, options, policy, true);
  }
  const { key, skipMetadataRetry, canUsePersistentMetadataCache } = await resolveCredentialContext(
    init,
    options,
  );
  const existing = sharedCredentialCache.get(key);
  const cached = existing?.credentials;
  const now = Date.now();
  const forceRefresh = options?.forceRefresh === true;
  const needsRefresh = cached ? needsPreExpiryRefresh(cached, now) : false;
  if (
    canUsePersistentMetadataCache &&
    cached &&
    !forceRefresh &&
    isUnexpired(cached, now) &&
    (!needsRefresh ||
      (existing.nextRefreshAttemptAt !== undefined && now < existing.nextRefreshAttemptAt))
  ) {
    return cached;
  }
  let entry = existing;
  if (!entry) {
    if (sharedCredentialCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = sharedCredentialCache.keys().next().value;
      if (oldestKey !== undefined) {
        sharedCredentialCache.delete(oldestKey);
      }
    }
    entry = { inFlight: new Map() };
    sharedCredentialCache.set(key, entry);
  }
  const timeout = init.timeout ?? IMDS_TIMEOUT_MS;
  const maxRetries = init.maxRetries ?? 0;
  const inFlightKey = `${policy.name}:${policy.maxAttempts}:${policy.maxWindowMs}:${timeout}:${maxRetries}`;
  let refreshPromise = entry.inFlight.get(inFlightKey);
  if (refreshPromise === undefined) {
    const activeRefresh = resolveDefaultProviderWithRetry(
      defaultProviderFn,
      init,
      options,
      policy,
      skipMetadataRetry,
    )
      .then((fresh) => {
        if (canUsePersistentMetadataCache && isCacheableMetadataCredential(fresh)) {
          entry.credentials = fresh;
          entry.nextRefreshAttemptAt = undefined;
        } else {
          entry.credentials = undefined;
          entry.nextRefreshAttemptAt = undefined;
        }
        return fresh;
      })
      .finally(() => {
        if (entry.inFlight.get(inFlightKey) === activeRefresh) {
          entry.inFlight.delete(inFlightKey);
        }
        if (
          !entry.credentials &&
          entry.inFlight.size === 0 &&
          sharedCredentialCache.get(key) === entry
        ) {
          sharedCredentialCache.delete(key);
        }
      });
    entry.inFlight.set(inFlightKey, activeRefresh);
    refreshPromise = activeRefresh;
  }
  try {
    return await refreshPromise;
  } catch (error) {
    const current = entry.credentials;
    const currentNow = Date.now();
    if (
      canUsePersistentMetadataCache &&
      !forceRefresh &&
      current &&
      isUnexpired(current, currentNow)
    ) {
      entry.nextRefreshAttemptAt = currentNow + REFRESH_FAILURE_COOLDOWN_MS;
      return current;
    }
    if (current && !isUnexpired(current, currentNow)) {
      entry.credentials = undefined;
      entry.nextRefreshAttemptAt = undefined;
    }
    if (
      !entry.credentials &&
      entry.inFlight.size === 0 &&
      sharedCredentialCache.get(key) === entry
    ) {
      sharedCredentialCache.delete(key);
    }
    throw error;
  }
}

export function bedrockCredentialDefaultProvider(init: DefaultProviderInit) {
  let clientCredentials: AwsCredentialIdentity | undefined;
  return async (options?: BedrockCredentialProviderOptions): Promise<AwsCredentialIdentity> => {
    const now = Date.now();
    if (
      options?.forceRefresh !== true &&
      clientCredentials &&
      isUnexpired(clientCredentials, now) &&
      !needsPreExpiryRefresh(clientCredentials, now)
    ) {
      return clientCredentials;
    }
    const credentials = await resolveSharedBedrockCredentials(init, options, RUNTIME_RETRY_POLICY);
    if (!credentials) {
      throw new Error("@aws-sdk/credential-provider-node is unavailable");
    }
    clientCredentials = credentials;
    return credentials;
  };
}

export function probeBedrockAwsCredentials(): Promise<AwsCredentialIdentity | null> {
  return resolveSharedBedrockCredentials({}, undefined, PROBE_RETRY_POLICY);
}

export function resolveBedrockRuntimeAuth(
  bearerToken?: string,
): Pick<
  BedrockRuntimeClientConfig,
  "credentialDefaultProvider" | "credentials" | "token" | "authSchemePreference"
> {
  const config: ReturnType<typeof resolveBedrockRuntimeAuth> = {
    credentialDefaultProvider: bedrockCredentialDefaultProvider,
  };
  if (process.env.AWS_BEDROCK_SKIP_AUTH === "1") {
    if (process.versions?.node || process.versions?.bun) {
      config.credentials = {
        accessKeyId: "dummy-access-key",
        secretAccessKey: "dummy-secret-key",
      };
    }
  } else {
    const token = bearerToken || process.env.AWS_BEARER_TOKEN_BEDROCK || undefined;
    if (token !== undefined) {
      config.token = { token };
      config.authSchemePreference = ["httpBearerAuth"];
    }
  }
  return config;
}
