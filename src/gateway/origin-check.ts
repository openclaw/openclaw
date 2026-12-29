import type { IncomingMessage } from "node:http";
import net from "node:net";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { resolveControlUiAllowedOrigins } from "../config/gateway-control-ui-origins.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeLowercaseStringSet } from "../shared/normalized-string-set.js";
import { getHeader } from "./http-header-value.js";
import {
  getRemoteControlUiIngressContext,
  hasCurrentRemoteControlUiIngress,
} from "./ingress-attribution.js";
import {
  isLocalDirectRequest,
  isLoopbackHost,
  isPrivateOrLoopbackAddress,
  normalizeHostHeader,
  resolveHostName,
} from "./net.js";
import { isOpenClawIdClawOrigin } from "./openclaw-id/claw-origin.js";
import type {
  GatewayWsBrowserOrigin,
  RemoteControlUiIngressContext,
} from "./server/client-identity-types.js";

export function checkGatewayWsBrowserOrigin(
  origin: GatewayWsBrowserOrigin,
  cfg: OpenClawConfig,
): OriginCheckResult {
  if (origin.openclawIdTunnel === true && isOpenClawIdClawOrigin(origin.origin)) {
    return { ok: true, matchedBy: "openclaw-id-claw" };
  }
  return checkBrowserOrigin({
    ...origin,
    allowedOrigins: resolveControlUiAllowedOrigins(cfg),
    allowHostHeaderOriginFallback:
      cfg.gateway?.controlUi?.dangerouslyAllowHostHeaderOriginFallback === true,
  });
}

type OriginCheckResult =
  | {
      ok: true;
      matchedBy:
        | "allowlist"
        | "host-header-fallback"
        | "private-same-origin"
        | "local-loopback"
        | "openclaw-id-claw";
    }
  | { ok: false; reason: string };

export type BrowserOriginPolicy = {
  requestHost?: string;
  origin?: string;
  fetchSite?: string;
  allowedOrigins?: string[];
  allowHostHeaderOriginFallback?: boolean;
  remoteControlUiIngress?: RemoteControlUiIngressContext;
};

export function resolveBrowserOriginPolicy(params: {
  req: IncomingMessage;
  cfg?: OpenClawConfig;
}): BrowserOriginPolicy {
  return {
    remoteControlUiIngress: getRemoteControlUiIngressContext(params.req),
    requestHost: getHeader(params.req, "host"),
    origin: getHeader(params.req, "origin"),
    fetchSite: getHeader(params.req, "sec-fetch-site"),
    allowedOrigins: resolveControlUiAllowedOrigins(params.cfg),
    allowHostHeaderOriginFallback:
      params.cfg?.gateway?.controlUi?.dangerouslyAllowHostHeaderOriginFallback === true,
  };
}

function parseOrigin(
  originRaw?: string,
): { origin: string; protocol: string; host: string; hostname: string } | null {
  const trimmed = (originRaw ?? "").trim();
  if (!trimmed || trimmed === "null") {
    return null;
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\/[^/?#\\]+\/?$/i.test(trimmed)) {
    return null;
  }
  const url = URL.parse(trimmed);
  if (!url || url.username || url.password || !url.protocol || !url.host) {
    return null;
  }
  const origin = url.origin === "null" ? `${url.protocol}//${url.host}` : url.origin;
  return {
    origin: normalizeLowercaseStringOrEmpty(origin),
    protocol: normalizeLowercaseStringOrEmpty(url.protocol),
    host: normalizeLowercaseStringOrEmpty(url.host),
    hostname: normalizeLowercaseStringOrEmpty(url.hostname),
  };
}

export function isGatewayHostBrowserOrigin(params: {
  requestHost?: string;
  origin?: string;
}): boolean {
  const parsedOrigin = parseOrigin(params.origin);
  const requestHost = normalizeHostHeader(params.requestHost);
  return Boolean(parsedOrigin && requestHost && parsedOrigin.host === requestHost);
}

export function normalizeChromeExtensionOrigin(originRaw?: string): string | undefined {
  const parsed = parseOrigin(originRaw);
  return parsed?.protocol === "chrome-extension:" && /^[a-p]{32}$/u.test(parsed.hostname)
    ? parsed.origin
    : undefined;
}

export function checkBrowserOrigin(params: {
  requestHost?: string;
  origin?: string;
  allowedOrigins?: string[];
  allowHostHeaderOriginFallback?: boolean;
  isLocalClient?: boolean;
  remoteControlUiIngress?: RemoteControlUiIngressContext;
}): OriginCheckResult {
  if (params.remoteControlUiIngress) {
    return hasCurrentRemoteControlUiIngress(params.remoteControlUiIngress) &&
      params.origin === params.remoteControlUiIngress.publicOrigin
      ? { ok: true, matchedBy: "allowlist" }
      : { ok: false, reason: "remote Control UI origin missing, stale, or not an exact match" };
  }
  const parsedOrigin = parseOrigin(params.origin);
  if (!parsedOrigin) {
    return { ok: false, reason: "origin missing or invalid" };
  }

  const allowlist = normalizeLowercaseStringSet((params.allowedOrigins ?? []).values());
  if (allowlist.has("*") || allowlist.has(parsedOrigin.origin)) {
    return { ok: true, matchedBy: "allowlist" };
  }

  const requestHost = normalizeHostHeader(params.requestHost);
  if (
    params.allowHostHeaderOriginFallback === true &&
    requestHost &&
    parsedOrigin.host === requestHost
  ) {
    return { ok: true, matchedBy: "host-header-fallback" };
  }
  if (
    requestHost &&
    parsedOrigin.host === requestHost &&
    isTrustedSameOriginHost(requestHost, params.isLocalClient)
  ) {
    return { ok: true, matchedBy: "private-same-origin" };
  }

  if (params.isLocalClient && isLoopbackHost(parsedOrigin.hostname)) {
    return { ok: true, matchedBy: "local-loopback" };
  }

  return { ok: false, reason: "origin not allowed" };
}

export function resolveAcceptedBrowserOrigin(params: {
  req: IncomingMessage;
  cfg?: OpenClawConfig;
}): string | undefined {
  const policy = resolveBrowserOriginPolicy(params);
  const origin = policy.origin?.trim();
  if (!origin) {
    return undefined;
  }
  return checkBrowserOrigin({
    ...policy,
    origin,
    isLocalClient: isLocalDirectRequest(params.req),
  }).ok
    ? origin
    : undefined;
}

function isTrustedSameOriginHost(hostHeader: string, isLocalClient?: boolean): boolean {
  const hostname = resolveHostName(hostHeader);
  if (!hostname) {
    return false;
  }
  if (isLoopbackHost(hostname)) {
    return isLocalClient !== false;
  }
  if (net.isIP(hostname) !== 0) {
    return isPrivateOrLoopbackAddress(hostname);
  }
  return hostname.endsWith(".local") || hostname.endsWith(".ts.net");
}
