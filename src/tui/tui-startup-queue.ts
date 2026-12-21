import { normalizeAgentId } from "../routing/session-key.js";

export type QueuedStartupSubmit = {
  text: string;
  sessionKey: string;
  agentId: string;
};

export type StartupSubmitTakeResult =
  | { kind: "empty" }
  | { kind: "dispatch"; entry: QueuedStartupSubmit }
  | { kind: "mismatch"; entry: QueuedStartupSubmit };

export function createTuiStartupSubmitQueue() {
  let queued: QueuedStartupSubmit | null = null;

  return {
    enqueue(entry: QueuedStartupSubmit): boolean {
      if (queued !== null) {
        return false;
      }
      queued = {
        text: entry.text,
        sessionKey: entry.sessionKey,
        agentId: normalizeAgentId(entry.agentId),
      };
      return true;
    },
    hasPending(): boolean {
      return queued !== null;
    },
    peek(): QueuedStartupSubmit | null {
      return queued;
    },
    cancel(): QueuedStartupSubmit | null {
      const current = queued;
      queued = null;
      return current;
    },
    takeForDispatch(target: { sessionKey: string; agentId: string }): StartupSubmitTakeResult {
      const current = queued;
      if (!current) {
        return { kind: "empty" };
      }
      queued = null;
      if (
        current.sessionKey === target.sessionKey &&
        current.agentId === normalizeAgentId(target.agentId)
      ) {
        return { kind: "dispatch", entry: current };
      }
      return { kind: "mismatch", entry: current };
    },
  };
}
