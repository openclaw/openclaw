import { isDeepStrictEqual } from "node:util";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isHeartbeatOkResponse } from "../../auto-reply/heartbeat-filter.js";
import {
  ASSISTANT_DISPLAY_CONTENT_FIELD,
  projectAssistantDisplayContent,
} from "../../shared/assistant-display-content.js";
import { isSilentAssistantTranscriptMessage } from "../../shared/chat-message-content.js";
import {
  isAcpDeliveryDuplicateAssistantMessage,
  isAcpDeliveryRepostCandidate,
} from "../../shared/transcript-only-openclaw-assistant.js";
import { isHiddenChatMessage } from "./session-history-hidden-message.js";
import {
  asRoleContentMessage,
  isDroppedAssistantHistoryMessage,
  isHeartbeatHistoryReply,
  prepareTranscriptHistoryDisplay,
} from "./session-history-visibility.js";
import type {
  SessionLifecycleRevisionExpectation,
  SessionTranscriptTurnExpectedState,
  SessionTranscriptTurnLifecyclePatch,
} from "./session-transcript-turn-lifecycle.types.js";
import type { SqliteSessionTurnOptions } from "./session-turn.types.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

export function buildSessionTranscriptTurnExpectedState(
  entry: SessionEntry,
): SessionTranscriptTurnExpectedState {
  return {
    abortedLastRun: entry.abortedLastRun,
    status: entry.status,
  };
}

export function adoptCommittedTranscriptTurnWriter(
  working: SessionEntry | undefined,
  committed: SessionEntry | undefined,
): void {
  if (!working || !committed || working.sessionId !== committed.sessionId) {
    return;
  }
  working.lifecycleRevision = committed.lifecycleRevision;
  working.activeWriterRunId = committed.activeWriterRunId;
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
        // Recovery clears this flag and a run start writes false; both mean "not aborted".
        (selected.entry.abortedLastRun ?? false) === (expectedState.abortedLastRun ?? false) &&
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
      if (isDroppedAssistantHistoryMessage(message)) {
        continue;
      }
      if (
        previousTranscriptMessage?.role === "user" &&
        isHeartbeatHistoryReply(
          asRoleContentMessage(prepareTranscriptHistoryDisplay(previousTranscriptMessage)),
          prepareTranscriptHistoryDisplay(message),
        )
      ) {
        previousTranscriptMessage = message;
        continue;
      }
      if (
        isAcpDeliveryRepostCandidate(message) &&
        isAcpDeliveryDuplicateAssistantMessage(
          prepareTranscriptHistoryDisplay(message),
          previousTranscriptMessage && prepareTranscriptHistoryDisplay(previousTranscriptMessage),
        )
      ) {
        previousTranscriptMessage = message;
        continue;
      }
    }
    if (message?.role === "user") {
      hasVisibleAppendedMessage ||= !isHiddenChatMessage(prepareTranscriptHistoryDisplay(message));
    } else if (!message || message.display !== false) {
      const { [ASSISTANT_DISPLAY_CONTENT_FIELD]: _, ...modelMessage } = message ?? {};
      hasVisibleAppendedMessage ||=
        !message ||
        [modelMessage, projectAssistantDisplayContent(message)].some((candidate) => {
          if (isSilentAssistantTranscriptMessage(candidate)) {
            return false;
          }
          const display = prepareTranscriptHistoryDisplay(candidate);
          return (
            display.role !== "assistant" ||
            !isHeartbeatOkResponse({ ...display, role: display.role })
          );
        });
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
    ...(touchActivityAt > 0
      ? { lastActivityAt: Math.max(params.currentEntry.lastActivityAt ?? 0, touchActivityAt) }
      : {}),
  };
}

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
    if (initialEntry) {
      return selected ? undefined : initialEntry;
    }
    return sessionMatchesExpectedTranscriptTurn(selected, options) ? selected.entry : undefined;
  };
  return { initialEntry, resolveExpectedEntry };
}
