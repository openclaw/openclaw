import { escapeRegExp } from "../shared/regexp.js";

const AUTHORIZATION_SECRET_HEADERS = new Set(["authorization", "proxy-authorization"]);
const REDACTED_SECRET = "***";

type SecretRepresentation = [candidate: string, percentEscapesCaseInsensitive: boolean];

function collectSecretRepresentations(values: readonly string[]): SecretRepresentation[] {
  const representations = new Map<string, boolean>();
  const add = (candidate: string, percentEscapesCaseInsensitive = false) => {
    if (!candidate) {
      return;
    }
    for (const representation of [candidate, JSON.stringify(candidate).slice(1, -1)]) {
      representations.set(
        representation,
        representations.get(representation) === true || percentEscapesCaseInsensitive,
      );
    }
  };

  for (const value of values) {
    if (!value) {
      continue;
    }
    add(value);
    try {
      add(encodeURIComponent(value), true);
      add(new URLSearchParams([["value", value]]).toString().slice("value=".length), true);
    } catch {
      // Lone UTF-16 surrogates still retain raw and JSON exact-value coverage.
    }
  }

  return [...representations];
}

function secretRepresentationPattern([candidate, percentCaseInsensitive]: SecretRepresentation) {
  const source = escapeRegExp(candidate);
  if (!percentCaseInsensitive) {
    return source;
  }
  return source.replace(/%[0-9A-F]{2}/giu, (escape) =>
    escape.replace(/[A-F]/giu, (hex) => `[${hex.toUpperCase()}${hex.toLowerCase()}]`),
  );
}

function normalizePercentEscapeHexCase(value: string): string {
  return value.replace(/%[0-9A-F]{1,2}/giu, (escape) => escape.toUpperCase());
}

/** Match only active values, without diagnostic patterns or replacement-string ambiguity. */
export function createExactSecretValueMatcher(
  values: readonly string[],
): (text: string) => boolean {
  const representations = collectSecretRepresentations(values);
  if (representations.length === 0) {
    return () => false;
  }
  const pattern = new RegExp(representations.map(secretRepresentationPattern).join("|"), "u");
  return (text) => pattern.test(text);
}

function truncatedSecretSuffixLength(
  text: string,
  representations: readonly SecretRepresentation[],
): number {
  let longestPartialSuffix = 0;
  let normalizedRedacted: string | undefined;
  for (const [candidate, percentCaseInsensitive] of representations) {
    const comparableText = percentCaseInsensitive
      ? (normalizedRedacted ??= normalizePercentEscapeHexCase(text))
      : text;
    const comparableCandidate = percentCaseInsensitive
      ? normalizePercentEscapeHexCase(candidate)
      : candidate;
    let prefixLength = Math.min(comparableCandidate.length - 1, comparableText.length);
    while (
      prefixLength > longestPartialSuffix &&
      !comparableText.endsWith(comparableCandidate.slice(0, prefixLength))
    ) {
      prefixLength -= 1;
    }
    longestPartialSuffix = Math.max(longestPartialSuffix, prefixLength);
  }
  return longestPartialSuffix;
}

export function createExactSecretValueRedactor(
  values: readonly string[],
): (text: string, sourceTruncated: boolean) => string {
  const representations = collectSecretRepresentations(values).toSorted(
    (left, right) => right[0].length - left[0].length,
  );
  if (representations.length === 0) {
    return (text) => text;
  }
  const matcher = new RegExp(representations.map(secretRepresentationPattern).join("|"), "gu");
  return (text, sourceTruncated) => {
    let redacted = text.replace(matcher, REDACTED_SECRET);
    if (/[\\%]/u.test(redacted)) {
      // Match decoded characters while replacing only their original source spans.
      // A JSON string can contain an already-escaped reflection.
      const escapes = /\\{1,2}(?:u([\da-fA-F]{4})|\/)|%[\da-fA-F]{2}(?:%[89aAbB][\da-fA-F]){0,3}/gu;
      let extra = 0;
      const offsets: { end: number; extra: number }[] = [];
      const decoded = redacted.replace(
        escapes,
        (escape, hex: string | undefined, index: number) => {
          let character = hex === undefined ? "/" : String.fromCharCode(Number.parseInt(hex, 16));
          if (escape.startsWith("%")) {
            try {
              character = decodeURIComponent(escape);
            } catch {
              return escape;
            }
          }
          const end = index - extra + character.length;
          extra += escape.length - character.length;
          offsets.push({ end, extra });
          return character;
        },
      );
      let next = 0;
      const sourceOffset = (index: number) => {
        while (next < offsets.length && offsets[next]!.end <= index) {
          next++;
        }
        return index + (offsets[next - 1]?.extra ?? 0);
      };
      let result = "";
      let cursor = 0;
      let decodedEnd = 0;
      for (const match of decoded.matchAll(matcher)) {
        result += redacted.slice(cursor, sourceOffset(match.index)) + REDACTED_SECRET;
        decodedEnd = match.index + match[0].length;
        cursor = sourceOffset(decodedEnd);
      }
      const clipped =
        sourceTruncated && offsets.length
          ? truncatedSecretSuffixLength(decoded.slice(decodedEnd), representations)
          : 0;
      if (clipped) {
        return (
          result + redacted.slice(cursor, sourceOffset(decoded.length - clipped)) + REDACTED_SECRET
        );
      }
      redacted = result + redacted.slice(cursor);
    }
    if (!sourceTruncated) {
      return redacted;
    }

    const longestPartialSuffix = truncatedSecretSuffixLength(redacted, representations);
    return longestPartialSuffix === 0
      ? redacted
      : `${redacted.slice(0, -longestPartialSuffix)}${REDACTED_SECRET}`;
  };
}

export function collectRequestHeaderSecretValues(headers: HeadersInit): string[] {
  // Arbitrary configured headers can carry credentials. Authorization intermediaries
  // can also reflect the credential without its scheme, so redact both scoped forms.
  const entries =
    headers instanceof Headers
      ? [...headers.entries()]
      : Array.isArray(headers)
        ? headers
        : Object.entries(headers);
  return entries.flatMap(([headerName, headerValue]) => {
    if (headerValue === undefined) {
      return [];
    }
    const normalizedHeaderName = headerName.toLowerCase();
    if (normalizedHeaderName === "content-type" && headerValue === "application/json") {
      return [];
    }
    if (normalizedHeaderName === "cookie") {
      const values = [headerValue];
      for (const pair of headerValue.split(";")) {
        const separator = pair.indexOf("=");
        if (separator >= 0) {
          const value = pair.slice(separator + 1).trim();
          values.push(value.replace(/^"(.*)"$/u, "$1"));
        }
      }
      return values;
    }
    if (!AUTHORIZATION_SECRET_HEADERS.has(normalizedHeaderName)) {
      return [headerValue];
    }
    const authorization = /^\s*(\S+)\s+(.+?)\s*$/u.exec(headerValue);
    const credentialComponent = authorization?.[2];
    if (!credentialComponent) {
      return [headerValue];
    }
    const values = [headerValue, credentialComponent];
    if (authorization?.[1]?.toLowerCase() === "basic") {
      const bytes = Buffer.from(credentialComponent, "base64");
      if (
        bytes.toString("base64").replace(/[=]+$/u, "") === credentialComponent.replace(/[=]+$/u, "")
      ) {
        // RFC 7617: proxies may reflect the decoded pair or password. The first
        // colon separates them; deployed Basic credentials use UTF-8 or Latin-1.
        for (const encoding of ["utf8", "latin1"] as const) {
          const pair = bytes.toString(encoding);
          const separator = pair.indexOf(":");
          if (separator >= 0) {
            values.push(pair, pair.slice(separator + 1));
          }
        }
      }
    }
    return values;
  });
}
