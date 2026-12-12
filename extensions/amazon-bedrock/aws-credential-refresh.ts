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

function ec2MetadataDisabled(): boolean {
  const flag = process.env.AWS_EC2_METADATA_DISABLED?.trim().toLowerCase();
  return flag === "true" || flag === "1";
}

function hasExplicitCredentialSource(profile?: string): boolean {
  if (profile?.trim()) {
    return true;
  }
  return Boolean(
    process.env.AWS_ACCESS_KEY_ID?.trim() ||
    process.env.AWS_SECRET_ACCESS_KEY?.trim() ||
    process.env.AWS_SESSION_TOKEN?.trim() ||
    process.env.AWS_PROFILE?.trim() ||
    process.env.AWS_WEB_IDENTITY_TOKEN_FILE?.trim() ||
    process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI?.trim() ||
    process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI?.trim(),
  );
}

/** Best-effort: IMDS currently serves a role? False for no-role, 5xx or timeout. */
export async function probeEc2MetadataRole(): Promise<boolean> {
  const endpoint = (
    process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT ?? "http://169.254.169.254"
  ).replace(/\/+$/, "");
  try {
    const tokenResponse = await fetch(`${endpoint}/latest/api/token`, {
      method: "PUT",
      headers: { "x-aws-ec2-metadata-token-ttl-seconds": "21600" },
      signal: AbortSignal.timeout(500),
    });
    if (!tokenResponse.ok) {
      return false;
    }
    const token = (await tokenResponse.text()).trim();
    if (!token) {
      return false;
    }
    const roleResponse = await fetch(`${endpoint}/latest/meta-data/iam/security-credentials/`, {
      headers: { "x-aws-ec2-metadata-token": token },
      signal: AbortSignal.timeout(500),
    });
    return roleResponse.ok && (await roleResponse.text()).trim().length > 0;
  } catch {
    return false;
  }
}

export function isTransientCredentialError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (PERMANENT_CREDENTIAL_ERROR.test(message)) {
    return false;
  }
  // Chain exhaustion is decided with source context below, not from the class alone.
  if (EXHAUSTED_CREDENTIAL_CHAIN.test(message)) {
    return false;
  }
  return (
    TRANSIENT_CREDENTIAL_ERROR.test(message) ||
    (typeof error === "object" &&
      error !== null &&
      (error as { name?: unknown }).name === "TimeoutError")
  );
}

export type CredentialRetryPolicy = {
  profile?: string;
  /** Test seam; defaults to the real IMDS probe. */
  probeMetadataRole?: () => Promise<boolean>;
};

async function shouldRetryCredentialError(
  error: unknown,
  policy: CredentialRetryPolicy,
): Promise<boolean> {
  const message = error instanceof Error ? error.message : String(error);
  if (EXHAUSTED_CREDENTIAL_CHAIN.test(message)) {
    // A configured profile or static/container/web-identity source owns the failure;
    // only a host whose sole remaining source is IMDS gets the metadata probe.
    if (ec2MetadataDisabled() || hasExplicitCredentialSource(policy.profile)) {
      return false;
    }
    return await (policy.probeMetadataRole ?? probeEc2MetadataRole)();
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
    try {
      return await provider(...args);
    } catch (error) {
      const retryDelayMs = delays[attempt];
      if (retryDelayMs === undefined || !(await shouldRetryCredentialError(error, policy))) {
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
    pending ??= resolveBedrockCredentialsWithRetry(
      provider,
      args,
      CREDENTIAL_RETRY_DELAYS_MS,
      init.profile ? { profile: init.profile } : {},
    ).finally(() => {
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
