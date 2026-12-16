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
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
  shouldSuppressReasoningPayload,
  type ReplyPayload,
} from "../../auto-reply/reply-payload.js";
import { parseReplyDirectives } from "../../auto-reply/reply/reply-directives.js";
import type { TtsAutoMode } from "../../config/types.tts.js";
import { extractTtsDirectiveFacts } from "../../tts/directive-facts.js";
import { allowsAutomaticTts } from "../../tts/tts-auto-mode.js";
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

type CronDirectivePolicy = {
  ttsDirectiveMode?: TtsAutoMode;
  extractMarkdownImages?: boolean;
};

function selectFinalDeliveryPayloads(
  payloads: DeliveryPayload[],
  finalPayload: { text: string },
  policy: CronDirectivePolicy,
): DeliveryPayload[] {
  const mode = policy.ttsDirectiveMode ?? "off";
  const selected: DeliveryPayload[] = [];
  for (const [index, payload] of payloads.entries()) {
    const { text } = payload;
    if (!text) {
      continue;
    }
    const includesFinal = index === payloads.length - 1 && text.endsWith(finalPayload.text);
    const omitted = includesFinal ? text.slice(0, -finalPayload.text.length) : text;
    if (!omitted) {
      continue;
    }
    const speech = extractTtsDirectiveFacts(omitted);
    const media = parseReplyDirectives(speech.cleanedText, {
      extractMarkdownImages: policy.extractMarkdownImages,
    });
    if (
      media.mediaUrls?.length ||
      media.mediaFailures?.length ||
      (speech.facts && allowsAutomaticTts(mode, { hasDirective: true }))
    ) {
      // Disabled TTS passes payloads through verbatim, including any hidden speech beside media.
      selected.push(
        mode === "off" && speech.facts
          ? copyReplyPayloadMetadata(payload, {
              ...payload,
              text: (speech.cleanedText + (includesFinal ? finalPayload.text : "")).trim(),
            })
          : payload,
      );
      if (includesFinal) {
        return selected;
      }
    }
  }
  selected.push(finalPayload);
  return selected;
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

export function resolveCronPayloadOutcome(
  params: CronDirectivePolicy & {
    payloads: DeliveryPayload[];
    runLevelError?: unknown;
    failureSignal?: CronFailureSignal | undefined;
    finalAssistantVisibleText?: string | undefined;
    preferFinalAssistantVisibleText?: boolean;
    terminalReplyDisposition?: "visible" | "silent" | "empty";
  },
): CronPayloadOutcome {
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
    ? selectFinalDeliveryPayloads(successfulDeliveryPayloads, finalDeliveryPayload, params)
    : selectedDeliveryPayloads.length > 0
      ? selectedDeliveryPayloads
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
