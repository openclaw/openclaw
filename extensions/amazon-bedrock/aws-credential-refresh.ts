import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { readFile } from "node:fs/promises";
import type { ClientRequest } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import type { BedrockRuntimeClientConfig } from "@aws-sdk/client-bedrock-runtime";
import type { DefaultProviderInit, defaultProvider } from "@aws-sdk/credential-provider-node";
import type { AwsCredentialIdentity } from "@smithy/types";

const METADATA_REFRESH_WINDOW_MS = 300_000;
const METADATA_RETRY_DELAYS_MS = [150, 300] as const;
const IMDS_DEFAULT_TIMEOUT_MS = 2_000;
const NON_EC2_REMOTE_DEFAULT_TIMEOUT_MS = 1_000;
const MAX_METADATA_CACHE_ENTRIES = 16;
const IMDS_TOKEN_PATH = "/latest/api/token";
const IMDS_CREDENTIALS_PATH = "/latest/meta-data/iam/security-credentials/";
const TRANSIENT_SOCKET_CODES = new Set([
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "EAI_AGAIN",
]);
const TRANSIENT_SOCKET_MESSAGE_RE = /socket hang up|econnreset|etimedout/i;
const CACHE_KEY_ENV_NAMES =
  "AWS_PROFILE,AWS_DEFAULT_PROFILE,AWS_ACCESS_KEY_ID,AWS_SECRET_ACCESS_KEY,AWS_SESSION_TOKEN,AWS_SHARED_CREDENTIALS_FILE,AWS_CONFIG_FILE,AWS_WEB_IDENTITY_TOKEN_FILE,AWS_ROLE_ARN,AWS_ROLE_SESSION_NAME,AWS_EC2_METADATA_DISABLED,AWS_EC2_METADATA_SERVICE_ENDPOINT,AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE,AWS_EC2_METADATA_V1_DISABLED,AWS_CONTAINER_CREDENTIALS_RELATIVE_URI,AWS_CONTAINER_CREDENTIALS_FULL_URI,HOME,USERPROFILE,HOMEPATH,HOMEDRIVE".split(
    ",",
  );

type CachedMetadataEntry = { credentials: AwsCredentialIdentity; expiresAtMs: number };

type ImdsRequestOutcome = {
  abortedByCaller?: boolean;
  completedRoleCredentials200?: boolean;
  errorCode?: string;
  errorMessage?: string;
  path: string;
  statusCode?: number;
  timedOut?: boolean;
  truncated?: boolean;
};

type AttemptObservation = {
  childProcessAttempt: boolean;
  nonImdsHttpAttempt: boolean;
  outcomes: ImdsRequestOutcome[];
  signal?: AbortSignal;
  timeoutMs: number;
};

class SdkAttemptFailure extends Error {
  constructor(
    readonly originalError: unknown,
    readonly transientImds: boolean,
  ) {
    super("SDK credential attempt failed");
  }
}

const observationStorage = new AsyncLocalStorage<AttemptObservation>();
const trackedRequests = new WeakMap<ClientRequest, ImdsRequestOutcome>();
const sharedImdsCache = new Map<string, CachedMetadataEntry>();
const warmRefreshInFlight = new Map<string, Promise<AwsCredentialIdentity>>();
let activeObserverCount = 0;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isClientRequestLike(value: unknown): value is ClientRequest {
  return (
    isRecord(value) &&
    typeof value.path === "string" &&
    typeof value.once === "function" &&
    typeof value.emit === "function" &&
    typeof value.destroy === "function"
  );
}

function isContainerMetadataEnv(): boolean {
  return Boolean(
    process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ||
    process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI,
  );
}

function isEc2MetadataDisabledEnv(): boolean {
  const disabled = process.env.AWS_EC2_METADATA_DISABLED;
  return Boolean(disabled && disabled !== "false");
}

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  const message =
    typeof signal.reason === "string" && signal.reason.length > 0
      ? signal.reason
      : "This operation was aborted";
  return Object.assign(new Error(message), { name: "AbortError" });
}

function onChildProcessCreated() {
  const obs = observationStorage.getStore();
  if (obs) {
    obs.childProcessAttempt = true;
  }
}

function onHttpClientRequestCreated(message: unknown) {
  const obs = observationStorage.getStore();
  if (!obs || !isRecord(message) || !isClientRequestLike(message.request)) {
    return;
  }
  const request = message.request;
  const isImds =
    !isContainerMetadataEnv() &&
    (request.path === IMDS_TOKEN_PATH || request.path.startsWith(IMDS_CREDENTIALS_PATH));
  if (!isImds) {
    obs.nonImdsHttpAttempt = true;
    return;
  }

  const outcome: ImdsRequestOutcome = { path: request.path };
  obs.outcomes.push(outcome);
  trackedRequests.set(request, outcome);
  request.once("timeout", () => {
    outcome.timedOut = true;
  });

  request.once("response", (res) => {
    outcome.statusCode = res.statusCode;
    const isRoleCredPath =
      request.path.startsWith(IMDS_CREDENTIALS_PATH) &&
      request.path.length > IMDS_CREDENTIALS_PATH.length;
    const bodyDeadline = setTimeout(() => {
      if (!res.complete && !outcome.truncated) {
        outcome.timedOut = true;
        request.emit(
          "error",
          Object.assign(new Error("IMDS response body timed out"), { code: "ETIMEDOUT" }),
        );
        request.destroy();
      }
    }, obs.timeoutMs);
    bodyDeadline.unref();

    const settleIncomplete = (reason: string) => {
      clearTimeout(bodyDeadline);
      if (!outcome.truncated) {
        outcome.truncated = true;
        request.emit("error", Object.assign(new Error(reason), { code: "ECONNRESET" }));
        request.destroy();
      }
    };

    res.once("end", () => {
      clearTimeout(bodyDeadline);
      if (res.complete && isRoleCredPath && res.statusCode === 200) {
        outcome.completedRoleCredentials200 = true;
      } else if (!res.complete) {
        settleIncomplete("IMDS response truncated");
      }
    });
    res.once("aborted", () => settleIncomplete("IMDS response aborted"));
    res.once("close", () => {
      clearTimeout(bodyDeadline);
      if (!res.complete) {
        settleIncomplete("IMDS response closed prematurely");
      }
    });
  });

  const { signal } = obs;
  if (signal) {
    const abortRequest = () => {
      outcome.abortedByCaller = true;
      request.destroy(createAbortError(signal));
    };
    if (signal.aborted) {
      abortRequest();
      return;
    }
    signal.addEventListener("abort", abortRequest, { once: true });
    request.once("close", () => signal.removeEventListener("abort", abortRequest));
  }
}

function onHttpClientRequestError(message: unknown) {
  if (!isRecord(message) || !isClientRequestLike(message.request)) {
    return;
  }
  const outcome = trackedRequests.get(message.request);
  if (!outcome) {
    return;
  }
  if (isRecord(message.error) && typeof message.error.code === "string") {
    outcome.errorCode = message.error.code;
  } else if (message.error instanceof Error) {
    outcome.errorMessage = message.error.message;
  }
}

async function withAttemptObservation<T>(
  obs: AttemptObservation,
  run: () => Promise<T>,
): Promise<T> {
  if (activeObserverCount === 0) {
    subscribe("child_process", onChildProcessCreated);
    subscribe("http.client.request.created", onHttpClientRequestCreated);
    subscribe("http.client.request.error", onHttpClientRequestError);
  }
  activeObserverCount += 1;
  try {
    return await observationStorage.run(obs, run);
  } finally {
    activeObserverCount -= 1;
    if (activeObserverCount === 0) {
      unsubscribe("child_process", onChildProcessCreated);
      unsubscribe("http.client.request.created", onHttpClientRequestCreated);
      unsubscribe("http.client.request.error", onHttpClientRequestError);
    }
  }
}

function isTransientOutcome(outcome: ImdsRequestOutcome): boolean {
  if (outcome.abortedByCaller) {
    return false;
  }
  if (outcome.truncated || outcome.timedOut) {
    return true;
  }
  if (outcome.statusCode !== undefined) {
    return (
      outcome.statusCode === 408 ||
      outcome.statusCode === 429 ||
      (outcome.statusCode >= 500 && outcome.statusCode <= 599)
    );
  }
  if (outcome.errorCode !== undefined) {
    return TRANSIENT_SOCKET_CODES.has(outcome.errorCode);
  }
  return (
    outcome.errorMessage !== undefined && TRANSIENT_SOCKET_MESSAGE_RE.test(outcome.errorMessage)
  );
}

function hasRetryableImdsFailure(obs: AttemptObservation): boolean {
  if (obs.signal?.aborted || obs.childProcessAttempt || obs.nonImdsHttpAttempt) {
    return false;
  }
  const last = obs.outcomes.at(-1);
  if (!last) {
    return false;
  }
  if (isTransientOutcome(last)) {
    return true;
  }
  if (last.path.startsWith(IMDS_CREDENTIALS_PATH) && last.statusCode === 401) {
    const tokenOutcome = obs.outcomes.findLast((entry) => entry.path === IMDS_TOKEN_PATH);
    return Boolean(
      tokenOutcome && (tokenOutcome.statusCode === 200 || isTransientOutcome(tokenOutcome)),
    );
  }
  return false;
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createAbortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function hashFileOrMissing(filePath: string): Promise<string> {
  try {
    return createHash("sha256")
      .update(await readFile(filePath))
      .digest("hex");
  } catch {
    return "missing";
  }
}

async function resolveEc2CacheKey(init: DefaultProviderInit): Promise<string> {
  const home =
    process.env.HOME ||
    process.env.USERPROFILE ||
    (process.env.HOMEPATH ? `${process.env.HOMEDRIVE ?? ""}${process.env.HOMEPATH}` : "") ||
    homedir();
  const expand = (p: string) => (p.startsWith("~/") ? path.join(home, p.slice(2)) : p);
  const credentialsPath = expand(
    init.filepath ||
      process.env.AWS_SHARED_CREDENTIALS_FILE ||
      path.join(home, ".aws", "credentials"),
  );
  const configPath = expand(
    init.configFilepath || process.env.AWS_CONFIG_FILE || path.join(home, ".aws", "config"),
  );
  const [credentialsDigest, configDigest] = await Promise.all([
    hashFileOrMissing(credentialsPath),
    hashFileOrMissing(configPath),
  ]);
  return createHash("sha256")
    .update(
      JSON.stringify([
        CACHE_KEY_ENV_NAMES.map((key) => process.env[key] ?? null),
        init.profile || process.env.AWS_PROFILE || null,
        credentialsPath,
        configPath,
        init.ssoStartUrl ?? null,
        init.ssoAccountId ?? null,
        init.ssoRegion ?? null,
        init.ssoRoleName ?? null,
        init.ssoSession ?? null,
        init.ec2MetadataV1Disabled ?? null,
        credentialsDigest,
        configDigest,
      ]),
    )
    .digest("hex");
}

function setSharedImdsCache(key: string, entry: CachedMetadataEntry): void {
  if (sharedImdsCache.has(key)) {
    sharedImdsCache.delete(key);
  } else if (sharedImdsCache.size >= MAX_METADATA_CACHE_ENTRIES) {
    const oldest = sharedImdsCache.keys().next().value;
    if (oldest !== undefined) {
      sharedImdsCache.delete(oldest);
    }
  }
  sharedImdsCache.set(key, entry);
}

async function runSdkChainWithImdsRetry(
  init: DefaultProviderInit,
  args: Parameters<ReturnType<typeof defaultProvider>>,
  signal?: AbortSignal,
) {
  const { defaultProvider } = await import("@aws-sdk/credential-provider-node");
  const nonEc2Remote = isContainerMetadataEnv() || isEc2MetadataDisabledEnv();
  const timeoutMs =
    init.timeout ?? (nonEc2Remote ? NON_EC2_REMOTE_DEFAULT_TIMEOUT_MS : IMDS_DEFAULT_TIMEOUT_MS);
  const maxRetries = init.maxRetries ?? 0;

  for (let attempt = 0; ; attempt += 1) {
    if (signal?.aborted) {
      throw new SdkAttemptFailure(createAbortError(signal), false);
    }
    const obs: AttemptObservation = {
      childProcessAttempt: false,
      nonImdsHttpAttempt: false,
      outcomes: [],
      signal,
      timeoutMs,
    };
    try {
      const provider = defaultProvider({
        ...init,
        ignoreCache: true,
        timeout: timeoutMs,
        maxRetries,
      });
      const credentials = await withAttemptObservation(obs, () => provider(...args));
      const directEc2Imds =
        !obs.childProcessAttempt &&
        !obs.nonImdsHttpAttempt &&
        obs.outcomes.some((entry) => entry.completedRoleCredentials200);
      const rawExpiration =
        (credentials as { originalExpiration?: unknown }).originalExpiration ??
        credentials.expiration;
      const expiresAtMs = rawExpiration instanceof Date ? rawExpiration.getTime() : undefined;
      return { credentials, directEc2Imds, expiresAtMs };
    } catch (error) {
      if (signal?.aborted) {
        throw new SdkAttemptFailure(createAbortError(signal), false);
      }
      const transientImds = hasRetryableImdsFailure(obs);
      const delayMs = METADATA_RETRY_DELAYS_MS[attempt];
      if (!transientImds || delayMs === undefined) {
        throw new SdkAttemptFailure(error, transientImds);
      }
      await abortableDelay(delayMs, signal);
    }
  }
}

function canUseSharedImdsCache(init: DefaultProviderInit): boolean {
  return (
    !isContainerMetadataEnv() &&
    !isEc2MetadataDisabledEnv() &&
    !init.roleAssumer &&
    !init.roleAssumerWithWebIdentity &&
    !init.mfaCodeProvider &&
    !init.clientConfig &&
    !init.clientPlugins
  );
}

/** Keep shared-file refresh on the chain that actually signs the Bedrock request. */
export function bedrockCredentialDefaultProvider(init: DefaultProviderInit, signal?: AbortSignal) {
  let closureInFlight: Promise<AwsCredentialIdentity> | undefined;

  return async (
    ...args: Parameters<ReturnType<typeof defaultProvider>>
  ): Promise<AwsCredentialIdentity> => {
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    if (!canUseSharedImdsCache(init)) {
      closureInFlight ??= runSdkChainWithImdsRetry(init, args, signal)
        .then((res) => res.credentials)
        .catch((err) => {
          throw err instanceof SdkAttemptFailure ? err.originalError : err;
        })
        .finally(() => {
          closureInFlight = undefined;
        });
      return await closureInFlight;
    }

    const cacheKey = await resolveEc2CacheKey(init);
    let cached = sharedImdsCache.get(cacheKey);
    const now = Date.now();
    if (cached && cached.expiresAtMs - METADATA_REFRESH_WINDOW_MS > now) {
      return cached.credentials;
    }
    if (cached && cached.expiresAtMs <= now) {
      sharedImdsCache.delete(cacheKey);
      cached = undefined;
    }

    if (cached) {
      const fallback = cached;
      let refresh = warmRefreshInFlight.get(cacheKey);
      if (!refresh) {
        const run = runSdkChainWithImdsRetry(init, args)
          .then((result) => {
            if (
              result.directEc2Imds &&
              result.expiresAtMs !== undefined &&
              result.expiresAtMs > Date.now()
            ) {
              setSharedImdsCache(cacheKey, {
                credentials: result.credentials,
                expiresAtMs: result.expiresAtMs,
              });
            } else {
              sharedImdsCache.delete(cacheKey);
            }
            return result.credentials;
          })
          .catch((failure) => {
            if (
              failure instanceof SdkAttemptFailure &&
              failure.transientImds &&
              fallback.expiresAtMs > Date.now()
            ) {
              return fallback.credentials;
            }
            sharedImdsCache.delete(cacheKey);
            throw failure instanceof SdkAttemptFailure ? failure.originalError : failure;
          })
          .finally(() => {
            if (warmRefreshInFlight.get(cacheKey) === run) {
              warmRefreshInFlight.delete(cacheKey);
            }
          });
        warmRefreshInFlight.set(cacheKey, run);
        refresh = run;
      }
      return await raceWithAbort(refresh, signal);
    }

    closureInFlight ??= runSdkChainWithImdsRetry(init, args, signal)
      .then((result) => {
        if (
          result.directEc2Imds &&
          result.expiresAtMs !== undefined &&
          result.expiresAtMs > Date.now()
        ) {
          setSharedImdsCache(cacheKey, {
            credentials: result.credentials,
            expiresAtMs: result.expiresAtMs,
          });
        }
        return result.credentials;
      })
      .catch((failure) => {
        throw failure instanceof SdkAttemptFailure ? failure.originalError : failure;
      })
      .finally(() => {
        closureInFlight = undefined;
      });
    return await closureInFlight;
  };
}

/** Preserve explicit proxy and bearer authentication ahead of the default AWS chain. */
export function resolveBedrockRuntimeAuth(
  bearerToken?: string,
  signal?: AbortSignal,
): Pick<
  BedrockRuntimeClientConfig,
  "credentialDefaultProvider" | "credentials" | "token" | "authSchemePreference"
> {
  const config: ReturnType<typeof resolveBedrockRuntimeAuth> = {
    credentialDefaultProvider: signal
      ? (init) => bedrockCredentialDefaultProvider(init, signal)
      : bedrockCredentialDefaultProvider,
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
