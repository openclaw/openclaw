import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import type { BedrockRuntimeClientConfig } from "@aws-sdk/client-bedrock-runtime";
import type { DefaultProviderInit, defaultProvider } from "@aws-sdk/credential-provider-node";
import type { AwsCredentialIdentity } from "@smithy/types";

type BedrockCredentialProviderOptions = Parameters<ReturnType<typeof defaultProvider>>[0];
type BedrockRetryPolicy = { maxAttempts: number; maxWindowMs: number };
type CachedCredentialEntry = {
  credentials?: AwsCredentialIdentity;
  inFlight?: Promise<AwsCredentialIdentity>;
  nextRefreshAttemptAt?: number;
};

const REFRESH_WINDOW_MS = 5 * 60_000;
const REFRESH_FAILURE_COOLDOWN_MS = 30_000;
const MAX_CACHE_ENTRIES = 16;
const IMDS_TIMEOUT_MS = 2_000;
const IMDS_RETRY_BASE_DELAY_MS = 150;
const RUNTIME_RETRY_POLICY: BedrockRetryPolicy = { maxAttempts: 4, maxWindowMs: 10_000 };
const PROBE_RETRY_POLICY: BedrockRetryPolicy = { maxAttempts: 3, maxWindowMs: 4_500 };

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

async function buildCredentialCacheKey(
  init: DefaultProviderInit,
  options: BedrockCredentialProviderOptions | undefined,
): Promise<string> {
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
  const region =
    (configBytes !== null && configBytes.length > 0) || Boolean(process.env.AWS_ROLE_ARN)
      ? await resolveRegionKey(init, options)
      : "";
  const hash = createHash("sha256");
  hash.update(
    JSON.stringify({
      profile: init.profile ?? options?.callerClientConfig?.profile ?? process.env.AWS_PROFILE,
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
  return hash.digest("hex");
}

function isUnexpired(credentials: AwsCredentialIdentity, now: number): boolean {
  return !(credentials.expiration instanceof Date) || credentials.expiration.getTime() > now;
}

function canRetryCredentialError(error: unknown): boolean {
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
    (error.name === "CredentialsProviderError" ||
      error.name === "ProviderError" ||
      error.name === "InstanceMetadataV1FallbackError")
  );
}

async function resolveDefaultProviderWithRetry(
  defaultProviderFn: typeof defaultProvider,
  init: DefaultProviderInit,
  options: BedrockCredentialProviderOptions | undefined,
  policy: BedrockRetryPolicy,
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
      if (attempt + 1 >= policy.maxAttempts || !canRetryCredentialError(error)) {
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
    return await resolveDefaultProviderWithRetry(defaultProviderFn, init, options, policy);
  }
  const key = await buildCredentialCacheKey(init, options);
  const existing = sharedCredentialCache.get(key);
  const cached = existing?.credentials;
  const now = Date.now();
  const forceRefresh = options?.forceRefresh === true;
  const needsRefresh =
    cached?.expiration instanceof Date && cached.expiration.getTime() - now < REFRESH_WINDOW_MS;
  if (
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
    entry = {};
    sharedCredentialCache.set(key, entry);
  }
  if (entry.inFlight === undefined) {
    const refreshPromise = resolveDefaultProviderWithRetry(defaultProviderFn, init, options, policy)
      .then((fresh) => {
        entry.credentials = fresh;
        entry.nextRefreshAttemptAt = undefined;
        return fresh;
      })
      .finally(() => {
        if (entry.inFlight === refreshPromise) {
          entry.inFlight = undefined;
        }
        if (
          !entry.credentials &&
          entry.inFlight === undefined &&
          sharedCredentialCache.get(key) === entry
        ) {
          sharedCredentialCache.delete(key);
        }
      });
    entry.inFlight = refreshPromise;
  }
  try {
    return await entry.inFlight;
  } catch (error) {
    const current = entry.credentials;
    const currentNow = Date.now();
    if (!forceRefresh && current && isUnexpired(current, currentNow)) {
      entry.nextRefreshAttemptAt = currentNow + REFRESH_FAILURE_COOLDOWN_MS;
      return current;
    }
    if (current && !isUnexpired(current, currentNow)) {
      entry.credentials = undefined;
      entry.nextRefreshAttemptAt = undefined;
    }
    if (
      !entry.credentials &&
      entry.inFlight === undefined &&
      sharedCredentialCache.get(key) === entry
    ) {
      sharedCredentialCache.delete(key);
    }
    throw error;
  }
}

/** Keep shared-file refresh and bounded IMDSv2 recovery on the chain signing Bedrock requests. */
export function bedrockCredentialDefaultProvider(init: DefaultProviderInit) {
  // Load credentials lazily so discovery/registration and bearer-token requests do
  // not resolve AWS credentials.
  return async (options?: BedrockCredentialProviderOptions): Promise<AwsCredentialIdentity> => {
    const credentials = await resolveSharedBedrockCredentials(init, options, RUNTIME_RETRY_POLICY);
    if (!credentials) {
      throw new Error("@aws-sdk/credential-provider-node is unavailable");
    }
    return credentials;
  };
}

/** Probe AWS credentials using the shared Bedrock cache and bounded IMDSv2 retry budget. */
export function probeBedrockAwsCredentials(): Promise<AwsCredentialIdentity | null> {
  return resolveSharedBedrockCredentials({}, undefined, PROBE_RETRY_POLICY);
}

/** Preserve explicit proxy and bearer authentication ahead of the default AWS chain. */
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
