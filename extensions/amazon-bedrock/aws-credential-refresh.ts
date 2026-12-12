import { AsyncLocalStorage } from "node:async_hooks";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import type { ClientRequest } from "node:http";
import type { BedrockRuntimeClientConfig } from "@aws-sdk/client-bedrock-runtime";
import type { DefaultProviderInit, defaultProvider } from "@aws-sdk/credential-provider-node";

type AwsCredentialProvider = ReturnType<typeof defaultProvider>;
type AwsCredentials = Awaited<ReturnType<AwsCredentialProvider>>;

const CREDENTIAL_RETRY_DELAYS_MS = [200, 600] as const;

const IMDS_TOKEN_PATH = "/latest/api/token";
const IMDS_CREDENTIALS_PATH_PREFIX = "/latest/meta-data/iam/security-credentials/";
const TRANSIENT_IMDS_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "EAI_AGAIN",
]);
const TRANSIENT_IMDS_ERROR_MESSAGE = /socket hang up|econnreset|etimedout/i;

const TRANSIENT_CREDENTIAL_ERROR =
  /imds|metadata (?:token|credentials|service)|econnreset|etimedout|timed out|timeout/i;
const PERMANENT_CREDENTIAL_ERROR =
  /mfa|multi-?factor|sso|session .*expired|expired.*session|profile .*not found|profile .*does not exist|missing credentials|assume ?role|accessdenied|invalidclienttokenid|unrecognizedclient|reauthenticate|please log ?in/i;
const EXHAUSTED_CREDENTIAL_CHAIN = /could not load credentials from any providers/i;

const UNCONFIGURED_PROVIDER_ERRORS = [
  /^AWS_PROFILE is set, skipping fromEnv provider\.$/,
  /^Unable to find environment variable credentials\.$/,
  /^Skipping SSO provider in default chain /,
  /^Could not resolve credentials using profile: \[.*\] in configuration\/credentials file\(s\)\.$/,
  /^Profile .* could not be found in shared credentials file\.$/,
  /^Profile .* did not contain credential_process\.$/,
  /^Web identity configuration not specified$/,
  /^AWS_EC2_METADATA_V1_DISABLED not set in env, checking config file next\.$/,
  /^EC2 Instance Metadata Service access disabled$/,
  /^Could not load credentials from any providers$/,
];

type SdkLogger = NonNullable<DefaultProviderInit["logger"]>;

type ImdsRequestOutcome = {
  path: string;
  statusCode?: number;
  errorCode?: string;
  errorMessage?: string;
  timedOut?: boolean;
};

type ImdsAttemptObservation = {
  inInstanceMetadata: boolean;
  outcomes: ImdsRequestOutcome[];
  signal?: AbortSignal;
};

const imdsObservationStorage = new AsyncLocalStorage<ImdsAttemptObservation>();
const trackedImdsRequests = new WeakMap<ClientRequest, ImdsRequestOutcome>();
let activeImdsObserverCount = 0;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isClientRequestLike(value: unknown): value is ClientRequest {
  return (
    isRecord(value) &&
    typeof value.path === "string" &&
    typeof value.once === "function" &&
    typeof value.destroy === "function"
  );
}

function isImdsRequestPath(requestPath: string): boolean {
  return requestPath === IMDS_TOKEN_PATH || requestPath.startsWith(IMDS_CREDENTIALS_PATH_PREFIX);
}

function isTransientHttpStatus(statusCode: number): boolean {
  return statusCode === 408 || statusCode === 429 || (statusCode >= 500 && statusCode <= 599);
}

function isTransientImdsOutcome(outcome: ImdsRequestOutcome): boolean {
  if (outcome.statusCode !== undefined) {
    return isTransientHttpStatus(outcome.statusCode);
  }
  if (outcome.timedOut) {
    return true;
  }
  if (outcome.errorCode !== undefined) {
    return TRANSIENT_IMDS_ERROR_CODES.has(outcome.errorCode);
  }
  if (outcome.errorMessage !== undefined) {
    return TRANSIENT_IMDS_ERROR_MESSAGE.test(outcome.errorMessage);
  }
  return false;
}

function hasRetryableImdsFailure(outcomes: readonly ImdsRequestOutcome[]): boolean {
  const last = outcomes.at(-1);
  if (!last) {
    return false;
  }
  if (isTransientImdsOutcome(last)) {
    return true;
  }
  if (last.path.startsWith(IMDS_CREDENTIALS_PATH_PREFIX) && last.statusCode === 401) {
    const tokenOutcome = outcomes.findLast((outcome) => outcome.path === IMDS_TOKEN_PATH);
    return Boolean(
      tokenOutcome && (tokenOutcome.statusCode === 200 || isTransientImdsOutcome(tokenOutcome)),
    );
  }
  return false;
}

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  const error = new Error(
    typeof signal.reason === "string" && signal.reason.length > 0
      ? signal.reason
      : "Request aborted",
  );
  error.name = "AbortError";
  return error;
}

function onHttpClientRequestCreated(message: unknown) {
  const observation = imdsObservationStorage.getStore();
  if (!observation || !observation.inInstanceMetadata || !isRecord(message)) {
    return;
  }
  const request = message.request;
  if (!isClientRequestLike(request) || !isImdsRequestPath(request.path)) {
    return;
  }
  const outcome: ImdsRequestOutcome = { path: request.path };
  observation.outcomes.push(outcome);
  trackedImdsRequests.set(request, outcome);
  request.once("response", (response) => {
    outcome.statusCode = response.statusCode;
  });
  request.once("timeout", () => {
    outcome.timedOut = true;
  });
  const { signal } = observation;
  if (signal) {
    if (signal.aborted) {
      request.destroy(createAbortError(signal));
      return;
    }
    const onAbort = () => {
      request.destroy(createAbortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    request.once("close", () => {
      signal.removeEventListener("abort", onAbort);
    });
  }
}

function onHttpClientRequestError(message: unknown) {
  if (!isRecord(message) || !isClientRequestLike(message.request)) {
    return;
  }
  const outcome = trackedImdsRequests.get(message.request);
  if (!outcome) {
    return;
  }
  const error = message.error;
  if (isRecord(error) && typeof error.code === "string") {
    outcome.errorCode = error.code;
  } else if (error instanceof Error) {
    outcome.errorMessage = error.message;
  }
}

async function withImdsAttemptObservation<T>(
  observation: ImdsAttemptObservation,
  run: () => Promise<T>,
): Promise<T> {
  if (activeImdsObserverCount === 0) {
    subscribe("http.client.request.created", onHttpClientRequestCreated);
    subscribe("http.client.request.error", onHttpClientRequestError);
  }
  activeImdsObserverCount += 1;
  try {
    return await imdsObservationStorage.run(observation, run);
  } finally {
    activeImdsObserverCount -= 1;
    if (activeImdsObserverCount === 0) {
      unsubscribe("http.client.request.created", onHttpClientRequestCreated);
      unsubscribe("http.client.request.error", onHttpClientRequestError);
    }
  }
}

function createCredentialChainObserver(baseLogger?: SdkLogger, signal?: AbortSignal) {
  let inRemoteProvider = false;
  let earlierProviderFailed = false;
  const observation: ImdsAttemptObservation = {
    inInstanceMetadata: false,
    outcomes: [],
    signal,
  };

  const observeDebug = (content: unknown[]) => {
    const first = content[0];
    if (first === "@aws-sdk/credential-provider-node - defaultProvider::remoteProvider") {
      inRemoteProvider = true;
      return;
    }
    if (first === "@aws-sdk/credential-provider-node - remoteProvider::fromInstanceMetadata") {
      observation.inInstanceMetadata = true;
      return;
    }
    if (!inRemoteProvider && typeof first === "string") {
      const detail = /^@smithy\/property-provider (?:->|\(!\)) (.*)$/s.exec(first)?.[1];
      if (
        detail !== undefined &&
        !UNCONFIGURED_PROVIDER_ERRORS.some((pattern) => pattern.test(detail))
      ) {
        earlierProviderFailed = true;
      }
    }
  };

  const logger: SdkLogger = {
    trace(...content) {
      baseLogger?.trace?.(...content);
    },
    debug(...content) {
      observeDebug(content);
      baseLogger?.debug?.(...content);
    },
    info(...content) {
      baseLogger?.info?.(...content);
    },
    warn(...content) {
      if (baseLogger) {
        baseLogger.warn(...content);
      } else {
        console.warn(...content);
      }
    },
    error(...content) {
      baseLogger?.error?.(...content);
    },
  };
  if (baseLogger) {
    const proto: unknown = Object.getPrototypeOf(baseLogger);
    if (proto !== null && typeof proto === "object") {
      Object.setPrototypeOf(logger, proto);
    }
  }

  return {
    logger,
    observation,
    reset() {
      inRemoteProvider = false;
      earlierProviderFailed = false;
      observation.inInstanceMetadata = false;
      observation.outcomes.length = 0;
    },
    shouldRetryExhaustedChain() {
      return !earlierProviderFailed && hasRetryableImdsFailure(observation.outcomes);
    },
  };
}

export function isTransientCredentialError(error: unknown): boolean {
  if (isRecord(error) && typeof error.statusCode === "number") {
    return isTransientHttpStatus(error.statusCode);
  }
  const message = error instanceof Error ? error.message : String(error);
  if (PERMANENT_CREDENTIAL_ERROR.test(message)) {
    return false;
  }
  if (EXHAUSTED_CREDENTIAL_CHAIN.test(message)) {
    return false;
  }
  return (
    TRANSIENT_CREDENTIAL_ERROR.test(message) ||
    (isRecord(error) && "name" in error && error.name === "TimeoutError")
  );
}

export type CredentialRetryPolicy = {
  signal?: AbortSignal;
  beginAttempt?: () => void;
  shouldRetryExhaustedChain?: () => boolean;
};

function shouldRetryCredentialError(error: unknown, policy: CredentialRetryPolicy): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (EXHAUSTED_CREDENTIAL_CHAIN.test(message)) {
    return policy.shouldRetryExhaustedChain?.() ?? false;
  }
  return isTransientCredentialError(error);
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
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

export async function resolveBedrockCredentialsWithRetry(
  provider: AwsCredentialProvider,
  args: Parameters<AwsCredentialProvider>,
  delays: readonly number[] = CREDENTIAL_RETRY_DELAYS_MS,
  policy: CredentialRetryPolicy = {},
): Promise<AwsCredentials> {
  const { signal } = policy;
  for (let attempt = 0; ; attempt += 1) {
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    policy.beginAttempt?.();
    try {
      return await provider(...args);
    } catch (error) {
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      const retryDelayMs = delays[attempt];
      if (retryDelayMs === undefined || !shouldRetryCredentialError(error, policy)) {
        throw error;
      }
      await delay(retryDelayMs, signal);
    }
  }
}

/** Keep shared-file refresh on the chain that actually signs the Bedrock request. */
export function bedrockCredentialDefaultProvider(init: DefaultProviderInit, signal?: AbortSignal) {
  // Load credentials lazily so discovery/registration and bearer-token requests do
  // not resolve AWS credentials. Each SDK client retains its own normal chain cache.
  let provider: AwsCredentialProvider | undefined;
  let observer: ReturnType<typeof createCredentialChainObserver> | undefined;
  let pending: Promise<AwsCredentials> | undefined;
  return async (...args: Parameters<AwsCredentialProvider>): Promise<AwsCredentials> => {
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    const { defaultProvider } = await import("@aws-sdk/credential-provider-node");
    if (!provider || !observer) {
      observer = createCredentialChainObserver(init.logger, signal);
      provider = defaultProvider({ ...init, ignoreCache: true, logger: observer.logger });
    }
    const attemptObserver = observer;
    const activeProvider = provider;
    pending ??= resolveBedrockCredentialsWithRetry(
      (...callArgs) =>
        withImdsAttemptObservation(attemptObserver.observation, () => activeProvider(...callArgs)),
      args,
      CREDENTIAL_RETRY_DELAYS_MS,
      {
        signal,
        beginAttempt: attemptObserver.reset,
        shouldRetryExhaustedChain: attemptObserver.shouldRetryExhaustedChain,
      },
    ).finally(() => {
      pending = undefined;
    });
    return await pending;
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
