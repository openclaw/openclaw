import { MIN_SECRET_VALUE_LENGTH } from "../logging/secret-redaction-registry.js";
import { decodeHtmlEntities } from "../shared/html-entities.js";
import { escapeRegExp } from "../shared/regexp.js";

const AUTHORIZATION_SECRET_HEADERS = new Set(["authorization", "proxy-authorization"]);
const REDACTED_SECRET = "***";
const MAX_DECODE_PASSES = 8;

const PERCENT_ESCAPE = /%[0-9A-F]{2}/giu;
const DOUBLE_PERCENT_ESCAPE = /%25[0-9A-F]{2}/giu;
const UNICODE_ESCAPE = /\\u[0-9A-F]{4}/giu;

type SecretRepresentation = [candidate: string, hexEscapes: RegExp | undefined];

function collectSecretRepresentations(
  values: readonly string[],
  streamedCredentials?: readonly string[],
): SecretRepresentation[] {
  const representations = new Map<string, RegExp | undefined>();
  const add = (candidate: string, hexEscapes?: RegExp) => {
    if (!candidate) {
      return;
    }
    for (const representation of [candidate, JSON.stringify(candidate).slice(1, -1)]) {
      representations.set(representation, hexEscapes ?? representations.get(representation));
    }
  };

  for (const value of values) {
    if (!value) {
      continue;
    }
    add(value);
    const streamed = streamedCredentials?.includes(value);
    if (streamed) {
      // JSON Unicode escapes represent UTF-16 code units, including surrogate pairs.
      add(
        value.replace(
          /[\s\S]/g,
          (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
        ),
        UNICODE_ESCAPE,
      );
    }
    try {
      const encoded = encodeURIComponent(value);
      add(encoded, PERCENT_ESCAPE);
      if (streamed && encoded !== value) {
        add(encodeURIComponent(encoded), DOUBLE_PERCENT_ESCAPE);
      }
      add(
        new URLSearchParams([["value", value]]).toString().slice("value=".length),
        PERCENT_ESCAPE,
      );
    } catch {
      // Lone UTF-16 surrogates still retain raw and JSON exact-value coverage.
    }
  }

  return [...representations];
}

function secretRepresentationPattern([candidate, hexEscapes]: SecretRepresentation) {
  const source = escapeRegExp(candidate);
  if (!hexEscapes) {
    return source;
  }
  return source.replace(hexEscapes, (escape) =>
    escape.replace(/[A-F]/giu, (hex) => `[${hex.toUpperCase()}${hex.toLowerCase()}]`),
  );
}

const JSON_SHORT_ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

const PARTIAL_SOURCE_ESCAPE =
  /(?:\\{1,2}(?:u[\da-fA-F]{0,3})?|(?:%[cCdD][\da-fA-F]|%[eE][\da-fA-F](?:%[89aAbB][\da-fA-F])?|%[fF][0-4](?:%[89aAbB][\da-fA-F]){0,2})(?:%[\da-fA-F]?)?|%[\da-fA-F]?)$/u;

type SourceSpan = [start: number, end: number];
type SpanStream = Generator<SourceSpan, void>;
type ClippedEscape = { text: string; opensNestedEscape: boolean };

// A literal + represents a space only in form data. Never reinterpret a + produced
// by %2B as a space. JSON strings may contain an already-escaped reflection.
function* decodedEscapes(text: string, form: boolean, numericEntities = false) {
  const escapes =
    /\\{1,2}(?:u([\da-fA-F]{4})|\/)|\\(["\\bfnrt])|%(?:[0-7][\da-fA-F]|[cCdD][\da-fA-F]%[89aAbB][\da-fA-F]|[eE][\da-fA-F](?:%[89aAbB][\da-fA-F]){2}|[fF][0-4](?:%[89aAbB][\da-fA-F]){3})|\+|&#(?:[0-9]+|[xX][\da-fA-F]+);/gu;
  for (const match of text.matchAll(escapes)) {
    const source = match[0];
    let value: string;
    if (source === "+") {
      if (!form) {
        continue;
      }
      value = " ";
    } else if (source.startsWith("&")) {
      if (!numericEntities) {
        continue;
      }
      value = decodeHtmlEntities(source);
      if (value === source) {
        continue;
      }
    } else if (source.startsWith("%")) {
      try {
        value = decodeURIComponent(source);
      } catch {
        continue; // Invalid UTF-8 has no decoded equivalent.
      }
    } else if (match[2]) {
      value = JSON_SHORT_ESCAPES[match[2]]!;
    } else {
      value = match[1] ? String.fromCharCode(Number.parseInt(match[1], 16)) : "/";
    }
    yield { start: match.index, end: match.index + source.length, value };
  }
}

function decodeForMatching(text: string, form: boolean, numericEntities = false): string {
  // Bound temporary pieces even for an entirely percent-encoded capture blob.
  const pieces: string[] = [];
  let result = "";
  let cursor = 0;
  for (const { start, end, value } of decodedEscapes(text, form, numericEntities)) {
    pieces.push(text.slice(cursor, start), value);
    cursor = end;
    if (pieces.length >= 8192) {
      result += pieces.join("");
      pieces.length = 0;
    }
  }
  return cursor ? result + pieces.join("") + text.slice(cursor) : text;
}

function canFinishEscape(fragment: string, next: string): boolean {
  if (fragment.startsWith("%")) {
    const encoded = Buffer.from(next).toString("hex").replace(/../gu, "%$&");
    return encoded.startsWith(fragment.toLowerCase());
  }
  const unicode = "u" + next.charCodeAt(0).toString(16).padStart(4, "0");
  const suffix = fragment.replace(/^\\{1,2}/u, "");
  return unicode.startsWith(suffix.toLowerCase());
}

function normalizePercentEscapeHexCase(value: string): string {
  return value.replace(/%[0-9A-F]{1,2}/giu, (escape) => escape.toUpperCase());
}

function truncatedSecretStart(
  text: string,
  from: number,
  representations: readonly SecretRepresentation[],
  fragment?: ClippedEscape,
): number {
  // If the last encoded character was clipped, check the bytes/digits against
  // the *next* credential character. An unrelated dangling escape is not a match.
  // Only the trailing candidate-sized window can contain a clipped value.
  const offset = Math.max(from, text.length - (representations[0]?.[0].length ?? 0) - 12);
  const suffix = text.slice(offset);
  let earliest = suffix.length;
  let normalized: string | undefined;
  for (const [candidate, hexEscapes] of representations) {
    const comparable =
      hexEscapes === PERCENT_ESCAPE
        ? (normalized ??= normalizePercentEscapeHexCase(suffix))
        : suffix;
    const comparableCandidate =
      hexEscapes === PERCENT_ESCAPE ? normalizePercentEscapeHexCase(candidate) : candidate;
    for (const tail of fragment ? ["", fragment.text] : [""]) {
      const end = suffix.length - tail.length;
      const limit = Math.min(candidate.length - 1, end);
      for (let length = limit; length > 0 && end - length < earliest; length--) {
        if (!comparable.endsWith(comparableCandidate.slice(0, length), end)) {
          continue;
        }
        const next = candidate.codePointAt(length);
        if (
          !tail ||
          fragment?.opensNestedEscape ||
          (next !== undefined && canFinishEscape(tail, String.fromCodePoint(next)))
        ) {
          earliest = end - length;
          break;
        }
      }
    }
  }
  return offset + earliest;
}

function* exactSpans(
  text: string,
  matcher: RegExp,
  representations: readonly SecretRepresentation[],
  truncated: boolean,
  fragment?: ClippedEscape,
): SpanStream {
  let end = 0;
  for (const match of text.matchAll(matcher)) {
    end = match.index + match[0].length;
    yield [match.index, end];
  }
  if (truncated) {
    const start = truncatedSecretStart(text, end, representations, fragment);
    if (start < text.length) {
      yield [start, text.length];
    }
  }
}

function* mergeSpans(streams: SpanStream[]): SpanStream {
  // Merge matches in original source order; never decode or replace a marker
  // emitted by another view. Track offsets for matches, not for every escape.
  const heads = streams.map((stream) => stream.next());
  let pending: SourceSpan | undefined;
  while (true) {
    let first = -1;
    let span: SourceSpan | undefined;
    for (const [index, head] of heads.entries()) {
      if (!head.done && (!span || head.value[0] < span[0])) {
        first = index;
        span = head.value;
      }
    }
    if (!span) {
      break;
    }
    if (pending && span[0] < pending[1]) {
      pending[1] = Math.max(span[1], pending[1]);
    } else {
      if (pending) {
        yield pending;
      }
      pending = span;
    }
    heads[first] = streams[first]!.next();
  }
  if (pending) {
    yield pending;
  }
}

function* decodedSpans(
  text: string,
  matcher: RegExp | ((text: string) => SpanStream),
  values: readonly SecretRepresentation[],
  truncated: boolean,
  form: boolean,
  passesLeft = MAX_DECODE_PASSES,
  outerEscape?: string,
  numericEntities = false,
): SpanStream {
  const decoded = decodeForMatching(text, form, numericEntities);
  const escapes = decodedEscapes(text, form, numericEntities);
  let next = escapes.next();
  let extra = 0;
  // Overlaps are merged before projection, so both endpoints advance monotonically, even for a
  // clipped suffix. At each endpoint, extra is the UTF-16 length removed by preceding escapes.
  // Adding it maps back one layer; composing those offsets recovers the original source range.
  const sourceOffset = (index: number) => {
    while (!next.done && next.value.start - extra + next.value.value.length <= index) {
      extra += next.value.end - next.value.start - next.value.value.length;
      next = escapes.next();
    }
    return index + extra;
  };
  // Identify unfinished escapes on the wire, not '%' or '\' decoded from a
  // complete escape. A second JSON backslash can itself be escaped in the source.
  const partial = truncated ? PARTIAL_SOURCE_ESCAPE.exec(text.slice(-12))?.[0] : undefined;
  const tail = partial && decodeForMatching(partial, form);
  const direct =
    typeof matcher === "function"
      ? matcher(decoded)
      : exactSpans(
          decoded,
          matcher,
          values,
          truncated,
          tail ? { text: tail, opensNestedEscape: tail === outerEscape } : undefined,
        );
  // Stop at a stable view or the work limit. A decoded plus stays literal.
  const spans =
    passesLeft > 1 &&
    decoded !== text &&
    (/[\\%]/u.test(decoded) || (numericEntities && decoded.includes("&#")))
      ? mergeSpans([
          direct,
          decodedSpans(
            decoded,
            matcher,
            values,
            truncated,
            false,
            passesLeft - 1,
            tail && (canFinishEscape(tail, "%") || canFinishEscape(tail, "\\")) ? tail : undefined,
            numericEntities,
          ),
        ])
      : direct;
  for (const [start, end] of spans) {
    const sourceStart = sourceOffset(start);
    const sourceEnd = sourceOffset(end);
    // A nested layer adds a match only if it decoded bytes inside that span.
    if (passesLeft === MAX_DECODE_PASSES || sourceEnd - sourceStart !== end - start) {
      yield [sourceStart, sourceEnd];
    }
  }
}

function createRedactionSpanMatcher(
  values: readonly string[],
  streamedCredentials?: readonly string[],
) {
  const representations = collectSecretRepresentations(values, streamedCredentials).toSorted(
    (left, right) => right[0].length - left[0].length,
  );
  const literals: SecretRepresentation[] = [...new Set(values)]
    .filter(Boolean)
    .toSorted((left, right) => right.length - left.length)
    .map((value) => [value, undefined]);
  const raw = new RegExp(representations.map(secretRepresentationPattern).join("|"), "gu");
  const literal = new RegExp(literals.map(([value]) => escapeRegExp(value)).join("|"), "gu");
  const spaces = literals.some(([value]) => value.includes(" "));
  return function* (text: string, truncated: boolean): SpanStream {
    if (!literals.length) {
      return;
    }
    const streams = [exactSpans(text, raw, representations, truncated)];
    if (/[\\%]/u.test(text)) {
      streams.push(decodedSpans(text, literal, literals, truncated, false));
    }
    if (spaces && text.includes("+")) {
      streams.push(decodedSpans(text, literal, literals, truncated, true));
    }
    yield* mergeSpans(streams);
  };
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

export function createExactSecretValueRedactor(
  values: readonly string[],
  streamedCredentials?: readonly string[],
): (text: string, sourceTruncated: boolean) => string {
  const spans = createRedactionSpanMatcher(values, streamedCredentials);
  return (text, sourceTruncated) => maskSpans(text, spans(text, sourceTruncated));
}

function maskSpans(text: string, spans: SpanStream): string {
  let result = "";
  let cursor = 0;
  for (const [start, end] of spans) {
    result += text.slice(cursor, start) + REDACTED_SECRET;
    cursor = end;
  }
  return cursor ? result + text.slice(cursor) : text;
}

function atWordBoundary(text: string, start: number, end: number): boolean {
  return (
    !/[\p{L}\p{N}_]$/u.test(text.slice(Math.max(0, start - 2), start)) &&
    !/^[\p{L}\p{N}_]/u.test(text.slice(end, end + 2))
  );
}

function* literalSpans(text: string, value: string, short: boolean): SpanStream {
  // Include overlaps: two matching credentials can share bytes in a reflected message.
  for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) {
    const end = at + value.length;
    if (!short || atWordBoundary(text, at, end)) {
      yield [at, end];
    }
  }
}

/** Only full known values. Normalize at most eight escape layers; allow up to two base64 layers. */
export function createNormalizedSecretRedactor(
  values: readonly string[],
): (text: string) => string {
  const literals = new Map<string, boolean>();
  const hex = new Map<string, boolean>();
  for (const value of new Set(values)) {
    if (!value) {
      continue;
    }
    const short = value.length < MIN_SECRET_VALUE_LENGTH;
    const add = (v: string) => literals.set(v, short && literals.get(v) !== false);
    add(value);
    const bytes = Buffer.from(value);
    hex.set(bytes.toString("hex"), short);
    for (const b64 of new Set([bytes.toString("base64"), bytes.toString("base64url")])) {
      add(b64);
      const twice = Buffer.from(b64);
      add(twice.toString("base64"));
      add(twice.toString("base64url"));
    }
  }
  if (!literals.size) {
    return (text) => text;
  }
  const gaps = /[\s\u200b]+|"\s*,\s*"/gu;
  const joined = new Set(
    [...literals]
      .filter(([, short]) => !short)
      .map(([v]) => v.replace(gaps, ""))
      .filter((v) => v.length >= MIN_SECRET_VALUE_LENGTH),
  );
  function* matchingSpans(text: string): SpanStream {
    const streams = [...literals].map(([v, short]) => literalSpans(text, v, short));
    function* hexSpans(): SpanStream {
      // Fold only ASCII hex; Unicode case conversion can change source offsets.
      const lower = text.replace(/[A-F]/gu, (c) => c.toLowerCase());
      yield* mergeSpans([...hex].map(([v, short]) => literalSpans(lower, v, short)));
    }
    function* joinedSpans(): SpanStream {
      const compact = text.replace(gaps, "");
      if (compact === text) {
        return;
      }
      const skipped = text.matchAll(gaps);
      let gap = skipped.next();
      let removed = 0;
      const source = (index: number, start: boolean) => {
        const lastGap = start ? index : index - 1;
        while (!gap.done && gap.value.index - removed <= lastGap) {
          removed += gap.value[0].length;
          gap = skipped.next();
        }
        return index + removed;
      };
      for (const [start, end] of mergeSpans(
        [...joined].map((v) => literalSpans(compact, v, false)),
      )) {
        const a = source(start, true),
          b = source(end, false);
        if (b - a > end - start) {
          yield [a, b];
        }
      }
    }
    yield* mergeSpans([...streams, hexSpans(), joinedSpans()]);
  }
  return (text) => {
    const streams = [matchingSpans(text)];
    if (/[\\%&]/u.test(text)) {
      streams.push(
        decodedSpans(text, matchingSpans, [], false, false, MAX_DECODE_PASSES, undefined, true),
      );
    }
    if (text.includes("+")) {
      streams.push(
        decodedSpans(text, matchingSpans, [], false, true, MAX_DECODE_PASSES, undefined, true),
      );
    }
    return maskSpans(text, mergeSpans(streams));
  };
}

export function collectRequestHeaderSecretValues(
  headers: HeadersInit,
  options?: { includeCookieComponents?: boolean },
): string[] {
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
    if (normalizedHeaderName === "cookie" && options?.includeCookieComponents) {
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
