import crypto from "node:crypto";
import { isIP } from "node:net";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { isLoopbackHost } from "openclaw/plugin-sdk/gateway-runtime";
import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { safeEqualSecret } from "openclaw/plugin-sdk/security-runtime";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeStringEntries,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { getHeader } from "./http-headers.js";
import { normalizeProxyIp } from "./proxy-ip.js";
import type { WebhookContext, WebhookVerificationResult } from "./types.js";
import { createWebhookReplayCache, reserveWebhookReplay } from "./webhook-replay.js";

const twilioReplayCache = createWebhookReplayCache();
const plivoReplayCache = createWebhookReplayCache();
const telnyxReplayCache = createWebhookReplayCache();

function skipWebhookVerification(
  provider: string,
  ctx: WebhookContext,
  cache: ReturnType<typeof createWebhookReplayCache>,
): WebhookVerificationResult {
  const replayKey = `${provider}:skip:${sha256Hex(`${ctx.method}\n${ctx.url}\n${ctx.rawBody}`)}`;
  return {
    ok: true,
    reason: "verification skipped (dev mode)",
    bodyVerified: true,
    ...reserveWebhookReplay(cache, replayKey),
  };
}

function validateTwilioSignature(
  authToken: string,
  signature: string | undefined,
  url: string,
  params: URLSearchParams,
): boolean {
  if (!signature) {
    return false;
  }

  const dataToSign = buildTwilioDataToSign(url, params);

  const expectedSignature = crypto
    .createHmac("sha1", authToken)
    .update(dataToSign)
    .digest("base64");

  return safeEqualSecret(signature, expectedSignature);
}

function buildTwilioDataToSign(url: string, params: URLSearchParams): string {
  let dataToSign = url;
  const sortedParams = Array.from(params.entries()).toSorted((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
  );
  for (const [key, value] of sortedParams) {
    dataToSign += key + value;
  }
  return dataToSign;
}

function buildCanonicalTwilioParamString(params: URLSearchParams): string {
  return Array.from(params.entries())
    .toSorted((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
}

interface WebhookUrlOptions {
  allowedHosts?: string[];
  trustForwardingHeaders?: boolean;
  trustedProxyIPs?: string[];
  remoteIP?: string;
}

function isValidHostname(hostname: string): boolean {
  if (!hostname || hostname.length > 253) {
    return false;
  }
  const hostnameRegex =
    /^([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
  return hostnameRegex.test(hostname);
}

function extractHostname(hostHeader: string): string | null {
  if (!hostHeader) {
    return null;
  }

  if (hostHeader.startsWith("[")) {
    const endBracket = hostHeader.indexOf("]");
    if (endBracket === -1) {
      return null;
    }
    const suffix = hostHeader.slice(endBracket + 1);
    if (suffix && !/^:\d+$/u.test(suffix)) {
      return null;
    }
    const hostname = hostHeader.slice(1, endBracket);
    if (isIP(hostname) !== 6) {
      return null;
    }
    try {
      const parsedHostname = new URL(`https://[${hostname}]/`).hostname;
      if (!parsedHostname.startsWith("[") || !parsedHostname.endsWith("]")) {
        return null;
      }
      return normalizeLowercaseStringOrEmpty(parsedHostname.slice(1, -1));
    } catch {
      return null;
    }
  }

  if (hostHeader.includes("@")) {
    return null;
  }

  const hostname = hostHeader.split(":").at(0);

  if (!hostname || !isValidHostname(hostname)) {
    return null;
  }

  return normalizeLowercaseStringOrEmpty(hostname);
}

function extractHostnameFromHeader(headerValue: string): string | null {
  const first = headerValue.split(",")[0]?.trim();
  if (!first) {
    return null;
  }
  return extractHostname(first);
}

function normalizeAllowedHosts(allowedHosts?: string[]): Set<string> | null {
  if (!allowedHosts || allowedHosts.length === 0) {
    return null;
  }
  const normalized = new Set<string>();
  for (const host of allowedHosts) {
    const extracted = extractHostname(host.trim());
    if (extracted) {
      normalized.add(extracted);
    }
  }
  return normalized.size > 0 ? normalized : null;
}

function formatHostnameForUrl(hostname: string): string {
  return isIP(hostname) === 6 ? `[${hostname}]` : hostname;
}

export function reconstructWebhookUrl(ctx: WebhookContext, options?: WebhookUrlOptions): string {
  const { headers } = ctx;

  const allowedHosts = normalizeAllowedHosts(options?.allowedHosts);
  const hasForwardedHostAllowlist = allowedHosts !== null;
  const explicitlyTrusted = options?.trustForwardingHeaders === true;

  const trustedProxyIPs = options?.trustedProxyIPs?.filter(Boolean) ?? [];
  const hasTrustedProxyIPs = trustedProxyIPs.length > 0;
  const remoteIP = options?.remoteIP ?? ctx.remoteAddress;
  const normalizedTrustedProxyIps = new Set(
    trustedProxyIPs.map((ip) => normalizeProxyIp(ip)).filter((ip): ip is string => Boolean(ip)),
  );
  const normalizedRemoteIp = normalizeProxyIp(remoteIP);
  const fromTrustedProxy =
    !hasTrustedProxyIPs ||
    (normalizedRemoteIp ? normalizedTrustedProxyIps.has(normalizedRemoteIp) : false);

  const shouldTrustForwardingHeaders =
    (hasForwardedHostAllowlist || explicitlyTrusted) && fromTrustedProxy;

  const isAllowedForwardedHost = (host: string): boolean => !allowedHosts || allowedHosts.has(host);

  let proto = "https";
  if (shouldTrustForwardingHeaders) {
    const forwardedProto = getHeader(headers, "x-forwarded-proto");
    if (forwardedProto === "http" || forwardedProto === "https") {
      proto = forwardedProto;
    }
  }

  let host: string | null = null;

  if (shouldTrustForwardingHeaders) {
    const forwardingHeaders = ["x-forwarded-host", "x-original-host", "ngrok-forwarded-host"];

    for (const headerName of forwardingHeaders) {
      const headerValue = getHeader(headers, headerName);
      if (headerValue) {
        const extracted = extractHostnameFromHeader(headerValue);
        if (extracted && isAllowedForwardedHost(extracted)) {
          host = extracted;
          break;
        }
      }
    }
  }

  if (!host) {
    const hostHeader = getHeader(headers, "host");
    if (hostHeader) {
      const extracted = extractHostnameFromHeader(hostHeader);
      if (extracted) {
        host = extracted;
      }
    }
  }

  if (!host) {
    try {
      const parsed = new URL(ctx.url);
      const extracted = extractHostname(parsed.host);
      if (extracted) {
        host = extracted;
      }
    } catch {
      host = "";
    }
  }

  let path = "/";
  try {
    const parsed = new URL(ctx.url);
    path = parsed.pathname + parsed.search;
  } catch {}

  return `${proto}://${formatHostnameForUrl(host ?? "")}${path}`;
}

function buildTwilioVerificationUrl(
  ctx: WebhookContext,
  publicUrl?: string,
  urlOptions?: WebhookUrlOptions,
): string {
  if (!publicUrl) {
    return reconstructWebhookUrl(ctx, urlOptions);
  }

  try {
    const base = new URL(publicUrl);
    const requestUrl = new URL(ctx.url);
    base.search = requestUrl.search;
    return base.toString();
  } catch {
    return publicUrl;
  }
}

function redactTwilioVerificationUrlForDiagnostics(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = parsed.username ? "***" : "";
    parsed.password = parsed.password ? "***" : "";
    parsed.hash = parsed.hash ? "#***" : "";
    for (const key of Array.from(parsed.searchParams.keys())) {
      parsed.searchParams.set(key, "***");
    }
    return parsed.toString();
  } catch {
    return "<invalid verification URL>";
  }
}

function setPortOnUrl(url: string, port: string): string {
  try {
    const parsed = new URL(url);
    if (!port && !parsed.port) {
      return url;
    }
    parsed.port = port;
    return parsed.toString();
  } catch {
    return url;
  }
}

function extractPortFromHostHeader(hostHeader?: string): string | undefined {
  if (!hostHeader) {
    return undefined;
  }
  try {
    const parsed = new URL(`https://${hostHeader}`);
    return parsed.port || undefined;
  } catch {
    return undefined;
  }
}

function createTwilioReplayKey(params: {
  verificationUrl: string;
  signature: string;
  requestParams: URLSearchParams;
}): string {
  const canonicalParams = buildCanonicalTwilioParamString(params.requestParams);
  return `twilio:req:${sha256Hex(
    `${params.verificationUrl}\n${canonicalParams}\n${params.signature}`,
  )}`;
}

function importEd25519PublicKey(publicKey: string): crypto.KeyObject | string {
  const trimmed = publicKey.trim();

  if (trimmed.startsWith("-----BEGIN")) {
    return trimmed;
  }

  const decoded = Buffer.from(trimmed, "base64");
  if (decoded.length === 32) {
    return crypto.createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: decoded.toString("base64url") },
      format: "jwk",
    });
  }

  return crypto.createPublicKey({
    key: decoded,
    format: "der",
    type: "spki",
  });
}

export function verifyTelnyxWebhook(
  ctx: WebhookContext,
  publicKey: string | undefined,
  options?: {
    skipVerification?: boolean;
  },
): WebhookVerificationResult {
  if (options?.skipVerification) {
    return skipWebhookVerification("telnyx", ctx, telnyxReplayCache);
  }

  if (!publicKey) {
    return { ok: false, reason: "Missing telnyx.publicKey (configure to verify webhooks)" };
  }

  const signature = getHeader(ctx.headers, "telnyx-signature-ed25519");
  const timestamp = getHeader(ctx.headers, "telnyx-timestamp");

  if (!signature || !timestamp) {
    return { ok: false, reason: "Missing signature or timestamp header" };
  }

  const eventTimeSec = /^(?:0|[1-9]\d*)$/.test(timestamp) ? Number(timestamp) : undefined;
  if (eventTimeSec === undefined || !Number.isSafeInteger(eventTimeSec)) {
    return { ok: false, reason: "Invalid timestamp header" };
  }

  try {
    const signedPayload = `${timestamp}|${ctx.rawBody}`;
    const signatureBuffer = Buffer.from(signature, "base64");
    const canonicalSignature = signatureBuffer.toString("base64");
    const key = importEd25519PublicKey(publicKey);

    const isValid = crypto.verify(null, Buffer.from(signedPayload), key, signatureBuffer);
    if (!isValid) {
      return { ok: false, reason: "Invalid signature" };
    }

    const eventTimeMs = eventTimeSec * 1000;
    const now = Date.now();
    if (Math.abs(now - eventTimeMs) > 5 * 60 * 1000) {
      return { ok: false, reason: "Timestamp too old" };
    }

    const replayKey = `telnyx:${sha256Hex(`${timestamp}\n${canonicalSignature}\n${ctx.rawBody}`)}`;
    return { ok: true, ...reserveWebhookReplay(telnyxReplayCache, replayKey) };
  } catch (err) {
    return {
      ok: false,
      reason: `Verification error: ${formatErrorMessage(err)}`,
    };
  }
}

export function verifyTwilioWebhook(
  ctx: WebhookContext,
  authToken: string,
  options?: WebhookUrlOptions & {
    publicUrl?: string;
    allowNgrokFreeTierLoopbackBypass?: boolean;
    skipVerification?: boolean;
  },
): WebhookVerificationResult {
  if (options?.skipVerification) {
    return skipWebhookVerification("twilio", ctx, twilioReplayCache);
  }

  const signature = getHeader(ctx.headers, "x-twilio-signature");

  if (!signature) {
    return { ok: false, reason: "Missing X-Twilio-Signature header" };
  }

  const isLoopback = isLoopbackHost(options?.remoteIP ?? ctx.remoteAddress ?? "");
  const allowLoopbackForwarding = options?.allowNgrokFreeTierLoopbackBypass && isLoopback;

  const verificationUrl = buildTwilioVerificationUrl(ctx, options?.publicUrl, {
    allowedHosts: options?.allowedHosts,
    trustForwardingHeaders: options?.trustForwardingHeaders || allowLoopbackForwarding,
    trustedProxyIPs: options?.trustedProxyIPs,
    remoteIP: options?.remoteIP,
  });

  const params = new URLSearchParams(ctx.rawBody);

  const verifyUrl = (candidateUrl: string): WebhookVerificationResult | undefined => {
    if (!validateTwilioSignature(authToken, signature, candidateUrl, params)) {
      return undefined;
    }
    const replayKey = createTwilioReplayKey({
      verificationUrl: candidateUrl,
      signature,
      requestParams: params,
    });
    return {
      ok: true,
      ...reserveWebhookReplay(twilioReplayCache, replayKey),
    };
  };
  const verified = verifyUrl(verificationUrl);
  if (verified) {
    return verified;
  }

  const variants = new Set<string>();
  variants.add(verificationUrl);
  variants.add(setPortOnUrl(verificationUrl, ""));

  if (options?.publicUrl) {
    try {
      const publicPort = new URL(options.publicUrl).port;
      if (publicPort) {
        variants.add(setPortOnUrl(verificationUrl, publicPort));
      }
    } catch {}
  }

  const hostHeaderPort = extractPortFromHostHeader(getHeader(ctx.headers, "host"));
  if (hostHeaderPort) {
    variants.add(setPortOnUrl(verificationUrl, hostHeaderPort));
  }

  for (const candidateUrl of variants) {
    if (candidateUrl === verificationUrl) {
      continue;
    }
    const result = verifyUrl(candidateUrl);
    if (result) {
      return result;
    }
  }

  const diagnosticVerificationUrl = redactTwilioVerificationUrlForDiagnostics(verificationUrl);

  return {
    ok: false,
    reason: `Invalid signature for URL: ${diagnosticVerificationUrl}`,
  };
}

function normalizeSignatureBase64(input: string): string {
  return Buffer.from(input, "base64").toString("base64");
}

function getBaseUrlNoQuery(url: string): string {
  const u = new URL(url);
  return `${u.protocol}//${u.host}${u.pathname}`;
}

function sortedPlivoParams(params: URLSearchParams, format: "query" | "body"): string {
  return [...params]
    .toSorted(([leftKey, leftValue], [rightKey, rightValue]) => {
      const left = leftKey === rightKey ? leftValue : leftKey;
      const right = leftKey === rightKey ? rightValue : rightKey;
      return left < right ? -1 : left > right ? 1 : 0;
    })
    .map(([key, value]) => (format === "query" ? `${key}=${value}` : `${key}${value}`))
    .join(format === "query" ? "&" : "");
}

function constructPlivoV3BaseUrl(params: {
  method: "GET" | "POST";
  url: string;
  postParams: URLSearchParams;
}): string {
  const hasPostParams = params.postParams.size > 0;
  const u = new URL(params.url);
  const baseNoQuery = `${u.protocol}//${u.host}${u.pathname}`;

  const queryString = sortedPlivoParams(u.searchParams, "query");

  let baseUrl = baseNoQuery;
  if (queryString.length > 0 || hasPostParams) {
    baseUrl = `${baseNoQuery}?${queryString}`;
  }
  if (queryString.length > 0 && hasPostParams) {
    baseUrl = `${baseUrl}.`;
  }

  if (params.method === "GET") {
    return baseUrl;
  }

  return baseUrl + sortedPlivoParams(params.postParams, "body");
}

function verifyPlivoSignature(params: {
  authToken: string;
  version: "v2" | "v3";
  signatures: string[];
  nonce: string;
  baseUrl: string;
}): WebhookVerificationResult {
  const hmacBase = `${params.baseUrl}${params.version === "v3" ? "." : ""}${params.nonce}`;
  const digest = crypto.createHmac("sha256", params.authToken).update(hmacBase).digest("base64");
  const expected = normalizeSignatureBase64(digest);
  const provided = params.signatures.map(normalizeSignatureBase64);
  const ok = provided.some((signature) => safeEqualSecret(expected, signature));
  if (!ok) {
    return { ok: false, reason: `Invalid Plivo ${params.version.toUpperCase()} signature` };
  }
  const replayKey = `plivo:${params.version}:${sha256Hex(`${params.baseUrl}\n${params.nonce}`)}`;
  return {
    ok: true,
    // V2 signs only the URL and nonce; V3 also signs the POST fields.
    bodyVerified: params.version === "v3",
    ...reserveWebhookReplay(plivoReplayCache, replayKey),
  };
}

export function verifyPlivoWebhook(
  ctx: WebhookContext,
  authToken: string,
  options?: WebhookUrlOptions & {
    publicUrl?: string;
    skipVerification?: boolean;
  },
): WebhookVerificationResult {
  if (options?.skipVerification) {
    return skipWebhookVerification("plivo", ctx, plivoReplayCache);
  }

  const signatureV3 = getHeader(ctx.headers, "x-plivo-signature-v3");
  const nonceV3 = getHeader(ctx.headers, "x-plivo-signature-v3-nonce");
  const signatureV2 = getHeader(ctx.headers, "x-plivo-signature-v2");
  const nonceV2 = getHeader(ctx.headers, "x-plivo-signature-v2-nonce");

  const reconstructed = reconstructWebhookUrl(ctx, {
    allowedHosts: options?.allowedHosts,
    trustForwardingHeaders: options?.trustForwardingHeaders,
    trustedProxyIPs: options?.trustedProxyIPs,
    remoteIP: options?.remoteIP,
  });
  let verificationUrl = reconstructed;
  if (options?.publicUrl) {
    try {
      const req = new URL(reconstructed);
      const base = new URL(options.publicUrl);
      base.search = req.search;
      verificationUrl = base.toString();
    } catch {
      verificationUrl = reconstructed;
    }
  }

  if (signatureV3 && nonceV3) {
    const method = ctx.method === "GET" || ctx.method === "POST" ? ctx.method : null;

    if (!method) {
      return {
        ok: false,
        reason: `Unsupported HTTP method for Plivo V3 signature: ${ctx.method}`,
      };
    }

    const postParams = new URLSearchParams(ctx.rawBody);
    const baseUrl = constructPlivoV3BaseUrl({ method, url: verificationUrl, postParams });
    return verifyPlivoSignature({
      authToken,
      version: "v3",
      signatures: normalizeStringEntries(signatureV3.split(",")),
      nonce: nonceV3,
      baseUrl,
    });
  }

  if (signatureV2 && nonceV2) {
    return verifyPlivoSignature({
      authToken,
      version: "v2",
      signatures: [signatureV2],
      nonce: nonceV2,
      baseUrl: getBaseUrlNoQuery(verificationUrl),
    });
  }

  return {
    ok: false,
    reason: "Missing Plivo signature headers (V3 or V2)",
  };
}
