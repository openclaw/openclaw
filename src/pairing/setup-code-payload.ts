import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeTlsFingerprint } from "../../packages/gateway-client/src/client-address-utils.js";
import { normalizeWebSocketProtocol } from "../gateway/websocket-protocol.js";

export type PairingSetupPayload = {
  url: string;
  urls?: string[];
  bootstrapToken: string;
  expiresAtMs?: number;
  tlsFingerprint?: string;
};

const PAIRING_SETUP_MAX_URLS = 8;

export type PairingUrlPathMode = "preserve" | "origin-only";

const GATEWAY_SCHEME_WITHOUT_AUTHORITY_RE = /^(?:https?|wss?):(?!\/\/)/i;
const SCHEME_LIKE_PATH_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\//;

export function normalizePairingGatewayUrl(
  raw: string,
  schemeFallback: "ws" | "wss",
  pathMode: PairingUrlPathMode = "preserve",
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (GATEWAY_SCHEME_WITHOUT_AUTHORITY_RE.test(trimmed)) {
    return null;
  }
  const parsedUrl = parseNormalizedGatewayUrl(trimmed, pathMode);
  if (parsedUrl) {
    return parsedUrl;
  }
  if (trimmed.includes("://") || SCHEME_LIKE_PATH_RE.test(trimmed)) {
    return null;
  }
  const withoutPath = normalizeOptionalString(trimmed.split("/", 1)[0]) ?? "";
  return withoutPath
    ? parseNormalizedGatewayUrl(`${schemeFallback}://${withoutPath}`, pathMode)
    : null;
}

function parseNormalizedGatewayUrl(raw: string, pathMode: PairingUrlPathMode): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) {
      return null;
    }
    const protocol = normalizeWebSocketProtocol(parsed.protocol);
    if (!protocol) {
      return null;
    }
    const resolvedScheme = protocol.replace(":", "");
    if (resolvedScheme !== "ws" && resolvedScheme !== "wss") {
      return null;
    }
    const host = parsed.hostname;
    if (!host) {
      return null;
    }
    const port = parsed.port ? `:${parsed.port}` : "";
    const contextPath =
      pathMode === "origin-only" || parsed.pathname === "/" ? "" : parsed.pathname;
    return `${resolvedScheme}://${host}${port}${contextPath}`;
  } catch {
    return null;
  }
}

export function encodePairingSetupCode(payload: PairingSetupPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

const PAIRING_SETUP_URL_PREFIX = "oc-pair://";
const PAIRING_SETUP_CODE_RE = /^[A-Za-z0-9_-]+$/u;

export function decodePairingSetupCode(
  input: string,
  options: { nowMs?: number; allowExpired?: boolean } = {},
): PairingSetupPayload {
  const trimmed = input.trim();
  const setupCode = trimmed.toLowerCase().startsWith(PAIRING_SETUP_URL_PREFIX)
    ? trimmed.slice(PAIRING_SETUP_URL_PREFIX.length)
    : trimmed;
  if (!setupCode || !PAIRING_SETUP_CODE_RE.test(setupCode)) {
    throw new Error("Invalid pairing setup code or URL.");
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(setupCode, "base64url").toString("utf8"));
  } catch {
    throw new Error("Invalid pairing setup code or URL.");
  }
  if (!isRecord(decoded)) {
    throw new Error("Invalid pairing setup payload.");
  }

  const url = normalizeOptionalString(decoded.url);
  const bootstrapToken = normalizeOptionalString(decoded.bootstrapToken);
  if (!url || !bootstrapToken || normalizePairingGatewayUrl(url, "ws") !== url) {
    throw new Error("Invalid pairing setup payload.");
  }

  let urls: string[] | undefined;
  if (decoded.urls !== undefined) {
    if (
      !Array.isArray(decoded.urls) ||
      decoded.urls.length === 0 ||
      decoded.urls.length > PAIRING_SETUP_MAX_URLS ||
      decoded.urls.some(
        (candidate) =>
          typeof candidate !== "string" ||
          normalizePairingGatewayUrl(candidate, "ws") !== candidate,
      )
    ) {
      throw new Error("Invalid pairing setup payload.");
    }
    urls = decoded.urls;
  }

  let expiresAtMs: number | undefined;
  if (decoded.expiresAtMs !== undefined) {
    const candidate = decoded.expiresAtMs;
    if (typeof candidate !== "number" || !Number.isSafeInteger(candidate) || candidate < 0) {
      throw new Error("Invalid pairing setup payload.");
    }
    expiresAtMs = candidate;
    if (!options.allowExpired && candidate <= (options.nowMs ?? Date.now())) {
      throw new Error("Pairing setup code has expired.");
    }
  }

  const tlsFingerprint =
    typeof decoded.tlsFingerprint === "string"
      ? normalizeTlsFingerprint(decoded.tlsFingerprint)
      : undefined;
  if (decoded.tlsFingerprint !== undefined && !tlsFingerprint) {
    throw new Error("Invalid pairing setup payload.");
  }

  return {
    url,
    ...(urls ? { urls } : {}),
    bootstrapToken,
    ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
    ...(tlsFingerprint ? { tlsFingerprint } : {}),
  };
}
