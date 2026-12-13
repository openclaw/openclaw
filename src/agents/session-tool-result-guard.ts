import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { acknowledgeInternalToolResult } from "../../packages/agent-core/src/internal-hooks.js";
import { publishTranscriptUpdate } from "../config/sessions/session-accessor.js";
import type { TranscriptEntryAnchor } from "../config/sessions/transcript-entry-anchor.js";
import { shellCallResultKey } from "../config/sessions/transcript-shell-receipt.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { bindAgentAssistantSource, readAgentAssistantSource } from "../infra/agent-events.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type {
  PluginHookBeforeMessageWriteEvent,
  PluginHookBeforeMessageWriteResult,
} from "../plugins/types.js";
import {
  attachSessionTranscriptRunId,
  resolveTerminalAssistantTranscriptRunId,
} from "../sessions/transcript-events.js";
import {
  withRuntimeUserTurnTranscriptRecorder,
  withCurrentRuntimeUserTurnTranscriptRecorder,
} from "../sessions/user-turn-transcript-runtime-context.js";
import { isTranscriptOnlyOpenClawAssistantModel } from "../shared/transcript-only-openclaw-assistant.js";
import type { AssistantErrorTranscript } from "./assistant-error-transcript.js";
import type { AgentMessage } from "./runtime/index.js";
import {
  getRawSessionAppendMessage,
  setRawSessionAppendMessage,
  getRawSessionAppendMessageAsync,
  setRawSessionAppendMessageAsync,
} from "./session-raw-append-message.js";
import {
  capToolResultForPersistence,
  normalizePersistedToolResultName,
  resolveMaxToolResultChars,
} from "./session-tool-result-guard.payload.js";
import { resolveAppendedMessageSeq } from "./session-tool-result-guard.transcript-seq.js";
import { makeMissingToolResult, sanitizeToolCallInputs } from "./session-transcript-repair.js";
import type { SessionManager } from "./sessions/index.js";
import {
  withSessionCompactionPersistence,
  withSessionCompactionPersistenceAsync,
} from "./sessions/session-compaction-persistence.js";
import type {
  CompactionAppendPersistence,
  CompactionAppendPersistenceAsync,
} from "./sessions/session-compaction-persistence.js";
import { withSessionManagerAppend } from "./sessions/session-manager-append-admission.js";
import { prepareSessionManagerSync } from "./sessions/session-manager-incognito-scope.js";
import { boundSessionToolResult } from "./sessions/session-tool-result-preparation.js";
import {
  getSteeringMessageIdentity,
  setSteeringMessageIdentity,
} from "./sessions/steering-message-identity.js";
import {
  extractToolCallsFromAssistant,
  extractToolResultId,
  rewriteToolResultIds,
} from "./tool-call-id.js";
type UserAgentMessage = Extract<AgentMessage, { role: "user" }>;
const log = createSubsystemLogger("agents/transcript");
export type NextUserMessagePersistence = "normal" | "suppress" | "runtime";
type AsyncMessageCallback<T extends AgentMessage> = (message: T) => void | Promise<void>;
type UserMessagePersistedCallback = (
  message: UserAgentMessage,
  context: {
    anchor?: TranscriptEntryAnchor;
    appended: boolean;
    entryId: string;
    persistedMessage: UserAgentMessage;
    sessionTarget?: ReturnType<SessionManager["getSessionTarget"]>;
  },
) => void | Promise<void>;
type MessageWriteContext = {
  runId?: string;
  assistantErrorTranscript?: AssistantErrorTranscript;
  suppressTranscriptOnlyAssistantPersistence?: boolean;
  nextUserMessagePersistence: NextUserMessagePersistence;
  beforeMessageWriteHook?: (
    event: PluginHookBeforeMessageWriteEvent,
  ) => PluginHookBeforeMessageWriteResult | undefined;
  transformMessageForPersistence?: (message: AgentMessage) => AgentMessage;
  onUserMessagePersisted?: UserMessagePersistedCallback;
  onUserMessagePersistenceSuppressed?: AsyncMessageCallback<UserAgentMessage>;
  onUserMessageBlocked?: (message: UserAgentMessage) => void;
  onMessagePersisted?: (message: AgentMessage) => void | Promise<void>;
};
type AppendMessageOptions = Parameters<SessionManager["appendMessage"]>[1];
type AppendReceipt = Awaited<ReturnType<SessionManager["appendMessageWithTranscriptAnchorAsync"]>>;
type AppendRequest = {
  message: AgentMessage;
  options?: AppendMessageOptions;
};
/** A guarded write appends messages; a tool result is bounded first, after the write hooks ran. */
type GuardStep = { append: AppendRequest } | { bound: AgentMessage };
type GuardStepResult = { receipt: AppendReceipt } | { bounded: AgentMessage };
type GuardOperation<T> = Generator<GuardStep, T, GuardStepResult>;

function* boundForPersistence(message: AgentMessage): GuardOperation<AgentMessage> {
  const result = yield { bound: message };
  return "bounded" in result ? result.bounded : message;
}

// Aborted/error turns can contain incomplete calls that cannot receive synthetic results.
function extractPendingAssistantToolCalls(message: AgentMessage) {
  return message.role === "assistant" &&
    message.stopReason !== "aborted" &&
    message.stopReason !== "error"
    ? extractToolCallsFromAssistant(message)
    : [];
}

/**
 * Identities of one streamed assistant response. The runtime turnId is carried by every
 * fragment; the provider responseId can first appear on a later fragment.
 */
function assistantResponseIds(message: AgentMessage): string[] {
  if (message.role !== "assistant") {
    return [];
  }
  return [message.responseId, message.turnId].flatMap((id) => normalizeOptionalString(id) ?? []);
}

function clearsPendingToolCalls(
  message: AgentMessage,
  toolCalls: ReturnType<typeof extractPendingAssistantToolCalls>,
  allowSyntheticToolResults: boolean,
  pendingResponseIds: readonly string[],
): boolean {
  if (message.role === "toolResult") {
    return false;
  }
  // Async tool execution commits each call as a fragment of one provider response while the
  // response keeps streaming. A later fragment of that response is not a turn boundary.
  if (assistantResponseIds(message).some((id) => pendingResponseIds.includes(id))) {
    return false;
  }
  const transcriptOnly =
    (message.role === "custom" &&
      "excludeFromContext" in message &&
      message.excludeFromContext === true) ||
    (message.role === "assistant" &&
      toolCalls.length === 0 &&
      isTranscriptOnlyOpenClawAssistantModel(
        normalizeOptionalString(message.provider) ?? "",
        normalizeOptionalString(message.model) ?? "",
      ));
  return (
    (!transcriptOnly && (toolCalls.length === 0 || message.role !== "assistant")) ||
    (!allowSyntheticToolResults && toolCalls.length > 0)
  );
}

export function installSessionToolResultGuard(
  sessionManager: SessionManager,
  opts?: {
    sessionKey?: string;
    agentId?: string;
    /** Capture the accepting run before an append waits for manager admission. */
    captureMessageContext?: () => MessageWriteContext;
    transformToolResultForPersistence?: (
      message: AgentMessage,
      meta: { toolCallId?: string; toolName?: string; isSynthetic?: boolean },
    ) => AgentMessage;
    /**
     * Whether to synthesize missing tool results to satisfy strict providers.
     * Defaults to true.
     */
    allowSyntheticToolResults?: boolean;
    missingToolResultText?: string;
    config?: OpenClawConfig;
    maxToolResultChars?: number;
    suppressNextUserMessagePersistence?: boolean;
    withCompactionPersistence?: CompactionAppendPersistence;
    withCompactionPersistenceAsync?: CompactionAppendPersistenceAsync;
  } & Omit<MessageWriteContext, "nextUserMessagePersistence">,
): {
  hasPendingToolResults: () => boolean;
  flushPendingToolResults: () => void;
  flushPendingToolResultsAsync: (stoppedRunText?: string) => Promise<void>;
  clearPendingToolResults: () => void;
  getPendingIds: () => string[];
} {
  const originalAppend = getRawSessionAppendMessage(sessionManager);
  const originalAppendWithTranscriptAnchor =
    sessionManager.appendMessageWithTranscriptAnchor.bind(sessionManager);
  const originalAppendWithTranscriptAnchorAsync =
    sessionManager.appendMessageWithTranscriptAnchorAsync.bind(sessionManager);
  setRawSessionAppendMessage(sessionManager, originalAppend);
  setRawSessionAppendMessageAsync(sessionManager, getRawSessionAppendMessageAsync(sessionManager));
  const pending = new Map<string, string | undefined>();
  // Response that most recently added pending tool calls; see clearsPendingToolCalls.
  let pendingResponseIds: readonly string[] = [];
  const defaultContext: MessageWriteContext = {
    ...opts,
    nextUserMessagePersistence: opts?.suppressNextUserMessagePersistence ? "suppress" : "normal",
  };
  const captureMessageContext = (): MessageWriteContext =>
    opts?.captureMessageContext?.() ?? defaultContext;
  const persistMessage = (message: AgentMessage, context: MessageWriteContext) =>
    context.transformMessageForPersistence?.(message) ?? message;

  const persistToolResult = (
    message: AgentMessage,
    meta: { toolCallId?: string; toolName?: string; isSynthetic?: boolean },
  ) => opts?.transformToolResultForPersistence?.(message, meta) ?? message;

  const allowSyntheticToolResults = opts?.allowSyntheticToolResults ?? true;
  const missingToolResultText = opts?.missingToolResultText;
  const toolResultTransformerMayMutate = opts?.transformToolResultForPersistence !== undefined;
  const maxToolResultChars = resolveMaxToolResultChars(opts);
  const transcriptSeqByEntryId = new Map<string, number>();

  const appendRequest = <T>(
    request: AppendRequest,
    append: (
      message: Parameters<SessionManager["appendMessage"]>[0],
      options?: AppendMessageOptions,
    ) => T,
  ): T =>
    withRuntimeUserTurnTranscriptRecorder(request.message, (beforeFreshMessageCommit) => {
      const appendOptions =
        opts?.config || beforeFreshMessageCommit
          ? {
              ...request.options,
              ...(opts?.config ? { config: opts.config } : {}),
              ...(beforeFreshMessageCommit ? { beforeFreshMessageCommit } : {}),
            }
          : request.options;
      return append(request.message as never, appendOptions);
    });
  // The synchronous adapter can only cut; the awaited path saves the full text like a live result.
  const runSync = <T>(operation: GuardOperation<T>): T => {
    let next = operation.next();
    while (!next.done) {
      const step = next.value;
      next = operation.next(
        "bound" in step
          ? { bounded: capToolResultForPersistence(step.bound, maxToolResultChars) }
          : { receipt: appendRequest(step.append, originalAppendWithTranscriptAnchor) },
      );
    }
    return next.value;
  };
  const runAsync = async <T>(operation: GuardOperation<T>): Promise<T> => {
    let next = operation.next();
    while (!next.done) {
      const step = next.value;
      if ("bound" in step) {
        const bounded =
          step.bound.role === "toolResult"
            ? await boundSessionToolResult(sessionManager, step.bound)
            : step.bound;
        next = operation.next({
          bounded: capToolResultForPersistence(bounded, maxToolResultChars),
        });
        continue;
      }
      const request = step.append;
      next = operation.next({
        receipt: await withCurrentRuntimeUserTurnTranscriptRecorder(request.message, () =>
          appendRequest(request, originalAppendWithTranscriptAnchorAsync),
        ),
      });
    }
    return next.value;
  };

  const updatePending = (
    message: AgentMessage,
    calls = extractPendingAssistantToolCalls(message),
  ) => {
    const resultId = message.role === "toolResult" ? extractToolResultId(message) : null;
    if (resultId) {
      pending.delete(resultId);
    }
    for (const call of calls) {
      pending.set(call.id, call.name);
    }
    if (calls.length > 0) {
      pendingResponseIds = assistantResponseIds(message);
    }
  };
  const recordPendingReceipt = (
    entryId: string,
    message: AgentMessage,
    viewWasSuperseded: boolean,
  ) => {
    if (!viewWasSuperseded) {
      updatePending(message);
      return;
    }
    const branch = sessionManager.getBranch();
    const committedIndex = branch.findIndex((entry) => entry.id === entryId);
    // A selected or bounded successor view may intentionally omit this older receipt.
    if (committedIndex < 0) {
      return;
    }
    for (let index = committedIndex; index < branch.length; index++) {
      const entry = branch[index];
      if (entry?.type !== "message") {
        continue;
      }
      const calls = extractPendingAssistantToolCalls(entry.message);
      if (
        clearsPendingToolCalls(entry.message, calls, allowSyntheticToolResults, pendingResponseIds)
      ) {
        pending.clear();
      }
      updatePending(entry.message, calls);
    }
  };

  function* appendMessageAndCacheTranscriptSeq(
    message: AgentMessage,
    context: MessageWriteContext,
    options?: AppendMessageOptions,
    acknowledgementSource: AgentMessage = message,
  ): GuardOperation<{
    anchor?: TranscriptEntryAnchor;
    appended: boolean;
    entryId: string;
    lifecycleRevision?: string;
    message: AgentMessage;
    messageSeq?: number;
    sessionTarget?: ReturnType<SessionManager["getSessionTarget"]>;
  }> {
    const assistantSource = readAgentAssistantSource(acknowledgementSource);
    const runOwnedMessage = attachSessionTranscriptRunId(message, context.runId);
    const parentEntryId = sessionManager.getLeafId();
    const originalTarget = sessionManager.getSessionTarget();
    const result = yield { append: { message: runOwnedMessage, options } };
    if (!("receipt" in result)) {
      throw new Error("A guarded append step received no append receipt.");
    }
    const {
      entryId,
      anchor,
      appended,
      lifecycleRevision,
      message: persistedMessage,
      viewWasSuperseded,
    } = result.receipt;
    const sessionTarget = anchor
      ? {
          agentId: anchor.agentId,
          sessionId: anchor.sessionId,
          sessionKey: anchor.sessionKey,
          storePath: anchor.storePath,
        }
      : originalTarget;
    if (viewWasSuperseded) {
      transcriptSeqByEntryId.clear();
    }
    const committedMessageSeq =
      anchor && !viewWasSuperseded ? anchor.activeMessagePosition + 1 : undefined;
    const persistedEntry =
      committedMessageSeq === undefined ? sessionManager.getEntry(entryId) : undefined;
    const messageSeq =
      appended && sessionTarget && (!viewWasSuperseded || persistedEntry)
        ? (committedMessageSeq ??
          resolveAppendedMessageSeq({
            sessionManager,
            entryId,
            parentEntryId: persistedEntry ? persistedEntry.parentId : parentEntryId,
            seqByEntryId: transcriptSeqByEntryId,
          }))
        : undefined;
    if (committedMessageSeq !== undefined) {
      transcriptSeqByEntryId.set(entryId, committedMessageSeq);
    }
    // Destructive tool-side state commits only after this exact result is durable.
    acknowledgeInternalToolResult(acknowledgementSource);
    if (assistantSource && appended) {
      assistantSource.committedMessageId = entryId;
      assistantSource.committedMessageSeq =
        messageSeq ?? (anchor ? anchor.activeMessagePosition + 1 : null);
      bindAgentAssistantSource(persistedMessage, assistantSource);
    }
    // Update only committed state, before callbacks can re-enter or throw.
    recordPendingReceipt(entryId, persistedMessage, viewWasSuperseded === true);
    if (appended) {
      // The receipt is an immutable copy; steering receipts follow the committed row.
      const steerIdentity = getSteeringMessageIdentity(acknowledgementSource);
      let notified = persistedMessage;
      if (steerIdentity && getSteeringMessageIdentity(persistedMessage) !== steerIdentity) {
        notified = { ...persistedMessage };
        setSteeringMessageIdentity(notified, steerIdentity);
      }
      void context.onMessagePersisted?.(notified);
    }
    if (!appended || !sessionTarget) {
      return { entryId, message: persistedMessage, appended, ...(anchor ? { anchor } : {}) };
    }
    // Image results become previewable as soon as their durable artifact owner exists.
    // Ordinary tool text stays on the live tool lane until history reconciliation.
    if (
      persistedMessage.role !== "toolResult" ||
      persistedMessage.content.some((item) => item.type === "image")
    ) {
      const runId = resolveTerminalAssistantTranscriptRunId(persistedMessage, context.runId);
      void publishTranscriptUpdate(sessionTarget, {
        lifecycleRevision,
        message: persistedMessage,
        messageId: entryId,
        ...(messageSeq !== undefined ? { messageSeq } : {}),
        ...(runId ? { runId } : {}),
      }).catch(() =>
        log.warn(
          "Transcript update publication failed after append; reload the session to refresh its transcript.",
          { sessionId: sessionTarget.sessionId, messageId: entryId },
        ),
      );
    }
    return {
      entryId,
      appended,
      lifecycleRevision,
      message: persistedMessage,
      ...(anchor ? { anchor } : {}),
      sessionTarget,
      messageSeq,
    };
  }
  const originalAppendCompaction = sessionManager.appendCompaction.bind(sessionManager);
  const originalAppendCompactionAsync = sessionManager.appendCompactionAsync.bind(sessionManager);
  const guardedAppendCompaction = ((
    ...args: Parameters<SessionManager["appendCompaction"]>
  ): string => {
    // Replayed boundaries supply their recorded identity; new ones inherit the owning run.
    args[5] = { runId: captureMessageContext().runId, ...args[5] };
    return withSessionCompactionPersistence(sessionManager, opts?.withCompactionPersistence, () =>
      originalAppendCompaction(...args),
    );
  }) as SessionManager["appendCompaction"];
  const guardedAppendCompactionAsync: SessionManager["appendCompactionAsync"] = (...args) => {
    args[5] = { runId: captureMessageContext().runId, ...args[5] };
    return withSessionCompactionPersistenceAsync(
      sessionManager,
      opts?.withCompactionPersistenceAsync,
      () => originalAppendCompactionAsync(...args),
    );
  };

  const applyBeforeWriteHook = (
    msg: AgentMessage,
    context: MessageWriteContext,
  ): { message: AgentMessage; changed: boolean } | null => {
    const result = context.beforeMessageWriteHook?.({ message: msg });
    if (result?.block) {
      return null;
    }
    return result?.message
      ? { message: result.message, changed: true }
      : { message: msg, changed: false };
  };

  function* flushPendingToolResultsOperation(
    context: MessageWriteContext,
    stoppedRunText?: string,
  ): GuardOperation<void> {
    if (pending.size === 0) {
      return;
    }
    if (allowSyntheticToolResults) {
      for (const [id, name] of pending.entries()) {
        const synthetic = makeMissingToolResult({
          toolCallId: id,
          toolName: name,
          text: stoppedRunText ?? missingToolResultText,
        });
        const persistedSynthetic = persistMessage(synthetic, context);
        const transformed = persistToolResult(persistedSynthetic, {
          toolCallId: id,
          toolName: name,
          isSynthetic: true,
        });
        const flushed = applyBeforeWriteHook(transformed, context);
        if (flushed) {
          // Payload hooks still run, but this repair already owns a persisted call ID.
          const canonical =
            flushed.message.role === "toolResult"
              ? rewriteToolResultIds({ message: flushed.message, resolveId: () => id })
              : flushed.message;
          yield* appendMessageAndCacheTranscriptSeq(
            yield* boundForPersistence(canonical),
            context,
            {
              invalidateSerializedPrefixCache:
                persistedSynthetic !== synthetic ||
                toolResultTransformerMayMutate ||
                canonical !== flushed.message ||
                flushed.changed,
            },
          );
        }
      }
    }
    pending.clear();
  }
  const flushPendingToolResults = () =>
    runSync(flushPendingToolResultsOperation(captureMessageContext()));
  const flushPendingToolResultsAsync = (stoppedRunText?: string) => {
    const context = captureMessageContext();
    return withSessionManagerAppend(sessionManager, () =>
      runAsync(flushPendingToolResultsOperation(context, stoppedRunText)),
    );
  };

  function* guardedAppend(
    message: AgentMessage,
    context: MessageWriteContext,
    callerOptions?: AppendMessageOptions,
  ): GuardOperation<string | undefined> {
    const callerInvalidatesCache = callerOptions?.invalidateSerializedPrefixCache === true;
    // Publish the owning run before storage clones the message or hooks project it.
    // Already-admitted immutable replay messages retain their recorded envelope.
    if (
      (message.role === "assistant" || message.role === "toolResult") &&
      !Object.isFrozen(message)
    ) {
      Object.assign(message, attachSessionTranscriptRunId(message, context.runId));
    }
    let nextMessage = message;
    if (message.role === "assistant") {
      // The live run answers every call, including unknown tool names, and keeps it in
      // provider history. Replay applies the tool allowlist once results are known.
      const sanitized = sanitizeToolCallInputs([message]);
      if (sanitized.length === 0) {
        if (pending.size > 0) {
          yield* flushPendingToolResultsOperation(context);
        }
        return undefined;
      }
      nextMessage = sanitized[0]!;
    }
    if (nextMessage.role === "toolResult") {
      const id = extractToolResultId(nextMessage);
      const toolName = id ? pending.get(id) : undefined;
      const normalizedToolResult = normalizePersistedToolResultName(
        nextMessage,
        toolName,
        id ?? undefined,
      );
      // Write hooks see compact details but the whole text: the text bound runs once, after
      // them, so a result recorded without the live bound keeps its full text in a file.
      const persistedToolResult = persistMessage(normalizedToolResult, context);
      const compacted = capToolResultForPersistence(persistedToolResult, Number.POSITIVE_INFINITY);
      const transformed = persistToolResult(compacted, {
        toolCallId: id ?? undefined,
        toolName,
        isSynthetic: false,
      });
      const persisted = applyBeforeWriteHook(transformed, context);
      if (!persisted) {
        return undefined;
      }
      // A generated missing-result row or a discarded write cannot settle a shell call.
      const key = shellCallResultKey(message, context.runId, id ?? undefined);
      const finalResult = yield* boundForPersistence(persisted.message);
      const accepted =
        key && finalResult.role === "toolResult" && finalResult.toolCallId === id
          ? { ...finalResult, idempotencyKey: key }
          : finalResult;
      return (yield* appendMessageAndCacheTranscriptSeq(
        accepted,
        context,
        {
          invalidateSerializedPrefixCache:
            callerInvalidatesCache ||
            persistedToolResult !== normalizedToolResult ||
            toolResultTransformerMayMutate ||
            persisted.changed,
        },
        message,
      )).entryId;
    }

    const toolCalls = extractPendingAssistantToolCalls(nextMessage);

    // Interrupting turns clear stale calls even when synthetic results are disabled.
    // When synthetic results are enabled, preserve prior calls during parallel
    // assistant appends so replay repair can order late results.
    if (
      pending.size > 0 &&
      clearsPendingToolCalls(nextMessage, toolCalls, allowSyntheticToolResults, pendingResponseIds)
    ) {
      yield* flushPendingToolResultsOperation(context);
    }

    if (nextMessage.role === "user" && context.nextUserMessagePersistence === "runtime") {
      context.nextUserMessagePersistence = "normal";
      // Publish attribution on the live message too; cold replay must keep the same model prefix.
      Object.assign(nextMessage, { provenance: { kind: "internal_system" }, display: false });
    }
    const transformedMessage = persistMessage(nextMessage, context);
    const finalWrite = applyBeforeWriteHook(transformedMessage, context);
    if (!finalWrite) {
      if (transformedMessage.role === "user") {
        context.onUserMessageBlocked?.(transformedMessage);
      }
      return undefined;
    }
    const finalMessage = finalWrite.message;
    if (
      finalMessage.role === "assistant" &&
      toolCalls.length === 0 &&
      context.suppressTranscriptOnlyAssistantPersistence === true
    ) {
      return undefined;
    }
    if (
      finalMessage.role === "assistant" &&
      context.assistantErrorTranscript &&
      finalMessage.stopReason === "error"
    ) {
      context.assistantErrorTranscript.record(message);
    }
    if (finalMessage.role === "user") {
      const suppress = context.nextUserMessagePersistence === "suppress";
      context.nextUserMessagePersistence = "normal";
      if (suppress) {
        void context.onUserMessagePersistenceSuppressed?.(finalMessage);
        return undefined;
      }
    }
    const {
      anchor,
      appended,
      entryId: result,
      message: persistedMessage,
      sessionTarget,
    } = yield* appendMessageAndCacheTranscriptSeq(
      finalMessage,
      context,
      {
        invalidateSerializedPrefixCache:
          callerInvalidatesCache || transformedMessage !== nextMessage || finalWrite.changed,
      },
      message,
    );

    if (finalMessage.role === "user" && persistedMessage.role === "user") {
      void context.onUserMessagePersisted?.(finalMessage, {
        ...(anchor ? { anchor } : {}),
        appended,
        entryId: result,
        persistedMessage,
        ...(sessionTarget ? { sessionTarget } : {}),
      });
    }

    return result;
  }

  // Retained third-party synchronous adapter; bundled runtime uses the awaited guard below.
  sessionManager.appendMessage = ((message, options) => {
    const context = captureMessageContext();
    prepareSessionManagerSync("appendMessage", sessionManager.getSessionTarget(), sessionManager);
    return runSync(guardedAppend(message, context, options));
  }) as SessionManager["appendMessage"];
  sessionManager.appendMessageAsync = (message, options) => {
    const context = captureMessageContext();
    return withSessionManagerAppend(sessionManager, () =>
      runAsync(guardedAppend(message, context, options)),
    );
  };
  sessionManager.appendCompaction = guardedAppendCompaction;
  sessionManager.appendCompactionAsync = guardedAppendCompactionAsync;

  return {
    hasPendingToolResults: () => pending.size > 0,
    flushPendingToolResults,
    flushPendingToolResultsAsync,
    clearPendingToolResults: () => pending.clear(),
    getPendingIds: () => Array.from(pending.keys()),
  };
}
