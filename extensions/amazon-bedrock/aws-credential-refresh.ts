import { readFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { homedir } from "node:os";
import path from "node:path";
import type { BedrockRuntimeClientConfig } from "@aws-sdk/client-bedrock-runtime";
import type { DefaultProviderInit, defaultProvider } from "@aws-sdk/credential-provider-node";
import type { AwsCredentialIdentity, Logger } from "@smithy/types";

const METADATA_REFRESH_WINDOW_MS = 300_000;
const METADATA_RETRY_DELAYS_MS = [150, 300] as const;
const METADATA_DEFAULT_TIMEOUT_MS = 1_000;
const MAX_METADATA_CACHE_ENTRIES = 16;
const IMDS_TOKEN_PATH = "/latest/api/token";
const IMDS_CREDENTIALS_PATH = "/latest/meta-data/iam/security-credentials/";
const EC2_IMDS_DELEGATE_SENTINEL = { tryNextLink: false } as const;
const INI_SECTION_PREFIX_RE = /^([\w-]+)\s(["'])?([\w-@+.%:/]+)\2$/;

type CachedMetadataEntry = { credentials: AwsCredentialIdentity; expiresAtMs: number };
type ImdsSettings = { cacheKey: string; endpoint: URL; v1Disabled: boolean };

class ImdsHttpError extends Error {
  constructor(
    message: string,
    readonly transient: boolean,
    readonly statusCode?: number,
  ) {
    super(message);
    this.name = "ImdsHttpError";
  }
}

const sharedImdsCache = new Map<string, CachedMetadataEntry>();
const imdsInFlight = new Map<string, Promise<AwsCredentialIdentity>>();

function providerError(message: string, cause?: unknown): Error {
  return Object.assign(new Error(message, cause !== undefined ? { cause } : undefined), {
    name: "CredentialsProviderError",
    tryNextLink: false,
  });
}

function parseIniProfile(
  content: string,
  targetProfile: string,
  isConfigFile: boolean,
): Record<string, string> {
  const result: Record<string, string> = {};
  let active = false;
  let inSubsection = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.split(/(^|\s)[;#]/)[0]?.trim() ?? "";
    if (!trimmed) {
      continue;
    }
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      inSubsection = false;
      const section = trimmed.slice(1, -1);
      const match = INI_SECTION_PREFIX_RE.exec(section);
      active = isConfigFile
        ? match
          ? match[1] === "profile" && match[3] === targetProfile
          : section === "default" && targetProfile === "default"
        : !match && section === targetProfile;
      continue;
    }
    const eq = active ? trimmed.indexOf("=") : -1;
    if (eq <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (!value) {
      inSubsection = true;
      continue;
    }
    if (inSubsection && rawLine.trimStart() === rawLine) {
      inSubsection = false;
    }
    if (!inSubsection) {
      result[key] = value;
    }
  }
  return result;
}

async function resolveImdsSettings(init: DefaultProviderInit): Promise<ImdsSettings> {
  const home =
    process.env.HOME ||
    process.env.USERPROFILE ||
    (process.env.HOMEPATH ? `${process.env.HOMEDRIVE ?? ""}${process.env.HOMEPATH}` : "") ||
    homedir();
  const expand = (p: string) => (p.startsWith("~/") ? path.join(home, p.slice(2)) : p);
  const profile = init.profile || process.env.AWS_PROFILE || "default";
  const configPath = expand(
    init.configFilepath || process.env.AWS_CONFIG_FILE || path.join(home, ".aws", "config"),
  );
  const credsPath = expand(
    init.filepath ||
      process.env.AWS_SHARED_CREDENTIALS_FILE ||
      path.join(home, ".aws", "credentials"),
  );
  const [configText, credsText] = await Promise.all([
    readFile(configPath, "utf8").catch(() => ""),
    readFile(credsPath, "utf8").catch(() => ""),
  ]);
  const merged = {
    ...parseIniProfile(credsText, profile, false),
    ...parseIniProfile(configText, profile, true),
  };

  let endpointUrl =
    process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT?.trim() ||
    merged.ec2_metadata_service_endpoint?.trim();
  if (!endpointUrl) {
    const mode = (
      process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE?.trim() ||
      merged.ec2_metadata_service_endpoint_mode?.trim() ||
      "IPv4"
    ).toLowerCase();
    if (mode !== "ipv4" && mode !== "ipv6") {
      throw providerError(`Unsupported endpoint mode: ${mode}. Select from IPv4,IPv6`);
    }
    endpointUrl = mode === "ipv6" ? "http://[fd00:ec2::254]" : "http://169.254.169.254";
  }

  let endpoint: URL;
  try {
    endpoint = new URL(endpointUrl);
  } catch (error) {
    throw providerError(`Invalid EC2 metadata endpoint URL: ${endpointUrl}`, error);
  }

  const envV1 = process.env.AWS_EC2_METADATA_V1_DISABLED;
  const v1Disabled =
    Boolean(init.ec2MetadataV1Disabled) ||
    (envV1 !== undefined
      ? Boolean(envV1) && envV1 !== "false"
      : Boolean(merged.ec2_metadata_v1_disabled) && merged.ec2_metadata_v1_disabled !== "false");

  return { cacheKey: `${endpoint.href}\0${v1Disabled}`, endpoint, v1Disabled };
}

function imdsHttpRequest(
  endpoint: URL,
  reqPath: string,
  method: "GET" | "PUT",
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (!settled) {
        settled = true;
        clearTimeout(deadline);
        fn();
      }
    };
    const isHttps = endpoint.protocol === "https:";
    const basePath = endpoint.pathname.replace(/\/+$/, "");
    const req = (isHttps ? https : http).request(
      {
        hostname: endpoint.hostname.replace(/^\[(.+)\]$/, "$1"),
        port: endpoint.port ? Number(endpoint.port) : isHttps ? 443 : 80,
        path: `${basePath}${reqPath}`,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const code = res.statusCode ?? 400;
        if (code < 200 || code >= 300) {
          res.resume();
          req.destroy();
          const transient = code === 408 || code === 429 || code >= 500;
          finish(() => reject(new ImdsHttpError(`IMDS HTTP ${code}`, transient, code)));
          return;
        }
        const chunks: Buffer[] = [];
        const failIncomplete = (msg: string) => {
          req.destroy();
          finish(() => reject(new ImdsHttpError(msg, true)));
        };
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("aborted", () => failIncomplete("IMDS response aborted"));
        res.on("error", (err) => failIncomplete(err.message || "IMDS response error"));
        res.on("close", () => {
          if (!res.complete) {
            failIncomplete("IMDS response closed prematurely");
          }
        });
        res.on("end", () => {
          if (!res.complete) {
            failIncomplete("IMDS response truncated");
            return;
          }
          const text = Buffer.concat(chunks).toString("utf8");
          req.destroy();
          finish(() => resolve(text));
        });
      },
    );
    const deadline = setTimeout(() => {
      req.destroy();
      finish(() => reject(new ImdsHttpError("IMDS request timed out", true)));
    }, timeoutMs);
    deadline.unref();
    req.on("error", (err) => {
      req.destroy();
      finish(() => reject(new ImdsHttpError(err.message || "IMDS connection error", true)));
    });
    req.on("timeout", () => {
      req.destroy();
      finish(() => reject(new ImdsHttpError("IMDS socket timed out", true)));
    });
    req.end();
  });
}

async function withTransientRetry<T>(op: () => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt <= METADATA_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      return await op();
    } catch (error) {
      const delay = METADATA_RETRY_DELAYS_MS[attempt];
      if (delay !== undefined && error instanceof ImdsHttpError && error.transient) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, delay);
        });
        continue;
      }
      throw error;
    }
  }
  throw new ImdsHttpError("IMDS retries exhausted", false);
}

async function fetchEc2ImdsCredentials(
  settings: ImdsSettings,
  timeoutMs: number,
): Promise<AwsCredentialIdentity> {
  let authHeaders: Record<string, string> = {};
  try {
    const token = (
      await withTransientRetry(() =>
        imdsHttpRequest(
          settings.endpoint,
          IMDS_TOKEN_PATH,
          "PUT",
          { "x-aws-ec2-metadata-token-ttl-seconds": "21600" },
          timeoutMs,
        ),
      )
    ).trim();
    authHeaders = { "x-aws-ec2-metadata-token": token };
  } catch (error) {
    if (error instanceof ImdsHttpError && error.statusCode === 400) {
      throw providerError("EC2 Metadata token request returned error", error);
    }
    const v1Fallback =
      !settings.v1Disabled &&
      error instanceof ImdsHttpError &&
      (error.statusCode === 403 || error.statusCode === 404 || error.statusCode === 405);
    if (!v1Fallback) {
      throw providerError("Could not load credentials from any providers", error);
    }
  }

  let body: string;
  try {
    const roles = await withTransientRetry(() =>
      imdsHttpRequest(settings.endpoint, IMDS_CREDENTIALS_PATH, "GET", authHeaders, timeoutMs),
    );
    const role = roles.trim().split(/\r?\n/)[0]?.trim() ?? "";
    if (!role) {
      throw new ImdsHttpError("Empty IAM role name", false);
    }
    body = await withTransientRetry(() =>
      imdsHttpRequest(
        settings.endpoint,
        `${IMDS_CREDENTIALS_PATH}${encodeURIComponent(role)}`,
        "GET",
        authHeaders,
        timeoutMs,
      ),
    );
  } catch (error) {
    throw providerError("Could not load credentials from any providers", error);
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(body) as Record<string, unknown>;
  } catch (error) {
    throw providerError("Invalid response received from instance metadata service.", error);
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof parsed.AccessKeyId !== "string" ||
    typeof parsed.SecretAccessKey !== "string" ||
    typeof parsed.Token !== "string" ||
    typeof parsed.Expiration !== "string"
  ) {
    throw providerError("Invalid response received from instance metadata service.");
  }
  const expiration = new Date(parsed.Expiration);
  if (Number.isNaN(expiration.getTime())) {
    throw providerError("Invalid response received from instance metadata service.");
  }
  return {
    accessKeyId: parsed.AccessKeyId,
    secretAccessKey: parsed.SecretAccessKey,
    sessionToken: parsed.Token,
    expiration,
    ...(typeof parsed.AccountId === "string" && parsed.AccountId
      ? { accountId: parsed.AccountId }
      : {}),
  };
}

async function resolveEc2ImdsWithSharedCache(
  init: DefaultProviderInit,
): Promise<AwsCredentialIdentity> {
  const settings = await resolveImdsSettings(init);
  let cached = sharedImdsCache.get(settings.cacheKey);
  const now = Date.now();
  if (cached && cached.expiresAtMs - METADATA_REFRESH_WINDOW_MS > now) {
    return cached.credentials;
  }
  if (cached && cached.expiresAtMs <= now) {
    sharedImdsCache.delete(settings.cacheKey);
    cached = undefined;
  }

  const existing = imdsInFlight.get(settings.cacheKey);
  if (existing) {
    return existing;
  }

  const fallback = cached;
  const timeoutMs = init.timeout ?? METADATA_DEFAULT_TIMEOUT_MS;
  const run = (async () => {
    try {
      const credentials = await fetchEc2ImdsCredentials(settings, timeoutMs);
      if (credentials.expiration && credentials.expiration.getTime() > Date.now()) {
        if (sharedImdsCache.has(settings.cacheKey)) {
          sharedImdsCache.delete(settings.cacheKey);
        } else if (sharedImdsCache.size >= MAX_METADATA_CACHE_ENTRIES) {
          const oldest = sharedImdsCache.keys().next().value;
          if (oldest !== undefined) {
            sharedImdsCache.delete(oldest);
          }
        }
        sharedImdsCache.set(settings.cacheKey, {
          credentials,
          expiresAtMs: credentials.expiration.getTime(),
        });
      }
      return credentials;
    } catch (error) {
      if (fallback && fallback.expiresAtMs > Date.now()) {
        return fallback.credentials;
      }
      throw error;
    }
  })();

  imdsInFlight.set(settings.cacheKey, run);
  try {
    return await run;
  } finally {
    if (imdsInFlight.get(settings.cacheKey) === run) {
      imdsInFlight.delete(settings.cacheKey);
    }
  }
}

function createImdsInterceptLogger(upstream?: Logger): Logger {
  return {
    trace: (...args) => upstream?.trace?.(...args),
    debug: (...args) => {
      upstream?.debug?.(...args);
      if (
        args.some(
          (item) =>
            typeof item === "string" && item.includes("remoteProvider::fromInstanceMetadata"),
        )
      ) {
        throw EC2_IMDS_DELEGATE_SENTINEL;
      }
    },
    info: (...args) => upstream?.info?.(...args),
    warn: (...args) => upstream?.warn?.(...args),
    error: (...args) => upstream?.error?.(...args),
  };
}

/** Keep shared-file refresh on the chain that actually signs the Bedrock request. */
export function bedrockCredentialDefaultProvider(init: DefaultProviderInit) {
  let provider: ReturnType<typeof defaultProvider> | undefined;
  const logger = createImdsInterceptLogger(init.logger);
  return async (...args: Parameters<ReturnType<typeof defaultProvider>>) => {
    const { defaultProvider } = await import("@aws-sdk/credential-provider-node");
    provider ??= defaultProvider({ ...init, ignoreCache: true, logger });
    try {
      return await provider(...args);
    } catch (error) {
      if (error !== EC2_IMDS_DELEGATE_SENTINEL) {
        throw error;
      }
      return resolveEc2ImdsWithSharedCache(init);
    }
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
