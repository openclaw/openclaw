import type { BedrockRuntimeClientConfig } from "@aws-sdk/client-bedrock-runtime";
import type { DefaultProviderInit, defaultProvider } from "@aws-sdk/credential-provider-node";

type AwsCredentialProvider = ReturnType<typeof defaultProvider>;
type AwsCredentials = Awaited<ReturnType<AwsCredentialProvider>>;

/** Backoff for transient IMDSv2 token/credential exchanges; a dropped exchange should not kill the turn. */
const CREDENTIAL_RETRY_DELAYS_MS = [200, 600] as const;

// Permanent profile/config failures can share the SDK's CredentialsProviderError class
// (an AssumeRole profile requiring MFA without a callback is one). Only transport-shaped
// failures retry; configuration failures must fail on the first attempt.
const TRANSIENT_CREDENTIAL_ERROR =
  /imds|metadata (?:token|credentials|service)|token.*(?:failed|fetch)|could not load credentials from any providers|econnreset|etimedout|timed out|timeout/i;
// Permanent SDK failures that must not retry (they share CredentialsProviderError):
// MFA-required profiles, expired SSO sessions, missing/invalid profiles and access errors.
const PERMANENT_CREDENTIAL_ERROR =
  /mfa|multi-?factor|sso|session .*expired|expired.*session|profile .*not found|profile .*does not exist|missing credentials|assume ?role|accessdenied|invalidclienttokenid|unrecognizedclient|reauthenticate|please log ?in/i;

export function isTransientCredentialError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (PERMANENT_CREDENTIAL_ERROR.test(message)) {
    return false;
  }
  // Retry only transport-shaped failures: the SDK error class alone also represents
  // permanent configuration failures that must surface on the first attempt.
  return (
    TRANSIENT_CREDENTIAL_ERROR.test(message) ||
    (typeof error === "object" &&
      error !== null &&
      (error as { name?: unknown }).name === "TimeoutError")
  );
}

const delay = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/** Resolves one provider failure at a time, retrying only established transient failures. */
export async function resolveBedrockCredentialsWithRetry(
  provider: AwsCredentialProvider,
  args: Parameters<AwsCredentialProvider>,
  delays: readonly number[] = CREDENTIAL_RETRY_DELAYS_MS,
): Promise<AwsCredentials> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await provider(...args);
    } catch (error) {
      const retryDelayMs = delays[attempt];
      if (retryDelayMs === undefined || !isTransientCredentialError(error)) {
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
  // Concurrent callers share one resolution: a burst of requests must not fan out
  // into parallel IMDSv2 token attempts.
  let pending: Promise<AwsCredentials> | undefined;
  return async (...args: Parameters<AwsCredentialProvider>): Promise<AwsCredentials> => {
    const { defaultProvider } = await import("@aws-sdk/credential-provider-node");
    provider ??= defaultProvider({ ...init, ignoreCache: true });
    pending ??= resolveBedrockCredentialsWithRetry(provider, args).finally(() => {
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
