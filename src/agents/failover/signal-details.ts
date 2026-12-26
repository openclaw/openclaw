import { extractBalancedJsonFragments } from "@openclaw/normalization-core";
import { safeParseJson, safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { parseApiErrorInfo } from "../../shared/assistant-error-format.js";

const REJECTED_VALUE =
  /\b(?:invalid (?:choice|value)|unsupported value)(?:\s+for\s+["'`]?[\w.[\]-]+["'`]?)?\s*:?\s*$/iu;
const REJECTED_REQUEST = /\b(?:invalid request|param(?:eter)? incorrect)\s*:?\s*$/iu;

export function withoutRejectedInput(raw: string, depth = 0): string {
  if (depth > 4 || !raw.includes('"') || !/\b(?:invalid|unsupported|incorrect)\b/iu.test(raw)) {
    return raw;
  }
  let text = "";
  let offset = 0;
  for (const { json, startIndex, endIndex } of extractBalancedJsonFragments(raw)) {
    const prefix = raw.slice(offset, startIndex);
    let value = json;
    const echoed =
      REJECTED_VALUE.test(prefix) ||
      (REJECTED_REQUEST.test(prefix) &&
        /^\s*[.,;]?\s*supported values(?: are)?:/iu.test(raw.slice(endIndex + 1)));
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
      const message = parseApiErrorInfo(json, "rejection")?.message;
      if (message) {
        const prose = withoutRejectedInput(message, depth + 1);
        if (prose !== message) {
          const envelope = safeParseJsonRecord(json);
          if (envelope) {
            value = JSON.stringify(envelope, (key, field: unknown) =>
              (key === "message" || key === "details" || key === "error") &&
              typeof field === "string" &&
              field.trim() === message
                ? prose
                : field,
            );
          }
        }
      }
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
