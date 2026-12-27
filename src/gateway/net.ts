import type { IncomingMessage } from "node:http";
import net from "node:net";
import os from "node:os";
import {
  isCanonicalDottedDecimalIPv4,
  isParsedIpInCidr,
  isLoopbackIpAddress,
  isPrivateOrLoopbackIpAddress,
  isRfc8215LocalUseNat64Ipv6Address,
  normalizeIpAddress,
  parseIpAddressOrCidr,
  parseNormalizedIpAddress,
  type ParsedIpAddress,
} from "@openclaw/net-policy/ip";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { parseHostForAddressChecks } from "../../packages/gateway-client/src/client-address-utils.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { GatewayBindMode } from "../config/types.gateway.js";
import { isContainerEnvironment } from "../infra/container-environment.js";
import {
  pickMatchingExternalInterfaceAddress,
  safeNetworkInterfaces,
} from "../infra/network-interfaces.js";
import { pickPrimaryTailnetIPv4 } from "../infra/tailnet.js";
import { firstHeaderValue } from "./http-header-value.js";
import { normalizeWebSocketProtocol } from "./websocket-protocol.js";

export function pickPrimaryLanIPv4(): string | undefined {
  return pickMatchingExternalInterfaceAddress(os.networkInterfaces(), {
    family: "IPv4",
    preferredNames: ["en0", "eth0"],
  });
}

export function normalizeHostHeader(hostHeader?: string): string {
  return normalizeLowercaseStringOrEmpty(hostHeader);
}

export function resolveHostName(hostHeader?: string): string {
  const host = normalizeHostHeader(hostHeader);
  if (!host) {
    return "";
  }
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end !== -1) {
      return host.slice(1, end);
    }
  }
  if (net.isIP(host) === 6) {
    return host;
  }
  const [name] = host.split(":");
  return name ?? "";
}

export function isLoopbackAddress(ip: string | undefined): boolean {
  return isLoopbackIpAddress(ip);
}

export function hasForwardedRequestHeaders(req?: IncomingMessage): boolean {
  if (!req) {
    return false;
  }
  const headers = req.headers ?? {};
  return Object.keys(headers).some((header) => {
    const normalized = normalizeLowercaseStringOrEmpty(header);
    return (
      normalized === "forwarded" ||
      normalized === "x-real-ip" ||
      normalized.startsWith("x-forwarded-")
    );
  });
}

export function isLocalDirectRequest(req?: IncomingMessage): boolean {
  return Boolean(
    req && !hasForwardedRequestHeaders(req) && isLoopbackAddress(req.socket?.remoteAddress),
  );
}

export function resolveLocalInterfaceAddressMatch(ip: string | undefined): boolean | undefined {
  const normalized = normalizeIpAddress(ip);
  if (!normalized) {
    return false;
  }
  const effectiveSnapshot = safeNetworkInterfaces();
  if (!effectiveSnapshot) {
    return undefined;
  }

  for (const entries of Object.values(effectiveSnapshot)) {
    for (const entry of entries ?? []) {
      if (normalizeIpAddress(entry.address) === normalized) {
        return true;
      }
    }
  }
  return false;
}

export function isPrivateOrLoopbackAddress(ip: string | undefined): boolean {
  return isPrivateOrLoopbackIpAddress(ip) && !isRfc8215LocalUseNat64Ipv6Address(ip);
}

function stripOptionalPort(ip: string): string {
  if (ip.startsWith("[")) {
    const end = ip.indexOf("]");
    if (end !== -1) {
      return ip.slice(1, end);
    }
  }
  if (net.isIP(ip)) {
    return ip;
  }
  const lastColon = ip.lastIndexOf(":");
  if (lastColon > -1 && ip.includes(".") && ip.indexOf(":") === lastColon) {
    const candidate = ip.slice(0, lastColon);
    if (net.isIP(candidate) === 4) {
      return candidate;
    }
  }
  return ip;
}

function parseIpLiteral(raw: string | undefined): ParsedIpAddress | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return undefined;
  }
  const stripped = stripOptionalPort(trimmed);
  const normalized = parseNormalizedIpAddress(stripped);
  if (!normalized || net.isIP(normalized.toString()) === 0) {
    return undefined;
  }
  return normalized;
}

type ProxyRanges = ReturnType<typeof parseIpAddressOrCidr>[];
const trustedProxyRanges = new WeakMap<string[], { source: string[]; ranges: ProxyRanges }>();

function getTrustedProxyRanges(proxies: string[] | undefined): ProxyRanges | undefined {
  if (!proxies?.length) {
    return undefined;
  }
  const cached = trustedProxyRanges.get(proxies);
  if (cached && cached.source.length === proxies.length) {
    let index = 0;
    while (index < proxies.length && cached.source[index] === proxies[index]) {
      index++;
    }
    if (index === proxies.length) {
      return cached.ranges;
    }
  }
  const ranges = proxies.map(parseIpAddressOrCidr);
  trustedProxyRanges.set(proxies, { source: proxies.slice(), ranges });
  return ranges;
}

function isTrustedParsedProxyAddress(
  ip: ParsedIpAddress,
  ranges: ProxyRanges | undefined,
): boolean {
  return ranges?.some((range) => isParsedIpInCidr(ip, range)) ?? false;
}

export function isTrustedProxyAddress(ip: string | undefined, trustedProxies?: string[]): boolean {
  const normalized = parseNormalizedIpAddress(ip);
  return normalized
    ? isTrustedParsedProxyAddress(normalized, getTrustedProxyRanges(trustedProxies))
    : false;
}

export function resolveClientIp(params: {
  remoteAddr?: string;
  forwardedFor?: string;
  realIp?: string;
  trustedProxies?: string[];
  allowRealIpFallback?: boolean;
}): string | undefined {
  const remote = parseNormalizedIpAddress(params.remoteAddr);
  if (!remote) {
    return undefined;
  }
  const ranges = getTrustedProxyRanges(params.trustedProxies);
  if (!isTrustedParsedProxyAddress(remote, ranges)) {
    return remote.toString();
  }
  const forwardedChain = params.forwardedFor?.split(",") ?? [];
  for (let index = forwardedChain.length - 1; index >= 0; index--) {
    const hop = parseIpLiteral(forwardedChain[index]);
    if (hop && hop.range() !== "loopback" && !isTrustedParsedProxyAddress(hop, ranges)) {
      return hop.toString();
    }
  }
  if (params.allowRealIpFallback) {
    return parseIpLiteral(params.realIp)?.toString();
  }
  return undefined;
}

export function resolveRequestClientIpFromHeaders(
  req?: IncomingMessage,
  trustedProxies?: string[],
  allowRealIpFallback = false,
): string | undefined {
  if (!req) {
    return undefined;
  }
  return resolveClientIp({
    remoteAddr: req.socket?.remoteAddress ?? "",
    forwardedFor: firstHeaderValue(req.headers?.["x-forwarded-for"]),
    realIp: firstHeaderValue(req.headers?.["x-real-ip"]),
    trustedProxies,
    allowRealIpFallback,
  });
}

export { isContainerEnvironment };

export function resolveCustomGatewayBindHost(customHost?: string): string | undefined {
  const host = customHost?.trim();
  return host && isValidIPv4(host) ? host : undefined;
}

export async function resolveGatewayBindHost(
  bind: GatewayBindMode | undefined,
  customHost?: string,
): Promise<string> {
  const mode = bind ?? "loopback";

  if (mode === "loopback") {
    return "127.0.0.1";
  }

  if (mode === "tailnet") {
    const tailnetIP = pickPrimaryTailnetIPv4();
    if (tailnetIP && (await canBindToHost(tailnetIP))) {
      return tailnetIP;
    }
  }
  if (mode === "tailnet" || (mode === "auto" && !isContainerEnvironment())) {
    return (await canBindToHost("127.0.0.1")) ? "127.0.0.1" : "0.0.0.0";
  }
  if (mode === "custom") {
    const host = resolveCustomGatewayBindHost(customHost);
    if (host && (await canBindToHost(host))) {
      return host;
    }
  }

  return "0.0.0.0";
}

export function defaultGatewayBindMode(tailscaleMode?: string): GatewayBindMode {
  if (tailscaleMode && tailscaleMode !== "off") {
    return "loopback";
  }
  return isContainerEnvironment() ? "auto" : "loopback";
}

async function canBindToHost(host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const testServer = net.createServer();
    const timeout = setTimeout(() => finish(false), resolveTimeoutMs("gateway.net", 3000));
    const finish = (canBind: boolean) => {
      clearTimeout(timeout);
      testServer.close();
      resolve(canBind);
    };
    testServer.once("error", () => finish(false));
    testServer.once("listening", () => finish(true));
    try {
      testServer.listen(0, host);
    } catch {
      finish(false);
    }
  });
}

export async function resolveGatewayListenHosts(bindHost: string): Promise<string[]> {
  const requiredHosts = resolveGatewayRequiredListenHosts(bindHost);
  if (bindHost !== "127.0.0.1") {
    return requiredHosts;
  }
  if (process.platform === "win32") {
    return [bindHost];
  }
  if (await canBindToHost("::1")) {
    return [bindHost, "::1"];
  }
  return [bindHost];
}

export function resolveGatewayRequiredListenHosts(bindHost: string): string[] {
  if (!isValidIPv4(bindHost) || bindHost === "0.0.0.0" || bindHost === "127.0.0.1") {
    return [bindHost];
  }
  return [bindHost, "127.0.0.1"];
}

export function isValidIPv4(host: string): boolean {
  return isCanonicalDottedDecimalIPv4(host);
}

export function isLoopbackHost(host: string): boolean {
  const parsed = typeof host === "string" ? parseHostForAddressChecks(host) : null;
  if (!parsed) {
    return false;
  }
  if (parsed.isLocalhost) {
    return true;
  }
  return isLoopbackAddress(parsed.unbracketedHost);
}

export function isLoopbackGatewayUrl(rawUrl: string): boolean {
  try {
    const hostname = new URL(rawUrl).hostname.toLowerCase();
    const unbracketed =
      hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
    return unbracketed === "localhost" || isLoopbackIpAddress(unbracketed);
  } catch {
    return false;
  }
}

export function isLocalishHost(hostHeader?: string): boolean {
  const host = resolveHostName(hostHeader);
  if (!host) {
    return false;
  }
  return isLoopbackHost(host) || host.endsWith(".ts.net");
}

export function isPrivateOrLoopbackHost(host: string): boolean {
  const parsed = typeof host === "string" ? parseHostForAddressChecks(host) : null;
  if (!parsed) {
    return false;
  }
  if (parsed.isLocalhost) {
    return true;
  }
  const normalized = normalizeIpAddress(parsed.unbracketedHost);
  if (!normalized || !isPrivateOrLoopbackAddress(normalized)) {
    return false;
  }
  if (net.isIP(normalized) === 6) {
    if (normalized.startsWith("ff")) {
      return false;
    }
    if (normalized === "::") {
      return false;
    }
  }
  return true;
}

export function isSecureWebSocketUrl(
  url: string,
  opts?: {
    allowPrivateWs?: boolean;
  },
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  const protocol = normalizeWebSocketProtocol(parsed.protocol);

  if (protocol === "wss:") {
    return true;
  }

  if (protocol !== "ws:") {
    return false;
  }

  if (isLoopbackHost(parsed.hostname)) {
    return true;
  }
  if (isTrustedPlaintextWebSocketHost(parsed.hostname)) {
    return true;
  }
  if (opts?.allowPrivateWs) {
    const hostForIpCheck =
      parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]")
        ? parsed.hostname.slice(1, -1)
        : parsed.hostname;
    return net.isIP(hostForIpCheck) === 0;
  }
  return false;
}

function isTrustedPlaintextWebSocketHost(hostname: string): boolean {
  if (isPrivateOrLoopbackHost(hostname)) {
    return true;
  }
  const normalized = normalizeLowercaseStringOrEmpty(hostname).replace(/\.+$/, "");
  return normalized.endsWith(".local") || normalized.endsWith(".ts.net");
}
