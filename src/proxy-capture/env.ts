import { randomUUID } from "node:crypto";
import type { Agent } from "node:http";
import path from "node:path";
import process from "node:process";
import { isLoopbackIpAddress } from "@openclaw/net-policy/ip";
import { resolveStateDir } from "../config/paths.js";
import { normalizeHostname } from "../infra/net/hostname.js";
import { loadProxyline } from "../infra/net/proxyline-runtime.js";

// Debug proxy CA files live under OpenClaw state. Capture data lives in the
// shared global state database.
function resolveDebugProxyRootDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveStateDir(env), "debug-proxy");
}

function resolveDebugProxyCertDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveDebugProxyRootDir(env), "certs");
}

// Environment contract for debug proxy capture. These vars are passed to child
// processes and provider transports so capture sessions share one store/proxy.
const OPENCLAW_DEBUG_PROXY_ENABLED = "OPENCLAW_DEBUG_PROXY_ENABLED";
const OPENCLAW_DEBUG_PROXY_URL = "OPENCLAW_DEBUG_PROXY_URL";
const OPENCLAW_DEBUG_PROXY_CERT_DIR = "OPENCLAW_DEBUG_PROXY_CERT_DIR";
const OPENCLAW_DEBUG_PROXY_SESSION_ID = "OPENCLAW_DEBUG_PROXY_SESSION_ID";
const OPENCLAW_DEBUG_PROXY_REQUIRE = "OPENCLAW_DEBUG_PROXY_REQUIRE";
const OPENCLAW_DEBUG_PROXY_UPSTREAM = "OPENCLAW_DEBUG_PROXY_UPSTREAM";
export const DEBUG_PROXY_CHILD_CAPTURE_USERNAME = "openclaw-capture";

export function readDebugProxyChildEndpoint(env: NodeJS.ProcessEnv = process.env): URL | undefined {
  const endpoint = URL.parse(env[OPENCLAW_DEBUG_PROXY_URL]?.trim() ?? "");
  return endpoint?.username === DEBUG_PROXY_CHILD_CAPTURE_USERNAME ? endpoint : undefined;
}

/** Recover the provider routing env hidden by the wrapper's loopback listener. */
export function readDebugProxyChildUpstreamEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv | undefined {
  const endpoint = readDebugProxyChildEndpoint(env);
  if (!endpoint?.password || endpoint.protocol !== "http:") {
    return undefined;
  }
  const host = normalizeHostname(endpoint.hostname);
  if (host !== "localhost" && !isLoopbackIpAddress(host)) {
    return undefined;
  }
  const isListener = (value: string | undefined) => {
    const url = URL.parse(value ?? "");
    return (
      url?.protocol === endpoint.protocol &&
      url.port === endpoint.port &&
      normalizeHostname(url.hostname) === host
    );
  };
  const restore = (value: string | undefined, original: string | undefined) => {
    if (!isListener(value)) {
      return value;
    }
    // A fixed listener port can also appear in the inherited environment.
    return isListener(original) ? undefined : original;
  };
  // The private handoff is [HTTP_PROXY, HTTPS_PROXY]. Missing or malformed
  // data must not make the capture listener an upstream proxy.
  let originalHttp: string | undefined;
  let originalHttps: string | undefined;
  try {
    const upstream: unknown = JSON.parse(env[OPENCLAW_DEBUG_PROXY_UPSTREAM] ?? "null");
    if (
      Array.isArray(upstream) &&
      upstream.length === 2 &&
      typeof upstream[0] === "string" &&
      typeof upstream[1] === "string"
    ) {
      originalHttp = upstream[0];
      originalHttps = upstream[1];
    }
  } catch {
    // Keep the defaults: restore() will strip the listener without a replacement.
  }
  return {
    HTTP_PROXY: restore(env.HTTP_PROXY, originalHttp),
    HTTPS_PROXY: restore(env.HTTPS_PROXY, originalHttps),
    // On Windows, lowercase lookups may also see the uppercase wrapper URL.
    http_proxy: restore(env.http_proxy, originalHttp),
    https_proxy: restore(env.https_proxy, originalHttps),
    NO_PROXY: env.NO_PROXY,
    no_proxy: env.no_proxy,
  };
}

export type DebugProxySettings = {
  enabled: boolean;
  required: boolean;
  proxyUrl?: string;
  /** @deprecated Capture storage now lives in the shared state database. */
  dbPath: string;
  /** @deprecated Capture payloads now live in the shared state database. */
  blobDir: string;
  certDir: string;
  sessionId: string;
  sourceProcess: string;
};

let cachedImplicitSessionId: string | undefined;

function isTruthy(value: string | undefined): boolean {
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

export function resolveDebugProxySettings(
  env: NodeJS.ProcessEnv = process.env,
): DebugProxySettings {
  const enabled = isTruthy(env[OPENCLAW_DEBUG_PROXY_ENABLED]);
  const explicitSessionId = env[OPENCLAW_DEBUG_PROXY_SESSION_ID]?.trim() || undefined;
  const childEndpoint = readDebugProxyChildEndpoint(env);
  // Local implicit sessions stay stable within one process so repeated callers
  // write to the same capture session until an explicit id overrides it.
  const sessionId = explicitSessionId ?? (cachedImplicitSessionId ??= randomUUID());
  return {
    enabled,
    required: isTruthy(env[OPENCLAW_DEBUG_PROXY_REQUIRE]),
    // Child credentials belong only to the private capture endpoint, never stored facts or proxies.
    proxyUrl: childEndpoint?.origin ?? (env[OPENCLAW_DEBUG_PROXY_URL]?.trim() || undefined),
    dbPath: path.join(resolveDebugProxyRootDir(env), "capture.sqlite"),
    blobDir: path.join(resolveDebugProxyRootDir(env), "blobs"),
    certDir: env[OPENCLAW_DEBUG_PROXY_CERT_DIR]?.trim() || resolveDebugProxyCertDir(env),
    sessionId,
    sourceProcess: "openclaw",
  };
}

export function resolveEnabledDebugProxySettings(
  resolved?: DebugProxySettings,
): DebugProxySettings | undefined {
  // Disabled transport capture must not discover filesystem paths on every frame.
  // Explicit settings retain their lifecycle; ambient callers observe current env.
  if (!(resolved?.enabled ?? isTruthy(process.env[OPENCLAW_DEBUG_PROXY_ENABLED]))) {
    return undefined;
  }
  return resolved ?? resolveDebugProxySettings();
}

export function applyDebugProxyEnv(
  env: NodeJS.ProcessEnv,
  params: {
    proxyUrl: string;
    sessionId: string;
    certDir?: string;
  },
): NodeJS.ProcessEnv {
  // Child process env forces proxy capture and standard proxy variables while
  // preserving unrelated environment values.
  return {
    ...env,
    [OPENCLAW_DEBUG_PROXY_ENABLED]: "1",
    [OPENCLAW_DEBUG_PROXY_REQUIRE]: "1",
    [OPENCLAW_DEBUG_PROXY_URL]: params.proxyUrl,
    [OPENCLAW_DEBUG_PROXY_CERT_DIR]: params.certDir ?? resolveDebugProxyCertDir(env),
    [OPENCLAW_DEBUG_PROXY_SESSION_ID]: params.sessionId,
    [OPENCLAW_DEBUG_PROXY_UPSTREAM]: JSON.stringify([env.HTTP_PROXY ?? "", env.HTTPS_PROXY ?? ""]),
    HTTP_PROXY: params.proxyUrl,
    HTTPS_PROXY: params.proxyUrl,
    ALL_PROXY: params.proxyUrl,
  };
}

export function createDebugProxyWebSocketAgent(settings: DebugProxySettings): Agent | undefined {
  if (!settings.enabled || !settings.proxyUrl) {
    return undefined;
  }
  return loadProxyline().createAmbientNodeProxyAgent({
    protocol: "https",
    env: {
      HTTP_PROXY: settings.proxyUrl,
      HTTPS_PROXY: settings.proxyUrl,
      ALL_PROXY: undefined,
      NO_PROXY: undefined,
      http_proxy: undefined,
      https_proxy: undefined,
      all_proxy: undefined,
      no_proxy: undefined,
    },
  }) as Agent | undefined;
}

// Configured URLs win over ambient capture settings; callers use this when a
// channel/provider already exposes an explicit proxy option.
export function resolveEffectiveDebugProxyUrl(configuredProxyUrl?: string): string | undefined {
  const explicit = configuredProxyUrl?.trim();
  if (explicit) {
    return explicit;
  }
  return resolveEnabledDebugProxySettings()?.proxyUrl;
}
