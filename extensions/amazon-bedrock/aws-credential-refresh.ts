import { AsyncLocalStorage } from "node:async_hooks";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import type { ClientRequest } from "node:http";
import type { BedrockRuntimeClientConfig } from "@aws-sdk/client-bedrock-runtime";
import type { DefaultProviderInit, defaultProvider } from "@aws-sdk/credential-provider-node";

type AwsCredentialProvider = ReturnType<typeof defaultProvider>;
type AwsCredentials = Awaited<ReturnType<AwsCredentialProvider>>;

const CREDENTIAL_RETRY_DELAYS_MS = [200, 600] as const;

const IMDS_TOKEN_PATH = "/latest/api/token";
const IMDS_TOKEN_HEADER = "x-aws-ec2-metadata-token";
const IMDS_CREDENTIALS_PATH_PREFIX = "/latest/meta-data/iam/security-credentials/";
const IMDS_ENDPOINT_ENV = "AWS_EC2_METADATA_SERVICE_ENDPOINT";
const IMDS_DEFAULT_HOSTS = new Set(["169.254.169.254", "[fd00:ec2::254]"]);
const TRANSIENT_IMDS_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "EAI_AGAIN",
]);
const TRANSIENT_IMDS_ERROR_MESSAGE =
  /socket hang up|econnreset|etimedout|timed out|timeout|aborted/i;

const TRANSIENT_CREDENTIAL_ERROR =
  /imds|metadata (?:token|credentials|service)|econnreset|etimedout|timed out|timeout/i;
const PERMANENT_CREDENTIAL_ERROR =
  /mfa|multi-?factor|sso|session .*expired|expired.*session|profile .*not found|profile .*does not exist|missing credentials|assume ?role|accessdenied|invalidclienttokenid|unrecognizedclient|reauthenticate|please log ?in/i;
const EXHAUSTED_CREDENTIAL_CHAIN = /could not load credentials from any providers/i;

const INSTANCE_METADATA_PROVIDER_ERROR = /instance metadata service/i;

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
  completed?: boolean;
  aborted?: boolean;
  errorCode?: string;
  errorMessage?: string;
  timedOut?: boolean;
};

type ImdsAttemptObservation = {
  inRemoteProvider: boolean;
  earlierProviderFailed: boolean;
  inInstanceMetadata: boolean;
  ec2MetadataBackedProvider: boolean;
  providerStage?: string;
  metadataTokenRequested: boolean;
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
    typeof value.method === "string" &&
    typeof value.once === "function" &&
    typeof value.destroy === "function" &&
    typeof value.getHeader === "function"
  );
}

function isImdsRequestPath(requestPath: string): boolean {
  return requestPath === IMDS_TOKEN_PATH || requestPath.startsWith(IMDS_CREDENTIALS_PATH_PREFIX);
}

function imdsHostHeader(request: ClientRequest): string | undefined {
  const header = request.getHeader("host");
  return typeof header === "string" && header.length > 0 ? header.trim().toLowerCase() : undefined;
}

function isMetadataEndpointHost(host: string): boolean {
  const bare = host.replace(/:80$/, "");
  if (IMDS_DEFAULT_HOSTS.has(bare)) {
    return true;
  }
  const configured = process.env[IMDS_ENDPOINT_ENV]?.trim();
  if (!configured) {
    return false;
  }
  try {
    return host === new URL(configured).host.toLowerCase();
  } catch {
    return false;
  }
}

function isImdsRequest(request: ClientRequest, observation: ImdsAttemptObservation): boolean {
  if (!isImdsRequestPath(request.path)) {
    return false;
  }
  if (request.path === IMDS_TOKEN_PATH) {
    return request.method === "PUT";
  }
  const token = request.getHeader(IMDS_TOKEN_HEADER);
  if (typeof token === "string" && token.length > 0) {
    return true;
  }
  if (observation.metadataTokenRequested) {
    return true;
  }
  const host = imdsHostHeader(request);
  // A matching endpoint host is not proof of metadata traffic: a container endpoint
  // can reuse the same host, so only the instance-metadata provider's own requests
  // may become retry evidence.
  return observation.inInstanceMetadata && host !== undefined && isMetadataEndpointHost(host);
}

function isTransientHttpStatus(statusCode: number): boolean {
  return statusCode === 408 || statusCode === 429 || (statusCode >= 500 && statusCode <= 599);
}

function recordOutcomeError(outcome: ImdsRequestOutcome, error: unknown) {
  if (isRecord(error) && error.name === "TimeoutError") {
    outcome.timedOut = true;
  }
  if (isRecord(error) && typeof error.code === "string") {
    outcome.errorCode = error.code;
  } else if (error instanceof Error) {
    outcome.errorMessage = error.message;
  }
}

function hasTransientImdsError(outcome: ImdsRequestOutcome): boolean {
  if (outcome.errorCode !== undefined) {
    return TRANSIENT_IMDS_ERROR_CODES.has(outcome.errorCode);
  }
  if (outcome.errorMessage !== undefined) {
    return TRANSIENT_IMDS_ERROR_MESSAGE.test(outcome.errorMessage);
  }
  return false;
}

function isTransientImdsOutcome(outcome: ImdsRequestOutcome): boolean {
  if (outcome.statusCode !== undefined) {
    if (isTransientHttpStatus(outcome.statusCode)) {
      return true;
    }
    if (outcome.statusCode >= 200 && outcome.statusCode < 300) {
      return Boolean(outcome.timedOut || outcome.aborted || hasTransientImdsError(outcome));
    }
    return false;
  }
  return Boolean(outcome.timedOut || outcome.aborted || hasTransientImdsError(outcome));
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
  if (!observation || !isRecord(message)) {
    return;
  }
  const request = message.request;
  if (!isClientRequestLike(request) || !isImdsRequest(request, observation)) {
    return;
  }
  if (request.path === IMDS_TOKEN_PATH) {
    observation.metadataTokenRequested = true;
  }
  const outcome: ImdsRequestOutcome = { path: request.path };
  observation.outcomes.push(outcome);
  trackedImdsRequests.set(request, outcome);
  const settleTruncatedResponse = (cause: unknown) => {
    if (outcome.aborted || outcome.completed) {
      return;
    }
    outcome.aborted = true;
    recordOutcomeError(outcome, cause);
    const error = cause instanceof Error ? cause : new Error("IMDS response was cut short");
    if (!request.destroyed) {
      request.destroy(error);
      return;
    }
    if (request.listenerCount("error") > 0) {
      request.emit("error", error);
    }
  };
  request.once("response", (response) => {
    outcome.statusCode = response.statusCode;
    response.once("end", () => {
      outcome.completed = true;
    });
    response.once("aborted", () => {
      settleTruncatedResponse(new Error("IMDS response was cut short"));
    });
    response.once("error", settleTruncatedResponse);
  });
  request.once("timeout", () => {
    outcome.timedOut = true;
  });
  const { signal } = observation;
  if (signal) {
    if (signal.aborted) {
      outcome.aborted = true;
      request.destroy(createAbortError(signal));
      return;
    }
    const onAbort = () => {
      outcome.aborted = true;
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
  recordOutcomeError(outcome, message.error);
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

function createImdsAttemptObservation(signal?: AbortSignal): ImdsAttemptObservation {
  return {
    inRemoteProvider: false,
    earlierProviderFailed: false,
    inInstanceMetadata: false,
    ec2MetadataBackedProvider: false,
    providerStage: undefined,
    metadataTokenRequested: false,
    outcomes: [],
    signal,
  };
}

function enterProviderStage(observation: ImdsAttemptObservation, stage: string) {
  if (observation.providerStage === stage) {
    return;
  }
  observation.providerStage = stage;
  observation.metadataTokenRequested = false;
  observation.ec2MetadataBackedProvider = false;
}

function observeProviderStage(observation: ImdsAttemptObservation, first: unknown): boolean {
  if (typeof first !== "string") {
    return false;
  }
  const defaultProviderPrefix = "@aws-sdk/credential-provider-node - defaultProvider::";
  if (first.startsWith(defaultProviderPrefix)) {
    enterProviderStage(observation, first.slice(defaultProviderPrefix.length));
    return true;
  }
  if (first === "@aws-sdk/credential-provider-node - remoteProvider::fromInstanceMetadata") {
    enterProviderStage(observation, "remoteProvider:instanceMetadata");
    return true;
  }
  if (
    first === "@aws-sdk/credential-provider-node - remoteProvider::fromHttp/fromContainerMetadata"
  ) {
    enterProviderStage(observation, "remoteProvider:container");
    observation.outcomes.length = 0;
    return true;
  }
  return false;
}

function createCredentialChainLogger(baseLogger?: SdkLogger): SdkLogger {
  const observeDebug = (content: unknown[]) => {
    const observation = imdsObservationStorage.getStore();
    if (!observation) {
      return;
    }
    const first = content[0];
    if (observeProviderStage(observation, first)) {
      if (first === "@aws-sdk/credential-provider-node - defaultProvider::remoteProvider") {
        observation.inRemoteProvider = true;
      }
      if (first === "@aws-sdk/credential-provider-node - remoteProvider::fromInstanceMetadata") {
        observation.inInstanceMetadata = true;
      }
      return;
    }
    if (first === "@aws-sdk/credential-provider-ini - credential_source is Ec2InstanceMetadata") {
      observation.ec2MetadataBackedProvider = true;
      return;
    }
    if (!observation.inRemoteProvider && typeof first === "string") {
      const detail = /^@smithy\/property-provider (?:->|\(!\)) (.*)$/s.exec(first)?.[1];
      const ec2BackedProvider =
        observation.inInstanceMetadata || observation.ec2MetadataBackedProvider;
      if (
        detail !== undefined &&
        !(ec2BackedProvider && INSTANCE_METADATA_PROVIDER_ERROR.test(detail)) &&
        !UNCONFIGURED_PROVIDER_ERRORS.some((pattern) => pattern.test(detail))
      ) {
        observation.earlierProviderFailed = true;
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
  return logger;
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
  shouldRetryTransient?: () => boolean;
};

function shouldRetryCredentialError(error: unknown, policy: CredentialRetryPolicy): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (EXHAUSTED_CREDENTIAL_CHAIN.test(message)) {
    return policy.shouldRetryExhaustedChain?.() ?? false;
  }
  if (!isTransientCredentialError(error)) {
    return false;
  }
  return policy.shouldRetryTransient?.() ?? true;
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

type ActiveCredentialResolution = {
  promise: Promise<AwsCredentials>;
  controller: AbortController;
  activeWaiters: number;
  canceled: boolean;
};

function waitForResolutionToSettle(promise: Promise<unknown>, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      reject(createAbortError(signal!));
    };
    const settle = () => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(settle, settle);
  });
}

export function createSharedBedrockCredentialProvider(
  init: DefaultProviderInit,
  baseSignal?: AbortSignal,
) {
  let provider: AwsCredentialProvider | undefined;
  let active: ActiveCredentialResolution | undefined;

  return async (
    options?: Parameters<AwsCredentialProvider>[0],
    callerSignal?: AbortSignal,
  ): Promise<AwsCredentials> => {
    const signal =
      baseSignal && callerSignal
        ? AbortSignal.any([baseSignal, callerSignal])
        : (callerSignal ?? baseSignal);
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    for (;;) {
      const pending = active;
      if (!pending?.canceled) {
        break;
      }
      await waitForResolutionToSettle(pending.promise, signal);
    }
    if (!active) {
      const controller = new AbortController();
      const promise = (async () => {
        const { defaultProvider } = await import("@aws-sdk/credential-provider-node");
        if (!provider) {
          provider = defaultProvider({
            ...init,
            ignoreCache: true,
            logger: createCredentialChainLogger(init.logger),
          });
        }
        const activeProvider = provider;
        let attemptObservation = createImdsAttemptObservation(controller.signal);
        return await resolveBedrockCredentialsWithRetry(
          (...callArgs) =>
            withImdsAttemptObservation(attemptObservation, () => activeProvider(...callArgs)),
          [options],
          CREDENTIAL_RETRY_DELAYS_MS,
          {
            signal: controller.signal,
            beginAttempt: () => {
              attemptObservation = createImdsAttemptObservation(controller.signal);
            },
            shouldRetryExhaustedChain: () =>
              !attemptObservation.earlierProviderFailed &&
              hasRetryableImdsFailure(attemptObservation.outcomes),
            shouldRetryTransient: () =>
              hasRetryableImdsFailure(attemptObservation.outcomes) ||
              (attemptObservation.inInstanceMetadata && attemptObservation.outcomes.length === 0),
          },
        );
      })();
      const resolution: ActiveCredentialResolution = {
        promise,
        controller,
        activeWaiters: 0,
        canceled: false,
      };
      active = resolution;
      const clearActive = () => {
        if (active === resolution) {
          active = undefined;
        }
      };
      promise.then(clearActive, clearActive);
    }
    const resolution = active;
    resolution.activeWaiters += 1;
    let released = false;
    const releaseWaiter = (abortReason?: unknown) => {
      if (released) {
        return;
      }
      released = true;
      resolution.activeWaiters -= 1;
      if (resolution.activeWaiters === 0 && abortReason !== undefined) {
        resolution.canceled = true;
        resolution.controller.abort(abortReason);
      }
    };
    if (!signal) {
      try {
        return await resolution.promise;
      } finally {
        releaseWaiter();
      }
    }
    return await new Promise<AwsCredentials>((resolve, reject) => {
      const onAbort = () => {
        const abortError = createAbortError(signal);
        releaseWaiter(abortError);
        reject(abortError);
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      resolution.promise.then(
        (credentials) => {
          signal.removeEventListener("abort", onAbort);
          releaseWaiter();
          resolve(credentials);
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          releaseWaiter();
          reject(error);
        },
      );
    });
  };
}

export function bedrockCredentialDefaultProvider(init: DefaultProviderInit, signal?: AbortSignal) {
  const shared = createSharedBedrockCredentialProvider(init, signal);
  return (options?: Parameters<AwsCredentialProvider>[0]) => shared(options);
}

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
