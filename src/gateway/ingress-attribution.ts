import type { IncomingMessage } from "node:http";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { GatewayTrustedProxyConfig } from "../config/types.gateway.js";
import { createDedupeCache } from "../infra/dedupe.js";
import type { TailscaleWhoisIdentity } from "../infra/tailscale.js";
import { isOpenClawIdEnabled } from "../shared/openclaw-id-policy.js";
import { firstHeaderValue } from "./http-header-value.js";
import {
  hasForwardedRequestHeaders,
  isLoopbackAddress,
  isTrustedProxyAddress,
  resolveClientIp,
  resolveRequestClientIpFromHeaders,
} from "./net.js";
import type { OpenClawIdTunnelPrincipal } from "./openclaw-id/tunnel-principal.js";
import type { RemoteControlUiIngressContext } from "./server/client-identity-types.js";

export const PROXY_ATTRIBUTION_REQUIRED_REASON = "proxy_attribution_required";
export const PROXY_ATTRIBUTION_GUIDANCE =
  "Configure gateway.trustedProxies narrowly and make the proxy overwrite or safely rebuild forwarded client headers.";
const UNATTRIBUTABLE_PROXY_WARNING_WINDOW_MS = 5 * 60_000;
const UNATTRIBUTABLE_PROXY_WARNING_MAX_SOURCES = 16;

export type GatewayTailscaleIngressMode = "serve" | "funnel";

export type GatewayTailscaleIngressEndpoint = {
  host: "127.0.0.1";
  port: number;
};

export type GatewayIngressTransport =
  | { kind: "ordinary" }
  | { kind: "remote-forwarded"; context: RemoteControlUiIngressContext }
  | { kind: "managed-tailscale"; mode: GatewayTailscaleIngressMode }
  | OpenClawIdTunnelIngressTransport;

type OpenClawIdTunnelIngressTransport = {
  kind: "openclaw-id-tunnel";
  peerKey: string;
  resolveChannel?: () => OpenClawIdTunnelPrincipal | undefined;
  clientIp: string;
};

export type VerifiedTailscaleIngressIdentity = {
  login: string;
  name: string;
  profilePic?: string;
};

type GatewayIngressRateLimitSubject = {
  key: string;
};

type AttributedGatewayIngress = {
  clientIp: string;
  rateLimit: {
    subject: GatewayIngressRateLimitSubject;
    resetOnSuccess: true;
  };
};

export type GatewayIngressAttribution =
  | (AttributedGatewayIngress & { kind: "direct-local" })
  | (AttributedGatewayIngress & { kind: "direct-remote" })
  | (AttributedGatewayIngress & { kind: "remote-forwarded" })
  | (AttributedGatewayIngress & {
      kind: "trusted-proxy";
      externalTailscaleExposure?: "funnel";
    })
  | (AttributedGatewayIngress & {
      kind: "tailscale-serve";
      verifyIdentity: () => Promise<VerifiedTailscaleIngressIdentity | null | undefined>;
    })
  | (AttributedGatewayIngress & { kind: "tailscale-funnel" })
  | (AttributedGatewayIngress & OpenClawIdTunnelIngressTransport)
  | {
      kind: "unattributable-proxy";
      reason: typeof PROXY_ATTRIBUTION_REQUIRED_REASON;
      guidance: typeof PROXY_ATTRIBUTION_GUIDANCE;
      remoteAddress: string;
    };

export type GatewayAttributedIngress = Exclude<
  GatewayIngressAttribution,
  { kind: "unattributable-proxy" }
>;

type TailscaleWhoisLookup = (ip: string) => Promise<TailscaleWhoisIdentity | null>;

const requestTransport = new WeakMap<IncomingMessage, GatewayIngressTransport>();
const preparedAttribution = new WeakMap<IncomingMessage, GatewayIngressAttribution>();

export function markGatewayIngressTransport(
  req: IncomingMessage,
  transport: GatewayIngressTransport,
): void {
  const existing = requestTransport.get(req);
  if (existing) {
    if (
      existing.kind !== transport.kind ||
      (existing.kind === "remote-forwarded" &&
        transport.kind === "remote-forwarded" &&
        existing.context !== transport.context) ||
      (existing.kind === "managed-tailscale" &&
        transport.kind === "managed-tailscale" &&
        existing.mode !== transport.mode) ||
      (existing.kind === "openclaw-id-tunnel" &&
        transport.kind === "openclaw-id-tunnel" &&
        (existing.peerKey !== transport.peerKey ||
          existing.resolveChannel !== transport.resolveChannel))
    ) {
      throw new Error("Gateway ingress transport was already assigned");
    }
    return;
  }
  if (preparedAttribution.has(req)) {
    throw new Error("Gateway ingress policy already prepared before transport assignment");
  }
  requestTransport.set(req, Object.freeze({ ...transport }));
}

export function readGatewayIngressTransport(
  req: IncomingMessage,
): GatewayIngressTransport | undefined {
  return requestTransport.get(req);
}

export function isManagedTailscaleServeRequest(
  req: IncomingMessage,
  attribution: GatewayIngressAttribution,
): boolean {
  const transport = readGatewayIngressTransport(req);
  return (
    attribution.kind === "tailscale-serve" &&
    transport?.kind === "managed-tailscale" &&
    transport.mode === "serve"
  );
}

export function isOpenClawIdBrowserChannelRequest(req: IncomingMessage): boolean {
  const transport = readGatewayIngressTransport(req);
  return transport?.kind === "openclaw-id-tunnel" && transport.resolveChannel !== undefined;
}

export function getRemoteControlUiIngressContext(
  req: IncomingMessage,
): RemoteControlUiIngressContext | undefined {
  const transport = readGatewayIngressTransport(req);
  return transport?.kind === "remote-forwarded" ? transport.context : undefined;
}

export function assertRemoteControlUiIngressCurrent(
  context: RemoteControlUiIngressContext | undefined,
): void {
  context?.signal.throwIfAborted();
  context?.assertCurrent();
}

export function hasCurrentRemoteControlUiIngress(
  context: RemoteControlUiIngressContext | undefined,
): boolean {
  try {
    assertRemoteControlUiIngressCurrent(context);
    return true;
  } catch {
    return false;
  }
}

function unattributableProxy(remoteAddress: string): GatewayIngressAttribution {
  return {
    kind: "unattributable-proxy",
    reason: PROXY_ATTRIBUTION_REQUIRED_REASON,
    guidance: PROXY_ATTRIBUTION_GUIDANCE,
    remoteAddress,
  };
}

function attributed<
  Kind extends Exclude<GatewayIngressAttribution["kind"], "unattributable-proxy">,
>(kind: Kind, clientIp: string): AttributedGatewayIngress & { kind: Kind } {
  return {
    kind,
    clientIp,
    rateLimit: {
      subject: {
        key: clientIp,
      },
      resetOnSuccess: true,
    },
  };
}

function hasTailscaleProxyHeaders(req: IncomingMessage): boolean {
  const headers = req.headers ?? {};
  return Boolean(
    headers["x-forwarded-for"] && headers["x-forwarded-proto"] && headers["x-forwarded-host"],
  );
}

function hasTailscaleOwnedHeaders(req: IncomingMessage): boolean {
  const headers = req.headers ?? {};
  return [
    "tailscale-funnel-request",
    "tailscale-headers-info",
    "tailscale-user-login",
    "tailscale-user-name",
    "tailscale-user-profile-pic",
  ].some((name) => headers[name] !== undefined);
}

function resolveTailscaleClientIp(req: IncomingMessage): string | undefined {
  return resolveClientIp({
    remoteAddr: req.socket?.remoteAddress,
    forwardedFor: firstHeaderValue(req.headers?.["x-forwarded-for"]),
    trustedProxies: ["127.0.0.1", "::1"],
  });
}

function resolveManagedTailscaleIngress(params: {
  req: IncomingMessage;
  mode: GatewayTailscaleIngressMode;
  remoteAddress: string;
  tailscaleWhois: TailscaleWhoisLookup;
}): GatewayIngressAttribution {
  const { req, mode, remoteAddress, tailscaleWhois } = params;
  if (!isLoopbackAddress(remoteAddress) || !hasTailscaleProxyHeaders(req)) {
    return unattributableProxy(remoteAddress);
  }
  const clientIp = resolveTailscaleClientIp(req);
  if (!clientIp || isLoopbackAddress(clientIp)) {
    return unattributableProxy(remoteAddress);
  }
  const funnelMarker = firstHeaderValue(req.headers?.["tailscale-funnel-request"]);
  if (mode === "funnel") {
    return !funnelMarker || funnelMarker === "?1"
      ? attributed("tailscale-funnel", clientIp)
      : unattributableProxy(remoteAddress);
  }
  if (funnelMarker) {
    return unattributableProxy(remoteAddress);
  }

  const headerLogin = normalizeOptionalString(req.headers?.["tailscale-user-login"]);
  const headerName = normalizeOptionalString(req.headers?.["tailscale-user-name"]);
  const profilePic = normalizeOptionalString(req.headers?.["tailscale-user-profile-pic"]);
  const hasIdentityEvidence = [
    "tailscale-user-login",
    "tailscale-user-name",
    "tailscale-user-profile-pic",
  ].some((name) => req.headers[name] !== undefined);
  let identityPromise: Promise<VerifiedTailscaleIngressIdentity | null | undefined> | undefined;
  const verifyIdentity = () => {
    if (!headerLogin) {
      return Promise.resolve(hasIdentityEvidence ? null : undefined);
    }
    identityPromise ??= (async () => {
      try {
        const whois = await tailscaleWhois(clientIp);
        if (!whois?.login || whois.login.toLowerCase() !== headerLogin.toLowerCase()) {
          return null;
        }
        return {
          login: whois.login,
          name: whois.name ?? headerName ?? whois.login,
          ...(profilePic ? { profilePic } : {}),
        };
      } catch {
        return null;
      }
    })();
    return identityPromise;
  };
  return { ...attributed("tailscale-serve", clientIp), verifyIdentity };
}

export function hasGatewayProxyIdentityHeaders(
  req: IncomingMessage,
  trustedProxy?: Pick<GatewayTrustedProxyConfig, "userHeader" | "requiredHeaders">,
): boolean {
  return [
    "cf-access-authenticated-user-email",
    "cf-access-jwt-assertion",
    "remote-user",
    "x-remote-user",
    trustedProxy?.userHeader,
    ...(trustedProxy?.requiredHeaders ?? []),
  ].some((name) => name && req.headers[name.trim().toLowerCase()] !== undefined);
}

function resolveGatewayIngressAttribution(params: {
  req: IncomingMessage;
  trustedProxies?: string[];
  trustedProxy?: Pick<GatewayTrustedProxyConfig, "userHeader" | "requiredHeaders">;
  allowRealIpFallback?: boolean;
  tailscaleWhois?: TailscaleWhoisLookup;
}): GatewayIngressAttribution {
  const { req } = params;
  const remoteAddress =
    resolveClientIp({ remoteAddr: req.socket?.remoteAddress }) ??
    req.socket?.remoteAddress ??
    "unknown";
  const transport = requestTransport.get(req) ?? { kind: "ordinary" as const };

  if (transport.kind === "remote-forwarded") {
    return Object.freeze({
      kind: "remote-forwarded",
      clientIp: remoteAddress,
      rateLimit: Object.freeze({
        subject: Object.freeze({ key: `remote-control-ui:${transport.context.pluginId}` }),
        resetOnSuccess: true as const,
      }),
    });
  }

  if (transport.kind === "openclaw-id-tunnel") {
    return Object.freeze({
      kind: "openclaw-id-tunnel",
      clientIp: transport.clientIp,
      peerKey: transport.peerKey,
      ...(transport.resolveChannel ? { resolveChannel: transport.resolveChannel } : {}),
      rateLimit: Object.freeze({
        subject: Object.freeze({ key: `openclaw-id:${transport.peerKey}` }),
        resetOnSuccess: true as const,
      }),
    });
  }

  if (transport.kind === "managed-tailscale") {
    return resolveManagedTailscaleIngress({
      req,
      mode: transport.mode,
      remoteAddress,
      tailscaleWhois:
        params.tailscaleWhois ??
        (async (ip) => {
          const { readTailscaleWhoisIdentity } = await import("../infra/tailscale.js");
          return readTailscaleWhoisIdentity(ip);
        }),
    });
  }

  const hasProxyHeaders = hasForwardedRequestHeaders(req);
  const hasTailscaleHeaders = hasTailscaleOwnedHeaders(req);
  const hasIdentityHeaders =
    isOpenClawIdEnabled(getRuntimeConfigSnapshot()?.gateway?.openclawId) &&
    hasGatewayProxyIdentityHeaders(req, params.trustedProxy);
  if (
    isLoopbackAddress(remoteAddress) &&
    !hasProxyHeaders &&
    !hasTailscaleHeaders &&
    !hasIdentityHeaders
  ) {
    return attributed("direct-local", remoteAddress);
  }
  if (isTrustedProxyAddress(remoteAddress, params.trustedProxies)) {
    const clientIp = resolveRequestClientIpFromHeaders(
      req,
      params.trustedProxies,
      params.allowRealIpFallback === true,
    );
    if (!clientIp || isLoopbackAddress(clientIp)) {
      return unattributableProxy(remoteAddress);
    }
    return {
      ...attributed("trusted-proxy", clientIp),
      ...(firstHeaderValue(req.headers?.["tailscale-funnel-request"]) === "?1"
        ? { externalTailscaleExposure: "funnel" as const }
        : {}),
    };
  }
  if (hasProxyHeaders || hasTailscaleHeaders || hasIdentityHeaders) {
    return unattributableProxy(remoteAddress);
  }
  return attributed("direct-remote", remoteAddress);
}

export function prepareGatewayIngressAttribution(
  params: Parameters<typeof resolveGatewayIngressAttribution>[0],
): GatewayIngressAttribution {
  const existing = preparedAttribution.get(params.req);
  if (existing) {
    return existing;
  }
  const prepared = resolveGatewayIngressAttribution(params);
  preparedAttribution.set(params.req, prepared);
  return prepared;
}

export function readPreparedGatewayIngressAttribution(
  req: IncomingMessage,
): GatewayIngressAttribution | undefined {
  return preparedAttribution.get(req);
}

export function isGatewayDirectLocalRequest(req: IncomingMessage): boolean {
  return readPreparedGatewayIngressAttribution(req)?.kind === "direct-local";
}

export type GatewayUnattributableProxyReporter = (
  attribution: Extract<GatewayIngressAttribution, { kind: "unattributable-proxy" }>,
) => void;

export function createGatewayUnattributableProxyReporter(log: {
  warn: (message: string) => void;
}): GatewayUnattributableProxyReporter {
  const reportedSources = createDedupeCache({
    ttlMs: UNATTRIBUTABLE_PROXY_WARNING_WINDOW_MS,
    maxSize: UNATTRIBUTABLE_PROXY_WARNING_MAX_SOURCES * 2,
  });
  let windowStartedAt = Date.now();
  let lastObservedAt = windowStartedAt;
  let emittedInWindow = 0;
  return (attribution) => {
    const now = Date.now();
    if (now < lastObservedAt || now - windowStartedAt >= UNATTRIBUTABLE_PROXY_WARNING_WINDOW_MS) {
      windowStartedAt = now;
      emittedInWindow = 0;
      if (now < lastObservedAt) {
        reportedSources.clear();
      }
    }
    lastObservedAt = now;
    if (
      emittedInWindow >= UNATTRIBUTABLE_PROXY_WARNING_MAX_SOURCES ||
      reportedSources.peek(attribution.remoteAddress, now)
    ) {
      return;
    }
    reportedSources.check(attribution.remoteAddress, now);
    emittedInWindow += 1;
    log.warn(
      `gateway: observed unattributable proxy-shaped traffic from ${attribution.remoteAddress}; Gateway-authenticated routes reject it, while plugin-authenticated routes ignore forwarded claims. ${attribution.guidance}`,
    );
  };
}
