import { normalizeAgentId } from "../routing/session-key.js";
import type { TuiPendingImageAttachment } from "./tui-image-attachments.js";

export type QueuedStartupSubmit = {
  text: string;
  sessionKey: string;
  agentId: string;
  sessionGenerationSignal?: AbortSignal;
  attachments?: readonly TuiPendingImageAttachment[];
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
        ...entry,
        agentId: normalizeAgentId(entry.agentId),
        ...(entry.attachments !== undefined ? { attachments: [...entry.attachments] } : {}),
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
        !current.sessionGenerationSignal?.aborted &&
        current.sessionKey === target.sessionKey &&
        current.agentId === normalizeAgentId(target.agentId)
      ) {
        return { kind: "dispatch", entry: current };
      }
      return { kind: "mismatch", entry: current };
    },
  };
}
