import { projectProviderError } from "@openclaw/ai/internal/shared";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import {
  asOptionalObjectRecord,
  asOptionalRecord,
} from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { extractErrorHttpStatus, readDiagnostic } from "../../shared/assistant-error-format.js";
import { withoutRejectedInput } from "../embedded-agent-helpers/thinking-rejection.js";
import { FAILOVER_DETAIL_KEYS } from "./classification-rules.js";

const MAX_FAILOVER_DETAIL_CANDIDATES = 12;
const MAX_FAILOVER_DETAIL_CHARS = 1_000;
const ATTEMPT_DETAIL_KEYS = ["details", ...FAILOVER_DETAIL_KEYS].toReversed();

function collectFailoverDetailCandidates(
  value: unknown,
  candidates: string[],
  seen: Set<object>,
): void {
  if (candidates.length >= MAX_FAILOVER_DETAIL_CANDIDATES) {
    return;
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    const trimmed = String(value).trim();
    // Clipping can remove the closing quote and make a confirmed rejected
    // value look like a separate service failure in the detail copy.
    const normalized = truncateUtf16Safe(
      trimmed.length > MAX_FAILOVER_DETAIL_CHARS
        ? withoutRejectedInput(trimmed, "detail")
        : trimmed,
      MAX_FAILOVER_DETAIL_CHARS,
    );
    if (normalized && !candidates.includes(normalized)) {
      candidates.push(normalized);
    }
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        collectFailoverDetailCandidates(JSON.parse(trimmed) as unknown, candidates, seen);
      } catch {}
    }
    return;
  }
  const record = asOptionalRecord(value);
  if (!record || seen.has(record)) {
    return;
  }
  seen.add(record);
  for (const key of FAILOVER_DETAIL_KEYS) {
    collectFailoverDetailCandidates(record[key], candidates, seen);
    if (candidates.length >= MAX_FAILOVER_DETAIL_CANDIDATES) {
      return;
    }
  }
}

export function selectedRetryText(attempt: Record<string, unknown>): string {
  // Read only the retained JSON. Field selection stops at a depth limit,
  // but a quota or wait below it still applies. Walk the last attempt at
  // each hop without recursion or reopening status and effort selection.
  const parts: string[] = [];
  const pending: unknown[] = [attempt];
  const selected = new Set<unknown>([attempt]);
  const seen = new Set<object>();
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === "string") {
      const text = value.trim();
      // A serialized proxy response may include an HTTP status or SDK prefix.
      // Read its selected attempts just as we would for an object.
      const nested =
        text.includes('"attempts"') &&
        readDiagnostic(extractErrorHttpStatus(text, "rejection")?.rest ?? text);
      if (nested) {
        pending.push(nested);
      } else {
        parts.push(withoutRejectedInput(text, "selected"));
      }
      continue;
    }
    const record = Array.isArray(value) ? value : asOptionalRecord(value);
    if (!record || seen.has(record)) {
      continue;
    }
    seen.add(record);
    if (Array.isArray(record)) {
      // Diagnostic lists are cumulative. Only attempts supersede earlier entries.
      for (let i = record.length - 1; i >= 0; i--) {
        pending.push(record[i]);
      }
      continue;
    }
    const attempts = asOptionalRecord(record.error)?.attempts ?? record.attempts;
    if (Array.isArray(attempts)) {
      const last = attempts.at(-1);
      selected.add(last);
      pending.push(last);
      // A selected attempt keeps its own wait alongside a nested history.
      // A wrapper contributes only its last attempt, never its headline.
      if (!selected.has(record)) {
        continue;
      }
    }
    for (const key of ATTEMPT_DETAIL_KEYS) {
      if (record[key] != null) {
        pending.push(record[key]);
      }
    }
  }
  return parts.join("\n");
}

function ownValue(record: object, key: PropertyKey): unknown {
  return Object.getOwnPropertyDescriptor(record, key)?.value;
}

// Walk only diagnostic fields in the bounded preview. A key budget can
// shorten any nested list while leaving valid JSON and a plausible last item.
function retainCompleteAttempts(source: unknown, preview: unknown): boolean {
  if (!source || typeof source !== "object") {
    return true;
  }
  if (Array.isArray(source) && Array.isArray(preview)) {
    // A shortened proxy history invalidates only its own diagnostic.
    // Keep independent waits in the list and on the enclosing attempt.
    for (const [index, entry] of preview.entries()) {
      if (!retainCompleteAttempts(ownValue(source, index), entry)) {
        preview[index] = null;
      }
    }
    return true;
  }
  const record = asOptionalRecord(preview);
  if (!record) {
    return false;
  }
  const attempts = ownValue(source, "attempts");
  if (Array.isArray(attempts)) {
    const entries = record.attempts;
    const last = asOptionalRecord(ownValue(attempts, attempts.length - 1));
    if (
      !last ||
      !Array.isArray(entries) ||
      entries.length !== attempts.length ||
      !retainCompleteAttempts(last, entries.at(-1))
    ) {
      return false;
    }
  }
  for (const key of ATTEMPT_DETAIL_KEYS) {
    if (!retainCompleteAttempts(ownValue(source, key), record[key])) {
      return false;
    }
  }
  return true;
}

// Thrown errors can keep the attempts in the response body and expose only
// a headline as the message. Reuse the SDK's bounded, redacted projection.
export function projectedAttemptBody(source: unknown): string | undefined {
  const record = asOptionalObjectRecord(source);
  if (!record) {
    return undefined;
  }
  for (const body of [asOptionalRecord(ownValue(record, "error")), record]) {
    if (body && Array.isArray(ownValue(body, "attempts"))) {
      const text = projectProviderError({ error: body }).errorBody;
      const preview = text && safeParseJsonRecord(text);
      return preview && retainCompleteAttempts(body, preview) ? JSON.stringify(preview) : undefined;
    }
  }
  return undefined;
}

export function extractFailoverSignalDetails(...values: unknown[]): string[] | undefined {
  const candidates: string[] = [];
  const seen = new Set<object>();
  for (const value of values) {
    const body = projectedAttemptBody(value);
    if (body) {
      collectFailoverDetailCandidates(body, candidates, seen);
    }
    collectFailoverDetailCandidates(value, candidates, seen);
    if (candidates.length >= MAX_FAILOVER_DETAIL_CANDIDATES) {
      break;
    }
  }
  return candidates.length > 0 ? candidates : undefined;
}
