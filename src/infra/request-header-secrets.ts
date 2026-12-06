import { escapeRegExp } from "../shared/regexp.js";

const AUTHORIZATION_SECRET_HEADERS = new Set(["authorization", "proxy-authorization"]);
const REDACTED_SECRET = "***";

type SecretRepresentation = [candidate: string, percentEscapesCaseInsensitive: boolean];

function collectSecretRepresentations(
  values: readonly string[],
  doublePercentEncoded = false,
): SecretRepresentation[] {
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
      for (const encoded of [
        encodeURIComponent(value),
        new URLSearchParams([["value", value]]).toString().slice("value=".length),
      ]) {
        add(encoded, true);
        if (doublePercentEncoded && encoded !== value) {
          add(encodeURIComponent(encoded), true);
        }
      }
    } catch {
      // Lone UTF-16 surrogates still retain raw and JSON exact-value coverage.
    }
  }

  return [...representations];
}

function secretRepresentationPattern(
  [candidate, percentCaseInsensitive]: SecretRepresentation,
  nested = false,
) {
  const source = escapeRegExp(candidate);
  if (!percentCaseInsensitive) {
    return source;
  }
  return source.replace(nested ? /%(?:25)?[0-9A-F]{2}/giu : /%[0-9A-F]{2}/giu, (escape) =>
    escape.replace(/[A-F]/giu, (hex) => `[${hex.toUpperCase()}${hex.toLowerCase()}]`),
  );
}

function normalizePercentEscapeHexCase(value: string, nested = false): string {
  return value.replace(nested ? /%(?:25)?[0-9A-F]{1,2}/giu : /%[0-9A-F]{1,2}/giu, (escape) =>
    escape.toUpperCase(),
  );
}

/** Match only active values, without diagnostic patterns or replacement-string ambiguity. */
export function createExactSecretValueMatcher(
  values: readonly string[],
): (text: string) => boolean {
  const representations = collectSecretRepresentations(values);
  if (representations.length === 0) {
    return () => false;
  }
  const pattern = new RegExp(
    representations.map((entry) => secretRepresentationPattern(entry)).join("|"),
    "u",
  );
  return (text) => pattern.test(text);
}

export function createExactSecretValueRedactor(
  values: readonly string[],
  options?: { doublePercentEncoded?: boolean; minSubstringLength?: number },
): (text: string, sourceTruncated: boolean) => string {
  const nested = options?.doublePercentEncoded;
  const representations = collectSecretRepresentations(values, nested).toSorted(
    (left, right) => right[0].length - left[0].length,
  );
  if (representations.length === 0) {
    return (text) => text;
  }
  const matcher = new RegExp(
    representations
      .map((entry) => {
        const pattern = secretRepresentationPattern(entry, nested);
        return entry[0].length < (options?.minSubstringLength ?? 0)
          ? `(?<![\\p{L}\\p{N}_])${pattern}(?![\\p{L}\\p{N}_])`
          : pattern;
      })
      .join("|"),
    "gu",
  );
  return (text, sourceTruncated) => {
    const redacted = text.replace(matcher, REDACTED_SECRET);
    if (!sourceTruncated) {
      return redacted;
    }

    let longestPartialSuffix = 0;
    let normalizedRedacted: string | undefined;
    for (const [candidate, percentCaseInsensitive] of representations) {
      const comparableText = percentCaseInsensitive
        ? (normalizedRedacted ??= normalizePercentEscapeHexCase(redacted, nested))
        : redacted;
      const comparableCandidate = percentCaseInsensitive
        ? normalizePercentEscapeHexCase(candidate, nested)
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
