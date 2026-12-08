import type { IncomingMessage } from "node:http";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { GATEWAY_HTTP_AUTHORIZATION_HEADER } from "./http-authorization-contract.js";

export function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function getHeader(req: IncomingMessage, name: string): string | undefined {
  return firstHeaderValue(req.headers[normalizeLowercaseStringOrEmpty(name)]);
}

export function getBearerToken(req: IncomingMessage): string | undefined {
  // Callers pass the extracted token into the shared auth verifier for constant-time comparison.
  const raw = normalizeOptionalString(getHeader(req, "authorization")) ?? "";
  if (!normalizeLowercaseStringOrEmpty(raw).startsWith("bearer ")) {
    return undefined;
  }
  return normalizeOptionalString(raw.slice(7));
}

/** Gateway-owned HTTP routes only; plugin/OAuth credentials keep their own parsers. */
export function selectGatewayHttpAuthorization(req: IncomingMessage):
  | { ok: true; token: string | undefined; dedicated: boolean }
  | {
      ok: false;
      reason: "gateway_http_authorization_invalid" | "gateway_http_authorization_conflict";
    } {
  const ordinary = getBearerToken(req);
  const raw = req.headers[GATEWAY_HTTP_AUTHORIZATION_HEADER.toLowerCase()];
  if (raw === undefined) {
    return { ok: true, token: ordinary, dedicated: false };
  }
  // A Gateway password is opaque and may contain spaces or commas. Reject
  // repeated header fields rather than narrowing the existing credential syntax.
  let fields = 0;
  for (let index = 0; index < (req.rawHeaders?.length ?? 0); index += 2) {
    if (req.rawHeaders[index]?.toLowerCase() === GATEWAY_HTTP_AUTHORIZATION_HEADER.toLowerCase()) {
      fields++;
    }
  }
  const value = typeof raw === "string" && fields <= 1 ? normalizeOptionalString(raw) : undefined;
  const token = value?.toLowerCase().startsWith("bearer ")
    ? normalizeOptionalString(value.slice(7))
    : undefined;
  if (!token) {
    return { ok: false, reason: "gateway_http_authorization_invalid" };
  }
  if (ordinary && ordinary !== token) {
    return { ok: false, reason: "gateway_http_authorization_conflict" };
  }
  return { ok: true, token, dedicated: true };
}

/** Split only outside quotes; entity-tags keep backslashes literal instead of escaping quotes. */
export function splitHttpHeaderValue(
  value: string,
  delimiter: string,
  quoteMode: "quoted-string" | "opaque-tag",
): string[] | null {
  const parts: string[] = [];
  let start = 0;
  let quoted = false;
  let escaped = false;

  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (escaped) {
      escaped = false;
    } else if (quoted && quoteMode === "quoted-string" && character === "\\") {
      escaped = true;
    } else if (character === '"') {
      quoted = !quoted;
    } else if (!quoted && character === delimiter) {
      parts.push(value.slice(start, index));
      start = index + 1;
    }
  }

  if (quoted || escaped) {
    return null;
  }
  parts.push(value.slice(start));
  return parts;
}
