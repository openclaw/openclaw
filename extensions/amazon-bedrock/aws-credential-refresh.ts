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
  inFlight: Map<string, SharedFlight<AwsCredentialIdentity>>;
  nextRefreshAttemptAt?: number;
};
type SharedFlight<T> = {
  readonly signal: AbortSignal;
  join: (signal?: AbortSignal) => Promise<T>;
};
type ChainLink = "env" | "sso" | "ini" | "process" | "tokenFile" | "remote";
type AttemptOutcome =
  | { ok: true; credentials: AwsCredentialIdentity; pureEc2Imds: boolean }
  | { ok: false; error: unknown; retryable: boolean };

class NoOpLogger implements NonNullable<DefaultProviderInit["logger"]> {
  readonly #onDebug: (...content: unknown[]) => void;
  readonly #baseLogger?: DefaultProviderInit["logger"];

  constructor(
    onDebug: (...content: unknown[]) => void,
    baseLogger?: DefaultProviderInit["logger"],
  ) {
    this.#onDebug = onDebug;
    this.#baseLogger = baseLogger;
  }

  debug(...content: unknown[]): void {
    this.#onDebug(...content);
  }

  info(...content: unknown[]): void {
    this.#baseLogger?.info?.(...content);
  }

  warn(): void {}

  error(...content: unknown[]): void {
    this.#baseLogger?.error?.(...content);
  }
}
Object.defineProperty(NoOpLogger, "name", { value: "NoOpLogger" });

class JoinSharedImdsFlightError extends Error {
  readonly flight: Promise<AwsCredentialIdentity>;

  constructor(flight: Promise<AwsCredentialIdentity>) {
    super("Joining established EC2 IMDS credential lookup");
    this.name = "JoinSharedImdsFlightError";
    this.flight = flight;
  }
}

function getAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  return Object.assign(
    new Error(
      typeof signal.reason === "string" && signal.reason.length > 0
        ? signal.reason
        : "Request was aborted",
      signal.reason !== undefined ? { cause: signal.reason } : undefined,
    ),
    { name: "AbortError" },
  );
}

async function raceWithAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return await promise;
  }
  if (signal.aborted) {
    void promise.catch(() => {});
    throw getAbortError(signal);
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      void promise.catch(() => {});
      reject(getAbortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

function sleepWithAbortSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    });
  }
  if (signal.aborted) {
    return Promise.reject(getAbortError(signal));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(getAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function createSharedFlight<T>(
  run: (flightSignal: AbortSignal) => Promise<T>,
  onAbortAll?: () => void,
): SharedFlight<T> {
  const controller = new AbortController();
  let activeWaiters = 0;
  let settled = false;
  const promise = Promise.resolve()
    .then(() => run(controller.signal))
    .finally(() => {
      settled = true;
    });
  void promise.catch(() => {});

  return {
    signal: controller.signal,
    join(signal?: AbortSignal): Promise<T> {
      if (signal?.aborted) {
        return Promise.reject(getAbortError(signal));
      }
      activeWaiters += 1;
      let released = false;
      let onAbort: (() => void) | undefined;
      const releaseWaiter = () => {
        if (released) {
          return;
        }
        released = true;
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort);
        }
        activeWaiters -= 1;
      };
      if (!signal) {
        return promise.finally(releaseWaiter);
      }
      const abortPromise = new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          releaseWaiter();
          if (!settled && activeWaiters === 0 && !controller.signal.aborted) {
            onAbortAll?.();
            controller.abort(getAbortError(signal));
          }
          reject(getAbortError(signal));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
      return Promise.race([promise, abortPromise]).finally(releaseWaiter);
    },
  };
}

const REFRESH_WINDOW_MS = 5 * 60_000;
const REFRESH_FAILURE_COOLDOWN_MS = 30_000;
const MAX_CACHE_ENTRIES = 16;
const IMDS_TIMEOUT_MS = 2_000;
const PROBE_BYPASS_TIMEOUT_MS = 1_000;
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
  onEnterPureEc2Imds?: () => Promise<AwsCredentialIdentity> | undefined,
) {
  let activeLink: ChainLink | undefined;
  let iniConfigured = false;
  const skipped = new Set<ChainLink>();
  let reachedEc2Imds = false;
  let imdsTokenFallback = false;

  const onDebug = (...content: unknown[]) => {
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
      if (skipped.size === 5) {
        const existingFlight = onEnterPureEc2Imds?.();
        if (existingFlight) {
          throw new JoinSharedImdsFlightError(existingFlight);
        }
      }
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
  };

  // Preserve AWS SDK's NoOpLogger detection so conflicting AWS_PROFILE + env key warnings still reach console.warn.
  const logger: NonNullable<DefaultProviderInit["logger"]> =
    !baseLogger ||
    baseLogger.constructor?.name === "NoOpLogger" ||
    typeof baseLogger.warn !== "function"
      ? new NoOpLogger(onDebug, baseLogger)
      : {
          debug: onDebug,
          info: (...content: unknown[]) => {
            baseLogger.info?.(...content);
          },
          warn: (...content: unknown[]) => {
            baseLogger.warn?.(...content);
          },
          error: (...content: unknown[]) => {
            baseLogger.error?.(...content);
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
  signal?: AbortSignal,
  onEnterPureEc2Imds?: () => Promise<AwsCredentialIdentity> | undefined,
): Promise<AttemptOutcome> {
  if (signal?.aborted) {
    throw getAbortError(signal);
  }
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let imdsDeadlineExceeded = false;
  let rejectDeadline: ((error: unknown) => void) | undefined;
  const deadlinePromise = new Promise<never>((_resolve, reject) => {
    rejectDeadline = reject;
  });
  const onAbort = signal
    ? () => {
        rejectDeadline?.(getAbortError(signal));
      }
    : undefined;
  if (signal && onAbort) {
    signal.addEventListener("abort", onAbort, { once: true });
  }

  const observer = createSdkChainObserver(
    init.logger,
    () => {
      if (signal?.aborted) {
        throw getAbortError(signal);
      }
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
    },
    onEnterPureEc2Imds,
  );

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
    if (signal?.aborted) {
      throw getAbortError(signal);
    }
    if (error instanceof JoinSharedImdsFlightError) {
      throw error;
    }
    const retryable =
      observer.isPureEc2Imds() &&
      (imdsDeadlineExceeded || (observer.hasImdsTokenFallback() && isChainExhaustedError(error)));
    return { ok: false, error, retryable };
  } finally {
    if (deadlineTimer !== undefined) {
      clearTimeout(deadlineTimer);
    }
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

async function resolveDefaultProviderWithImdsRecovery(
  defaultProviderFn: typeof defaultProvider,
  init: DefaultProviderInit,
  options: BedrockCredentialProviderOptions | undefined,
  policy: BedrockRetryPolicy,
  signal?: AbortSignal,
  onEnterPureEc2Imds?: () => Promise<AwsCredentialIdentity> | undefined,
): Promise<{ credentials: AwsCredentialIdentity; pureEc2Imds: boolean }> {
  const startedAt = performance.now();
  const timeout = init.timeout ?? IMDS_TIMEOUT_MS;
  let lastError: unknown;
  for (let attempt = 0; attempt < policy.maxAttempts; attempt += 1) {
    if (signal?.aborted) {
      throw getAbortError(signal);
    }
    const remainingWindowMs = Math.max(1, policy.maxWindowMs - (performance.now() - startedAt));
    const outcome = await runProviderAttempt(
      defaultProviderFn,
      init,
      options,
      timeout,
      remainingWindowMs,
      signal,
      onEnterPureEc2Imds,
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
    await sleepWithAbortSignal(delayMs, signal);
  }
  throw lastError;
}

function getOrCreateCacheEntry(key: string): CachedCredentialEntry {
  const existing = sharedCredentialCache.get(key);
  if (existing) {
    return existing;
  }
  if (sharedCredentialCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = sharedCredentialCache.keys().next().value;
    if (oldestKey !== undefined) {
      sharedCredentialCache.delete(oldestKey);
    }
  }
  const entry: CachedCredentialEntry = { inFlight: new Map() };
  sharedCredentialCache.set(key, entry);
  return entry;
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
  signal?: AbortSignal,
): Promise<AwsCredentialIdentity | null> {
  if (signal?.aborted) {
    throw getAbortError(signal);
  }
  const defaultProviderFn = await raceWithAbortSignal(
    (loadCredentialProvider ?? loadDefaultProvider)(),
    signal,
  );
  if (signal?.aborted) {
    throw getAbortError(signal);
  }
  if (!defaultProviderFn) {
    return null;
  }
  const explicitProfile =
    init.profile || options?.callerClientConfig?.profile || process.env.AWS_PROFILE || undefined;
  if (shouldBypassSharedImdsCache(init, explicitProfile)) {
    const bypassInit =
      policy.name === "probe"
        ? { timeout: PROBE_BYPASS_TIMEOUT_MS, maxRetries: 0, ...init, ignoreCache: true }
        : { ...init, ignoreCache: true };
    return await raceWithAbortSignal(defaultProviderFn(bypassInit)(options), signal);
  }
  const key = await raceWithAbortSignal(
    resolveImdsCacheKey(init, options, explicitProfile),
    signal,
  );
  if (signal?.aborted) {
    throw getAbortError(signal);
  }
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
  const timeout = init.timeout ?? IMDS_TIMEOUT_MS;
  const maxRetries = init.maxRetries ?? 0;
  const inFlightKey = `${policy.name}:${policy.maxAttempts}:${policy.maxWindowMs}:${timeout}:${maxRetries}`;
  let refreshFlight = existing?.inFlight.get(inFlightKey);
  if (refreshFlight?.signal.aborted) {
    refreshFlight = undefined;
  }
  let registeredEntry: CachedCredentialEntry | undefined;
  if (refreshFlight === undefined) {
    const removeRegisteredFlight = () => {
      if (registeredEntry) {
        if (registeredEntry.inFlight.get(inFlightKey) === activeFlight) {
          registeredEntry.inFlight.delete(inFlightKey);
        }
        pruneCacheEntryIfEmpty(key, registeredEntry);
      }
    };
    const activeFlight: SharedFlight<AwsCredentialIdentity> = createSharedFlight(
      async (flightSignal) => {
        if (flightSignal.aborted) {
          throw getAbortError(flightSignal);
        }
        try {
          const { credentials, pureEc2Imds } = await resolveDefaultProviderWithImdsRecovery(
            defaultProviderFn,
            init,
            options,
            policy,
            flightSignal,
            () => {
              if (flightSignal.aborted) {
                throw getAbortError(flightSignal);
              }
              const currentEntry = sharedCredentialCache.get(key);
              const inFlight = currentEntry?.inFlight.get(inFlightKey);
              if (inFlight && inFlight !== activeFlight && !inFlight.signal.aborted) {
                const joined = inFlight.join(flightSignal);
                void joined.catch(() => {});
                return joined;
              }
              const entry = currentEntry ?? getOrCreateCacheEntry(key);
              entry.inFlight.set(inFlightKey, activeFlight);
              registeredEntry = entry;
              return undefined;
            },
          );
          if (pureEc2Imds && isCacheableEc2ImdsCredential(credentials)) {
            const entry = registeredEntry ?? getOrCreateCacheEntry(key);
            entry.credentials = credentials;
            entry.nextRefreshAttemptAt = undefined;
          } else if (registeredEntry) {
            registeredEntry.credentials = undefined;
            registeredEntry.nextRefreshAttemptAt = undefined;
          }
          return credentials;
        } catch (error: unknown) {
          if (error instanceof JoinSharedImdsFlightError) {
            return await error.flight;
          }
          throw error;
        } finally {
          removeRegisteredFlight();
        }
      },
      removeRegisteredFlight,
    );
    refreshFlight = activeFlight;
  }
  try {
    return await refreshFlight.join(signal);
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    const entry = registeredEntry ?? sharedCredentialCache.get(key);
    const current = entry?.credentials;
    const currentNow = Date.now();
    if (entry && !forceRefresh && current && isUnexpired(current, currentNow)) {
      entry.nextRefreshAttemptAt = currentNow + REFRESH_FAILURE_COOLDOWN_MS;
      return current;
    }
    if (entry && current && !isUnexpired(current, currentNow)) {
      entry.credentials = undefined;
      entry.nextRefreshAttemptAt = undefined;
    }
    if (entry) {
      pruneCacheEntryIfEmpty(key, entry);
    }
    throw error;
  }
}

function createClientCredentialDefaultProvider(
  init: DefaultProviderInit,
  resolveRuntime?: (
    options: BedrockCredentialProviderOptions | undefined,
  ) => Promise<AwsCredentialIdentity | null>,
  signal?: AbortSignal,
) {
  let clientCredentials: AwsCredentialIdentity | undefined;
  return async (options?: BedrockCredentialProviderOptions): Promise<AwsCredentialIdentity> => {
    if (signal?.aborted) {
      throw getAbortError(signal);
    }
    if (
      options?.forceRefresh !== true &&
      clientCredentials &&
      isUnexpired(clientCredentials, Date.now())
    ) {
      return clientCredentials;
    }
    const credentials = resolveRuntime
      ? await resolveRuntime(options)
      : await resolveSharedBedrockCredentials(
          init,
          options,
          RUNTIME_RETRY_POLICY,
          undefined,
          signal,
        );
    if (!credentials) {
      throw new Error("@aws-sdk/credential-provider-node is unavailable");
    }
    clientCredentials = credentials;
    return credentials;
  };
}

export function bedrockCredentialDefaultProvider(init: DefaultProviderInit) {
  return createClientCredentialDefaultProvider(init);
}

export function createBedrockCredentialDefaultProvider(
  signal?: AbortSignal,
): typeof bedrockCredentialDefaultProvider {
  if (!signal) {
    return bedrockCredentialDefaultProvider;
  }
  return (init: DefaultProviderInit) =>
    createClientCredentialDefaultProvider(init, undefined, signal);
}

export function createBedrockEmbeddingCredentialDefaultProvider(): (
  signal?: AbortSignal,
) => typeof bedrockCredentialDefaultProvider {
  const inFlight = new Map<string, SharedFlight<AwsCredentialIdentity | null>>();
  return (signal?: AbortSignal) => (init: DefaultProviderInit) =>
    createClientCredentialDefaultProvider(
      init,
      (options) => {
        if (signal?.aborted) {
          return Promise.reject(getAbortError(signal));
        }
        const flightKey = options?.forceRefresh === true ? "force" : "default";
        let pending = inFlight.get(flightKey);
        if (pending?.signal.aborted) {
          pending = undefined;
        }
        if (pending === undefined) {
          const removePending = () => {
            if (inFlight.get(flightKey) === active) {
              inFlight.delete(flightKey);
            }
          };
          const active: SharedFlight<AwsCredentialIdentity | null> = createSharedFlight(
            (flightSignal) =>
              resolveSharedBedrockCredentials(
                init,
                options,
                RUNTIME_RETRY_POLICY,
                undefined,
                flightSignal,
              ).finally(removePending),
            removePending,
          );
          inFlight.set(flightKey, active);
          pending = active;
        }
        return pending.join(signal);
      },
      signal,
    );
}

export function probeBedrockAwsCredentials(
  loadCredentialProvider?: BedrockDefaultCredentialProviderLoader,
): Promise<AwsCredentialIdentity | null> {
  return resolveSharedBedrockCredentials({}, undefined, PROBE_RETRY_POLICY, loadCredentialProvider);
}

export function resolveBedrockRuntimeAuth(
  bearerToken?: string,
  signal?: AbortSignal,
): Pick<
  BedrockRuntimeClientConfig,
  "credentialDefaultProvider" | "credentials" | "token" | "authSchemePreference"
> {
  const config: ReturnType<typeof resolveBedrockRuntimeAuth> = {
    credentialDefaultProvider: createBedrockCredentialDefaultProvider(signal),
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
