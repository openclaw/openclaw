import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import type { BedrockRuntimeClientConfig } from "@aws-sdk/client-bedrock-runtime";
import type { DefaultProviderInit, defaultProvider } from "@aws-sdk/credential-provider-node";
import type { AwsCredentialIdentity } from "@smithy/types";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

export type BedrockDefaultCredentialProviderLoader = () => Promise<typeof defaultProvider | null>;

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
type ChainLink = "env" | "sso" | "ini" | "process" | "tokenFile" | "remote";
type AttemptOutcome =
  | { ok: true; credentials: AwsCredentialIdentity; pureEc2Imds: boolean }
  | { ok: false; error: unknown; retryable: boolean };

const REFRESH_WINDOW_MS = 5 * 60_000;
const REFRESH_FAILURE_COOLDOWN_MS = 30_000;
const MAX_CACHE_ENTRIES = 16;
const IMDS_TIMEOUT_MS = 2_000;
const IMDS_ATTEMPT_GRACE_MS = 500;
const IMDS_RETRY_BASE_DELAY_MS = 150;
const RUNTIME_RETRY_POLICY: BedrockRetryPolicy = {
  name: "runtime",
  maxAttempts: 4,
  maxWindowMs: 10_000,
};
const PROBE_RETRY_POLICY: BedrockRetryPolicy = {
  name: "probe",
  maxAttempts: 3,
  maxWindowMs: 6_000,
};

const IMDS_CONTEXT_ENV_KEYS = [
  "AWS_PROFILE",
  "AWS_SHARED_CREDENTIALS_FILE",
  "AWS_CONFIG_FILE",
  "AWS_EC2_METADATA_V1_DISABLED",
  "AWS_EC2_METADATA_SERVICE_ENDPOINT",
  "AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE",
  "HOME",
  "USERPROFILE",
  "HOMEPATH",
  "HOMEDRIVE",
] as const;

const CHAIN_LINK_BY_LOG: Record<string, ChainLink> = {
  "@aws-sdk/credential-provider-node - defaultProvider::fromEnv": "env",
  "@aws-sdk/credential-provider-node - defaultProvider::fromSSO": "sso",
  "@aws-sdk/credential-provider-node - defaultProvider::fromIni": "ini",
  "@aws-sdk/credential-provider-node - defaultProvider::fromProcess": "process",
  "@aws-sdk/credential-provider-node - defaultProvider::fromTokenFile": "tokenFile",
  "@aws-sdk/credential-provider-node - defaultProvider::remoteProvider": "remote",
};

const sharedCredentialCache = new Map<string, CachedCredentialEntry>();
const bypassInFlight = new Map<string, Promise<AwsCredentialIdentity>>();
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
  if (typeof config?.region === "string") {
    return config.region;
  }
  if (typeof config?.region === "function") {
    const value = await config.region().catch(() => "");
    return typeof value === "string" ? value : "";
  }
  return undefined;
}

function hasCustomProviderHooks(init: DefaultProviderInit): boolean {
  return Boolean(
    init.mfaCodeProvider ||
    init.roleAssumer ||
    init.roleAssumerWithWebIdentity ||
    init.clientConfig ||
    init.clientPlugins,
  );
}

function shouldBypassSharedImdsCache(
  init: DefaultProviderInit,
  explicitProfile: string | undefined,
): boolean {
  const imdsDisabled = process.env.AWS_EC2_METADATA_DISABLED;
  return Boolean(
    hasCustomProviderHooks(init) ||
    init.ssoStartUrl ||
    init.ssoAccountId ||
    init.ssoRegion ||
    init.ssoRoleName ||
    init.ssoSession ||
    process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ||
    process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI ||
    (imdsDisabled && imdsDisabled !== "false") ||
    (process.env.AWS_WEB_IDENTITY_TOKEN_FILE && process.env.AWS_ROLE_ARN) ||
    (!explicitProfile && process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY),
  );
}

async function resolveRegionHint(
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

async function resolveBypassInFlight(
  defaultProviderFn: typeof defaultProvider,
  init: DefaultProviderInit,
  options: BedrockCredentialProviderOptions | undefined,
  explicitProfile: string | undefined,
): Promise<AwsCredentialIdentity> {
  if (hasCustomProviderHooks(init)) {
    return await defaultProviderFn({ ...init, ignoreCache: true })(options);
  }
  const region = await resolveRegionHint(init, options);
  const bypassKey = JSON.stringify([
    explicitProfile ?? "",
    region,
    init.filepath ?? process.env.AWS_SHARED_CREDENTIALS_FILE ?? "",
    init.configFilepath ?? process.env.AWS_CONFIG_FILE ?? "",
    process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ?? "",
    process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI ?? "",
    process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE ?? "",
    process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN ?? "",
    process.env.AWS_WEB_IDENTITY_TOKEN_FILE ?? "",
    process.env.AWS_ROLE_ARN ?? "",
    process.env.AWS_ACCESS_KEY_ID ?? "",
    process.env.AWS_EC2_METADATA_DISABLED ?? "",
    init.ssoStartUrl ?? "",
    init.ssoAccountId ?? "",
    init.ssoRegion ?? "",
    init.ssoRoleName ?? "",
    init.ssoSession ?? "",
    options?.forceRefresh === true,
  ]);
  let pending = bypassInFlight.get(bypassKey);
  if (pending === undefined) {
    const active = defaultProviderFn({ ...init, ignoreCache: true })(options).finally(() => {
      if (bypassInFlight.get(bypassKey) === active) {
        bypassInFlight.delete(bypassKey);
      }
    });
    bypassInFlight.set(bypassKey, active);
    pending = active;
  }
  return await pending;
}

async function resolveImdsCacheKey(
  init: DefaultProviderInit,
  options: BedrockCredentialProviderOptions | undefined,
  explicitProfile: string | undefined,
): Promise<string> {
  const credentialsPath = resolveAwsFilePath(
    init.filepath ?? process.env.AWS_SHARED_CREDENTIALS_FILE,
    "credentials",
  );
  const configPath = resolveAwsFilePath(
    init.configFilepath ?? process.env.AWS_CONFIG_FILE,
    "config",
  );
  const readOptional = (filePath: string) => readFile(filePath).catch(() => null);
  const [credentialsBytes, configBytes] = await Promise.all([
    readOptional(credentialsPath),
    readOptional(configPath),
  ]);
  const region =
    configBytes !== null && configBytes.length > 0 ? await resolveRegionHint(init, options) : "";
  const hash = createHash("sha256");
  hash.update(
    JSON.stringify({
      profile: explicitProfile,
      region,
      credentialsPath,
      configPath,
      ec2MetadataV1Disabled: init.ec2MetadataV1Disabled ?? false,
      env: IMDS_CONTEXT_ENV_KEYS.map((key) => process.env[key] ?? null),
    }),
  );
  for (const bytes of [credentialsBytes, configBytes]) {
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

function needsPreExpiryRefresh(credentials: AwsCredentialIdentity, now: number): boolean {
  return (
    credentials.expiration instanceof Date &&
    credentials.expiration.getTime() - now < REFRESH_WINDOW_MS
  );
}

function isCacheableEc2ImdsCredential(credentials: AwsCredentialIdentity): boolean {
  if (!(credentials.expiration instanceof Date)) {
    return false;
  }
  const source = asOptionalRecord(asOptionalRecord(credentials)?.$source);
  return !source || Object.keys(source).every((key) => key === "CREDENTIALS_IMDS");
}

function isChainExhaustedError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === "CredentialsProviderError" &&
    error.message === "Could not load credentials from any providers"
  );
}

function createSdkChainObserver(
  baseLogger: DefaultProviderInit["logger"],
  onEnterEc2Imds: () => void,
) {
  let activeLink: ChainLink | undefined;
  let iniConfigured = false;
  const skipped = new Set<ChainLink>();
  let reachedEc2Imds = false;
  let imdsTokenFallback = false;

  const logger: NonNullable<DefaultProviderInit["logger"]> = {
    debug: (...content: unknown[]) => {
      baseLogger?.debug?.(...content);
      const first = typeof content[0] === "string" ? content[0] : "";
      const nextLink = CHAIN_LINK_BY_LOG[first];
      if (nextLink) {
        activeLink = nextLink;
        if (nextLink === "ini") {
          iniConfigured = false;
        }
        return;
      }
      if (first === "@aws-sdk/credential-provider-node - remoteProvider::fromInstanceMetadata") {
        reachedEc2Imds = true;
        onEnterEc2Imds();
      } else if (
        first === "AWS SDK Instance Metadata" &&
        content[1] === "using v1 fallback (initial)"
      ) {
        imdsTokenFallback = true;
      } else if (
        (activeLink === undefined || activeLink === "env") &&
        (first.includes("AWS_PROFILE is set, skipping fromEnv provider.") ||
          first.includes("Unable to find environment variable credentials."))
      ) {
        skipped.add("env");
      } else if (
        activeLink === "sso" &&
        first.includes("Skipping SSO provider in default chain (inputs do not include SSO fields).")
      ) {
        skipped.add("sso");
      } else if (activeLink === "ini") {
        if (first === "@aws-sdk/credential-provider-ini - fromIni") {
          return;
        }
        if (!iniConfigured && first.includes("Could not resolve credentials using profile:")) {
          skipped.add("ini");
        } else {
          iniConfigured = true;
        }
      } else if (
        activeLink === "process" &&
        (first.includes("did not contain credential_process.") ||
          first.includes("could not be found in shared credentials file."))
      ) {
        skipped.add("process");
      } else if (
        activeLink === "tokenFile" &&
        first.includes("Web identity configuration not specified")
      ) {
        skipped.add("tokenFile");
      }
    },
    info: (...content: unknown[]) => {
      baseLogger?.info?.(...content);
    },
    warn: (...content: unknown[]) => {
      baseLogger?.warn?.(...content);
    },
    error: (...content: unknown[]) => {
      baseLogger?.error?.(...content);
    },
  };

  return {
    logger,
    isPureEc2Imds: () => reachedEc2Imds && skipped.size === 5,
    hasImdsTokenFallback: () => imdsTokenFallback,
  };
}

async function runProviderAttempt(
  defaultProviderFn: typeof defaultProvider,
  init: DefaultProviderInit,
  options: BedrockCredentialProviderOptions | undefined,
  timeout: number,
  remainingWindowMs: number,
): Promise<AttemptOutcome> {
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let imdsDeadlineExceeded = false;
  let rejectDeadline: ((error: Error) => void) | undefined;
  const deadlinePromise = new Promise<never>((_resolve, reject) => {
    rejectDeadline = reject;
  });

  const observer = createSdkChainObserver(init.logger, () => {
    if (deadlineTimer !== undefined) {
      return;
    }
    const imdsBudgetMs = Math.max(
      1,
      Math.min(remainingWindowMs, timeout + Math.min(timeout, IMDS_ATTEMPT_GRACE_MS)),
    );
    deadlineTimer = setTimeout(() => {
      imdsDeadlineExceeded = true;
      rejectDeadline?.(new Error("Timed out waiting for EC2 instance metadata service response"));
    }, imdsBudgetMs);
  });

  // Fresh chain per attempt resets Smithy's IMDSv2 token state so token PUT retries cleanly.
  const attemptPromise = defaultProviderFn({
    ...init,
    logger: observer.logger,
    ignoreCache: true,
    timeout,
    maxRetries: init.maxRetries ?? 0,
  })(options);
  void attemptPromise.catch(() => {});

  try {
    const credentials = await Promise.race([attemptPromise, deadlinePromise]);
    return {
      ok: true,
      credentials,
      pureEc2Imds: observer.isPureEc2Imds(),
    };
  } catch (error) {
    const retryable =
      observer.isPureEc2Imds() &&
      (imdsDeadlineExceeded || (observer.hasImdsTokenFallback() && isChainExhaustedError(error)));
    return { ok: false, error, retryable };
  } finally {
    if (deadlineTimer !== undefined) {
      clearTimeout(deadlineTimer);
    }
  }
}

async function resolveDefaultProviderWithImdsRecovery(
  defaultProviderFn: typeof defaultProvider,
  init: DefaultProviderInit,
  options: BedrockCredentialProviderOptions | undefined,
  policy: BedrockRetryPolicy,
): Promise<{ credentials: AwsCredentialIdentity; pureEc2Imds: boolean }> {
  const startedAt = performance.now();
  const timeout = init.timeout ?? IMDS_TIMEOUT_MS;
  let lastError: unknown;
  for (let attempt = 0; attempt < policy.maxAttempts; attempt += 1) {
    const remainingWindowMs = Math.max(1, policy.maxWindowMs - (performance.now() - startedAt));
    const outcome = await runProviderAttempt(
      defaultProviderFn,
      init,
      options,
      timeout,
      remainingWindowMs,
    );
    if (outcome.ok) {
      return {
        credentials: outcome.credentials,
        pureEc2Imds: outcome.pureEc2Imds,
      };
    }
    lastError = outcome.error;
    if (attempt + 1 >= policy.maxAttempts || !outcome.retryable) {
      throw outcome.error;
    }
    const delayMs = IMDS_RETRY_BASE_DELAY_MS * 2 ** attempt;
    if (performance.now() - startedAt + delayMs + timeout > policy.maxWindowMs) {
      throw outcome.error;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, delayMs);
    });
  }
  throw lastError;
}

function pruneCacheEntryIfEmpty(key: string, entry: CachedCredentialEntry): void {
  if (!entry.credentials && entry.inFlight.size === 0 && sharedCredentialCache.get(key) === entry) {
    sharedCredentialCache.delete(key);
  }
}

async function resolveSharedBedrockCredentials(
  init: DefaultProviderInit,
  options: BedrockCredentialProviderOptions | undefined,
  policy: BedrockRetryPolicy,
  loadCredentialProvider?: BedrockDefaultCredentialProviderLoader,
): Promise<AwsCredentialIdentity | null> {
  const defaultProviderFn = await (loadCredentialProvider ?? loadDefaultProvider)();
  if (!defaultProviderFn) {
    return null;
  }
  if (loadCredentialProvider) {
    const { credentials } = await resolveDefaultProviderWithImdsRecovery(
      defaultProviderFn,
      init,
      options,
      policy,
    );
    return credentials;
  }
  const explicitProfile =
    init.profile || options?.callerClientConfig?.profile || process.env.AWS_PROFILE || undefined;
  if (shouldBypassSharedImdsCache(init, explicitProfile)) {
    return await resolveBypassInFlight(defaultProviderFn, init, options, explicitProfile);
  }
  const key = await resolveImdsCacheKey(init, options, explicitProfile);
  const existing = sharedCredentialCache.get(key);
  const cached = existing?.credentials;
  const now = Date.now();
  const forceRefresh = options?.forceRefresh === true;
  const needsRefresh = cached ? needsPreExpiryRefresh(cached, now) : false;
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
    entry = { inFlight: new Map() };
    sharedCredentialCache.set(key, entry);
  }
  const timeout = init.timeout ?? IMDS_TIMEOUT_MS;
  const maxRetries = init.maxRetries ?? 0;
  const inFlightKey = `${policy.name}:${policy.maxAttempts}:${policy.maxWindowMs}:${timeout}:${maxRetries}`;
  let refreshPromise = entry.inFlight.get(inFlightKey);
  if (refreshPromise === undefined) {
    const activeRefresh = resolveDefaultProviderWithImdsRecovery(
      defaultProviderFn,
      init,
      options,
      policy,
    )
      .then(({ credentials, pureEc2Imds }) => {
        entry.credentials =
          pureEc2Imds && isCacheableEc2ImdsCredential(credentials) ? credentials : undefined;
        entry.nextRefreshAttemptAt = undefined;
        return credentials;
      })
      .finally(() => {
        if (entry.inFlight.get(inFlightKey) === activeRefresh) {
          entry.inFlight.delete(inFlightKey);
        }
        pruneCacheEntryIfEmpty(key, entry);
      });
    entry.inFlight.set(inFlightKey, activeRefresh);
    refreshPromise = activeRefresh;
  }
  try {
    return await refreshPromise;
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
    pruneCacheEntryIfEmpty(key, entry);
    throw error;
  }
}

export function bedrockCredentialDefaultProvider(init: DefaultProviderInit) {
  let clientCredentials: AwsCredentialIdentity | undefined;
  return async (options?: BedrockCredentialProviderOptions): Promise<AwsCredentialIdentity> => {
    if (
      options?.forceRefresh !== true &&
      clientCredentials &&
      isUnexpired(clientCredentials, Date.now())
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

export function probeBedrockAwsCredentials(
  loadCredentialProvider?: BedrockDefaultCredentialProviderLoader,
): Promise<AwsCredentialIdentity | null> {
  return resolveSharedBedrockCredentials({}, undefined, PROBE_RETRY_POLICY, loadCredentialProvider);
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
