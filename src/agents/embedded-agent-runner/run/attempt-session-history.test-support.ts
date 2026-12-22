import type { SessionEntry } from "../../sessions/session-manager-types.js";
import {
  sessionManagerReadTranscriptBranch,
  sessionManagerReadToolResultProjectionEntries,
} from "../../sessions/session-manager-view-types.js";
import { persistSessionSystemPrompt } from "../session-prompt-state.js";
import type { prepareEmbeddedAttemptSessionRuntime } from "./attempt-session-runtime-prepare.js";
import type { buildSystemUpdateMessage } from "./runtime-context-prompt.js";

function createCheckpointWriter(entries: SessionEntry[], prefix: string) {
  return async (customType: string, data: unknown) => {
    entries.push({
      type: "custom",
      customType,
      data,
      id: `${prefix}-${entries.length}`,
      parentId: null,
      timestamp: "2026-10-01T00:00:00Z",
    });
  };
}

export function attachHistory(
  sessionManager: object,
  activeSession: object,
  messages?: ReturnType<typeof buildSystemUpdateMessage>[],
) {
  const entries: SessionEntry[] = [];
  const appendCustomEntryAsync = createCheckpointWriter(entries, "marker");
  Object.assign(sessionManager, {
    [sessionManagerReadTranscriptBranch]: () => entries,
    getSessionTarget: () => undefined,
    getSessionId: () => "history-session",
    appendCustomEntryAsync,
  });
  const persist = (runtime: Awaited<ReturnType<typeof prepareEmbeddedAttemptSessionRuntime>>) =>
    persistSessionSystemPrompt(runtime.sessionPromptState, appendCustomEntryAsync);
  const recordUpdate = (update: ReturnType<typeof buildSystemUpdateMessage>) => {
    entries.push({
      type: "custom_message",
      customType: update.customType,
      content: update.content,
      details: update.details,
      display: false,
      id: `update-${entries.length}`,
      parentId: null,
      timestamp: "2026-10-01T00:00:00Z",
    });
  };
  const agentState = { messages: messages ?? [] };
  Object.assign(activeSession, { agent: { state: agentState } });
  if (messages) {
    Object.assign(sessionManager, {
      [sessionManagerReadToolResultProjectionEntries]: () => entries,
    });
    Object.defineProperty(activeSession, "messages", { get: () => agentState.messages });
  }
  return { entries, appendCustomEntryAsync, agentState, persist, recordUpdate };
}
