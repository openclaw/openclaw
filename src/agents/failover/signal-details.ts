import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  readProviderFailure,
  REJECTED_LABEL,
  withoutRejectedInput,
} from "../../../packages/ai/src/utils/provider-failure.js";
import type { FailoverSignal } from "./signal.js";

const CLIPPED_SUFFIX = "... [truncated]";

function cleanDetail(detail: string, rejected?: readonly string[]) {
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
  if (previews && input.message) {
    // A generic SDK headline may omit the quoted text from the selected attempt.
    // Only a complete match can identify the clipped copy in this message.
    const selected = readProviderFailure(input, input.message)?.rejection?.message;
    if (selected && selected !== input.message) {
      withoutRejectedInput(selected, 0, previews);
    }
  }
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
