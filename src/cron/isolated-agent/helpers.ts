import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { hasOutboundReplyContent } from "openclaw/plugin-sdk/reply-payload";
import {
  readAgentTerminalPayloadSnapshot,
  type AgentTerminalSnapshot,
} from "../../agents/agent-terminal-snapshot.js";
import { isExecLikeToolName } from "../../agents/tool-error-summary.js";
import {
  addReplyPayloadMediaFailures,
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
  shouldSuppressReasoningPayload,
  type ReplyPayload,
} from "../../auto-reply/reply-payload.js";
import { parseReplyDirectives } from "../../auto-reply/reply/reply-directives.js";
import { extractTtsDirectiveFacts } from "../../tts/directive-facts.js";
import { truncateUtf16Safe } from "../../utils.js";

type DeliveryPayload = Pick<
  ReplyPayload,
  "text" | "mediaUrl" | "mediaUrls" | "presentation" | "interactive" | "channelData" | "isError"
>;

type CronPayloadOutcome = {
  agentTerminal?: AgentTerminalSnapshot;
  summary?: string;
  outputText?: string;
  synthesizedText?: string;
  deliveryPayload?: DeliveryPayload;
  deliveryPayloads: DeliveryPayload[];
  earlierFilesAndSpeech?: DeliveryPayload[];
  deliveryDisposition: { kind: "visible" } | { kind: "silent" } | { kind: "empty" };
  deliveryPayloadHasStructuredContent: boolean;
  hasFatalErrorPayload: boolean;
  hasFatalStructuredErrorPayload: boolean;
  embeddedRunError?: string;
  pendingPresentationWarningError?: string;
};

type CronFailureSignal = {
  kind?: string;
  source?: string;
  toolName?: string;
  code?: string;
  message?: string;
  fatalForCron?: boolean;
};

function formatCronFailureSignal(signal: CronFailureSignal & { message: string }): string {
  const kind = normalizeOptionalString(signal.kind) ?? "run";
  const code = normalizeOptionalString(signal.code);
  const source = normalizeOptionalString(signal.toolName) ?? normalizeOptionalString(signal.source);
  return `cron classifier: ${kind} failure${source ? ` from ${source}` : ""}${
    code ? ` (${code})` : ""
  }: ${signal.message}`;
}

function formatCronRunLevelError(error: unknown): string | undefined {
  const direct = normalizeOptionalString(error);
  if (direct) {
    return `cron isolated run failed: ${direct}`;
  }
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const record = error as { message?: unknown; kind?: unknown };
  const detail = normalizeOptionalString(record.message) ?? normalizeOptionalString(record.kind);
  return detail ? `cron isolated run failed: ${detail}` : "cron isolated run failed";
}

export function pickSummaryFromOutput(text: string | undefined) {
  const clean = (text ?? "").trim();
  if (!clean) {
    return undefined;
  }
  const limit = 2000;
  return clean.length > limit ? `${truncateUtf16Safe(clean, limit)}…` : clean;
}

function pickLastNonEmptyTextFromPayloads(
  payloads: Array<{ text?: string | undefined; isError?: boolean }>,
) {
  const successful = payloads.findLast(
    (payload) => !payload?.isError && payload?.text?.trim(),
  )?.text;
  if (successful) {
    return successful;
  }
  return payloads.findLast(
    (payload) => !isNonTerminalToolErrorWarning(payload) && payload?.text?.trim(),
  )?.text;
}

function isDeliverablePayload(payload: DeliveryPayload | null | undefined): boolean {
  if (!payload) {
    return false;
  }
  return hasOutboundReplyContent(payload, { trimText: true });
}

function payloadHasStructuredDeliveryContent(payload: DeliveryPayload | null | undefined): boolean {
  if (!payload) {
    return false;
  }
  return (
    payload.mediaUrl !== undefined ||
    (payload.mediaUrls?.length ?? 0) > 0 ||
    (payload.presentation?.blocks?.length ?? 0) > 0 ||
    (payload.interactive?.blocks?.length ?? 0) > 0 ||
    Object.keys(payload.channelData ?? {}).length > 0
  );
}

function readAuthoredReply(raw: string, options: { extractMarkdownImages?: boolean }) {
  const { cleanedText, facts: tts } = extractTtsDirectiveFacts(raw);
  const parsed = parseReplyDirectives(cleanedText, options);
  const { text, mediaUrls = [], mediaFailures, ...delivery } = parsed;
  return { caption: text.trim() || undefined, tts, mediaUrls, mediaFailures, delivery };
}

function readEarlierFilesAndSpeech(
  finalText: string,
  payloads: DeliveryPayload[],
  options: { extractMarkdownImages?: boolean },
): DeliveryPayload[] {
  const final = readAuthoredReply(finalText, options);
  return payloads.flatMap((payload, index) => {
    const raw = payload.text ?? "";
    const includesFinal = index === payloads.length - 1 && raw.endsWith(finalText);
    const text = includesFinal ? raw.slice(0, -finalText.length) : raw;
    const { tts, ...reply } = readAuthoredReply(text, options);
    const caption = reply.caption === final.caption ? undefined : reply.caption;
    const parsed = { ...reply.delivery, ...payload, text: reply.caption };
    const extra = copyReplyPayloadMetadata(payload, parsed);
    const { assistantMediaFailures } =
      getReplyPayloadMetadata(addReplyPayloadMediaFailures(extra, reply.mediaFailures)) ?? {};
    if (reply.mediaUrls.length > 0 || (assistantMediaFailures?.length && text.trim())) {
      return [Object.assign(extra, { text: caption, mediaUrls: reply.mediaUrls })];
    }
    const earlierSpeech = caption ? "captioned" : "audio";
    return tts ? [setReplyPayloadMetadata(extra, { tts, earlierSpeech })] : [];
  });
}

function payloadHasNonTextDeliveryContent(payload: DeliveryPayload): boolean {
  return hasOutboundReplyContent({ ...payload, text: undefined }, { trimText: true });
}

function resolveCronDeliveryPayloads(params: {
  payloads: DeliveryPayload[];
  terminalReplyDisposition?: "visible" | "silent" | "empty";
}): Pick<CronPayloadOutcome, "deliveryPayloads" | "deliveryDisposition"> {
  if (params.payloads.length === 0) {
    return { deliveryPayloads: [], deliveryDisposition: { kind: "empty" } };
  }
  const hasNonTextContent = params.payloads.some(payloadHasNonTextDeliveryContent);
  if (!hasNonTextContent && params.terminalReplyDisposition === "silent") {
    return {
      deliveryPayloads: params.payloads,
      deliveryDisposition: { kind: "silent" },
    };
  }
  return { deliveryPayloads: params.payloads, deliveryDisposition: { kind: "visible" } };
}

function readToolErrorWarningName(payload: object | undefined): string | undefined {
  return normalizeOptionalLowercaseString(
    payload && getReplyPayloadMetadata(payload)?.toolErrorWarning?.toolName,
  );
}

function isNonTerminalToolErrorWarning(payload: object | undefined): boolean {
  return Boolean(payload && getReplyPayloadMetadata(payload)?.nonTerminalToolErrorWarning);
}

function isSuccessfulCronPayload(payload: DeliveryPayload | undefined): boolean {
  return (
    payload?.isError !== true &&
    (isDeliverablePayload(payload) || payloadHasStructuredDeliveryContent(payload))
  );
}

export function pickLastCronTextErrorPayload(
  payloads: ReadonlyArray<Pick<ReplyPayload, "text" | "isError" | "isReasoning">>,
) {
  return payloads.findLast(
    (payload) =>
      payload?.isError === true &&
      !shouldSuppressReasoningPayload(payload) &&
      Boolean(payload.text?.trim()),
  );
}

export function resolveCronPayloadOutcome(params: {
  payloads: DeliveryPayload[];
  notices?: DeliveryPayload[];
  runLevelError?: unknown;
  failureSignal?: CronFailureSignal | undefined;
  finalAssistantVisibleText?: string | undefined;
  preferFinalAssistantVisibleText?: boolean;
  extractMarkdownImages?: boolean;
  terminalReplyDisposition?: "visible" | "silent" | "empty";
}): CronPayloadOutcome {
  const fallbackOutputText = pickLastNonEmptyTextFromPayloads(params.payloads);
  const fallbackSummary = pickSummaryFromOutput(fallbackOutputText);
  const deliveryPayload =
    params.payloads.findLast((payload) => !payload?.isError && isDeliverablePayload(payload)) ??
    params.payloads.findLast(isDeliverablePayload);
  const successfulDeliveryPayloads = params.payloads.filter(
    (payload) => payload != null && payload.isError !== true && isDeliverablePayload(payload),
  );
  const selectedDeliveryPayloads = successfulDeliveryPayloads.length
    ? successfulDeliveryPayloads
    : deliveryPayload
      ? [deliveryPayload]
      : [];
  const deliveryPayloadHasStructuredContent = payloadHasStructuredDeliveryContent(deliveryPayload);
  const lastErrorPayloadIndex = params.payloads.findLastIndex(
    (payload) => payload?.isError === true,
  );
  const lastTextErrorPayload = pickLastCronTextErrorPayload(params.payloads);
  const lastErrorPayloadText = lastTextErrorPayload?.text?.trim();
  const errorPayloads = params.payloads.filter((payload) => payload?.isError === true);
  const normalizedFinalAssistantVisibleText = params.finalAssistantVisibleText?.trim()
    ? params.finalAssistantVisibleText
    : undefined;
  const hasSuccessfulPayloadAfterLastError =
    !params.runLevelError &&
    lastErrorPayloadIndex >= 0 &&
    params.payloads.slice(lastErrorPayloadIndex + 1).some(isSuccessfulCronPayload);
  const hasSuccessfulPayloadBeforeLastError =
    !params.runLevelError &&
    lastErrorPayloadIndex > 0 &&
    params.payloads.slice(0, lastErrorPayloadIndex).some(isSuccessfulCronPayload);
  const lastErrorPayload =
    lastErrorPayloadIndex >= 0 ? params.payloads[lastErrorPayloadIndex] : undefined;
  const hasRecoveringTerminalOutput =
    normalizedFinalAssistantVisibleText !== undefined ||
    hasSuccessfulPayloadAfterLastError ||
    hasSuccessfulPayloadBeforeLastError;
  const canRecoverToolWarning =
    !params.runLevelError && params.failureSignal?.fatalForCron !== true;
  const hasNonTerminalToolErrorWarning =
    canRecoverToolWarning &&
    hasRecoveringTerminalOutput &&
    isNonTerminalToolErrorWarning(lastErrorPayload);
  const hasPendingPresentationWarning =
    canRecoverToolWarning &&
    lastErrorPayloadIndex >= 0 &&
    readToolErrorWarningName(lastTextErrorPayload) === "message" &&
    (normalizedFinalAssistantVisibleText !== undefined || hasSuccessfulPayloadBeforeLastError);
  const hasStructuredDeliveryPayloads = selectedDeliveryPayloads.some((payload) =>
    payloadHasStructuredDeliveryContent(payload),
  );
  const hasRecoveredToolWarning =
    canRecoverToolWarning &&
    normalizedFinalAssistantVisibleText !== undefined &&
    !hasStructuredDeliveryPayloads &&
    errorPayloads.length > 0 &&
    errorPayloads.every((payload) => isExecLikeToolName(readToolErrorWarningName(payload) ?? ""));
  const hasFatalStructuredErrorPayload =
    errorPayloads.length > 0 &&
    !hasSuccessfulPayloadAfterLastError &&
    !hasPendingPresentationWarning &&
    !hasNonTerminalToolErrorWarning &&
    !hasRecoveredToolWarning;
  const shouldUseFinalAssistantVisibleText =
    (params.preferFinalAssistantVisibleText === true || hasRecoveredToolWarning) &&
    normalizedFinalAssistantVisibleText !== undefined &&
    !hasFatalStructuredErrorPayload &&
    !hasStructuredDeliveryPayloads;
  const summary = shouldUseFinalAssistantVisibleText
    ? (pickSummaryFromOutput(normalizedFinalAssistantVisibleText) ?? fallbackSummary)
    : fallbackSummary;
  const outputText = shouldUseFinalAssistantVisibleText
    ? normalizedFinalAssistantVisibleText
    : fallbackOutputText;
  const synthesizedText = normalizeOptionalString(outputText) ?? normalizeOptionalString(summary);
  const finalDeliveryPayload = shouldUseFinalAssistantVisibleText
    ? { text: normalizedFinalAssistantVisibleText }
    : undefined;
  if (
    finalDeliveryPayload &&
    deliveryPayload &&
    deliveryPayload.isError !== true &&
    deliveryPayload.text === normalizedFinalAssistantVisibleText
  ) {
    const tts = getReplyPayloadMetadata(deliveryPayload)?.tts;
    if (tts) {
      setReplyPayloadMetadata(finalDeliveryPayload, { tts });
    }
  }
  const resolvedDeliveryPayloads = finalDeliveryPayload
    ? [finalDeliveryPayload]
    : selectedDeliveryPayloads.length > 0
      ? [...(params.notices ?? []), ...selectedDeliveryPayloads]
      : synthesizedText
        ? [{ text: synthesizedText }]
        : [];
  const failureMessage = normalizeOptionalString(params.failureSignal?.message);
  const failureSignal =
    params.failureSignal?.fatalForCron === true && failureMessage
      ? { ...params.failureSignal, message: failureMessage }
      : undefined;
  const runLevelError = formatCronRunLevelError(params.runLevelError);
  const hasFatalErrorPayload =
    hasFatalStructuredErrorPayload || failureSignal !== undefined || runLevelError !== undefined;
  const structuredErrorText = hasFatalStructuredErrorPayload
    ? (lastErrorPayloadText ?? "cron isolated run returned an error payload")
    : undefined;
  const fatalDeliveryText = structuredErrorText ?? failureSignal?.message ?? runLevelError;
  const fatalDeliveryPayload = fatalDeliveryText
    ? ({ text: fatalDeliveryText, isError: true } satisfies DeliveryPayload)
    : undefined;
  const delivery = fatalDeliveryPayload
    ? {
        deliveryPayloads: [fatalDeliveryPayload],
        deliveryDisposition: { kind: "visible" } as const,
      }
    : resolveCronDeliveryPayloads({
        payloads: resolvedDeliveryPayloads,
        terminalReplyDisposition: params.terminalReplyDisposition,
      });
  return {
    summary: fatalDeliveryText ? (pickSummaryFromOutput(fatalDeliveryText) ?? summary) : summary,
    outputText: fatalDeliveryText ?? outputText,
    synthesizedText: fatalDeliveryText ?? synthesizedText,
    deliveryPayload: fatalDeliveryPayload ?? deliveryPayload,
    deliveryPayloads: delivery.deliveryPayloads,
    earlierFilesAndSpeech:
      finalDeliveryPayload && !fatalDeliveryPayload
        ? readEarlierFilesAndSpeech(finalDeliveryPayload.text, successfulDeliveryPayloads, params)
        : undefined,
    deliveryDisposition: delivery.deliveryDisposition,
    deliveryPayloadHasStructuredContent: fatalDeliveryPayload
      ? false
      : deliveryPayloadHasStructuredContent,
    hasFatalErrorPayload,
    hasFatalStructuredErrorPayload,
    agentTerminal: hasFatalStructuredErrorPayload
      ? readAgentTerminalPayloadSnapshot(lastErrorPayload)
      : undefined,
    embeddedRunError: structuredErrorText
      ? structuredErrorText
      : failureSignal
        ? formatCronFailureSignal(failureSignal)
        : runLevelError,
    pendingPresentationWarningError: hasPendingPresentationWarning
      ? lastErrorPayloadText
      : undefined,
  };
}
