import type { IncomingMessage } from "node:http";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";

export function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function getHeader(req: IncomingMessage, name: string): string | undefined {
  return firstHeaderValue(req.headers[normalizeLowercaseStringOrEmpty(name)]);
}

export function readCommaSeparatedHeader(req: IncomingMessage, name: string): string[] | undefined {
  return getHeader(req, name)
    ?.split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

export function getBearerToken(req: IncomingMessage): string | undefined {
  // Callers pass the extracted token into the shared auth verifier for constant-time comparison.
  const raw = normalizeOptionalString(getHeader(req, "authorization")) ?? "";
  if (!normalizeLowercaseStringOrEmpty(raw).startsWith("bearer ")) {
    return undefined;
  }
  return normalizeOptionalString(raw.slice(7));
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

export function readControlUiQueryToken(req: IncomingMessage): string | undefined {
  if (!req.url) {
    return undefined;
  }
  try {
    return normalizeOptionalString(new URL(req.url, "http://localhost").searchParams.get("token"));
  } catch {
    return undefined;
  }
}
