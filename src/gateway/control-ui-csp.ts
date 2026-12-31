import { createHash } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { RemoteControlUiIngressContext } from "./server/client-identity-types.js";

export function validateRemoteControlUiFrameAncestors(
  values: readonly string[],
): readonly string[] {
  if (!Array.isArray(values) || values.length > 16 || values.join(" ").length > 4096) {
    throw new Error("Remote Control UI frame ancestors must contain at most 16 bounded origins");
  }
  for (const value of values) {
    if (value === "codex-sandbox:") {
      continue;
    }
    const origin = typeof value === "string" ? URL.parse(value) : null;
    if (
      !origin ||
      origin.protocol !== "https:" ||
      origin.origin !== value ||
      (origin.hostname.includes("*") &&
        !/^https:\/\/\*\.(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(
          value,
        )) ||
      origin.username ||
      origin.password
    ) {
      throw new Error(
        "Remote Control UI frame ancestors must be exact HTTPS origins, https://*.<domain>, or codex-sandbox:",
      );
    }
  }
  return Object.freeze([...new Set(values)]);
}

const SCRIPT_ATTRIBUTE_NAME_RE = /\s([^\s=/>]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/g;
const SANDBOX_SCRIPT_HASHES_RE = /<meta name="openclaw-sandbox-script-hashes" content="([^"]*)">/;
const SCRIPT_HASH_RE = /^sha256-[A-Za-z0-9+/]{43}=$/;

export function computeInlineScriptHashes(html: string): string[] {
  const hashes =
    SANDBOX_SCRIPT_HASHES_RE.exec(html)?.[1]
      ?.split(" ")
      .filter((hash) => SCRIPT_HASH_RE.test(hash)) ?? [];
  const re = /<script(?:\s[^>]*)?>([^]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    const openTag = match[0].slice(0, match[0].indexOf(">") + 1);
    if (
      Array.from(openTag.matchAll(SCRIPT_ATTRIBUTE_NAME_RE)).some(
        (attribute) => attribute[1]?.toLowerCase() === "src",
      )
    ) {
      continue;
    }
    const content = match[1];
    if (!content) {
      continue;
    }
    const hash = createHash("sha256").update(content, "utf8").digest("base64");
    hashes.push(`sha256-${hash}`);
  }
  return hashes;
}

export function buildControlUiCspHeader(opts?: {
  inlineScriptHashes?: string[];
  portalHost?: string;
  allowWasm?: boolean;
  frameAncestors?: readonly string[];
}): string {
  const hashes = opts?.inlineScriptHashes;
  const scriptTokens = ["'self'"];
  if (hashes?.length) {
    scriptTokens.push(...hashes.map((h) => `'${h}'`));
  }
  if (opts?.allowWasm) {
    scriptTokens.push("'wasm-unsafe-eval'");
  }
  const connectTokens = [
    "'self'",
    "ws:",
    "wss:",
    "data:",
    "blob:",
    "https://api.openai.com",
    // The Google WebRTC SDK exchanges SDP at an interaction-scoped HTTPS endpoint.
    "https://generativelanguage.googleapis.com/v1beta/interactions/",
    "https://tweakcn.com",
  ];
  if (opts?.portalHost) {
    const parsed = URL.parse(`http://${opts.portalHost}`);
    if (
      parsed?.hostname &&
      !parsed.username &&
      !parsed.password &&
      parsed.pathname === "/" &&
      !parsed.search &&
      !parsed.hash
    ) {
      connectTokens.push(`http://${parsed.hostname}:*`, `https://${parsed.hostname}:*`);
    }
  }
  return [
    "default-src 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    `frame-ancestors ${opts?.frameAncestors?.length ? opts.frameAncestors.join(" ") : "'none'"}`,
    "frame-src 'self' blob: http: https:",
    `script-src ${scriptTokens.join(" ")}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "img-src 'self' data: blob: https:",
    "media-src 'self' data: blob:",
    "font-src 'self' https://fonts.gstatic.com",
    "worker-src 'self'",
    `connect-src ${connectTokens.join(" ")}`,
  ].join("; ");
}

export function buildPdfPreviewWorkerCspHeader(remote?: RemoteControlUiIngressContext): string {
  return [
    "default-src 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors " +
      (remote ? [remote.publicOrigin, ...remote.frameAncestors].join(" ") : "'self'"),
    "script-src 'none'",
    "connect-src 'none'",
    "worker-src 'none'",
    "form-action 'none'",
  ].join("; ");
}

export function buildWasmWorkerCspHeader(connectSources: readonly string[]): string {
  return [
    "default-src 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    ["connect-src 'self'", ...connectSources].join(" "),
    "form-action 'none'",
  ].join("; ");
}

export function applyControlUiSecurityHeaders(
  res: ServerResponse,
  remote?: RemoteControlUiIngressContext,
) {
  remote?.signal.throwIfAborted();
  remote?.assertCurrent();
  if (remote?.frameAncestors.length) {
    res.removeHeader("X-Frame-Options");
  } else {
    res.setHeader("X-Frame-Options", "DENY");
  }
  res.setHeader(
    "Content-Security-Policy",
    buildControlUiCspHeader({ frameAncestors: remote?.frameAncestors }),
  );
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Permissions-Policy",
    "camera=(self), microphone=*, geolocation=*, clipboard-write=*",
  );
}
