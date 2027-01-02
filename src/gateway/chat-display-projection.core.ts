import { GATEWAY_ASSISTANT_ERROR_FALLBACK_TEXT } from "@openclaw/gateway-protocol/gateway-error-details";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { STREAM_ERROR_FALLBACK_TEXT } from "../../packages/ai/src/replay-turn-classification.js";
import {
  renderAssistantRequestFailureCopy,
  renderRecordedAssistantFailureCopy,
} from "../agents/failover/assistant-request-failure-copy.js";
import { readTranscriptSenderIdentity } from "../chat/sender-identity.js";
import { projectPreservedCatalogMessageForDisplay } from "../chat/session-catalog-display.js";
import type { PendingTurnBoundary } from "../config/sessions/session-history-types.js";
import {
  projectAgentHistoryActivity,
  type AgentHistoryActivity,
} from "../infra/agent-activity-events.js";
import { classifyGatewayStorageFailure } from "../infra/sqlite-error-diagnostics.js";
import {
  readNestedToolActivity,
  nestedToolActivityContent,
} from "../sessions/nested-tool-activity.js";
import { projectSessionRunFailurePresentation } from "../sessions/session-run-error-presentation.js";
import {
  readSessionTranscriptFailureRunId,
  readSessionTranscriptRunId,
} from "../sessions/transcript-events.js";
import {
  CONTEXT_OVERFLOW_ERROR_MESSAGE,
  formatProviderRefusalText,
} from "../shared/assistant-error-format.js";
import {
  readRunFailureCause,
  readRunFailureNotice,
  readRunFailurePresentation,
  RUN_FAILURE_FALLBACK_SUMMARY,
} from "../shared/run-failure-notice.js";
import { preserveCollectedSubagentCompletions } from "../shared/subagent-completion.js";
import {
  isOpenClawMessageToolMirrorAssistantMessage,
  isTranscriptOnlyOpenClawAssistantMessage,
} from "../shared/transcript-only-openclaw-assistant.js";
import {
  DEFAULT_CHAT_HISTORY_TEXT_MAX_CHARS,
  extractAssistantTextForSilentCheck,
  hasAssistantDisplayableNonTextContent,
  hasAssistantNonTextContent,
  hasTranscriptMediaFacts,
  isAssistantTextContentType,
  isAssistantInternalReasoningContentType,
  projectReplyMediaFailureText,
} from "./chat-display-projection.helpers.js";
import {
  createSubagentCoordinationHistoryProjection,
  filterVisibleProjectedHistoryMessages,
  mergeTtsSupplementMessages,
  projectForwardedMessages,
  projectPluginSteeringMessage,
  toProjectedMessages,
} from "./chat-display-projection.history.js";
import { mapChatDisplayMessages } from "./chat-display-projection.map.js";
import {
  prepareAssistantHistoryMessage,
  sanitizeChatHistoryContentBlock,
  sanitizeChatHistoryMessage,
  sanitizeChatHistoryMessages,
  shouldDropAssistantHistoryMessage,
} from "./chat-display-projection.sanitize.js";
import { stripEnvelopeFromMessages } from "./chat-sanitize.js";
import { markSilentTurnActivity } from "./chat-turn-visibility.js";
import type {
  CurrentUserProfileDisplay,
  CurrentUserProfileDisplayResolver,
} from "./current-user-profile-display.js";
import type { SubagentCoordinationDisplayResolver } from "./session-transcript-read.types.js";
import { projectTranscriptImageArtifacts } from "./transcript-image-artifacts.js";
import {
  MAX_RECONCILIATION_FILE_BYTES,
  OVERSIZED_WORKSPACE_FILE_ERROR_PREFIX,
  RECOVERABLE_WORKSPACE_FILE_SUFFIX,
} from "./worker-environments/workspace-inventory-limits.js";

export type ChatDisplayProjectionOptions = {
  resolveCronJobName?: (jobId: string) => string | undefined;
  includeCommentaryFallbacks?: boolean;
  includeCommentaryLineRanges?: boolean;
  includePluginSteering?: boolean;
  maxChars?: number;
  toolResultMaxChars?: number;
  fullCatalogOutput?: boolean;
  activity?: false;
  resolveCurrentUserProfileDisplay?: CurrentUserProfileDisplayResolver;
  stripEnvelope?: boolean;
  keepActivityFor?: ReadonlySet<string>;
  /** Runs that answer a session message on an older page, with the tools they started since. */
  sessionSendRuns?: ReadonlyMap<string, ReadonlySet<string>>;
  turnBoundaryPending?: PendingTurnBoundary;
  assistantErrorPending?: boolean;
  subagentCoordination?: SubagentCoordinationDisplayResolver;
};

export function createCurrentUserProfileMessageProjector(
  resolveDisplay: CurrentUserProfileDisplayResolver,
) {
  const displayBySenderId = new Map<string, CurrentUserProfileDisplay>();
  return (message: Record<string, unknown>): Record<string, unknown> => {
    if (message.role !== "user") {
      return message;
    }
    const metadata = asOptionalRecord(message["__openclaw"]);
    if (!metadata) {
      return message;
    }
    const identity = readTranscriptSenderIdentity(metadata.senderIdentity);
    if (identity?.type !== "profile") {
      return message;
    }
    const senderId = identity.id;
    let display = displayBySenderId.get(senderId);
    if (!display) {
      display = resolveDisplay(senderId);
      displayBySenderId.set(senderId, display);
    }
    if (display.kind === "unresolved") {
      return message;
    }
    if (
      metadata.senderProfileAvatarUrl === display.avatarUrl &&
      identity.id === display.profileId
    ) {
      return message;
    }
    return {
      ...message,
      __openclaw: {
        ...metadata,
        senderIdentity: { type: "profile", id: display.profileId },
        senderProfileAvatarUrl: display.avatarUrl,
      },
    };
  };
}

function projectCurrentUserProfileAvatars(
  messages: Array<Record<string, unknown>>,
  resolveDisplay: CurrentUserProfileDisplayResolver | undefined,
): Array<Record<string, unknown>> {
  if (!resolveDisplay) {
    return messages;
  }
  return mapChatDisplayMessages(messages, createCurrentUserProfileMessageProjector(resolveDisplay));
}

type ChatDisplayProjectionResult = {
  messages: Array<Record<string, unknown>>;
  activity: AgentHistoryActivity[];
  turnBoundaryPending: PendingTurnBoundary;
  assistantErrorPending: boolean;
  assistantErrorRecoveryObserved: boolean;
  commentaryFallbacksObserved?: true;
};

function getAssistantErrorFallbackText(message: Record<string, unknown>): string {
  return (
    formatProviderRefusalText(message) ??
    renderAssistantRequestFailureCopy({
      storageFailure: classifyGatewayStorageFailure(message),
      code: typeof message.errorCode === "string" ? message.errorCode : undefined,
    }) ??
    renderRecordedAssistantFailureCopy(message) ??
    GATEWAY_ASSISTANT_ERROR_FALLBACK_TEXT
  );
}

function sanitizeAssistantErrorDisplayMessage(
  message: Record<string, unknown>,
  includeFailureCopy = true,
): Record<string, unknown> {
  const { content, ...envelope } = message;
  let next = sanitizeChatHistoryMessage(envelope, Number.MAX_SAFE_INTEGER).message as Record<
    string,
    unknown
  >;
  if (Array.isArray(content)) {
    let firstTextBlock = true;
    next.content = content.flatMap((block) => {
      const sanitized = sanitizeChatHistoryContentBlock(block, {
        maxChars: Number.MAX_SAFE_INTEGER,
      }).block;
      if (!sanitized || typeof sanitized !== "object" || Array.isArray(sanitized)) {
        return [sanitized];
      }
      const entry = sanitized as { type?: unknown; text?: unknown };
      if (isAssistantInternalReasoningContentType(entry.type)) {
        return [];
      }
      if (!firstTextBlock || !isAssistantTextContentType(entry.type)) {
        return [sanitized];
      }
      firstTextBlock = false;
      if (typeof entry.text !== "string" || !entry.text.startsWith(STREAM_ERROR_FALLBACK_TEXT)) {
        return [sanitized];
      }
      const replyText = entry.text.slice(STREAM_ERROR_FALLBACK_TEXT.length);
      return replyText ? [{ ...entry, text: replyText }] : [];
    });
  } else {
    next.content =
      typeof content === "string" && content.startsWith(STREAM_ERROR_FALLBACK_TEXT)
        ? content.slice(STREAM_ERROR_FALLBACK_TEXT.length)
        : content;
  }
  if (typeof next.text === "string" && next.text.startsWith(STREAM_ERROR_FALLBACK_TEXT)) {
    next.text = next.text.slice(STREAM_ERROR_FALLBACK_TEXT.length);
  }
  const terminalCopy =
    formatProviderRefusalText(message) ??
    renderAssistantRequestFailureCopy({
      code: typeof message.errorCode === "string" ? message.errorCode : undefined,
    }) ??
    renderRecordedAssistantFailureCopy(message);
  if (includeFailureCopy && terminalCopy) {
    // SAFETY: Sanitizing a record only clones/filters its fields; its envelope remains a record.
    next = sanitizeChatHistoryMessage(next, Number.MAX_SAFE_INTEGER).message as Record<
      string,
      unknown
    >;
    if (shouldDropAssistantHistoryMessage(next)) {
      next.content = [];
      delete next.text;
      delete next.phase;
    }
    const displayContent: unknown[] = Array.isArray(next.content)
      ? [...next.content]
      : typeof next.content === "string"
        ? [{ type: "text", text: next.content }]
        : [];
    const prependText = (text: string) => {
      const alreadyPresent = displayContent.some((block) => {
        const entry = asOptionalRecord(block);
        return (
          entry &&
          isAssistantTextContentType(entry.type) &&
          typeof entry.text === "string" &&
          entry.text.includes(text)
        );
      });
      if (!text || alreadyPresent) {
        return;
      }
      const textIndex = displayContent.findIndex((block) => {
        const entry = asOptionalRecord(block);
        return entry && isAssistantTextContentType(entry.type) && typeof entry.text === "string";
      });
      const previous = textIndex >= 0 ? asOptionalRecord(displayContent[textIndex]) : undefined;
      if (previous) {
        displayContent[textIndex] = {
          ...previous,
          text: [text, previous.text].filter(Boolean).join("\n\n"),
        };
      } else {
        displayContent.push({ type: "text", text });
      }
    };
    if (typeof next.text === "string") {
      prependText(next.text);
    }
    prependText(getAssistantErrorFallbackText(message));
    next.content = displayContent;
    delete next.text;
  }
  delete next.diagnostics;
  delete next.errorBody;
  delete next.errorCode;
  delete next.errorMessage;
  delete next.errorType;
  return next;
}

function isPureStreamErrorFallbackAssistantMessage(message: Record<string, unknown>): boolean {
  if (message.role !== "assistant" || message.stopReason !== "error") {
    return false;
  }
  const text = extractAssistantTextForSilentCheck(message);
  return (
    text !== undefined &&
    text.trim() === STREAM_ERROR_FALLBACK_TEXT &&
    !hasAssistantNonTextContent(message) &&
    !hasTranscriptMediaFacts(message)
  );
}

function hasVisibleAssistantDisplayContent(message: Record<string, unknown>): boolean {
  if (
    message.role !== "assistant" ||
    message.display === false ||
    isPureStreamErrorFallbackAssistantMessage(message)
  ) {
    return false;
  }
  const sanitized = sanitizeChatHistoryMessage(message, Number.MAX_SAFE_INTEGER).message as Record<
    string,
    unknown
  >;
  if (shouldDropAssistantHistoryMessage(message)) {
    return false;
  }
  if (hasAssistantDisplayableNonTextContent(sanitized) || hasTranscriptMediaFacts(sanitized)) {
    return true;
  }
  return hasVisibleAssistantReplyText(sanitized);
}

function hasVisibleAssistantReplyText(message: Record<string, unknown>): boolean {
  const texts = Array.isArray(message.content)
    ? message.content.flatMap((block) => {
        const entry = asOptionalRecord(block);
        return isAssistantTextContentType(entry?.type) ? [entry?.text] : [];
      })
    : [message.content];
  return [...texts, message.text].some((text) => {
    if (typeof text !== "string") {
      return false;
    }
    const visible = text.trim();
    return visible.length > 0 && visible !== STREAM_ERROR_FALLBACK_TEXT;
  });
}

function isCompletedAssistantMessage(message: Record<string, unknown>): boolean {
  return (
    message.role === "assistant" &&
    (message.stopReason === "stop" || message.stopReason === "length")
  );
}

export function hasAssistantHistoryMaterial(message: Record<string, unknown>): boolean {
  return (
    hasVisibleAssistantReplyText(message) ||
    hasAssistantDisplayableNonTextContent(message) ||
    hasTranscriptMediaFacts(message) ||
    (Array.isArray(message.content) &&
      message.content.some((block) => {
        const entry = asOptionalRecord(block);
        return (
          isAssistantInternalReasoningContentType(entry?.type) &&
          [entry?.thinking, entry?.text].some(
            (value) => typeof value === "string" && value.trim().length > 0,
          )
        );
      }))
  );
}

function isDiagnosticOnlyAssistantError(value: unknown): boolean {
  const message = asOptionalRecord(value);
  return (
    message?.role === "assistant" &&
    message.display !== false &&
    message.stopReason === "error" &&
    (isPureStreamErrorFallbackAssistantMessage(message) ||
      (Boolean(readSessionTranscriptRunId(message)) &&
        !hasAssistantDisplayableNonTextContent(message) &&
        !hasTranscriptMediaFacts(message) &&
        (!hasVisibleAssistantDisplayContent(message) ||
          extractAssistantTextForSilentCheck(message)
            ?.trim()
            .replace(/^⚠️\s*/u, "") === CONTEXT_OVERFLOW_ERROR_MESSAGE)))
  );
}

export function isPendingAssistantError(value: unknown): boolean {
  const message = asOptionalRecord(value);
  return Boolean(
    message?.role === "assistant" &&
    message.display !== false &&
    message.stopReason === "error" &&
    (readSessionTranscriptRunId(message) || isPureStreamErrorFallbackAssistantMessage(message)),
  );
}

function projectAssistantAttemptContent(message: Record<string, unknown>) {
  const diagnosticOnly = isDiagnosticOnlyAssistantError(message);
  const next = sanitizeAssistantErrorDisplayMessage(message, false);
  delete next.stopReason;
  delete next.openclawRunError;
  if (diagnosticOnly) {
    next.content = [];
    delete next.text;
  }
  return hasVisibleAssistantDisplayContent(next) ? next : undefined;
}

export function isChatHistoryRecoveryUserBoundary(value: unknown): boolean {
  const message = asOptionalRecord(value);
  return (
    message?.role === "user" &&
    !(message.display === false && asOptionalRecord(message.provenance)?.kind === "internal_system")
  );
}

export function createChatHistoryRecoveryProjection(options?: ChatHistoryRecoveryOptions) {
  const projectCoordination = createSubagentCoordinationHistoryProjection(
    options?.subagentCoordination,
  );
  const messages: Array<Record<string, unknown>> = [];
  let unseenPending = options?.assistantErrorPending ?? false;
  let recoveryObserved = false;
  let pendingIndexes: number[] = [];
  const repairedIndexes = new Set<number>();
  const append = (message: Record<string, unknown>) => {
    const receiptRunId =
      readSessionTranscriptFailureRunId(message) ?? readRunFailureNotice(message)?.runId;
    if (receiptRunId) {
      pendingIndexes = pendingIndexes.filter((pendingIndex) => {
        if (readSessionTranscriptRunId(messages[pendingIndex]) !== receiptRunId) {
          return true;
        }
        repairedIndexes.add(pendingIndex);
        recoveryObserved = true;
        return false;
      });
    }
    const index = messages.length;
    messages.push(message);
    if (isChatHistoryRecoveryUserBoundary(message)) {
      unseenPending = false;
      pendingIndexes = [];
      return;
    }
    if (isPendingAssistantError(message) || readRunFailureNotice(message)) {
      pendingIndexes.push(index);
      return;
    }
    if (
      (!unseenPending && pendingIndexes.length === 0) ||
      asOptionalRecord(message.openclawDeliveryMirror)?.kind === "channel-final" ||
      !hasVisibleAssistantDisplayContent(message)
    ) {
      return;
    }
    recoveryObserved ||= unseenPending;
    unseenPending = false;
    const completedRunId =
      (message.stopReason === "stop" || message.stopReason === "length") &&
      !isTranscriptOnlyOpenClawAssistantMessage(message)
        ? readSessionTranscriptRunId(message)
        : undefined;
    pendingIndexes = pendingIndexes.filter((pendingIndex) => {
      const failedRunId = readSessionTranscriptRunId(messages[pendingIndex]);
      if (failedRunId && failedRunId !== completedRunId) {
        return true;
      }
      repairedIndexes.add(pendingIndex);
      recoveryObserved = true;
      return false;
    });
  };
  return {
    append(input: unknown[]) {
      const projected = projectCoordination(prepareChatHistoryRecoveryMessages(input, options));
      for (const message of toProjectedMessages(projected)) {
        if (!isOpenClawMessageToolMirrorAssistantMessage(message)) {
          append(message);
        }
      }
    },
    get pending() {
      return unseenPending || pendingIndexes.length > 0;
    },
    result() {
      return {
        messages:
          repairedIndexes.size > 0
            ? messages.flatMap((message, index) => {
                if (!repairedIndexes.has(index)) {
                  return [message];
                }
                const partial = projectAssistantAttemptContent(message);
                return partial ? [partial] : [];
              })
            : messages.slice(),
        pending: unseenPending || pendingIndexes.length > 0,
        recoveryObserved,
      };
    },
  };
}

function recoverableWorkspaceFilePresentation(error: unknown) {
  if (
    typeof error === "string" &&
    (error.startsWith(OVERSIZED_WORKSPACE_FILE_ERROR_PREFIX) ||
      error.startsWith(`Error: ${OVERSIZED_WORKSPACE_FILE_ERROR_PREFIX}`)) &&
    error.endsWith(RECOVERABLE_WORKSPACE_FILE_SUFFIX)
  ) {
    return {
      title: `A workspace file exceeds the ${MAX_RECONCILIATION_FILE_BYTES / (1024 * 1024)} MiB limit.`,
      description:
        "Your pending workspace changes were preserved. Ask a Gateway administrator to recover the file, then retry this session.",
    };
  }
  return undefined;
}

function projectRunFailureNotices(
  messages: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  return messages.flatMap((message) => {
    if (message.role === "custom" && message.customType === "run-failed-before-reply") {
      const notice = readRunFailureNotice(message);
      const details = asOptionalRecord(message.details);
      const runId =
        readSessionTranscriptFailureRunId(message) ?? readSessionTranscriptRunId(message);
      const summary =
        notice?.summary ??
        (typeof message.content === "string" ? message.content.trim() : undefined);
      const cause = notice?.cause ?? readRunFailureCause(details?.cause);
      const desktopSummary =
        readNonBlankString(details?.desktopNotice) ??
        (notice && readNonBlankString(asOptionalRecord(message.openclawRunError)?.desktopSummary));
      const summaryAsTitle = notice?.summaryAsTitle || details?.summaryAsTitle === true;
      const recovery =
        summary === RUN_FAILURE_FALLBACK_SUMMARY &&
        !notice &&
        !desktopSummary &&
        !cause &&
        !summaryAsTitle
          ? recoverableWorkspaceFilePresentation(details?.error)
          : undefined;
      const projectedSummary = recovery ? recovery.title + "\n" + recovery.description : summary;
      const presentation = projectSessionRunFailurePresentation({
        summary: projectedSummary,
        summaryAsTitle: summaryAsTitle || Boolean(recovery),
        storedPresentation:
          notice?.presentation ?? readRunFailurePresentation(details?.presentation) ?? recovery,
        recoverLegacyActions: !desktopSummary,
        errorKind: details?.errorKind,
        observation: cause,
      });
      return runId && projectedSummary
        ? [
            {
              ...message,
              openclawRunError: {
                runId,
                summary: projectedSummary,
                ...(summaryAsTitle || recovery ? { summaryAsTitle: true } : {}),
                ...(desktopSummary ? { desktopSummary } : {}),
                ...(cause ? { cause } : {}),
                ...(presentation ? { presentation } : {}),
              },
            },
          ]
        : [message];
    }
    if (readSessionTranscriptRunId(message) && isPendingAssistantError(message)) {
      const partial = projectAssistantAttemptContent(message);
      return partial ? [partial] : [];
    }
    return [message];
  });
}

function projectEmptyAssistantErrorMessages(
  messages: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  return mapChatDisplayMessages(messages, (message) => {
    if (message.role !== "assistant" || message.stopReason !== "error") {
      return message;
    }
    const hasDisplayableStructuredContent =
      hasAssistantDisplayableNonTextContent(message) || hasTranscriptMediaFacts(message);
    if (hasDisplayableStructuredContent) {
      return sanitizeAssistantErrorDisplayMessage(message);
    }
    const sanitized = sanitizeChatHistoryMessage(message, Number.MAX_SAFE_INTEGER)
      .message as Record<string, unknown>;
    if (!shouldDropAssistantHistoryMessage(sanitized) && hasVisibleAssistantReplyText(sanitized)) {
      return sanitizeAssistantErrorDisplayMessage(message);
    }
    const next: Record<string, unknown> = {
      ...sanitized,
      content: [{ type: "text", text: getAssistantErrorFallbackText(message) }],
    };
    delete next.diagnostics;
    delete next.errorBody;
    delete next.errorCode;
    delete next.errorMessage;
    delete next.errorType;
    delete next.phase;
    delete next.text;
    return next;
  });
}

type ChatHistoryRecoveryOptions = Pick<
  ChatDisplayProjectionOptions,
  "maxChars" | "stripEnvelope" | "assistantErrorPending" | "subagentCoordination"
>;

export function prepareChatHistoryRecoveryMessages(
  messages: unknown[],
  options?: ChatHistoryRecoveryOptions,
) {
  const projectedMessages = messages.map((original) => {
    const message = preserveCollectedSubagentCompletions(
      projectTranscriptImageArtifacts(prepareAssistantHistoryMessage(original)),
    );
    const entry = asOptionalRecord(message);
    const failureRunId = readSessionTranscriptFailureRunId(entry);
    if (failureRunId) {
      const details = asOptionalRecord(entry?.details);
      const backgroundDelivery =
        typeof details?.childRunId === "string" &&
        (details.backgroundDelivery === true ||
          failureRunId.startsWith("subagent-delivery-failure:"));
      return {
        ...entry,
        ...(backgroundDelivery ? { customType: "subagent-delivery-failed" } : {}),
        __openclaw: { ...asOptionalRecord(entry?.["__openclaw"]), runId: failureRunId },
      };
    }
    const activity = readNestedToolActivity(message);
    if (!activity) {
      return message;
    }
    const [call, result] = nestedToolActivityContent(activity);
    const sanitized = sanitizeChatHistoryMessage(
      { ...result, role: "toolResult" },
      options?.maxChars ?? DEFAULT_CHAT_HISTORY_TEXT_MAX_CHARS,
    ).message;
    return {
      ...asOptionalRecord(message),
      runId: activity.details.runId,
      __openclaw: {
        ...asOptionalRecord(asOptionalRecord(message)?.["__openclaw"]),
        runId: activity.details.runId,
      },
      content: [call, sanitized],
    };
  });
  return options?.stripEnvelope === false
    ? projectedMessages
    : stripEnvelopeFromMessages(projectedMessages);
}

export function projectChatDisplayMessagesWithState(
  messages: unknown[],
  options?: ChatDisplayProjectionOptions,
): ChatDisplayProjectionResult {
  options?.subagentCoordination?.assertCurrent?.();
  const recovery = createChatHistoryRecoveryProjection(options);
  const catalogDisplay = messages.flatMap((message) =>
    projectPreservedCatalogMessageForDisplay(
      message,
      options?.fullCatalogOutput ? "full" : "history",
    ),
  );
  recovery.append(
    markSilentTurnActivity(
      catalogDisplay,
      options?.keepActivityFor,
      options?.sessionSendRuns,
      options?.subagentCoordination?.isSubagentSession,
    ),
  );
  const recoveredErrors = recovery.result();
  const activity =
    options?.activity === false
      ? []
      : projectAgentHistoryActivity(
          messages.flatMap((message) => {
            const messageId = asOptionalRecord(asOptionalRecord(message)?.["__openclaw"])?.id;
            return typeof messageId === "string" ? [{ messageId, message }] : [];
          }),
        );
  if (options?.activity !== false) {
    for (const message of catalogDisplay) {
      const record = asOptionalRecord(message);
      const id = asOptionalRecord(record?.["__openclaw"])?.id;
      if (
        asOptionalRecord(record?.["__openclaw"])?.catalogSource === true &&
        typeof id === "string" &&
        Array.isArray(record?.activity)
      ) {
        activity.push({ messageId: id, items: record.activity });
      }
    }
  }
  return {
    ...projectRecoveredChatMessages(projectRunFailureNotices(recoveredErrors.messages), options),
    activity,
    assistantErrorPending: recoveredErrors.pending,
    assistantErrorRecoveryObserved: recoveredErrors.recoveryObserved,
  };
}

export function projectRecoveredChatMessages(
  messages: Array<Record<string, unknown>>,
  options?: ChatDisplayProjectionOptions,
): Pick<
  ChatDisplayProjectionResult,
  "messages" | "turnBoundaryPending" | "commentaryFallbacksObserved"
> {
  const projectedErrors = projectEmptyAssistantErrorMessages(messages);
  const normalizationMaxChars = projectedErrors.some(
    (message) => message.openclawTtsSupplement || isTranscriptOnlyOpenClawAssistantMessage(message),
  )
    ? Number.MAX_SAFE_INTEGER
    : (options?.maxChars ?? DEFAULT_CHAT_HISTORY_TEXT_MAX_CHARS);
  const sanitizedMessages = sanitizeChatHistoryMessages(projectedErrors, normalizationMaxChars, {
    includeCommentaryFallbacks: options?.includeCommentaryFallbacks,
    includeCommentaryLineRanges: options?.includeCommentaryLineRanges,
  }).filter(
    (message) => !isCompletedAssistantMessage(message) || hasAssistantHistoryMaterial(message),
  );
  const commentaryFallbacksObserved =
    options?.includeCommentaryFallbacks === true &&
    sanitizedMessages.some(
      (message) => asOptionalRecord(message.openclawStreamFallback)?.source === "segment",
    );
  const filtered = filterVisibleProjectedHistoryMessages(
    projectForwardedMessages(
      options?.includePluginSteering
        ? mapChatDisplayMessages(sanitizedMessages, projectPluginSteeringMessage)
        : sanitizedMessages,
      options?.resolveCronJobName,
    ),
    options?.turnBoundaryPending,
  );
  const displayMessages = sanitizeChatHistoryMessages(
    mapChatDisplayMessages(
      mergeTtsSupplementMessages(filtered.messages),
      projectReplyMediaFailureText,
    ),
    options?.maxChars ?? DEFAULT_CHAT_HISTORY_TEXT_MAX_CHARS,
    { toolResultMaxChars: options?.toolResultMaxChars },
  );
  const result = {
    messages: projectCurrentUserProfileAvatars(
      displayMessages,
      options?.resolveCurrentUserProfileDisplay,
    ),
    turnBoundaryPending: filtered.turnBoundaryPending,
    ...(commentaryFallbacksObserved && { commentaryFallbacksObserved: true as const }),
  };
  options?.subagentCoordination?.assertCurrent?.();
  return result;
}

export function projectChatDisplayMessages(
  messages: unknown[],
  options?: ChatDisplayProjectionOptions,
): Array<Record<string, unknown>> {
  return projectChatDisplayMessagesWithState(messages, { ...options, activity: false }).messages;
}

export function projectChatDisplayMessage(
  message: unknown,
  options?: ChatDisplayProjectionOptions,
): Record<string, unknown> | undefined {
  const projected = projectChatDisplayMessages([message], options);
  if (
    !options?.includeCommentaryFallbacks ||
    !projected.some((entry) => entry.openclawStreamFallback)
  ) {
    return projected[0];
  }
  const result: Record<string, unknown> = {
    ...projected.at(-1),
    content: projected.flatMap(({ content }) =>
      Array.isArray(content)
        ? content
        : typeof content === "string"
          ? [{ type: "text", text: content }]
          : [],
    ),
  };
  const truncated = projected
    .map((entry) => asOptionalRecord(entry["__openclaw"]))
    .find((metadata) => metadata?.truncated === true);
  if (truncated) {
    result["__openclaw"] = {
      ...asOptionalRecord(result["__openclaw"]),
      truncated: true,
      reason: truncated.reason,
    };
  }
  delete result.openclawStreamFallback;
  return result;
}
