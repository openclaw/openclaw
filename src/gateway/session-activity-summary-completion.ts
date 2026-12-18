import type { SessionActivitySummary } from "../config/sessions/activity-summary.js";
import type { SessionEntry } from "../config/sessions/types.js";

type PreparedActivitySummary = { summary: SessionActivitySummary; signal: AbortSignal };

export type SessionActivitySummaryCompletion = {
  take(): PreparedActivitySummary | undefined;
  committed(entry: SessionEntry): void;
  release(): void;
};

export type PendingSessionActivitySummaryCompletion = SessionActivitySummaryCompletion & {
  markTerminal(): void;
  offer(summary: PreparedActivitySummary): Promise<SessionEntry | undefined> | undefined;
};

export function beginActivitySummaryCompletion(owner: {
  completion?: PendingSessionActivitySummaryCompletion;
}): SessionActivitySummaryCompletion {
  owner.completion?.release();
  let summary: PreparedActivitySummary | undefined;
  let settle: ((entry: SessionEntry | undefined) => void) | undefined;
  let closed = false;
  let terminal = false;
  const completion: PendingSessionActivitySummaryCompletion = {
    markTerminal() {
      terminal = true;
    },
    offer(value) {
      if (closed || !terminal) {
        return undefined;
      }
      summary = value;
      return new Promise((resolve) => {
        settle = resolve;
      });
    },
    take() {
      closed = true;
      return summary;
    },
    committed(entry) {
      settle?.(entry);
      settle = undefined;
    },
    release() {
      closed = true;
      if (owner.completion === completion) {
        owner.completion = undefined;
      }
      settle?.(undefined);
      settle = undefined;
    },
  };
  owner.completion = completion;
  return completion;
}
