import { extractBalancedJsonFragments } from "@openclaw/normalization-core";
import { safeParseJson, safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";

const REJECTED_VALUE =
  /\b(?:invalid (?:choice|value)|unsupported value)(?:\s+for\s+["'`]?[\w.[\]-]+["'`]?)?\s*:?\s*$/iu;
const REJECTED_REQUEST = /\b(?:invalid request|param(?:eter)? incorrect)\s*:?\s*$/iu;

function cleanDiagnostic(json: string, depth: number): string {
  const envelope = safeParseJsonRecord(json);
  if (!envelope) {
    return json;
  }
  let changed = false;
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
      if (
        typeof field !== "string" ||
        (key !== "message" && key !== "details" && key !== "error")
      ) {
        return field;
      }
      const prose = withoutRejectedInput(field, depth + 1);
      changed ||= prose !== field;
      return prose;
    });
    return changed ? cleaned : json;
  } catch {
    return json;
  }
}

export function withoutRejectedInput(raw: string, depth = 0): string {
  if (
    depth > 4 ||
    !raw.includes('"') ||
    !/\b(?:invalid|unsupported|incorrect|validation)\b/iu.test(raw)
  ) {
    return raw;
  }
  let text = "";
  let offset = 0;
  for (const { json, startIndex, endIndex } of extractBalancedJsonFragments(raw)) {
    if (!json.includes('"')) {
      continue;
    }
    const prefix = raw.slice(offset, startIndex);
    const echoed =
      REJECTED_VALUE.test(prefix) ||
      (REJECTED_REQUEST.test(prefix) &&
        /^\s*[.,;]?\s*supported values(?: are)?:/iu.test(raw.slice(endIndex + 1)));
    let value = json;
    if (echoed) {
      const data = safeParseJson(json);
      const record = asOptionalRecord(data);
      if (
        Array.isArray(data) ||
        (record &&
          !record.error &&
          (record.attempts == null || typeof record.attempts === "number"))
      ) {
        value = "(omitted)";
      }
    } else {
      value = cleanDiagnostic(json, depth);
    }
    text += prefix + value;
    offset = endIndex + 1;
  }
  return text + raw.slice(offset);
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
    const normalized = truncateUtf16Safe(String(value).trim(), MAX_FAILOVER_DETAIL_CHARS);
    if (normalized && !candidates.includes(normalized)) {
      candidates.push(normalized);
    }
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        try {
          collectFailoverDetailCandidates(JSON.parse(trimmed) as unknown, candidates, seen);
        } catch {}
      }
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
