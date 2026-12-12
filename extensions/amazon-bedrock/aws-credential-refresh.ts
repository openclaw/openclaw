import type { BedrockRuntimeClientConfig } from "@aws-sdk/client-bedrock-runtime";
import type { DefaultProviderInit, defaultProvider } from "@aws-sdk/credential-provider-node";

type AwsCredentialProvider = ReturnType<typeof defaultProvider>;
type AwsCredentials = Awaited<ReturnType<AwsCredentialProvider>>;

const CREDENTIAL_RETRY_DELAYS_MS = [200, 600] as const;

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

function createCredentialChainObserver(baseLogger?: SdkLogger) {
  let inRemoteProvider = false;
  let earlierProviderFailed = false;
  let imdsTokenFallback = false;

  const observeDebug = (content: unknown[]) => {
    const first = content[0];
    if (first === "@aws-sdk/credential-provider-node - defaultProvider::remoteProvider") {
      inRemoteProvider = true;
      return;
    }
    if (first === "AWS SDK Instance Metadata" && content[1] === "using v1 fallback (initial)") {
      imdsTokenFallback = true;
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

  return {
    logger,
    reset() {
      inRemoteProvider = false;
      earlierProviderFailed = false;
      imdsTokenFallback = false;
    },
    shouldRetryExhaustedChain() {
      return !earlierProviderFailed && imdsTokenFallback;
    },
  };
}

export function isTransientCredentialError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (PERMANENT_CREDENTIAL_ERROR.test(message)) {
    return false;
  }
  if (EXHAUSTED_CREDENTIAL_CHAIN.test(message)) {
    return false;
  }
  return (
    TRANSIENT_CREDENTIAL_ERROR.test(message) ||
    (typeof error === "object" &&
      error !== null &&
      "name" in error &&
      error.name === "TimeoutError")
  );
}

export type CredentialRetryPolicy = {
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

const delay = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

export async function resolveBedrockCredentialsWithRetry(
  provider: AwsCredentialProvider,
  args: Parameters<AwsCredentialProvider>,
  delays: readonly number[] = CREDENTIAL_RETRY_DELAYS_MS,
  policy: CredentialRetryPolicy = {},
): Promise<AwsCredentials> {
  for (let attempt = 0; ; attempt += 1) {
    policy.beginAttempt?.();
    try {
      return await provider(...args);
    } catch (error) {
      const retryDelayMs = delays[attempt];
      if (retryDelayMs === undefined || !shouldRetryCredentialError(error, policy)) {
        throw error;
      }
      await delay(retryDelayMs);
    }
  }
}

/** Keep shared-file refresh on the chain that actually signs the Bedrock request. */
export function bedrockCredentialDefaultProvider(init: DefaultProviderInit) {
  // Load credentials lazily so discovery/registration and bearer-token requests do
  // not resolve AWS credentials. Each SDK client retains its own normal chain cache.
  let provider: AwsCredentialProvider | undefined;
  let observer: ReturnType<typeof createCredentialChainObserver> | undefined;
  let pending: Promise<AwsCredentials> | undefined;
  return async (...args: Parameters<AwsCredentialProvider>): Promise<AwsCredentials> => {
    const { defaultProvider } = await import("@aws-sdk/credential-provider-node");
    if (!provider || !observer) {
      observer = createCredentialChainObserver(init.logger);
      provider = defaultProvider({ ...init, ignoreCache: true, logger: observer.logger });
    }
    const attemptObserver = observer;
    pending ??= resolveBedrockCredentialsWithRetry(provider, args, CREDENTIAL_RETRY_DELAYS_MS, {
      beginAttempt: attemptObserver.reset,
      shouldRetryExhaustedChain: attemptObserver.shouldRetryExhaustedChain,
    }).finally(() => {
      pending = undefined;
    });
    return await pending;
  };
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
