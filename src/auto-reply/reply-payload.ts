import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalString,
  readNonBlankString,
} from "@openclaw/normalization-core/string-coerce";
import type { MessagingToolSend } from "../agents/embedded-agent-messaging.types.js";
import type { FailoverReason } from "../agents/failover/signal.js";
import type { ProgressContinuationCapability } from "../channels/progress-continuation.js";
import type { ReplyToMode } from "../config/types.base.js";
import type { AgentAssistantSourceReceipt } from "../infra/agent-events.types.js";
import { hasReplyPayloadContent } from "../interactive/payload.js";
import type { AssistantDeliveryTtsFacts } from "../llm/types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { ReplyPayload, ReplyPayloadTtsSupplement } from "../shared/reply-payload.types.js";
import type { CommandOwnerAssertion } from "./command-owner-authority.js";
import type { BlockReplySource } from "./reply/block-reply-source.types.js";

export type {
  ReplyMediaAttachment,
  ReplyPayload,
  ReplyPayloadTtsSupplement,
} from "../shared/reply-payload.types.js";

export type ReplyMediaFailureCode =
  | "file-not-found"
  | "file-too-large"
  | "unsupported-format"
  | "delivery-failed"
  | "invalid-reference";

export function formatBtwTextForExternalDelivery(payload: ReplyPayload): string | undefined {
  const text = normalizeOptionalString(payload.text);
  if (!text) {
    return payload.text;
  }
  const question = normalizeOptionalString(payload.btw?.question);
  if (!question) {
    return payload.text;
  }
  const formatted = `BTW\nQuestion: ${question}\n\n${text}`;
  return text.startsWith("BTW\nQuestion:") ? text : formatted;
}

export function isRenderablePayload(payload: ReplyPayload): boolean {
  return hasReplyPayloadContent(payload, {
    extraContent:
      payload.audioAsVoice || payload.location != null || hasReplyPayloadSpeechContent(payload),
  });
}

export function shouldSuppressReasoningPayload(payload: ReplyPayload): boolean {
  return payload.isReasoning === true;
}

export type ReplyMediaFailure = {
  code: ReplyMediaFailureCode;
  kind: "image" | "audio" | "video" | "document";
  label: string;
  mimeType?: string;
};

export function readAskUserQuestionId(
  payload: Pick<ReplyPayload, "channelData">,
): string | undefined {
  const askUser = payload.channelData?.askUser;
  if (!isRecord(askUser)) {
    return undefined;
  }
  const questionId = askUser.questionId;
  return typeof questionId === "string" && questionId ? questionId : undefined;
}

const PAIRING_QR_REPLY_CHANNEL_DATA_KEY = "openclawPairingQr";

type PairingQrReplyChannelData = {
  setupCode: string;
  expiresAtMs: number;
};

export function readPairingQrReplyChannelData(
  payload: Pick<ReplyPayload, "channelData">,
): PairingQrReplyChannelData | undefined {
  const raw = payload.channelData?.[PAIRING_QR_REPLY_CHANNEL_DATA_KEY];
  if (!isRecord(raw)) {
    return undefined;
  }
  const setupCode = readNonBlankString(raw.setupCode);
  const expiresAtMs = asPositiveFiniteNumber(raw.expiresAtMs);
  return setupCode && expiresAtMs ? { setupCode, expiresAtMs } : undefined;
}

export const FAST_MODE_AUTO_PROGRESS_KIND = "fast-mode-auto";

export function isFastModeAutoProgressPayload(payload: Pick<ReplyPayload, "channelData">): boolean {
  return payload.channelData?.openclawProgressKind === FAST_MODE_AUTO_PROGRESS_KIND;
}

export type ReplyDeliveryContext = {
  chatType?: "direct" | "group" | "channel" | null;
  replyToMode: ReplyToMode;
};

const REPLY_MEDIA_FAILURE_MESSAGES: Record<ReplyMediaFailureCode, string> = {
  "file-not-found": "File not found. Check the path and try again.",
  "file-too-large": "Too large to attach. Look for this file in Files.",
  "unsupported-format": "Rejected by the local attachment allowlist. Send a supported file type.",
  "delivery-failed": "Delivery failed. Try again.",
  "invalid-reference":
    "Use a public HTTPS URL without credentials or attach a local file by a safe path.",
};

function formatReplyMediaFailures(failures: readonly ReplyMediaFailure[]): string {
  return failures
    .map((failure) => `⚠️ ${failure.label}: ${REPLY_MEDIA_FAILURE_MESSAGES[failure.code]}`)
    .join("\n");
}

export function appendReplyMediaFailures(
  text: string | undefined,
  failures: readonly ReplyMediaFailure[],
): string | undefined {
  if (failures.length === 0) {
    return text;
  }
  const receipt = formatReplyMediaFailures(failures);
  return text?.trim() ? `${text}\n${receipt}` : receipt;
}

export function stripReplyMediaFailureFallback(
  text: string | undefined,
  failures: readonly ReplyMediaFailure[],
): string | undefined {
  if (!text || failures.length === 0) {
    return text;
  }
  const receipt = formatReplyMediaFailures(failures);
  if (text === receipt) {
    return undefined;
  }
  const suffix = `\n${receipt}`;
  return text.endsWith(suffix) ? text.slice(0, -suffix.length) : text;
}

function hasReplyPayloadMedia(payload: Pick<ReplyPayload, "mediaUrl" | "mediaUrls">): boolean {
  return Boolean(
    readNonBlankString(payload.mediaUrl) || payload.mediaUrls?.some(readNonBlankString),
  );
}

export function shouldKeepPayloadDuringSilentTurn(payload: ReplyPayload): boolean {
  return (
    payload.isError === true ||
    getReplyPayloadMetadata(payload)?.deliverDespiteSourceReplySuppression === true ||
    (payload.audioAsVoice === true && hasReplyPayloadMedia(payload))
  );
}

export function getReplyPayloadTtsSupplement(
  payload: Pick<ReplyPayload, "mediaUrl" | "mediaUrls" | "ttsSupplement">,
): ReplyPayloadTtsSupplement | undefined {
  const spokenText = readNonBlankString(payload.ttsSupplement?.spokenText);
  if (!spokenText || !hasReplyPayloadMedia(payload)) {
    return undefined;
  }
  return {
    spokenText,
    ...(payload.ttsSupplement?.visibleTextAlreadyDelivered === true
      ? { visibleTextAlreadyDelivered: true }
      : {}),
  };
}

export function isReplyPayloadTtsSupplement(
  payload: Pick<ReplyPayload, "mediaUrl" | "mediaUrls" | "ttsSupplement">,
): boolean {
  return Boolean(getReplyPayloadTtsSupplement(payload));
}

export function markReplyPayloadAsTtsSupplement<T extends ReplyPayload>(
  payload: T,
  spokenText: string = payload.spokenText ?? payload.text ?? "",
  options?: { visibleTextAlreadyDelivered?: boolean },
): T {
  const normalizedSpokenText = readNonBlankString(spokenText);
  if (!normalizedSpokenText) {
    return payload;
  }
  return {
    ...payload,
    spokenText: normalizedSpokenText,
    ttsSupplement: {
      spokenText: normalizedSpokenText,
      ...(options?.visibleTextAlreadyDelivered === true
        ? { visibleTextAlreadyDelivered: true }
        : {}),
    },
  };
}

export function buildTtsSupplementMediaPayload(payload: ReplyPayload): ReplyPayload {
  const supplement = getReplyPayloadTtsSupplement(payload);
  if (!supplement) {
    return payload;
  }
  const {
    text: _text,
    presentation: _presentation,
    interactive: _interactive,
    btw: _btw,
    ...mediaPayload
  } = payload;
  return copyReplyPayloadMetadata(payload, {
    ...mediaPayload,
    spokenText: supplement.spokenText,
    ttsSupplement: supplement,
  });
}

export type SessionWriterDeliveryAuthority = {
  agentId?: string;
  readCurrentSession?: () =>
    | {
        sessionId: string;
        lifecycleRevision?: string;
        activeWriterRunId?: string;
      }
    | undefined;
  expectedLifecycleRevision?: string;
  expectedSessionId: string;
  expectedWriterRunId?: string;
  sessionKey: string;
  storePath?: string;
};

export type ReplyInputLane = {
  release: () => void;
  retainDelivery: (error: unknown) => boolean;
  releaseDedupe?: () => void;
  adoptionFailure?: { error: unknown };
};

export type AcpSourceRange = {
  content: string;
  start: number;
  separator?: string;
};

export type ReplyPayloadDeliveryHookTextEdit = {
  originalText: string;
  prependedPrefix?: string;
  appendedSuffix?: string;
};

export type ReplyPayloadMetadata = {
  providerNoticeSentence?: string;
  providerNoticeRendered?: true;
  silentReply?: true;
  postCompactionModelFailure?: true;
  assistantMessageIndex?: number;
  assistantTranscriptSource?: Readonly<AgentAssistantSourceReceipt>;
  assistantMessageStartIndex?: number;
  precedingInputAnswer?: true;
  beforeFirstInput?: true;
  deferredFromFirstInput?: true;
  precedingInputSends?: {
    messagingToolSentTargets: MessagingToolSend[];
    sentTexts: string[];
    sentMediaUrls?: string[];
  };
  currentInputMediaSends?: MessagingToolSend[];
  carriedMediaSends?: readonly {
    sources: readonly string[];
    messagingToolSentTargets: MessagingToolSend[];
    messagingToolSentMediaUrls: string[];
  }[];
  toolVoiceMediaUrls?: readonly string[];
  blockSourceText?: string;
  blockSourceRange?: readonly [start: number, end: number];
  streamedSourceBoundary?: true;
  acpSourceRange?: AcpSourceRange;
  blockReplySources?: readonly BlockReplySource[];
  blockReplyTimeout?: true;
  tts?: AssistantDeliveryTtsFacts;
  ttsDirectivesParsed?: true;
  ttsExplicit?: true;
  ttsTextFallback?: true;
  assistantTranscriptMediaUrls?: string[];
  replyMediaSourceUrls?: ReadonlyMap<string, readonly string[]>;
  toolCreatedMediaUrls?: readonly string[];
  imageComparison?: { explicit: ReadonlySet<string>; inspected: ReadonlySet<string> };
  replyMediaSelectionChanged?: true;
  assistantMediaFailures?: ReplyMediaFailure[];
  assistantMediaFailureSources?: ReadonlyMap<ReplyMediaFailure, string>;
  assistantTranscriptOwned?: boolean;
  localTranscriptDeliveryConfirmed?: true;
  responsePrefix?: string;
  responseUsageLine?: string;
  channelReplyTransformOwner?: object;
  replyDispatcherNormalizationOwner?: object;
  commandReply?: true;
  inlineCommandReply?: true;
  contextFreeCommand?: true;
  queuedInput?: { adopt: () => void | Promise<void>; lane: ReplyInputLane };
  onFinalDeliverySuccess?: () => void;
  assistantTranscriptIdempotencyKey?: string;
  sessionWriterDeliveryAuthority?: SessionWriterDeliveryAuthority;
  finalDeliveryCapture?: object;
  continuationStatus?: true;
  progressContinuation?: ProgressContinuationCapability;
  pendingFinalDeliveryCompletion?: {
    commandOwnerReference?: CommandOwnerAssertion["recoveryReference"];
    agentId?: string;
    deliveryId: string;
    intentId: string;
    recoveryRunId?: string;
    sessionId: string;
    sessionKey: string;
    storePath: string;
  };
  pendingFinalDeliveryCleanup?: { preserveActivity?: boolean };
  replyToIdExplicit?: boolean;
  replyTargetSuppressed?: true;
  replyDelivery?: ReplyDeliveryContext;
  replyDeliverySource?: {
    channel: string;
    accountId?: string;
  };
  deliverDespiteSourceReplySuppression?: boolean;
  independentDeliveryIntentId?: string;
  sourceReplyFinal?: boolean;
  sourceReplyTranscriptMirror?: {
    sessionKey: string;
    agentId?: string;
    expectedSessionId?: string;
    transcriptWriteBlocked?: boolean;
    transcriptOwner?: boolean;
    text?: string;
    mediaUrls?: string[];
    idempotencyKey?: string;
  };
  beforeAgentRunBlocked?: boolean;
  terminalProviderError?: true;
  runFailureReply?: true;
  genericRunFailure?: true;
  rewrittenFailure?: { runId: string; originalText?: string };
  deliveryHookTextEdited?: true;
  deliveryHookTextEdit?: Readonly<ReplyPayloadDeliveryHookTextEdit>;
  providerFailure?: {
    reason: FailoverReason | null;
    rawError?: string;
    code?: string;
    rateLimitResetAt?: number;
    rateLimitRetriesExhausted?: number;
  };
  toolErrorWarning?: { toolName: string };
  nonTerminalToolErrorWarning?: boolean;
  hostNotice?: true;
  modelFallbackNotice?: true;
  queueAdmissionNotice?: true | "queued" | "stuck";
};

const replyPayloadMetadata = resolveGlobalSingleton(
  Symbol.for("openclaw.replyPayloadMetadata"),
  () => new WeakMap<object, ReplyPayloadMetadata>(),
);

export function setReplyPayloadMetadata<T extends object>(
  payload: T,
  metadata: ReplyPayloadMetadata,
): T {
  const previous = replyPayloadMetadata.get(payload);
  replyPayloadMetadata.set(payload, { ...previous, ...metadata });
  return payload;
}

export function getReplyPayloadMetadata(payload: object): ReplyPayloadMetadata | undefined {
  return replyPayloadMetadata.get(payload);
}

export function stripImplicitReplyToId(payload: ReplyPayload): ReplyPayload {
  return payload.replyToId && getReplyPayloadMetadata(payload)?.replyToIdExplicit === false
    ? copyReplyPayloadMetadata(payload, { ...payload, replyToId: undefined })
    : payload;
}

export function hasExplicitReplyTarget(payload: ReplyPayload): boolean {
  return Boolean(
    getReplyPayloadMetadata(payload)?.replyToIdExplicit ||
    payload.replyToTag ||
    payload.replyToCurrent,
  );
}

export function stripReplyPayloadResponsePrefix(payload: object, text: string): string {
  const prefix = getReplyPayloadMetadata(payload)?.responsePrefix;
  return prefix && text.startsWith(prefix) ? text.slice(prefix.length) : text;
}

export function addReplyPayloadMediaFailures<T extends object>(
  payload: T,
  failures: readonly ReplyMediaFailure[] | undefined,
): T {
  if (!failures?.length) {
    return payload;
  }
  return setReplyPayloadMetadata(payload, {
    assistantMediaFailures: [
      ...(getReplyPayloadMetadata(payload)?.assistantMediaFailures ?? []),
      ...failures,
    ],
  });
}

export type ReplyPayloadSourceOccurrence = {
  assistantMessageIndex: number;
  sourceText: string;
  sourceRange: readonly [start: number, end: number];
};

export function readReplyPayloadSourceOccurrence(
  payload: object,
): ReplyPayloadSourceOccurrence | undefined {
  const metadata = getReplyPayloadMetadata(payload);
  const assistantMessageIndex = metadata?.assistantMessageIndex;
  const sourceText = metadata?.blockSourceText;
  const sourceRange = metadata?.blockSourceRange;
  if (
    assistantMessageIndex === undefined ||
    !Number.isSafeInteger(assistantMessageIndex) ||
    assistantMessageIndex < 0 ||
    sourceText === undefined ||
    !sourceRange
  ) {
    return undefined;
  }
  const [start, end] = sourceRange;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end <= start ||
    end - start !== sourceText.length
  ) {
    return undefined;
  }
  return {
    assistantMessageIndex,
    sourceText,
    sourceRange: [start, end],
  };
}

export function hasReplyPayloadSpeechContent(payload: object): boolean {
  return Boolean(readNonBlankString(getReplyPayloadMetadata(payload)?.tts?.text));
}

export function isReplyPayloadTargetSuppressed(payload: object): boolean {
  return getReplyPayloadMetadata(payload)?.replyTargetSuppressed === true;
}

export function applyReplyPayloadTargetPolicy(payload: ReplyPayload): ReplyPayload {
  if (!isReplyPayloadTargetSuppressed(payload)) {
    return payload;
  }
  return copyReplyPayloadMetadata(payload, {
    ...payload,
    replyToId: undefined,
    replyToCurrent: false,
    replyToTag: false,
  });
}

export function isReplyPayloadSessionWriterDeliveryAuthorized(
  payload: object,
  entry:
    | {
        activeWriterRunId?: string;
        lifecycleRevision?: string;
        sessionId?: string;
      }
    | undefined,
): boolean {
  const authority = getReplyPayloadMetadata(payload)?.sessionWriterDeliveryAuthority;
  if (!authority) {
    return true;
  }
  return Boolean(
    entry &&
    entry.sessionId === authority.expectedSessionId &&
    (authority.expectedLifecycleRevision === undefined ||
      entry.lifecycleRevision === authority.expectedLifecycleRevision) &&
    (authority.expectedWriterRunId === undefined ||
      entry.activeWriterRunId === authority.expectedWriterRunId),
  );
}

export function isReplyPayloadNonTerminalToolErrorWarning(payload: object): boolean {
  return getReplyPayloadMetadata(payload)?.nonTerminalToolErrorWarning === true;
}

export function copyReplyPayloadMetadata<T extends object>(source: object, payload: T): T {
  const metadata = getReplyPayloadMetadata(source);
  return metadata ? setReplyPayloadMetadata(payload, metadata) : payload;
}

export function hasDeliveryHookTextEdit(
  previousText: string | undefined,
  nextText: string | undefined,
): boolean {
  const previous = previousText ?? "";
  const next = nextText ?? "";
  if (previous === next) {
    return false;
  }
  return previous.trim().length > 0 || next.trim().length > 0;
}

export function recordDeliveryHookTextEdit(
  payload: object,
  previousText: string | undefined,
  nextText: string | undefined,
): void {
  if (!hasDeliveryHookTextEdit(previousText, nextText)) {
    return;
  }
  const previous = previousText ?? "";
  const next = nextText ?? "";
  const existing = getReplyPayloadMetadata(payload)?.deliveryHookTextEdit;
  const originalText = existing?.originalText ?? previous;
  const matchPos = previous.trim().length > 0 ? next.indexOf(previous) : -1;
  let prependedPrefix: string | undefined;
  let appendedSuffix: string | undefined;
  if (matchPos >= 0) {
    const stepPrefix = next.slice(0, matchPos);
    const stepSuffix = next.slice(matchPos + previous.length);
    const combinedPrefix = `${stepPrefix}${existing?.prependedPrefix ?? ""}`;
    const combinedSuffix = `${existing?.appendedSuffix ?? ""}${stepSuffix}`;
    prependedPrefix = combinedPrefix || undefined;
    appendedSuffix = combinedSuffix || undefined;
  }
  setReplyPayloadMetadata(payload, {
    deliveryHookTextEdited: true,
    deliveryHookTextEdit: {
      originalText,
      ...(prependedPrefix ? { prependedPrefix } : {}),
      ...(appendedSuffix ? { appendedSuffix } : {}),
    },
  });
}

export function retainSilentFinalPayloads(payloads: readonly ReplyPayload[]): ReplyPayload[] {
  return payloads.flatMap((payload) => {
    if (payload.isError || getReplyPayloadMetadata(payload)?.precedingInputAnswer) {
      return [payload];
    }
    const nonTextPayload = { ...payload, text: undefined };
    return hasReplyPayloadContent(nonTextPayload)
      ? [copyReplyPayloadMetadata(payload, nonTextPayload)]
      : [];
  });
}

export function selectAutomationReplyPayloads(
  payloads: ReplyPayload[],
  noChange: boolean,
  quiet: boolean,
  joinedAnswerOnly = false,
): ReplyPayload[] {
  if (noChange) {
    return payloads.filter((payload) => payload.isError);
  }
  const selected = joinedAnswerOnly
    ? payloads.filter(
        (payload) => payload.isError || !getReplyPayloadMetadata(payload)?.beforeFirstInput,
      )
    : payloads;
  return quiet ? retainSilentFinalPayloads(selected) : selected;
}

/** Queue status shown while the input waits; never part of the later answer. */
export function isQueueStatusNotice(
  notice: ReplyPayloadMetadata["queueAdmissionNotice"],
): notice is "queued" | "stuck" {
  return notice === "queued" || notice === "stuck";
}

export function markReplyPayloadForSourceSuppressionDelivery<T extends object>(payload: T): T {
  return setReplyPayloadMetadata(payload, {
    deliverDespiteSourceReplySuppression: true,
  });
}

export function markCommandReplyForDelivery(
  reply: ReplyPayload | ReplyPayload[] | undefined,
): ReplyPayload | ReplyPayload[] | undefined {
  const markPayload = (payload: ReplyPayload): ReplyPayload =>
    setReplyPayloadMetadata(payload, {
      deliverDespiteSourceReplySuppression: true,
      commandReply: true,
    });
  if (!reply) {
    return reply;
  }
  if (Array.isArray(reply)) {
    return reply.map(markPayload);
  }
  return markPayload(reply);
}

export function isCommandReplyForDelivery(
  reply: ReplyPayload | ReplyPayload[] | undefined,
): boolean {
  const payloads = Array.isArray(reply) ? reply : reply ? [reply] : [];
  return (
    payloads.length > 0 &&
    payloads.every((payload) => getReplyPayloadMetadata(payload)?.commandReply === true)
  );
}

export function isReplyPayloadStatusNotice(
  payload: Pick<ReplyPayload, "isCompactionNotice" | "isFallbackNotice" | "isStatusNotice">,
): boolean {
  return Boolean(payload.isCompactionNotice || payload.isFallbackNotice || payload.isStatusNotice);
}

export function isHostNoticePayload(payload: ReplyPayload): boolean {
  return (
    payload.isError === true ||
    isReplyPayloadStatusNotice(payload) ||
    getReplyPayloadMetadata(payload)?.hostNotice === true
  );
}

export const isReplyPayloadTerminalContent = (payload: ReplyPayload): boolean => {
  const metadata = getReplyPayloadMetadata(payload);
  const supplement = getReplyPayloadTtsSupplement(payload);
  return (
    metadata?.independentDeliveryIntentId === undefined &&
    metadata?.sourceReplyFinal !== false &&
    payload.isReasoning !== true &&
    payload.isCommentary !== true &&
    (!isReplyPayloadStatusNotice(payload) || metadata?.commandReply === true) &&
    (!supplement ||
      (supplement.visibleTextAlreadyDelivered !== true &&
        Boolean(readNonBlankString(payload.text))))
  );
};
