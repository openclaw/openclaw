import { isDeepStrictEqual } from "node:util";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isHeartbeatOkResponse } from "../../auto-reply/heartbeat-filter.js";
import { projectAssistantDisplayContent } from "../../shared/assistant-display-content.js";
import { isSilentAssistantTranscriptMessage } from "../../shared/chat-message-content.js";
import { isAcpDeliveryDuplicateAssistantMessage } from "../../shared/transcript-only-openclaw-assistant.js";
import type {
  SessionLifecycleRevisionExpectation,
  SessionTranscriptTurnExpectedState,
  SessionTranscriptTurnLifecyclePatch,
} from "./session-transcript-turn-lifecycle.types.js";
import type { SqliteSessionTurnOptions } from "./session-turn.types.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

/** Capture ordinary transcript admission state; execution authority remains live. */
export function buildSessionTranscriptTurnExpectedState(
  entry: SessionEntry,
): SessionTranscriptTurnExpectedState {
  return {
    abortedLastRun: entry.abortedLastRun,
    status: entry.status,
  };
}

export function sessionMatchesExpectedTranscriptTurn<T extends { entry: SessionEntry }>(
  selected: T | undefined,
  expected: {
    expectedLifecycleRevision?: SessionLifecycleRevisionExpectation;
    expectedWriterRunId?: SessionTranscriptTurnExpectedState["expectedWriterRunId"];
    expectedOwner?: Pick<SessionEntry, "lifecycleRevision" | "activeWriterRunId">;
    expectedSessionState?: SessionTranscriptTurnExpectedState;
    expectedSessionId: string;
  },
): selected is T {
  const expectedState = expected.expectedSessionState;
  return Boolean(
    selected &&
    selected.entry.sessionId === expected.expectedSessionId &&
    (expected.expectedLifecycleRevision === undefined ||
      selected.entry.lifecycleRevision === (expected.expectedLifecycleRevision ?? undefined)) &&
    (expected.expectedWriterRunId === undefined ||
      selected.entry.activeWriterRunId === expected.expectedWriterRunId) &&
    (expected.expectedOwner === undefined ||
      (selected.entry.lifecycleRevision === expected.expectedOwner.lifecycleRevision &&
        selected.entry.activeWriterRunId === expected.expectedOwner.activeWriterRunId)) &&
    (expectedState === undefined ||
      ((expectedState.pendingShellCall === undefined ||
        (selected.entry.pendingShellCalls?.runId === expectedState.pendingShellCall.runId &&
          selected.entry.pendingShellCalls.calls.some(
            (call) => call.key === expectedState.pendingShellCall?.key,
          ))) &&
        selected.entry.abortedLastRun === expectedState.abortedLastRun &&
        (expectedState.pendingFinalDelivery === undefined ||
          isDeepStrictEqual(
            selected.entry.pendingFinalDelivery,
            expectedState.pendingFinalDelivery ?? undefined,
          )) &&
        selected.entry.status === expectedState.status)),
  );
}

export function buildExpectedTranscriptTurnSessionPatch(params: {
  appendedMessages: readonly { appended: boolean; message?: unknown }[];
  currentEntry: SessionEntry;
  expectedSessionState?: SessionTranscriptTurnExpectedState;
  previousTranscriptMessage?: Record<string, unknown>;
  sessionLifecyclePatch?: SessionTranscriptTurnLifecyclePatch;
  touchSessionEntry?: boolean;
}): Partial<SessionEntry> {
  let lastSubmittedModel: SessionEntry["lastSubmittedModel"];
  for (const append of params.appendedMessages) {
    const message = append.appended ? asOptionalRecord(append.message) : undefined;
    if (
      message?.role !== "user" ||
      message.display === false ||
      message.excludeFromContext === true ||
      (message.provenance && asOptionalRecord(message.provenance)?.kind !== "external_user")
    ) {
      continue;
    }
    const metadata = asOptionalRecord(message["__openclaw"]);
    if (metadata?.lateMedia === true || metadata?.beforeAgentRunBlocked !== undefined) {
      continue;
    }
    const selection = asOptionalRecord(metadata?.modelSelection);
    if (
      typeof selection?.provider === "string" &&
      selection.provider &&
      typeof selection.model === "string" &&
      selection.model
    ) {
      lastSubmittedModel = { provider: selection.provider, model: selection.model };
    }
  }
  const hasAppendedMessage = params.appendedMessages.some((message) => message.appended);
  let previousTranscriptMessage = params.previousTranscriptMessage;
  let hasVisibleAppendedMessage = false;
  for (const append of params.appendedMessages) {
    const message = asOptionalRecord(append.message);
    if (!append.appended) {
      continue;
    }
    if (message) {
      const projected = projectAssistantDisplayContent(message);
      const previousProjected = previousTranscriptMessage
        ? projectAssistantDisplayContent(previousTranscriptMessage)
        : undefined;
      // History drops an ACP delivery that repeats the row before it; the unread stamp
      // follows the same disposition so the sidebar never points at an invisible row.
      if (isAcpDeliveryDuplicateAssistantMessage(projected, previousProjected)) {
        previousTranscriptMessage = message;
        continue;
      }
    }
    if (!message || message.display !== false) {
      // Model history and chat display can disagree: a queued media supplement keeps an
      // empty model content array while its attachments stay visible in chat. Count the
      // row when either representation is visible; require both to hide it.
      hasVisibleAppendedMessage ||=
        !message ||
        [message, projectAssistantDisplayContent(message)].some(
          (candidate) =>
            !isSilentAssistantTranscriptMessage(candidate) &&
            // Heartbeat acknowledgements are hidden from history projection; they must not
            // make an already-read session point at a message the transcript cannot show.
            !isHeartbeatOkResponse(candidate as { role: string; content?: unknown }),
        );
    }
    previousTranscriptMessage = message ?? previousTranscriptMessage;
  }
  const acceptedMessage =
    hasAppendedMessage ||
    (params.expectedSessionState !== undefined &&
      params.appendedMessages.some((message) => !message.appended));
  const touchUpdatedAt = params.touchSessionEntry === true && hasAppendedMessage ? Date.now() : 0;
  const touchActivityAt =
    params.touchSessionEntry === true && hasVisibleAppendedMessage ? touchUpdatedAt : 0;
  return {
    ...(acceptedMessage ? params.sessionLifecyclePatch : undefined),
    ...(lastSubmittedModel &&
    (lastSubmittedModel.provider !== params.currentEntry.lastSubmittedModel?.provider ||
      lastSubmittedModel.model !== params.currentEntry.lastSubmittedModel?.model)
      ? { lastSubmittedModel }
      : {}),
    ...(touchUpdatedAt > 0
      ? {
          updatedAt: Math.max(
            params.currentEntry.updatedAt ?? 0,
            params.sessionLifecyclePatch?.updatedAt ?? 0,
            touchUpdatedAt,
          ),
        }
      : {}),
    // A visible fresh append is conversation activity, so its unread stamp must
    // commit with the transcript instead of a second write that could fail after
    // the transcript landed. Hidden bookkeeping (private completions, delivery
    // mirrors) keeps the previous activity timestamp: it has no visible message.
    ...(touchActivityAt > 0
      ? { lastActivityAt: Math.max(params.currentEntry.lastActivityAt ?? 0, touchActivityAt) }
      : {}),
  };
}

/** Prepare the shared entry-selection policy without opening a database. */
export function prepareSessionTranscriptTurnEntry(options: SqliteSessionTurnOptions) {
  const initialEntry = options.initialSessionEntry
    ? structuredClone(options.initialSessionEntry)
    : undefined;
  if (
    initialEntry &&
    (initialEntry.sessionId !== options.expectedSessionId ||
      options.expectedLifecycleRevision !== undefined ||
      options.expectedWriterRunId !== undefined ||
      options.expectedSessionState !== undefined)
  ) {
    throw new Error(
      "Session initialization requires its new identity and no existing writer state.",
    );
  }
  const resolveExpectedEntry = (selected: { entry: SessionEntry } | undefined) => {
    if (
      options.selectedSessionId !== undefined &&
      ((selected?.entry.sessionId ?? null) !== options.selectedSessionId ||
        selected?.entry.lifecycleRevision !== (options.selectedLifecycleRevision ?? undefined))
    ) {
      return undefined;
    }
    // A prepared creation cannot adopt a row that appeared while admission was awaiting work.
    if (initialEntry) {
      return selected ? undefined : initialEntry;
    }
    return sessionMatchesExpectedTranscriptTurn(selected, options) ? selected.entry : undefined;
  };
  return { initialEntry, resolveExpectedEntry };
}
