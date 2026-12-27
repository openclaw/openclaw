import {
  extractBalancedJsonFragments,
  extractBalancedJsonPrefix,
} from "@openclaw/normalization-core";
import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { hasNonEmptyString } from "@openclaw/normalization-core/string-coerce";
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { ALL_THINKING_LEVELS } from "../../auto-reply/thinking.shared.js";
import {
  extractErrorHttpStatus,
  isNonValidationClientStatus,
  isNonValidationStatus,
  isPublicProviderFailureCode,
  parseApiErrorInfo,
  FAILOVER_DETAIL_KEYS,
  stripRetryTiming,
  visitRetryDetails,
  type ApiRejection,
} from "../../shared/assistant-error-format.js";
import { readStoredRequestFailureId } from "../../shared/provider-run-failure-shape.js";
import { classifyFailoverReasonFromCode } from "../failover/classification-rules.js";
import { isReasoningConstraintErrorMessage } from "../failover/context-overflow-tables.js";
import {
  isAuthErrorMessage,
  isAuthPermanentErrorMessage,
  isBillingErrorMessage,
  isOverloadedErrorMessage,
  isRateLimitErrorMessage,
  isServerErrorMessage,
  isTimeoutErrorMessage,
  isUnsupportedReasoningEffortParameterError,
} from "../failover/message-patterns.js";
import type { FailoverSignal } from "../failover/signal.js";
import { isModelNotFoundErrorMessage } from "../live-model-errors.js";

const EFFORT_CONTROL =
  /(?<![\w./-])(?:think(?:ing)?(?:[._]|\s+)(?:value|level|budget)|(?:chat_template_kwargs\.)?reasoning(?:[._]|\s+)(?:effort|level|budget))(?![\w/-]|\.[\w/-])/i;
const SUMMARY = /\b(?:(?:reasoning|thinking)(?:[._]|\s+))?summar(?:y|ies)\b/i;

function requiresReasoningInClause(text: string) {
  // After splitting on a summary, "cannot be disabled for reasoning..."
  // still describes that summary. Start at the next reasoning subject.
  const start = text.search(/\b(?:requires )?reasoning/i);
  return start >= 0 && isReasoningConstraintErrorMessage(text.slice(start));
}

function explicitlyRejectsEffort(text: string) {
  const effort = EFFORT_CONTROL.exec(text);
  if (!effort) {
    return false;
  }
  // Match the target of "invalid parameter" or "unsupported value for".
  // An unrelated parameter can mention the current effort as context.
  const before = text.slice(0, effort.index).replace(/[\s:'"`\\]+$/, "");
  if (
    /\b(?:unsupported|invalid|unrecognized|unknown|unexpected)(?:\s+(?:model )?(?:parameter|field|option|(?:keyword )?argument|value))?$/i.test(
      before,
    ) ||
    /\b(?:invalid|unsupported) value(?::?\s+\S+)? for$/i.test(before) ||
    /\bvalue:?\s+\S+ is not supported with the$/i.test(before)
  ) {
    return true;
  }
  // "Effort is invalid" names the control. "X for this effort is
  // invalid" names X, even when the message goes on to list values.
  const after = text.slice(effort.index + effort[0].length);
  return (
    !/\b(?:with|for|using|of)(?: (?:this|the|your|current|requested))?$/i.test(before) &&
    /^["'`\\]*[\s:=]*(?:(?:["'`][^"'`]+["'`]|[\w.-]+)\s+)?(?:is\s+)?(?:not allowed|not supported|unsupported|invalid|unrecognized)\b/i.test(
      after,
    )
  );
}

export function readSupportedThinkingValues(raw: string) {
  // Stop at explanatory notes, preserving periods inside provider values.
  const fragment =
    raw
      .match(/supported values(?: are)?:\s*([^\r\n]+)/i)?.[1]
      ?.split(/\.(?=\s|$)|\s+(?:\(|with\s|when\s)/i, 1)[0] ?? "";
  const quoted = Array.from(fragment.matchAll(/['"]([^'"]+)['"]/g), ([, value]) => value);
  return normalizeStringEntries(
    quoted.length > 0
      ? quoted
      : fragment
          .split(/,|\band\b/gi)
          .map((entry) => entry.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, "")),
  );
}

type ThinkingRejection =
  | { kind: "summary" }
  | { kind: "unsupported-effort"; raw: string }
  | { kind: "effort"; raw: string; requiresReasoning: boolean };

type RejectionDetail = Partial<NonNullable<ApiRejection["rejection"]>>;

function diagnosticLabels(detail: RejectionDetail) {
  return [detail.code, detail.type, ...(detail.additionalLabels ?? [])];
}

function rejectionLabels(failure: Partial<ApiRejection>, detail?: RejectionDetail | null) {
  return detail ? diagnosticLabels(detail) : [failure.errorCode, failure.errorType];
}

function nonValidationStatus(status?: number, message?: string, labels?: (string | undefined)[]) {
  if (isNonValidationStatus(status)) {
    return status;
  }
  const code = message ? extractErrorHttpStatus(message, "rejection")?.code : undefined;
  return isNonValidationStatus(code)
    ? code
    : labels
        ?.filter((label) => label && /^[45]\d{2}$/.test(label))
        .map(Number)
        .find(isNonValidationStatus);
}

function findNonValidationStatus(
  failure: Partial<ApiRejection>,
  detail: RejectionDetail | null | undefined = failure.rejection,
) {
  const envelope = stripRetryTiming(failure.message?.trim() ?? "");
  return (
    nonValidationStatus(failure.status, envelope) ??
    nonValidationStatus(detail?.upstreamStatus, detail?.message, rejectionLabels(failure, detail))
  );
}

export function isThinkingParentField(param: string): boolean {
  return /^(?:reasoning|think(?:ing)?)$/i.test(param);
}

export const MAX_PROVIDER_ERROR_DEPTH = 4;
// Only the conventional status text can stand in for a missing diagnostic.
// Broader request labels may introduce inline JSON or a recorded conflict.
function validationLabel(value: string) {
  const label = value
    .trimEnd()
    .replace(/[.!]\s*:?$|:$/u, "")
    .trimEnd();
  if (
    /^(?:bad request|unprocessable (?:entity|content)|param(?:eter)?\s+incorrect)$/iu.test(label)
  ) {
    return "header";
  }
  return /^(?:bad|invalid) request(?: error)?$/iu.test(label) ? "generic" : undefined;
}

// Providers can prefix ordinary validation text with a bracketed identifier.
// A JSON array, even [null] or [true], is not a provider label.
function withoutProviderLabel(value: string): string {
  const tag = /^\[[a-z_$][\w$.-]*\](?=\s|:|$)/iu.exec(value)?.[0];
  return tag && !Array.isArray(safeParseJson(tag))
    ? value.slice(tag.length).replace(/^\s*:?\s*/u, "")
    : value;
}

export function isValidationEnvelope(value: string): boolean {
  return /^[{[<]|\{\s*"/u.test(withoutProviderLabel(value));
}

function isFailureLabel(value: unknown): boolean {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 400 && value <= 599;
  }
  if (typeof value !== "string") {
    return false;
  }
  const label = value.trim().toLowerCase();
  return (
    (extractErrorHttpStatus(label)?.code ?? 0) >= 400 ||
    /(?:error|failure|failed)(?:$|[._-])/u.test(label) ||
    classifyFailoverReasonFromCode(label) !== null ||
    isPublicProviderFailureCode(label) ||
    readStoredRequestFailureId(label, label) !== undefined ||
    hasNonValidationError([label])
  );
}

function isFailureFragment(
  data: Record<string, unknown>,
  purpose: "offer" | "value" | "request" = "offer",
): boolean {
  if (data.error || (data.attempts != null && typeof data.attempts !== "number")) {
    return true;
  }
  const diagnostic = "message" in data;
  if (diagnostic && (hasNonEmptyString(data.param) || hasNonEmptyString(data.code))) {
    return true;
  }
  if (isFailureLabel(data.type) || isFailureLabel(data.code)) {
    return diagnostic || purpose !== "offer";
  }
  // A status inside an offered choice can be user data. Without a field or
  // an offer, a status paired with a failure message may be the actual error.
  if (
    !diagnostic ||
    purpose === "request" ||
    (purpose === "value" && !isFailureLabel(data.message))
  ) {
    return false;
  }
  const response = asOptionalRecord(data.response);
  return [data.status, data.statusCode, response?.status, response?.statusCode].some(
    isFailureLabel,
  );
}

// Dots separate path components. A trailing period ends the sentence
// before a separate service diagnostic, even for an unquoted field.
// Only a colon connects the label to a value on the following line.
const REJECTED_LABEL =
  /\b(?:invalid (?:choice|value)|unsupported value)(?:\s+for\s+(?<fieldQuote>["'`]?)[\w[\]-]+(?:\.[\w[\]-]+)*\k<fieldQuote>)?(?:\s*:\s*|[ \t]*)/iu;
const REQUEST_LABEL = /\b(?:invalid request|param(?:eter)? incorrect)(?:\s*:)?\s*/iu;
const REJECTED_VALUE = new RegExp(`${REJECTED_LABEL.source}$`, "iu");
const REJECTED_REQUEST = new RegExp(`${REQUEST_LABEL.source}$`, "iu");
// Pair the quotes around field names and consume complete quoted strings.
// A closing quote must never open an echo that hides a later service error.
const QUOTED_INPUT = new RegExp(
  `(${REJECTED_LABEL.source}|${REQUEST_LABEL.source})?(${/"(?:[^"\\]|\\.)*"/u.source})`,
  "giu",
);

function rejectedValueKind(prefix: string, suffix: string) {
  const match = REJECTED_VALUE.exec(prefix);
  // An unquoted field captures the empty string. An unnamed value has no capture.
  if (match?.groups?.fieldQuote !== undefined) {
    return "field";
  }
  if (
    (match || REJECTED_REQUEST.test(prefix)) &&
    /^\s*(?:[.,;]\s*)?supported values(?: are)?:/iu.test(suffix)
  ) {
    return "request";
  }
  return match ? "value" : undefined;
}

type RejectedText = { text: string; field: boolean };
type RejectionPurpose = "classification" | "detail" | "selected";

function omitRejectedValue(source: string, purpose: RejectionPurpose, asJson = false) {
  // The bounded detail still has to pass through the classifier. An empty
  // JSON string keeps the validation syntax without retaining the rejected data.
  const marker = purpose === "detail" ? '""' : asJson ? '"(omitted)"' : "(omitted)";
  return /[\r\n\u2028\u2029]/u.test(source) ? marker + "\n" : marker;
}

function cleanProse(prose: string, purpose: RejectionPurpose, result: RejectedText): string {
  return prose.replace(
    QUOTED_INPUT,
    (
      match: string,
      prefix: string | undefined,
      _fieldQuote: string | undefined,
      quoted: string,
      start: number,
    ) => {
      const kind = prefix && rejectedValueKind(prefix, prose.slice(start + match.length));
      if (!kind || typeof safeParseJson(quoted) !== "string") {
        return match;
      }
      result.field ||= kind === "field";
      return prefix + omitRejectedValue(quoted, purpose);
    },
  );
}

function isValidationRecord(parent: Record<string, unknown> | undefined) {
  const label = parent?.error ?? parent?.message;
  return (
    parent?.type === "invalid_request_error" ||
    (typeof label === "string" &&
      /^(?:input )?validation (?:failed|error)[.!:]?$/iu.test(label.trim()))
  );
}

function cleanDiagnostic(
  json: string,
  echoed: ReturnType<typeof rejectedValueKind>,
  purpose: RejectionPurpose,
  depth: number,
  result: RejectedText,
): string {
  const envelope = safeParseJson(json);
  if (envelope === undefined) {
    return json;
  }
  // A named field identifies the entire JSON value, even if the input
  // contains error keys. An unnamed fragment may itself be a provider error.
  if (
    echoed === "field" ||
    (echoed &&
      !(Array.isArray(envelope) ? envelope : [envelope]).some(
        (item) => isRecord(item) && isFailureFragment(item, echoed),
      ))
  ) {
    result.field ||= echoed === "field";
    return omitRejectedValue(json, purpose);
  }
  const fields = /(?:("(?:[^"\\]|\\.)*")\s*:\s*)?("(?:[^"\\]|\\.)*"|[{}[\]]|[^\s{}[\]",:]+)/gu;
  const stack: { value: unknown; next: number; attempts: boolean }[] = [];
  let kept = "";
  let offset = 0;
  for (const match of json.matchAll(fields)) {
    if (match.index < offset) {
      continue;
    }
    const [token, rawKey, raw = token] = match;
    if (raw === "}" || raw === "]") {
      stack.pop();
      continue;
    }
    const frame = stack.at(-1);
    const parent = asOptionalRecord(frame?.value);
    const key = rawKey && safeParseJson(rawKey);
    const value: unknown = !frame
      ? envelope
      : Array.isArray(frame.value)
        ? frame.value[frame.next++]
        : typeof key === "string"
          ? parent?.[key]
          : undefined;
    const start = match.index + token.length - raw.length;
    const nested = raw === "{" || raw === "[";
    // Once a rejection is confirmed, a status in a trace or a superseded
    // attempt must not reach the plain-text retry matchers.
    const unrelated =
      purpose === "selected" &&
      (key === "trace" ||
        (frame?.attempts && Array.isArray(frame.value) && frame.next < frame.value.length));
    if (unrelated || (key === "received" && isValidationRecord(parent))) {
      const span = nested ? extractBalancedJsonPrefix(json.slice(start))?.json : raw;
      if (!span) {
        return json;
      }
      kept += json.slice(offset, start) + omitRejectedValue(span, purpose, true);
      offset = start + span.length;
    } else if (nested) {
      stack.push({ value, next: 0, attempts: key === "attempts" });
    } else if (
      typeof value === "string" &&
      (key === "details" || (typeof key === "string" && FAILOVER_DETAIL_KEYS.includes(key)))
    ) {
      const cleaned = scanRejectedInput(value, purpose, depth + 1).text;
      if (cleaned !== value) {
        kept += json.slice(offset, start) + JSON.stringify(cleaned);
        offset = start + raw.length;
      }
    }
  }
  return kept + json.slice(offset);
}

export function withoutRejectedInput(
  raw: string,
  purpose: RejectionPurpose = "classification",
): string {
  return scanRejectedInput(raw, purpose).text;
}

function scanRejectedInput(
  raw: string,
  purpose: RejectionPurpose = "classification",
  depth = 0,
): RejectedText {
  const result = { text: raw, field: false };
  if (
    depth > MAX_PROVIDER_ERROR_DEPTH ||
    !raw.includes('"') ||
    (purpose !== "selected" &&
      !/\b(?:invalid|unsupported|incorrect|validation|received)\b/iu.test(raw))
  ) {
    return result;
  }
  let text = "";
  let offset = 0;
  for (const { json, startIndex, endIndex } of extractBalancedJsonFragments(raw, {
    skipQuotedOpeners: true,
  })) {
    if (!json.includes('"')) {
      continue;
    }
    const prefix = raw.slice(offset, startIndex);
    const echoed = rejectedValueKind(prefix, raw.slice(endIndex + 1));
    text +=
      cleanProse(prefix, purpose, result) + cleanDiagnostic(json, echoed, purpose, depth, result);
    offset = endIndex + 1;
  }
  result.text = text + cleanProse(raw.slice(offset), purpose, result);
  return result;
}

// The same named rejection may appear in prose or a serialized SDK detail.
const REJECTED_PARAMETER =
  /\b(?:(?:unknown|unsupported) parameter\b|invalid parameter:\s*(?:\\?["'`])?\w)/iu;

// A proxy can wrap an upstream rate limit in a server error. Keep an
// explicit client status such as a gateway 403 or a transport 429.
function canUseUpstreamStatus(outer: number | undefined, upstream: number | undefined) {
  return (
    !isNonValidationStatus(outer) ||
    (upstream === 429 && (outer === 429 || (outer !== undefined && outer >= 500 && outer < 600)))
  );
}

// An unquoted parameter rejection can survive in an older attempt. Read
// its own diagnostic only. A trace or wrapper can quote the same words.
function supersedesParameterError(attempts: readonly unknown[]) {
  return attempts.some((entry, index) => {
    if (index === attempts.length - 1 || !isRecord(entry)) {
      return false;
    }
    const value = entry.details ?? entry;
    const detail = parseApiErrorInfo(
      typeof value === "string" ? value : asOptionalRecord(value),
      "rejection",
    );
    return (
      classifyFailoverReasonFromCode(detail?.code ?? detail?.type) === "format" ||
      REJECTED_PARAMETER.test(
        detail?.message ?? (!detail && typeof value === "string" ? value : ""),
      )
    );
  });
}

function rejectedInputKind(raw: string, { text, field: proseField }: RejectedText) {
  const prose: string[] = [];
  let innerStatus: number | undefined;
  let selectedDepth = 0;
  let selectedLabels: (string | undefined)[] | undefined;
  let attempt: Record<string, unknown> | undefined;
  let superseded = false;

  function rejectsField(
    diagnostic: Record<string, unknown>,
    namesField: boolean,
    clientStatus: number | undefined,
    attempts: readonly unknown[] | undefined,
    retryRoot: Record<string, unknown> | undefined,
    depth = 0,
  ): boolean {
    // An attempt owns its diagnostic even when it has no quoted value or
    // its status alone decides classification. Use that same source for pacing.
    if (attempts) {
      superseded ||=
        text === raw && clientStatus === undefined && supersedesParameterError(attempts);
      // Encoded details can reopen selection. Keep the original pacing
      // root across those hops, independent of the selected field.
      attempt ??= retryRoot;
      selectedDepth = depth;
      prose.length = 0;
      innerStatus = undefined;
    }
    // A non-validation client response owns this failure. A field or status
    // further inside cannot turn it into a validation error or a rate limit.
    if (clientStatus !== undefined) {
      if (!isNonValidationClientStatus(innerStatus)) {
        innerStatus = clientStatus;
      }
      // A 429 already owns the status, but the selected quota window and
      // delay can live in the final attempt of a nested proxy response.
      if (clientStatus !== 429 || !attempt) {
        return false;
      }
    }
    let rejected =
      clientStatus === undefined &&
      namesField &&
      Object.hasOwn(diagnostic, "received") &&
      isValidationRecord(diagnostic);
    // A field in the headline is provisional. The body may contain the
    // actual upstream attempts, even when the headline names a parameter.
    for (const key of ["message", "error", "detail", "body"]) {
      const value = diagnostic[key];
      if (isRecord(value) || (typeof value === "string" && value.includes("{"))) {
        if (depth >= MAX_PROVIDER_ERROR_DEPTH) {
          continue;
        }
        const prefix =
          typeof value === "string" ? extractErrorHttpStatus(value, "rejection") : null;
        const content =
          typeof value === "string"
            ? readValidationContent(prefix?.rest ?? value, "detail")
            : value;
        // A serialized diagnostic can carry its own HTTP status before the JSON.
        const prefixStatus = isNonValidationClientStatus(prefix?.code) ? prefix.code : undefined;
        const inner = parseApiErrorInfo(content, "rejection", (record, field, selection) => {
          return rejectsField(
            record,
            field || (!selection.attempts && namesField),
            clientStatus ?? prefixStatus ?? selection.clientStatus,
            selection.attempts,
            selection.retryRoot,
            depth + 1,
          );
        });
        if (inner) {
          innerStatus ??= nonValidationStatus(inner.upstreamStatus, inner.message);
          if (selectedDepth > depth) {
            // An encoded diagnostic can select a deeper attempt. Keep its
            // labels instead of pairing its prose with the enclosing type.
            selectedLabels ??= diagnosticLabels(inner);
            return inner.hasRejectionField === true;
          }
          rejected ||= inner.hasRejectionField === true;
          continue;
        }
      }
      if (clientStatus === undefined && typeof value === "string") {
        const cleaned = scanRejectedInput(value);
        prose.push(cleaned.text);
        rejected ||=
          cleaned.field ||
          (namesField && cleaned.text !== value) ||
          REJECTED_PARAMETER.test(cleaned.text);
      }
    }
    return rejected;
  }

  const selected = parseApiErrorInfo(raw, "rejection", (record, field, selection) =>
    rejectsField(record, field, selection.clientStatus, selection.attempts, selection.retryRoot),
  );
  if (!selected) {
    prose.push(text);
  }
  const wrapper = nonValidationStatus(selected?.upstreamStatus, selected?.message);
  // Pick the upstream failure before comparing it with the actual transport.
  // A proxy 5xx in the body does not make a selected 403 retryable.
  const status = isNonValidationClientStatus(innerStatus)
    ? innerStatus
    : (wrapper ?? innerStatus ?? selected?.upstreamStatus);
  const evidence = {
    status,
    attempt,
    superseded,
    labels: selectedLabels ?? (selected ? diagnosticLabels(selected) : undefined),
  };
  if (selected?.hasRejectionField || (!selected && (proseField || REJECTED_PARAMETER.test(text)))) {
    return { kind: "field", ...evidence } as const;
  }
  const specific =
    classifyFailoverReasonFromCode(selected?.code) === "format" ||
    prose.some((s) => REJECTED_LABEL.test(s));
  const generic =
    prose.some((s) => REQUEST_LABEL.test(s)) || (status !== undefined && status >= 500);
  return { kind: !specific && generic ? "request" : "value", ...evidence } as const;
}

// A matching diagnostic may be clipped mid-string. Check a complete
// preceding record so unrelated nested hints cannot stand in for this field.
function withoutMatchingField(prefix: string, message: string) {
  for (const key of ["message", "detail", "body"]) {
    const body = JSON.stringify({ [key]: message });
    if (body.startsWith(prefix)) {
      return "";
    }
    const field = prefix.lastIndexOf(`,"${key}":"`);
    if (field > 0 && prefix.startsWith("{") && body.startsWith(`{${prefix.slice(field + 1)}`)) {
      const preceding = prefix.slice(0, field) + "}";
      if (isRecord(safeParseJson(preceding))) {
        return preceding;
      }
    }
  }
  return undefined;
}

function withoutRepeatedPreview(detail: string, raw: string) {
  const marker = "... [truncated]";
  if (detail.length <= marker.length || !detail.endsWith(marker)) {
    return detail;
  }
  const prefix = detail.slice(0, -marker.length);
  const message = stripRetryTiming(extractErrorHttpStatus(raw)?.rest ?? raw);
  if (message.startsWith(prefix)) {
    return "";
  }
  const direct = withoutMatchingField(prefix, message);
  if (direct !== undefined) {
    return direct;
  }
  // The SDK may retain a provider error envelope. Only descend through
  // that exact key and keep complete siblings at both levels.
  const nested = prefix.lastIndexOf('"error":{');
  if (nested > 0 && prefix.startsWith("{")) {
    const start = nested + '"error":'.length;
    const kept = withoutMatchingField(prefix.slice(start), message);
    if (kept !== undefined) {
      const parent = prefix.slice(0, start) + (kept || "{}") + "}";
      if (isRecord(safeParseJson(parent))) {
        return parent;
      }
    }
  }
  return detail;
}

function selectedAttemptText(attempt: Record<string, unknown>): string {
  const parts: string[] = [];
  visitRetryDetails(attempt, {
    text(value) {
      parts.push(withoutRejectedInput(value, "selected"));
    },
  });
  return parts.join("\n");
}

export function resolveFailoverEvidence(input: FailoverSignal) {
  let rejection: ReturnType<typeof rejectedInputKind> | undefined;
  let retryDiagnostic = input.message;
  function clean(text: string) {
    const result = scanRejectedInput(text);
    const filtered = result.text;
    const proxy = text.includes("attempts");
    const removed = filtered !== text;
    if (!removed && !proxy) {
      return text;
    }
    if (rejection?.status === undefined) {
      const candidate = rejectedInputKind(text, result);
      // Only displace a validation verdict when there is a rejection to
      // separate or an explicit client response. A conflicting 5xx and a
      // field name alone can survive SDK redaction of the real diagnostic.
      if (
        !removed &&
        (!candidate.attempt ||
          (candidate.kind !== "field" &&
            !isNonValidationClientStatus(candidate.status) &&
            !candidate.superseded))
      ) {
        return text;
      }
      if (candidate.status !== undefined || !rejection || rejection.kind === "request") {
        rejection = candidate;
        // The prose omits structured RetryInfo. The window check still
        // needs the original envelope that supplied this attempt.
        retryDiagnostic = candidate.attempt ? text : input.message;
      }
    }
    return proxy || text.includes("trace") ? withoutRejectedInput(text, "selected") : filtered;
  }
  const raw = input.message;
  const message = raw && clean(raw);
  const inlineAttempt = rejection?.attempt;
  const candidates =
    raw && message !== raw
      ? input.details?.map((detail) => withoutRepeatedPreview(detail, raw)).filter(Boolean)
      : input.details;
  const details = candidates?.map(clean);
  if (!rejection) {
    return { signal: input, rejectedInput: undefined, retryMessage: raw, retryDiagnostic };
  }
  const signal = { ...input, message, details };
  let selectedErrorLabels: (string | undefined)[] | undefined;
  // An SDK can append a transport header outside the attempted response.
  // Keep that floor even when a selected attempt replaces its headline.
  const timing = raw?.slice(stripRetryTiming(raw).length) ?? "";
  const selected = rejection.attempt && selectedAttemptText(rejection.attempt) + timing;
  if (
    isNonValidationStatus(rejection.status) &&
    canUseUpstreamStatus(input.status, rejection.status)
  ) {
    const outer = message ? extractErrorHttpStatus(message) : undefined;
    if (canUseUpstreamStatus(outer?.code, rejection.status)) {
      signal.status = rejection.status;
      // A 429 uses billing text to decide whether to stop. A wrapper headline
      // can be duplicated in the SDK details. Neither copy owns this verdict.
      if (rejection.status === 429 && selected !== undefined) {
        signal.message = selected;
        signal.details = undefined;
        // Flattened text alone cannot distinguish a billing type from
        // an ambiguous balance message on a temporary rate limit.
        selectedErrorLabels = rejection.labels;
      } else {
        signal.message = outer?.rest ?? message;
      }
    }
  }
  // A thrown service error can state its wait separately from the body.
  // Keep that independent floor only for a matching server failure. A
  // selected 429 still replaces the proxy's headline and its quota.
  const headlineStatus = message ? extractErrorHttpStatus(message)?.code : undefined;
  const keepHeadline =
    selected !== undefined &&
    !inlineAttempt &&
    message &&
    rejection.status !== undefined &&
    rejection.status >= 500 &&
    (headlineStatus === undefined || headlineStatus === rejection.status);
  return {
    signal,
    rejectedInput: rejection.kind,
    selectedErrorLabels,
    hasSelectedAttempt: Boolean(rejection.attempt),
    retryDiagnostic,
    retryMessage: keepHeadline ? `${message}\n${selected}` : (selected ?? signal.message),
  };
}

export function readValidationContent(
  value: string,
  purpose: "validation" | "detail" = "validation",
): string {
  const start = value.search(/[{[<]/u);
  if (start < 0) {
    return value;
  }
  // Only peel a header from a complete error. A rejected value can also
  // follow the header and leave a real offer after its closing delimiter.
  const payload = start > 0 && validationLabel(value.slice(0, start)) ? value.slice(start) : value;
  if (
    purpose === "detail" ||
    !value.includes('"') ||
    payload.startsWith("<") ||
    parseApiErrorInfo(payload, "rejection")
  ) {
    return payload;
  }

  // Quoted inputs can contain apparent offers. Keep only the surrounding
  // prose and a provider's actual list of alternatives for retry and display.
  let prose = "";
  let offset = 0;
  for (const { json, startIndex, endIndex } of extractBalancedJsonFragments(value)) {
    if (json === payload) {
      return payload;
    }
    // Numeric paths like messages[0] and plain lists like [low, medium]
    // have no quoted data. An array starting with a number still can.
    if (!json.includes('"')) {
      continue;
    }
    const prefix = value.slice(offset, startIndex);
    const data = safeParseJson(json);
    if (!Array.isArray(data) && (!isRecord(data) || isFailureFragment(data))) {
      return "";
    }
    const offered =
      Array.isArray(data) &&
      /supported values(?: are)?:\s*$/iu.test(prefix) &&
      data.every((item) => typeof item === "string" && /^[\w.-]+$/u.test(item));
    prose += prefix + (offered ? json : "(omitted)");
    offset = endIndex + 1;
  }
  // A clipped fragment may hide a closing quote or a later attempt.
  const tail = value.slice(offset);
  return /\{\s*"|\[[^[\]]*"/u.test(tail) ? "" : prose + tail;
}

function isItemConflict(code?: string, message?: string) {
  return (
    code === "item_conflict" ||
    /^(?:LLM request rejected: )?An input item conflicts with an existing record\.$/u.test(
      message ?? "",
    )
  );
}

export type SelectedProviderRejection = {
  kind: "selected";
  message: string;
  param?: string;
  type?: string;
  // A matched child can explain its parent without supplying an effort offer.
  // Formatters must not reconstruct this from the text used for retry.
  explanation?: string;
  thinking?: ThinkingRejection;
};

type ProviderRejection =
  | SelectedProviderRejection
  | { kind: "item-conflict" }
  | { kind: "upstream"; status: number }
  | { kind: "incomplete"; status?: number; headline?: string; canUseHeadline: boolean };

// A proxy can put a second validation error in the final attempt's message.
// Select the field before retry and display read the prose. Only display may
// use a separate body for a generic validation headline.
export function selectProviderRejection(
  failure: Partial<ApiRejection>,
  body = "",
): ProviderRejection {
  const raw = stripRetryTiming(failure.message?.trim() ?? "");
  let detachedProse = false;
  function classifySelected(
    rejection: ApiRejection["rejection"],
    message = rejection?.message ?? raw,
  ): SelectedProviderRejection {
    const thinking = classifyThinkingRejection(
      message,
      rejection,
      rejectionLabels(failure, rejection),
    );
    // An untyped body can explain a reply limit. Its wording alone cannot
    // justify changing the user's reasoning settings behind a generic headline.
    if (detachedProse && thinking) {
      return { kind: "selected", message: failure.message ?? "" };
    }
    return {
      kind: "selected",
      // Both Responses error formats add a code to the public explanation.
      // Use the exact match from capture instead of parsing a flat body as public text.
      message: failure.rejection?.codePrefixed
        ? failure.rejection.message
        : (failure.message ?? ""),
      param: rejection?.param,
      type: rejection?.type,
      explanation: rejection && message,
      thinking,
    };
  }

  let selected = failure.rejection;
  let specific: SelectedProviderRejection | undefined;
  for (let depth = 0; depth <= MAX_PROVIDER_ERROR_DEPTH; depth++) {
    const text = selected?.message ?? raw;
    const status = extractErrorHttpStatus(text, "rejection");
    const headline = status?.rest ?? text;
    const content = readValidationContent(headline);
    const unlabelled = withoutProviderLabel(content);
    const rejectedStatus =
      findNonValidationStatus(failure, selected) ??
      (unlabelled !== content ? nonValidationStatus(undefined, unlabelled) : undefined);
    if (rejectedStatus !== undefined) {
      return { kind: "upstream", status: rejectedStatus };
    }
    if (specific && hasNonValidationError(rejectionLabels(failure, selected))) {
      return { ...specific, thinking: undefined };
    }
    if (isItemConflict(selected ? selected.code : failure.errorCode, headline)) {
      return { kind: "item-conflict" };
    }
    // A withheld or clipped envelope is still structured. Treating it as
    // empty prose can suggest resetting the conversation on a proxy error.
    const inline = (content === "" && headline !== "") || isValidationEnvelope(content);
    // Keep selected prose in the same form as the public headline, including
    // when an SDK wraps a second status around a plain provider message.
    if (!inline && (content !== headline || (selected && status))) {
      return specific ? { ...specific, explanation: content } : classifySelected(selected, content);
    }
    if (!inline && (selected || !/^[{[<]/u.test(body))) {
      break;
    }
    const detail =
      depth < MAX_PROVIDER_ERROR_DEPTH
        ? parseApiErrorInfo(inline ? content : body, "rejection")
        : null;
    if (selected?.param && !isThinkingParentField(selected.param)) {
      // A complete child may explain the same field, never offer a new
      // effort. Without a field, require a recognized error envelope.
      specific ??= classifySelected(selected, "");
      if (
        !detail ||
        (detail.param
          ? detail.param !== selected.param
          : !detail.message || parseApiErrorInfo(content)?.message !== detail.message)
      ) {
        return specific;
      }
    }
    const label = !inline && status && validationLabel(headline);
    const unrelated = !inline && (!status || (headline !== "" && label !== "header"));
    if (!detail || (unrelated && findNonValidationStatus(failure, detail) !== undefined)) {
      return {
        kind: "incomplete",
        status: status?.code,
        headline: !inline && status ? headline : undefined,
        // A direct 400/422 headline can stand alone. A clipped attempt list
        // can only veto that recovery, never identify the last failure.
        canUseHeadline:
          !inline &&
          !detail &&
          (status !== null || failure.status !== undefined) &&
          !/"attempts"\s*:/u.test(body) &&
          !hasNonValidationError(rejectionLabels(failure, selected)),
      };
    }
    if (unrelated) {
      // A generic label can recover a terminal conflict from saved history.
      // A separate body still cannot supply settings advice here.
      if (label && isItemConflict(detail.code, detail.message)) {
        return { kind: "item-conflict" };
      }
      break;
    }
    detachedProse = !inline && !detail.param && !detail.type && !detail.code;
    selected = {
      ...detail,
      param: specific?.param ?? detail.param,
      message: detail.message ?? "",
      additionalLabels: [
        ...(detail.additionalLabels ?? []),
        ...(selected?.additionalLabels ?? []),
        selected?.code ?? failure.errorCode ?? "",
        selected?.type ?? failure.errorType ?? "",
      ],
    };
  }
  return specific ? { ...specific, explanation: selected?.message } : classifySelected(selected);
}

function hasNonValidationError(values: (string | undefined)[]): boolean {
  return values.some(
    (value) =>
      value &&
      (isAuthErrorMessage(value) ||
        isAuthPermanentErrorMessage(value) ||
        isBillingErrorMessage(value) ||
        // An invalid model parameter can still be a valid effort diagnostic.
        (isModelNotFoundErrorMessage(value) &&
          !/\binvalid model (?:parameter|field|option)\b/i.test(value)) ||
        isRateLimitErrorMessage(value) ||
        isTimeoutErrorMessage(value) ||
        isOverloadedErrorMessage(value) ||
        isServerErrorMessage(value)),
  );
}

export function classifySummaryExplanation(message: string) {
  if (hasNonValidationError([message])) {
    return undefined;
  }
  if (SUMMARY.test(message)) {
    return "named";
  }
  // The field can identify a summary even if the prose only lists choices.
  // Do not offer effort levels as summary modes. Switches and aliases like
  // "off" and "auto" can be valid summary options in their own right.
  const values = readSupportedThinkingValues(message);
  const effortOnly =
    values.length > 0 &&
    values.every((value) =>
      ALL_THINKING_LEVELS.some((level) => level !== "off" && level === value.toLowerCase()),
    );
  if (effortOnly || requiresReasoningInClause(message) || EFFORT_CONTROL.test(message)) {
    return undefined;
  }
  return "unnamed";
}

function classifyThinkingRejection(
  message: string,
  error: ApiRejection["rejection"],
  labels: (string | undefined)[],
): ThinkingRejection | undefined {
  if (hasNonValidationError([message, ...labels])) {
    return undefined;
  }
  // Only a parent field or a missing field lets the message name the control.
  const param = error?.param;
  if (param && /^reasoning[._]summary$/i.test(param)) {
    return { kind: "summary" };
  }
  const parent = !param || isThinkingParentField(param);
  // Scope the rejected control without rewriting an offer that mentions
  // summaries, such as "Supported values are: 'low' (summaries optional)".
  const clauses = message.split(/(?<=[.!?,;])\s+/).flatMap((part) => part.split(SUMMARY));
  const requiresReasoning = clauses.some(requiresReasoningInClause);
  if (parent ? clauses.some(explicitlyRejectsEffort) : EFFORT_CONTROL.test(param)) {
    // Responses names the control with a dot. Use the same rejection rule
    // without giving it Completions-specific configuration advice.
    if (
      isUnsupportedReasoningEffortParameterError(
        message.replace(/\breasoning\.effort\b/gi, "reasoning_effort"),
        error?.code,
      )
    ) {
      return { kind: "unsupported-effort", raw: message };
    }
    return { kind: "effort", raw: message, requiresReasoning };
  }
  const canEnable =
    parent ||
    /^(?:reasoning\.enabled|thinking\.type|(?:chat_template_kwargs\.)?enable_thinking)$/i.test(
      param,
    );
  return requiresReasoning && canEnable
    ? { kind: "effort", raw: message, requiresReasoning }
    : undefined;
}
