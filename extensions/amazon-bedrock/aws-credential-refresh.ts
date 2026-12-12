import type { BedrockRuntimeClientConfig } from "@aws-sdk/client-bedrock-runtime";
import type { DefaultProviderInit, defaultProvider } from "@aws-sdk/credential-provider-node";

type AwsCredentialProvider = ReturnType<typeof defaultProvider>;
type AwsCredentials = Awaited<ReturnType<AwsCredentialProvider>>;

const CREDENTIAL_RETRY_DELAYS_MS = [200, 600] as const;

const TRANSIENT_CREDENTIAL_ERROR =
  /imds|metadata (?:token|credentials|service)|token.*(?:failed|fetch)|econnreset|etimedout|timed out|timeout/i;
const PERMANENT_CREDENTIAL_ERROR =
  /mfa|multi-?factor|sso|session .*expired|expired.*session|profile .*not found|profile .*does not exist|missing credentials|assume ?role|accessdenied|invalidclienttokenid|unrecognizedclient|reauthenticate|please log ?in/i;
const EXHAUSTED_CREDENTIAL_CHAIN = /could not load credentials from any providers/i;

function ec2MetadataDisabled(): boolean {
  const flag = process.env.AWS_EC2_METADATA_DISABLED?.trim().toLowerCase();
  return flag === "true" || flag === "1";
}

export function isTransientCredentialError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (PERMANENT_CREDENTIAL_ERROR.test(message)) {
    return false;
  }
  if (EXHAUSTED_CREDENTIAL_CHAIN.test(message)) {
    return !ec2MetadataDisabled();
  }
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
