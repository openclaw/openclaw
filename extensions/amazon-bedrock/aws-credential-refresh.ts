import { stat } from "node:fs/promises";
import http from "node:http";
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
const IMDS_TOKEN_PATH = "/latest/api/token";
const IMDS_CREDENTIALS_PATH = "/latest/meta-data/iam/security-credentials/";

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
  reachedEc2Imds: boolean;
  imdsTokenFailed: boolean;
  priorConfiguredProviderAttempted: boolean;
};

class ImdsHttpError extends Error {
  readonly statusCode?: number;
  readonly transient: boolean;

  constructor(message: string, transient: boolean, statusCode?: number) {
    super(message);
    this.name = "ImdsHttpError";
    this.transient = transient;
    this.statusCode = statusCode;
  }
}

const sharedImdsCache = new Map<string, CachedMetadataEntry>();
const imdsInFlight = new Map<string, Promise<AwsCredentialIdentity>>();

function createEmptyTrace(): ChainTrace {
  return {
    stage: "none",
    reachedEc2Imds: false,
    imdsTokenFailed: false,
    priorConfiguredProviderAttempted: false,
  };
}

function isEc2ImdsEligible(env: NodeJS.ProcessEnv): boolean {
  if (env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI || env.AWS_CONTAINER_CREDENTIALS_FULL_URI) {
    return false;
  }
  const disabled = env.AWS_EC2_METADATA_DISABLED;
  return !disabled || disabled === "false";
}

function resolveImdsEndpoint(env: NodeJS.ProcessEnv): URL {
  const configured = env.AWS_EC2_METADATA_SERVICE_ENDPOINT?.trim();
  if (configured) {
    return new URL(configured);
  }
  if (env.AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE?.trim().toLowerCase() === "ipv6") {
    return new URL("http://[fd00:ec2::254]");
  }
  return new URL("http://169.254.169.254");
}

function isTransientStatusCode(statusCode: number): boolean {
  return statusCode === 408 || statusCode === 429 || statusCode >= 500;
}

function imdsHttpRequest(
  endpoint: URL,
  reqPath: string,
  method: "GET" | "PUT",
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: endpoint.hostname.replace(/^\[(.+)\]$/, "$1"),
        port: endpoint.port ? Number(endpoint.port) : 80,
        path: reqPath,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const statusCode = res.statusCode ?? 400;
        if (statusCode < 200 || statusCode >= 300) {
          res.resume();
          req.destroy();
          reject(
            new ImdsHttpError(
              `IMDS ${method} ${reqPath} returned HTTP ${statusCode}`,
              isTransientStatusCode(statusCode),
              statusCode,
            ),
          );
          return;
        }
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve(Buffer.concat(chunks).toString("utf8"));
          req.destroy();
        });
      },
    );
    req.on("error", (err) => {
      req.destroy();
      reject(new ImdsHttpError(err.message || "IMDS connection error", true));
    });
    req.on("timeout", () => {
      req.destroy();
      reject(new ImdsHttpError(`IMDS ${method} ${reqPath} timed out`, true));
    });
    req.end();
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function withTransientImdsRetry<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt <= METADATA_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const retryDelayMs = METADATA_RETRY_DELAYS_MS[attempt];
      if (retryDelayMs !== undefined && error instanceof ImdsHttpError && error.transient) {
        await sleep(retryDelayMs);
        continue;
      }
      throw error;
    }
  }
  throw new ImdsHttpError("IMDS request exhausted retries", false);
}

async function fetchEc2ImdsCredentials(init: DefaultProviderInit): Promise<AwsCredentialIdentity> {
  const endpoint = resolveImdsEndpoint(process.env);
  const timeoutMs = init.timeout ?? METADATA_DEFAULT_TIMEOUT_MS;
  const token = (
    await withTransientImdsRetry(() =>
      imdsHttpRequest(
        endpoint,
        IMDS_TOKEN_PATH,
        "PUT",
        { "x-aws-ec2-metadata-token-ttl-seconds": "21600" },
        timeoutMs,
      ),
    )
  ).trim();
  const roleName = (
    await withTransientImdsRetry(() =>
      imdsHttpRequest(
        endpoint,
        IMDS_CREDENTIALS_PATH,
        "GET",
        { "x-aws-ec2-metadata-token": token },
        timeoutMs,
      ),
    )
  ).trim();
  if (!roleName) {
    throw new ImdsHttpError("Empty IAM role name returned by IMDS", false);
  }
  const body = await withTransientImdsRetry(() =>
    imdsHttpRequest(
      endpoint,
      `${IMDS_CREDENTIALS_PATH}${encodeURIComponent(roleName)}`,
      "GET",
      { "x-aws-ec2-metadata-token": token },
      timeoutMs,
    ),
  );
  const parsed = JSON.parse(body) as {
    AccessKeyId?: unknown;
    SecretAccessKey?: unknown;
    Token?: unknown;
    Expiration?: unknown;
  };
  if (
    typeof parsed.AccessKeyId !== "string" ||
    typeof parsed.SecretAccessKey !== "string" ||
    typeof parsed.Token !== "string" ||
    typeof parsed.Expiration !== "string"
  ) {
    throw new ImdsHttpError("Invalid credentials payload returned by IMDS", false);
  }
  const expiration = new Date(parsed.Expiration);
  if (Number.isNaN(expiration.getTime())) {
    throw new ImdsHttpError("Invalid credentials expiration returned by IMDS", false);
  }
  return {
    accessKeyId: parsed.AccessKeyId,
    secretAccessKey: parsed.SecretAccessKey,
    sessionToken: parsed.Token,
    expiration,
  };
}

async function fileStatSignature(filePath: string): Promise<string> {
  try {
    const info = await stat(filePath);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return "missing";
  }
}

async function resolveEc2CacheKey(init: DefaultProviderInit): Promise<string> {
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

function createChainLogger(getTrace: () => ChainTrace, upstream?: Logger): Logger {
  const inspectDebug = (args: unknown[]) => {
    const trace = getTrace();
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
    if (message.includes("remoteProvider::fromInstanceMetadata")) {
      trace.reachedEc2Imds = true;
      return;
    }
    if (message.includes("AWS SDK Instance Metadata") && message.includes("using v1 fallback")) {
      trace.imdsTokenFailed = true;
      return;
    }
    if (trace.stage === "ini") {
      if (
        message.includes("@aws-sdk/credential-provider-process") ||
        message.includes("resolveAssumeRoleCredentials") ||
        message.includes("resolveSsoCredentials") ||
        message.includes("resolveWebIdentityCredentials") ||
        message.includes("resolveLoginCredentials") ||
        message.includes("resolveStaticCredentials") ||
        (message.includes("@smithy/property-provider -> ") &&
          !message.includes("Could not resolve credentials using profile:"))
      ) {
        trace.priorConfiguredProviderAttempted = true;
      }
      return;
    }
    if (
      trace.stage === "process" &&
      message.includes("@smithy/property-provider -> ") &&
      !message.includes("could not be found in shared credentials file.") &&
      !message.includes("did not contain credential_process.")
    ) {
      trace.priorConfiguredProviderAttempted = true;
      return;
    }
    if (
      trace.stage === "tokenFile" &&
      message.includes("@smithy/property-provider -> ") &&
      !message.includes("Web identity configuration not specified")
    ) {
      trace.priorConfiguredProviderAttempted = true;
      return;
    }
    if (
      trace.stage === "sso" &&
      message.includes("@smithy/property-provider -> ") &&
      !message.includes("Skipping SSO provider in default chain")
    ) {
      trace.priorConfiguredProviderAttempted = true;
    }
  };

  return {
    trace: (...args) => upstream?.trace?.(...args),
    debug: (...args) => {
      inspectDebug(args);
      upstream?.debug?.(...args);
    },
    info: (...args) => upstream?.info?.(...args),
    warn: (...args) => upstream?.warn?.(...args),
    error: (...args) => upstream?.error?.(...args),
  };
}

function setSharedImdsCache(key: string, entry: CachedMetadataEntry): void {
  if (sharedImdsCache.has(key)) {
    sharedImdsCache.delete(key);
  } else if (sharedImdsCache.size >= MAX_METADATA_CACHE_ENTRIES) {
    const oldestKey = sharedImdsCache.keys().next().value;
    if (oldestKey !== undefined) {
      sharedImdsCache.delete(oldestKey);
    }
  }
  sharedImdsCache.set(key, entry);
}

async function resolveSharedEc2ImdsCredentials(
  cacheKey: string,
  init: DefaultProviderInit,
  fallbackCached?: CachedMetadataEntry,
): Promise<AwsCredentialIdentity> {
  const existing = imdsInFlight.get(cacheKey);
  if (existing) {
    return existing;
  }

  const run = (async () => {
    try {
      const credentials = await fetchEc2ImdsCredentials(init);
      if (credentials.expiration && credentials.expiration.getTime() > Date.now()) {
        setSharedImdsCache(cacheKey, {
          credentials,
          expiresAtMs: credentials.expiration.getTime(),
        });
      }
      return credentials;
    } catch (error) {
      if (fallbackCached && fallbackCached.expiresAtMs > Date.now()) {
        return fallbackCached.credentials;
      }
      throw error;
    }
  })();

  imdsInFlight.set(cacheKey, run);
  try {
    return await run;
  } finally {
    if (imdsInFlight.get(cacheKey) === run) {
      imdsInFlight.delete(cacheKey);
    }
  }
}

export function bedrockCredentialDefaultProvider(init: DefaultProviderInit) {
  let provider: ReturnType<typeof defaultProvider> | undefined;
  let activeTrace = createEmptyTrace();
  const logger = createChainLogger(() => activeTrace, init.logger);

  return async (...args: Parameters<ReturnType<typeof defaultProvider>>) => {
    const ec2Eligible = isEc2ImdsEligible(process.env);
    let cacheKey: string | undefined;
    let cached: CachedMetadataEntry | undefined;
    if (ec2Eligible) {
      cacheKey = await resolveEc2CacheKey(init);
      cached = sharedImdsCache.get(cacheKey);
      const now = Date.now();
      if (cached && cached.expiresAtMs - METADATA_REFRESH_WINDOW_MS > now) {
        return cached.credentials;
      }
      if (cached && cached.expiresAtMs <= now) {
        sharedImdsCache.delete(cacheKey);
        cached = undefined;
      }
      if (cached) {
        return resolveSharedEc2ImdsCredentials(cacheKey, init, cached);
      }
    }

    const trace = createEmptyTrace();
    activeTrace = trace;
    const { defaultProvider } = await import("@aws-sdk/credential-provider-node");
    provider ??= defaultProvider({
      ...init,
      ignoreCache: true,
      timeout: init.timeout ?? METADATA_DEFAULT_TIMEOUT_MS,
      maxRetries: init.maxRetries ?? METADATA_DEFAULT_MAX_RETRIES,
      logger,
    });
    try {
      const credentials = await provider(...args);
      if (
        ec2Eligible &&
        cacheKey &&
        trace.reachedEc2Imds &&
        !trace.priorConfiguredProviderAttempted &&
        credentials.expiration instanceof Date &&
        credentials.expiration.getTime() > Date.now()
      ) {
        setSharedImdsCache(cacheKey, {
          credentials,
          expiresAtMs: credentials.expiration.getTime(),
        });
      }
      return credentials;
    } catch (error) {
      if (
        ec2Eligible &&
        cacheKey &&
        trace.reachedEc2Imds &&
        trace.imdsTokenFailed &&
        !trace.priorConfiguredProviderAttempted
      ) {
        try {
          return await resolveSharedEc2ImdsCredentials(cacheKey, init, cached);
        } catch {
          throw error;
        }
      }
      throw error;
    }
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
