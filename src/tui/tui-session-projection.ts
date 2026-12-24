import {
  createSessionProjection,
  readSessionMessageIdentity,
  readSessionMessageSequence,
  reduceSessionProjection,
  type SessionProjectionEvent,
  type SessionProjectionRunStatus,
  type SessionProjectionScope,
  type SessionProjectionState,
} from "../../packages/gateway-client/src/session-projection.js";
import { agentSessionKeysMatchByRequestKey } from "../routing/session-key.js";
import {
  readPrivateCommandDisplay,
  removePrivateCommandDisplay,
  retainPrivateCommandEntries,
} from "../shared/private-command-display.js";
import { extractTextFromMessage, isTuiAssistantAttachmentBlock } from "./tui-formatters.js";
import type {
  ChatEvent,
  SessionChangedEvent,
  SessionMessageEvent,
  TuiStateAccess,
} from "./tui-types.js";

export function hasDisplayableTuiSessionFinal(event: ChatEvent, showThinking: boolean): boolean {
  if (typeof event.errorMessage === "string" && event.errorMessage.trim()) {
    return true;
  }
  if (!event.message) {
    return false;
  }
  return extractTextFromMessage(event.message, { includeThinking: showThinking }).trim().length > 0;
}

export function isIdentityOnlyTuiSessionInvalidation(event: SessionChangedEvent): boolean {
  if (event.phase !== "message") {
    return false;
  }
  const changed = event as SessionChangedEvent & {
    message?: unknown;
    messageId?: unknown;
    messageSeq?: unknown;
  };
  return (
    changed.message === undefined &&
    !(typeof changed.messageId === "string" && changed.messageId.trim().length > 0) &&
    !(
      typeof changed.messageSeq === "number" &&
      Number.isSafeInteger(changed.messageSeq) &&
      changed.messageSeq > 0
    ) &&
    !(typeof event.runId === "string" && event.runId.trim().length > 0) &&
    !(typeof event.clientRunId === "string" && event.clientRunId.trim().length > 0)
  );
}

export function readTuiSessionProjectionScope(
  state: Pick<
    TuiStateAccess,
    "currentSessionKey" | "currentAgentId" | "currentSessionId" | "sessionInfo"
  >,
): SessionProjectionScope {
  return {
    sessionKey: state.currentSessionKey,
    agentId: state.currentAgentId,
    ...(state.currentSessionId ? { sessionId: state.currentSessionId } : {}),
    ...(state.sessionInfo?.lifecycleRevision
      ? { lifecycleRevision: state.sessionInfo.lifecycleRevision }
      : {}),
  };
}

function isSameTuiSessionProjectionScope(
  current: SessionProjectionScope,
  scope: SessionProjectionScope,
): boolean {
  return (
    agentSessionKeysMatchByRequestKey(current.sessionKey, scope.sessionKey) &&
    current.agentId === scope.agentId &&
    (current.sessionId === scope.sessionId ||
      (current.sessionId === undefined && scope.sessionId !== undefined))
  );
}

function createRotatedTuiSessionProjection(
  current: SessionProjectionState,
  scope: SessionProjectionScope,
): SessionProjectionState {
  const pendingEntries = current.entries.filter((entry) => entry.pending);
  if (pendingEntries.length === 0) {
    return createSessionProjection(scope);
  }
  return {
    ...createSessionProjection(scope),
    entries: pendingEntries,
    messages: pendingEntries.map((entry) => entry.message),
    runs: current.runs,
  };
}

export function getTuiSessionProjection(state: TuiStateAccess): SessionProjectionState {
  const scope = readTuiSessionProjectionScope(state);
  const current = state.sessionProjection;
  if (current && isSameTuiSessionProjectionScope(current.scope, scope)) {
    if (current.scope.lifecycleRevision === scope.lifecycleRevision) {
      if (
        current.scope.sessionKey === scope.sessionKey &&
        current.scope.sessionId === scope.sessionId
      ) {
        return current;
      }
      const projection = { ...current, scope: { ...current.scope, ...scope } };
      state.sessionProjection = projection;
      return projection;
    }
    if (current.scope.lifecycleRevision !== undefined && scope.lifecycleRevision !== undefined) {
      const projection = createRotatedTuiSessionProjection(current, scope);
      state.sessionProjection = projection;
      return projection;
    }
  }
  const projection = createSessionProjection(scope);
  state.sessionProjection = projection;
  return projection;
}

export function reduceTuiSessionProjection(
  state: TuiStateAccess,
  event: SessionProjectionEvent,
): SessionProjectionState {
  const previous = getTuiSessionProjection(state);
  let projection = reduceSessionProjection(previous, event);
  if (event.type !== "sessionReset" && projection.entries !== previous.entries) {
    const entries = retainPrivateCommandEntries(previous.entries, projection.entries);
    if (entries !== projection.entries) {
      projection = { ...projection, entries, messages: entries.map((entry) => entry.message) };
    }
  }
  state.sessionProjection = projection;
  return projection;
}

export function retireTuiPrivateCommandDisplay(state: TuiStateAccess): Map<string, string> {
  const projection = getTuiSessionProjection(state);
  const displays = new Map<string, string>();
  const retire = (message: unknown, runId?: string | null) => {
    const display = readPrivateCommandDisplay(message);
    if (display && runId) {
      displays.set(runId, display.text);
    }
    return removePrivateCommandDisplay(message);
  };
  const entries = projection.entries.map((entry) => ({
    ...entry,
    message: retire(entry.message, entry.identity?.runId ?? entry.identity?.id),
  }));
  const runs = Object.fromEntries(
    Object.entries(projection.runs).map(([runId, run]) => {
      const terminal = run.inferredSnapshotTerminal;
      return [
        runId,
        {
          ...run,
          message: retire(run.message, runId),
          ...(terminal
            ? {
                inferredSnapshotTerminal: {
                  ...terminal,
                  entry: { ...terminal.entry, message: retire(terminal.entry.message, runId) },
                },
              }
            : {}),
        },
      ];
    }),
  );
  state.sessionProjection = {
    ...projection,
    entries,
    messages: entries.map((entry) => entry.message),
    runs,
  };
  return displays;
}

export function projectTuiSessionMessage(
  state: TuiStateAccess,
  event: SessionMessageEvent,
  unboundDisplayedRunIds: readonly string[],
): string | undefined {
  const identity = readSessionMessageIdentity(event.message, event);
  if (
    !identity ||
    (identity.isImported &&
      !identity.externalSource &&
      readSessionMessageSequence(event.message) === null)
  ) {
    return undefined;
  }
  const assistantMessageId =
    identity.role === "assistant" && !identity.isImported ? (identity.id ?? undefined) : undefined;
  const authoritativeRunId = assistantMessageId
    ? (identity.runId ??
      event.clientRunId ??
      state.activeChatRunId ??
      (unboundDisplayedRunIds.length === 1 ? unboundDisplayedRunIds[0] : undefined))
    : undefined;
  reduceTuiSessionProjection(state, {
    type: "messagePersisted",
    message: event.message,
    envelope: authoritativeRunId ? { ...event, runId: authoritativeRunId } : event,
    scope: readTuiSessionProjectionScope(state),
  });
  return authoritativeRunId;
}

export function projectTuiSessionFinal(
  state: TuiStateAccess,
  event: ChatEvent,
  finalText: string,
  hasStreamedText: boolean,
): void {
  if (
    state.sessionProjection?.runs[event.runId]?.stopReason === "error" ||
    (!hasStreamedText &&
      !hasDisplayableTuiSessionFinal({ ...event, errorMessage: undefined }, state.showThinking))
  ) {
    return;
  }
  const source =
    event.message && typeof event.message === "object" && !Array.isArray(event.message)
      ? (event.message as Record<string, unknown>)
      : {};
  const attachments = Array.isArray(source.content)
    ? source.content.filter(isTuiAssistantAttachmentBlock)
    : [];
  reduceTuiSessionProjection(state, {
    type: "messagePersisted",
    message: {
      ...source,
      role: "assistant",
      content: attachments.length ? [{ type: "text", text: finalText }, ...attachments] : finalText,
    },
    envelope: { runId: event.runId },
    scope: readTuiSessionProjectionScope(state),
  });
}

export function isFailedTuiRunStatus(status: SessionProjectionRunStatus | undefined): boolean {
  return status === "aborted" || status === "error" || status === "timeout";
}
