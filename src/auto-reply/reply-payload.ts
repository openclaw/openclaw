import { formatByteSize } from "@openclaw/normalization-core";
import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalString,
  readNonBlankString,
} from "@openclaw/normalization-core/string-coerce";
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

/** Adds the BTW question banner for channels that only accept plain text bodies. */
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

/** Producer-owned outcome for one attachment that could not be delivered. */
export type ReplyMediaFailure = {
  code: ReplyMediaFailureCode;
  kind: "image" | "audio" | "video" | "document";
  label: string;
  mimeType?: string;
  /** Source size in bytes, when the reader learned it before refusing a `file-too-large` source. */
  sizeBytes?: number;
  /** Byte limit that refused a `file-too-large` source. */
  maxBytes?: number;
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

// Private device-pair -> Gateway live-display envelope key. Do not re-export
// through Plugin SDK; this is not a third-party plugin contract.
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

/** Reply policy facts that provider adapters use to resolve the final transport route. */
export type ReplyDeliveryContext = {
  chatType?: "direct" | "group" | "channel" | null;
  replyToMode: ReplyToMode;
};

const FILE_TOO_LARGE_RECOVERY = "Look for this file in Files.";

const REPLY_MEDIA_FAILURE_MESSAGES: Record<ReplyMediaFailureCode, string> = {
  "file-not-found": "File not found. Check the path and try again.",
  "file-too-large": `Too large to attach. ${FILE_TOO_LARGE_RECOVERY}`,
  "unsupported-format": "Rejected by the local attachment allowlist. Send a supported file type.",
  "delivery-failed": "Delivery failed. Try sending this file again.",
  "invalid-reference":
    "Use a public HTTPS URL without credentials or attach a local file by a safe path.",
};

function formatAttachmentBytes(bytes: number): string {
  return formatByteSize(bytes, {
    style: "legacy-binary",
    maxUnit: "giga",
    separator: " ",
    // One decimal at most, and none when it would read ".0".
    fractionDigits: (value) => (Number.isInteger(Number(value.toFixed(1))) ? 0 : 1),
  });
}

function isByteCount(value: number | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** States the size and the limit so a person can tell how much smaller the file must be. */
function formatTooLargeFacts(failure: ReplyMediaFailure): string | undefined {
  const limit = isByteCount(failure.maxBytes) ? formatAttachmentBytes(failure.maxBytes) : undefined;
  let size = isByteCount(failure.sizeBytes) ? formatAttachmentBytes(failure.sizeBytes) : undefined;
  if (size && limit && size === limit) {
    // Rounding can make a file just over the limit print as the limit itself.
    size = `over ${limit}`;
  }
  if (size && limit) {
    return `${size}, limit ${limit}`;
  }
  return size ?? (limit ? `limit ${limit}` : undefined);
}

function formatReplyMediaFailureMessage(failure: ReplyMediaFailure): string {
  const message = REPLY_MEDIA_FAILURE_MESSAGES[failure.code];
  if (failure.code !== "file-too-large") {
    return message;
  }
  const facts = formatTooLargeFacts(failure);
  return facts ? `Too large to attach (${facts}). ${FILE_TOO_LARGE_RECOVERY}` : message;
}

function formatReplyMediaFailures(failures: readonly ReplyMediaFailure[]): string {
  return failures
    .map((failure) => `⚠️ ${failure.label}: ${formatReplyMediaFailureMessage(failure)}`)
    .join("\n");
}

/** Appends one named, actionable fallback receipt per failed attachment. */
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

/** Removes producer-authored fallback receipts when structured display cards supersede them. */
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

/** Returns normalized TTS supplement metadata only when the payload has media to carry it. */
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

/** Marks a reply payload as supplemental TTS media while preserving the original shape. */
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

/** Removes visible-only fields from a payload that should be delivered as TTS supplement media. */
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

/** WeakMap-backed metadata attached to payload objects without changing wire shape. */
export type SessionWriterDeliveryAuthority = {
  agentId?: string;
  /** Current facts from the original actor or its receipt-backed delivery preparation. */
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

export type ReplyPayloadMetadata = {
  /** The notice owner has replaced raw classified failure text with its presentation. */
  providerNoticeRendered?: true;
  /** Raw parsing classified the text as silent before removing its control token. */
  silentReply?: true;
  /** The model failed after a committed recovery compaction in the same turn. */
  postCompactionModelFailure?: true;
  assistantMessageIndex?: number;
  /** Shares the occurrence receipt so deferred delivery observes its eventual commit. */
  assistantTranscriptSource?: Readonly<AgentAssistantSourceReceipt>;
  /** First index of this block's physical assistant message; each content item advances the index. */
  assistantMessageStartIndex?: number;
  /** Answer to a preceding user input in the same run. */
  precedingInputAnswer?: true;
  /** Visible source represented by this block, excluding synthetic chunk wrappers. */
  blockSourceText?: string;
  /** UTF-16 source range represented by this block within one assistant message. */
  blockSourceRange?: readonly [start: number, end: number];
  /** An authored line break continues an already accepted source text block. */
  streamedSourceBoundary?: true;
  /** Live source receipts retained until final text recovery settles. */
  blockReplySources?: readonly BlockReplySource[];
  /** Persisted assistant speech facts; never serialized into channel payloads. */
  tts?: AssistantDeliveryTtsFacts;
  /** The streaming cleaner already classified directive syntax with preceding code context. */
  ttsDirectivesParsed?: true;
  /** Structured message-tool speech is an explicit request, independent of auto-TTS mode. */
  ttsExplicit?: true;
  /** Original runtime MEDIA references used to identify the persisted assistant row. */
  assistantTranscriptMediaUrls?: string[];
  /** Original references associated with each successfully normalized media URL. */
  replyMediaSourceUrls?: ReadonlyMap<string, readonly string[]>;
  /** A delivery modifier selected the current payload media for this operation. */
  replyMediaSelectionChanged?: true;
  /** Ordered per-source failures retained until transcript/display projection. */
  assistantMediaFailures?: ReplyMediaFailure[];
  /** The runtime owns the transcript decision for this assistant payload. */
  assistantTranscriptOwned?: boolean;
  /** The local source observer confirmed this model reply in committed chat history. */
  localTranscriptDeliveryConfirmed?: true;
  /** Exact decoration added by normalization, not model-authored text. */
  responsePrefix?: string;
  /** Exact usage footer appended by the host. */
  responseUsageLine?: string;
  /** Exact channel/account transform owner that already accepted this payload. */
  channelReplyTransformOwner?: object;
  /** Exact dispatcher that already ran its full normalization before side effects. */
  replyDispatcherNormalizationOwner?: object;
  /** The command owner produced this terminal reply without starting an agent run. */
  commandReply?: true;
  /** Inline acknowledgements accompany a model turn and do not own another command input. */
  inlineCommandReply?: true;
  /** A status or fast approval exchange belongs in history, not model context. */
  contextFreeCommand?: true;
  /** Host-owned acknowledgement after this final payload is confirmed delivered. */
  onFinalDeliverySuccess?: () => void;
  /** Exact key for replacing a runtime-owned assistant row after media materialization. */
  assistantTranscriptIdempotencyKey?: string;
  /** Original session-writer claim that must still hold at final delivery. */
  sessionWriterDeliveryAuthority?: SessionWriterDeliveryAuthority;
  /** Opaque owner for one final-delivery transcript capture on a shared dispatcher. */
  finalDeliveryCapture?: object;
  /** One host-visible status gates a child-completion wake for this exact turn. */
  continuationStatus?: true;
  /** One-shot transfer of an identified ongoing progress surface to its core task owner. */
  progressContinuation?: ProgressContinuationCapability;
  /** Exact persisted delivery owner; WeakMap-only and never serialized. */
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
  /** The final-dispatch owner joins cleanup to the core dispatcher's settled receipt. */
  pendingFinalDeliveryCleanup?: { preserveActivity?: boolean };
  /** Explicit quote identity; false retains a producer-selected implicit reply target. */
  replyToIdExplicit?: boolean;
  /** The host's single-use reply policy already consumed its target. */
  replyTargetSuppressed?: true;
  /** Canonical reply policy used by both message-tool dedupe and final delivery routing. */
  replyDelivery?: ReplyDeliveryContext;
  /** Route identity that produced replyDelivery, used to reject stale cross-route policy. */
  replyDeliverySource?: {
    channel: string;
    accountId?: string;
  };
  /**
   * Internal OpenClaw notices and host-owned artifacts are not assistant source
   * replies. Dispatch may deliver them even when normal assistant source replies
   * are message-tool-only; sendPolicy deny still wins.
   */
  deliverDespiteSourceReplySuppression?: boolean;
  /** An independently delivered message does not complete the active turn's answer. */
  independentDeliveryIntentId?: string;
  /** Explicit progress/final marker retained from the source-reply owner. */
  sourceReplyFinal?: boolean;
  /**
   * A message-tool reply to the active internal UI source. The final payload is
   * the live delivery vehicle unless transcriptOwner identifies an already
   * committed reply delivered through session.message/history. The mirror
   * makes replies durable without turning the internal UI into an outbound channel.
   */
  sourceReplyTranscriptMirror?: {
    sessionKey: string;
    agentId?: string;
    expectedSessionId?: string;
    /** Delivery stays live, but neither side may be appended to a transcript. */
    transcriptWriteBlocked?: boolean;
    /** The visible reply already owns its durable transcript row. */
    transcriptOwner?: boolean;
    text?: string;
    mediaUrls?: string[];
    idempotencyKey?: string;
  };
  beforeAgentRunBlocked?: boolean;
  /** Payload preparation generated this provider error; it is not an authored answer. */
  terminalProviderError?: true;
  /** Model fallback uses observed failure facts, never the displayed wording. */
  providerFailure?: {
    reason: FailoverReason | null;
    rawError?: string;
    rateLimitRetriesExhausted?: number;
  };
  /** The warning owner observed this tool failure; presentation text is not evidence. */
  toolErrorWarning?: { toolName: string };
  /** Warning synthesized from an observed tool error after the run produced assistant output. */
  nonTerminalToolErrorWarning?: boolean;
  /** Host label or status about the run (truncation, restart, compaction); not the answer. */
  hostNotice?: true;
  /** The channel notice has a canonical model-fallback transcript event in the Control UI. */
  modelFallbackNotice?: true;
  /** Runtime queue decision; successful acceptance can use a client's queue presentation. */
  queueAdmissionNotice?: true | "queued";
};

// Source Gateways and native plugin SDK chunks must share the same payload identity.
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

/** Let the channel's native reply plan supply the automatic target, preserving explicit replies. */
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

/** Remove only recorded normalization decoration when appending a preview chunk. */
export function stripReplyPayloadResponsePrefix(payload: object, text: string): string {
  const prefix = getReplyPayloadMetadata(payload)?.responsePrefix;
  return prefix && text.startsWith(prefix) ? text.slice(prefix.length) : text;
}

/** Records attachment failures after the ones the payload already carries. */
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

/** Exact source occurrence represented by one emitted block reply. */
export type ReplyPayloadSourceOccurrence = {
  assistantMessageIndex: number;
  sourceText: string;
  sourceRange: readonly [start: number, end: number];
};

/** Reads a complete, internally consistent source occurrence from reply metadata. */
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

/** Explicit speech remains content while the payload waits for TTS admission. */
export function hasReplyPayloadSpeechContent(payload: object): boolean {
  return Boolean(readNonBlankString(getReplyPayloadMetadata(payload)?.tts?.text));
}

export function isReplyPayloadTargetSuppressed(payload: object): boolean {
  return getReplyPayloadMetadata(payload)?.replyTargetSuppressed === true;
}

/** Keep derived reply fields consistent with the host's recorded target decision. */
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

/** Revalidates an authority-bearing payload against a freshly loaded session row. */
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

export function retainSilentFinalPayloads(payloads: readonly ReplyPayload[]): ReplyPayload[] {
  return payloads.flatMap((payload) => {
    // Silence belongs to the last input; an earlier steered input keeps its answer.
    if (payload.isError || getReplyPayloadMetadata(payload)?.precedingInputAnswer) {
      return [payload];
    }
    const nonTextPayload = { ...payload, text: undefined };
    return hasReplyPayloadContent(nonTextPayload)
      ? [copyReplyPayloadMetadata(payload, nonTextPayload)]
      : [];
  });
}

/** Structured no_change suppresses unsent content; ordinary silence retains its media contract. */
export function selectAutomationReplyPayloads(
  payloads: ReplyPayload[],
  noChange: boolean,
  quiet: boolean,
): ReplyPayload[] {
  return noChange
    ? payloads.filter((payload) => payload.isError)
    : quiet
      ? retainSilentFinalPayloads(payloads)
      : payloads;
}

/** Marks a host-owned payload as deliverable even when normal source replies are suppressed. */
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

/** Returns true only when a command owner produced every payload in a non-empty reply. */
export function isCommandReplyForDelivery(
  reply: ReplyPayload | ReplyPayload[] | undefined,
): boolean {
  const payloads = Array.isArray(reply) ? reply : reply ? [reply] : [];
  return (
    payloads.length > 0 &&
    payloads.every((payload) => getReplyPayloadMetadata(payload)?.commandReply === true)
  );
}

/** Returns true for internal status/notice payloads, not assistant answer content. */
export function isReplyPayloadStatusNotice(
  payload: Pick<ReplyPayload, "isCompactionNotice" | "isFallbackNotice" | "isStatusNotice">,
): boolean {
  return Boolean(payload.isCompactionNotice || payload.isFallbackNotice || payload.isStatusNotice);
}

/** Host-generated errors, warnings, status lines and run labels; never the model's answer. */
export function isHostNoticePayload(payload: ReplyPayload): boolean {
  return (
    payload.isError === true ||
    isReplyPayloadStatusNotice(payload) ||
    getReplyPayloadMetadata(payload)?.hostNotice === true
  );
}

/** Classifies terminal vs. supplemental reply lanes, not content, sendability, or authority. */
export const isReplyPayloadTerminalContent = (payload: ReplyPayload): boolean => {
  const supplement = getReplyPayloadTtsSupplement(payload);
  return (
    getReplyPayloadMetadata(payload)?.independentDeliveryIntentId === undefined &&
    payload.isReasoning !== true &&
    payload.isCommentary !== true &&
    (!isReplyPayloadStatusNotice(payload) ||
      getReplyPayloadMetadata(payload)?.commandReply === true) &&
    (!supplement ||
      (supplement.visibleTextAlreadyDelivered !== true &&
        Boolean(readNonBlankString(payload.text))))
  );
};
