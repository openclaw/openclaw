import type { BedrockRuntimeClientConfig } from "@aws-sdk/client-bedrock-runtime";
import type { DefaultProviderInit, defaultProvider } from "@aws-sdk/credential-provider-node";

type AwsCredentialProvider = ReturnType<typeof defaultProvider>;
type AwsCredentials = Awaited<ReturnType<AwsCredentialProvider>>;

/** Backoff for the IMDSv2 token/credential exchange; a transient 5xx should not kill the turn. */
const CREDENTIAL_RETRY_DELAYS_MS = [200, 600] as const;

function isTransientCredentialError(error: unknown): boolean {
  const name =
    typeof error === "object" && error !== null ? (error as { name?: unknown }).name : undefined;
  const message = error instanceof Error ? error.message : String(error);
  return (
    name === "CredentialsProviderError" ||
    name === "TimeoutError" ||
    /could not load credentials|imds|metadata (?:token|credentials|service)|token.*failed|econnreset|etimedout/i.test(
      message,
    )
  );
}

const delay = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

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
    pending ??= (async () => {
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await provider!(...args);
        } catch (error) {
          const retryDelayMs = CREDENTIAL_RETRY_DELAYS_MS[attempt];
          if (retryDelayMs === undefined || !isTransientCredentialError(error)) {
            throw error;
          }
          await delay(retryDelayMs);
        }
      }
    })().finally(() => {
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
