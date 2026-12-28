import { extractBalancedJsonFragments } from "@openclaw/normalization-core";
import { safeParseJson, safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { FailoverSignal } from "./signal.js";

const REJECTED_LABEL =
  /\b(?:(?:invalid (?:choice|value)|unsupported value)(?:[ \t]+for[ \t]+["'`]?[\w.[\]-]+["'`]?)?|invalid request|param(?:eter)? incorrect)[ \t]*(?::[ \t]*)?/iu;
const REJECTED_INPUT = new RegExp("(?:" + REJECTED_LABEL.source + ")$", "iu");
const QUOTED_VALUE = /(?<quote>["'`])(?:\\.|(?!\\|\k<quote>).)*\k<quote>(?=$|[\s.,;:!?)\]}])/u;
const QUOTED_INPUT = new RegExp("(" + REJECTED_LABEL.source + ")" + QUOTED_VALUE.source, "giu");
const OFFER = /^\s*[.,;]?\s*supported values(?: are)?:/iu;

function namesRejectedField(label: string) {
  return /\sfor\s/iu.test(label) && /:[ \t]*$/u.test(label);
}

function isFailureEnvelope(value: unknown): boolean {
  const record = asOptionalRecord(value);
  return Boolean(
    record?.error || (record?.attempts != null && typeof record.attempts !== "number"),
  );
}

function cleanDiagnostic(json: string, depth: number, rejected?: string[]): string {
  const envelope = safeParseJsonRecord(json);
  if (!envelope) {
    return json;
  }
  let changed = false;
  const cleanText = (field: unknown) => {
    if (typeof field !== "string") {
      return field;
    }
    const prose = withoutRejectedInput(field, depth + 1, rejected);
    changed ||= prose !== field;
    return prose;
  };
  try {
    const cleaned = JSON.stringify(envelope, function (this: unknown, key, field: unknown) {
      if (key === "received") {
        const parent = asOptionalRecord(this);
        const label = parent?.error ?? parent?.message;
        if (
          typeof label === "string" &&
          /^(?:input )?validation (?:failed|error)[.!:]?$/iu.test(label.trim())
        ) {
          changed = true;
          return "(omitted)";
        }
      }
      if (!["message", "details", "detail", "body", "error"].includes(key)) {
        return field;
      }
      return Array.isArray(field) ? field.map(cleanText) : cleanText(field);
    });
    return changed ? cleaned : json;
  } catch {
    return json;
  }
}

export function withoutRejectedInput(raw: string, depth = 0, rejected?: string[]): string {
  if (
    depth > 4 ||
    !/["'`]/u.test(raw) ||
    !/\b(?:invalid|unsupported|incorrect|validation)\b/iu.test(raw)
  ) {
    return raw;
  }
  let fragments = extractBalancedJsonFragments(raw, { skipQuotedOpeners: true });
  let next = 0;
  const text = raw.replace(
    QUOTED_INPUT,
    (match: string, label: string, _quote: string, index: number) => {
      let fragment = fragments[next];
      while (fragment && fragment.endIndex < index) {
        next += 1;
        fragment = fragments[next];
      }
      if (fragment && fragment.startIndex <= index) {
        return match;
      }
      if (!namesRejectedField(label) && !OFFER.test(raw.slice(index + match.length))) {
        return match;
      }
      rejected?.push(match);
      return label + "(omitted)";
    },
  );
  if (text !== raw) {
    fragments = extractBalancedJsonFragments(text, { skipQuotedOpeners: true });
  }
  let filtered = "";
  let offset = 0;
  for (const { json, startIndex, endIndex } of fragments) {
    if (!json.includes('"')) {
      continue;
    }
    const prefix = text.slice(offset, startIndex);
    const label = REJECTED_INPUT.exec(prefix)?.[0];
    const named = Boolean(label && namesRejectedField(label));
    let value = json;
    if (label && (named || OFFER.test(text.slice(endIndex + 1)))) {
      const data = safeParseJson(json);
      if (
        Array.isArray(data)
          ? named || !data.some(isFailureEnvelope)
          : asOptionalRecord(data) && (named || !isFailureEnvelope(data))
      ) {
        rejected?.push(label + json);
        value = "(omitted)";
      }
    } else {
      value = cleanDiagnostic(json, depth, rejected);
    }
    filtered += prefix + value;
    offset = endIndex + 1;
  }
  return filtered + text.slice(offset);
}

const CLIPPED_SUFFIX = "... [truncated]";

function cleanDetail(detail: string, rejected?: readonly string[]) {
  // The SDK can clip the body before we see it. Remove only a prefix of
  // an input confirmed by the complete message, keeping any separate error.
  if (rejected?.length && detail.endsWith(CLIPPED_SUFFIX)) {
    const start = detail.search(REJECTED_LABEL);
    if (start >= 0) {
      const prefix = detail.slice(start, -CLIPPED_SUFFIX.length);
      if (
        rejected.some(
          (text) => text.startsWith(prefix) || JSON.stringify(text).startsWith(prefix, 1),
        )
      ) {
        return withoutRejectedInput(detail.slice(0, start));
      }
    }
  }
  return withoutRejectedInput(detail);
}

export function classificationSignal(input: FailoverSignal) {
  const previews: string[] | undefined = input.details?.some((text) =>
    text.endsWith(CLIPPED_SUFFIX),
  )
    ? []
    : undefined;
  const message = input.message && withoutRejectedInput(input.message, 0, previews);
  const details = input.details?.map((text) => cleanDetail(text, previews));
  const rejectedInput =
    message !== input.message ||
    Boolean(details?.some((text, index) => text !== input.details?.[index]));
  return { signal: rejectedInput ? { ...input, message, details } : input, rejectedInput };
}

const MAX_FAILOVER_DETAIL_CANDIDATES = 12;
const MAX_FAILOVER_DETAIL_CHARS = 1_000;

function collectFailoverDetailCandidates(
  value: unknown,
  candidates: string[],
  seen: Set<object>,
): void {
  if (candidates.length >= MAX_FAILOVER_DETAIL_CANDIDATES) {
    return;
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    const text = String(value).trim();
    // Clipping first can lose a closing quote and turn a rejected value
    // into an apparently independent service error in the detail copy.
    const normalized = truncateUtf16Safe(
      text.length > MAX_FAILOVER_DETAIL_CHARS ? withoutRejectedInput(text) : text,
      MAX_FAILOVER_DETAIL_CHARS,
    );
    if (normalized && !candidates.includes(normalized)) {
      candidates.push(normalized);
    }
    if (text.startsWith("{") && text.endsWith("}")) {
      try {
        collectFailoverDetailCandidates(JSON.parse(text) as unknown, candidates, seen);
      } catch {}
    }
    return;
  }
  const record = asOptionalRecord(value);
  if (!record || seen.has(record)) {
    return;
  }
  seen.add(record);
  for (const key of ["message", "param", "code", "type", "error", "detail", "body"]) {
    collectFailoverDetailCandidates(record[key], candidates, seen);
    if (candidates.length >= MAX_FAILOVER_DETAIL_CANDIDATES) {
      return;
    }
  }
}

export function extractFailoverSignalDetails(...values: unknown[]): string[] | undefined {
  const candidates: string[] = [];
  const seen = new Set<object>();
  for (const value of values) {
    collectFailoverDetailCandidates(value, candidates, seen);
    if (candidates.length >= MAX_FAILOVER_DETAIL_CANDIDATES) {
      break;
    }
  }
  return candidates.length > 0 ? candidates : undefined;
}
