import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { BedrockRuntimeClientConfig } from "@aws-sdk/client-bedrock-runtime";
import type { DefaultProviderInit, defaultProvider } from "@aws-sdk/credential-provider-node";
import type { AwsCredentialIdentity, Logger } from "@smithy/types";

const METADATA_REFRESH_WINDOW_MS = 300_000;
const METADATA_RETRY_DELAYS_MS = [150, 300] as const;
const METADATA_DEFAULT_TIMEOUT_MS = 2_000;
const METADATA_DEFAULT_MAX_RETRIES = 1;
const MAX_METADATA_CACHE_ENTRIES = 16;

const CONTEXT_ENV_KEYS = [
  "AWS_PROFILE",
  "AWS_DEFAULT_PROFILE",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_SHARED_CREDENTIALS_FILE",
  "AWS_CONFIG_FILE",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  "AWS_ROLE_ARN",
  "AWS_ROLE_SESSION_NAME",
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
  "AWS_EC2_METADATA_DISABLED",
  "AWS_EC2_METADATA_SERVICE_ENDPOINT",
  "AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE",
  "AWS_EC2_METADATA_V1_DISABLED",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_BEDROCK_SKIP_AUTH",
  "HOME",
  "USERPROFILE",
] as const;

type CachedMetadataEntry = {
  credentials: AwsCredentialIdentity;
  expiresAtMs: number;
};

type ChainStage = "none" | "env" | "sso" | "ini" | "process" | "tokenFile" | "remote";

type ChainTrace = {
  stage: ChainStage;
  reachedRemoteMetadata: boolean;
  imdsDisabled: boolean;
  priorConfiguredProviderAttempted: boolean;
};

const sharedMetadataCache = new Map<string, CachedMetadataEntry>();
const inFlightResolutions = new Map<string, Promise<AwsCredentialIdentity>>();

function isImdsExplicitlyDisabled(env: NodeJS.ProcessEnv): boolean {
  const hasContainerEndpoint = Boolean(
    env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI || env.AWS_CONTAINER_CREDENTIALS_FULL_URI,
  );
  if (hasContainerEndpoint) {
    return false;
  }
  const disabled = env.AWS_EC2_METADATA_DISABLED;
  return Boolean(disabled) && disabled !== "false";
}

async function fileStatSignature(filePath: string): Promise<string> {
  try {
    const info = await stat(filePath);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return "missing";
  }
}

async function resolveContextKey(init: DefaultProviderInit): Promise<string> {
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  const credentialsPath =
    init.filepath ??
    process.env.AWS_SHARED_CREDENTIALS_FILE ??
    path.join(home, ".aws", "credentials");
  const configPath =
    init.configFilepath ?? process.env.AWS_CONFIG_FILE ?? path.join(home, ".aws", "config");
  const [credentialsSig, configSig] = await Promise.all([
    fileStatSignature(credentialsPath),
    fileStatSignature(configPath),
  ]);
  const envPart = CONTEXT_ENV_KEYS.map((key) => `${key}=${process.env[key] ?? ""}`).join("\0");
  const initPart = [
    init.profile ?? "",
    init.filepath ?? "",
    init.configFilepath ?? "",
    init.ssoStartUrl ?? "",
    init.ssoAccountId ?? "",
    init.ssoRegion ?? "",
    init.ssoRoleName ?? "",
    init.ssoSession ?? "",
    String(init.ec2MetadataV1Disabled ?? ""),
  ].join("\0");
  return `${envPart}\0${initPart}\0${credentialsSig}\0${configSig}`;
}

function createChainObserver(upstream?: Logger): { logger: Logger; trace: ChainTrace } {
  const trace: ChainTrace = {
    stage: "none",
    reachedRemoteMetadata: false,
    imdsDisabled: isImdsExplicitlyDisabled(process.env),
    priorConfiguredProviderAttempted: false,
  };

  const inspectDebug = (args: unknown[]) => {
    const message = args.map((item) => (typeof item === "string" ? item : "")).join(" ");
    if (message.includes("defaultProvider::fromEnv")) {
      trace.stage = "env";
      return;
    }
    if (message.includes("defaultProvider::fromSSO")) {
      trace.stage = "sso";
      return;
    }
    if (message.includes("defaultProvider::fromIni")) {
      trace.stage = "ini";
      return;
    }
    if (message.includes("defaultProvider::fromProcess")) {
      trace.stage = "process";
      return;
    }
    if (message.includes("defaultProvider::fromTokenFile")) {
      trace.stage = "tokenFile";
      return;
    }
    if (message.includes("defaultProvider::remoteProvider")) {
      trace.stage = "remote";
      return;
    }
    if (
      message.includes("remoteProvider::fromInstanceMetadata") ||
      message.includes("remoteProvider::fromHttp/fromContainerMetadata")
    ) {
      trace.reachedRemoteMetadata = true;
      return;
    }
    if (message.includes("EC2 Instance Metadata Service access disabled")) {
      trace.imdsDisabled = true;
      return;
    }
    if (trace.stage === "ini") {
      if (
        message.includes("@aws-sdk/credential-provider-process") ||
        message.includes("resolveAssumeRoleCredentials") ||
        message.includes("resolveSsoCredentials") ||
        message.includes("resolveWebIdentityCredentials") ||
        message.includes("resolveLoginCredentials") ||
        message.includes("resolveStaticCredentials")
      ) {
        trace.priorConfiguredProviderAttempted = true;
        return;
      }
      if (
        message.includes("@smithy/property-provider -> ") &&
        !message.includes("Could not resolve credentials using profile:")
      ) {
        trace.priorConfiguredProviderAttempted = true;
      }
      return;
    }
    if (trace.stage === "process") {
      if (
        message.includes("@smithy/property-provider -> ") &&
        !message.includes("could not be found in shared credentials file.") &&
        !message.includes("did not contain credential_process.")
      ) {
        trace.priorConfiguredProviderAttempted = true;
      }
      return;
    }
    if (trace.stage === "tokenFile") {
      if (
        message.includes("@smithy/property-provider -> ") &&
        !message.includes("Web identity configuration not specified")
      ) {
        trace.priorConfiguredProviderAttempted = true;
      }
      return;
    }
    if (trace.stage === "sso") {
      if (
        message.includes("@smithy/property-provider -> ") &&
        !message.includes("Skipping SSO provider in default chain")
      ) {
        trace.priorConfiguredProviderAttempted = true;
      }
    }
  };

  const logger: Logger = {
    trace: (...args) => upstream?.trace?.(...args),
    debug: (...args) => {
      inspectDebug(args);
      upstream?.debug?.(...args);
    },
    info: (...args) => upstream?.info?.(...args),
    warn: (...args) => upstream?.warn?.(...args),
    error: (...args) => upstream?.error?.(...args),
  };

  return { logger, trace };
}

function setSharedMetadataCache(key: string, entry: CachedMetadataEntry): void {
  if (sharedMetadataCache.has(key)) {
    sharedMetadataCache.delete(key);
  } else if (sharedMetadataCache.size >= MAX_METADATA_CACHE_ENTRIES) {
    const oldestKey = sharedMetadataCache.keys().next().value;
    if (oldestKey !== undefined) {
      sharedMetadataCache.delete(oldestKey);
    }
  }
  sharedMetadataCache.set(key, entry);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function resolveWithMetadataRetryAndCache(
  init: DefaultProviderInit,
  args: Parameters<ReturnType<typeof defaultProvider>>,
): Promise<AwsCredentialIdentity> {
  const contextKey = await resolveContextKey(init);
  const cached = sharedMetadataCache.get(contextKey);
  const now = Date.now();
  if (cached && cached.expiresAtMs - METADATA_REFRESH_WINDOW_MS > now) {
    return cached.credentials;
  }
  if (cached && cached.expiresAtMs <= now) {
    sharedMetadataCache.delete(contextKey);
  }

  const existing = inFlightResolutions.get(contextKey);
  if (existing) {
    return existing;
  }

  const run = (async () => {
    const { defaultProvider } = await import("@aws-sdk/credential-provider-node");
    const effectiveInit: DefaultProviderInit = {
      ...init,
      ignoreCache: true,
      timeout: init.timeout ?? METADATA_DEFAULT_TIMEOUT_MS,
      maxRetries: init.maxRetries ?? METADATA_DEFAULT_MAX_RETRIES,
    };

    for (let attempt = 0; attempt <= METADATA_RETRY_DELAYS_MS.length; attempt += 1) {
      const observer = createChainObserver(init.logger);
      const provider = defaultProvider({
        ...effectiveInit,
        logger: observer.logger,
      });
      try {
        const credentials = await provider(...args);
        if (
          observer.trace.reachedRemoteMetadata &&
          !observer.trace.priorConfiguredProviderAttempted &&
          credentials.expiration instanceof Date &&
          credentials.expiration.getTime() > Date.now()
        ) {
          setSharedMetadataCache(contextKey, {
            credentials,
            expiresAtMs: credentials.expiration.getTime(),
          });
        }
        return credentials;
      } catch (error) {
        const retryDelayMs = METADATA_RETRY_DELAYS_MS[attempt];
        const retryable =
          retryDelayMs !== undefined &&
          observer.trace.reachedRemoteMetadata &&
          !observer.trace.imdsDisabled &&
          !observer.trace.priorConfiguredProviderAttempted;
        if (retryable) {
          await sleep(retryDelayMs);
          continue;
        }
        if (cached && cached.expiresAtMs > Date.now()) {
          return cached.credentials;
        }
        throw error;
      }
    }
    throw new Error("Could not load credentials from any providers");
  })();

  inFlightResolutions.set(contextKey, run);
  try {
    return await run;
  } finally {
    if (inFlightResolutions.get(contextKey) === run) {
      inFlightResolutions.delete(contextKey);
    }
  }
}

export function bedrockCredentialDefaultProvider(init: DefaultProviderInit) {
  return async (...args: Parameters<ReturnType<typeof defaultProvider>>) => {
    return resolveWithMetadataRetryAndCache(init, args);
  };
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
