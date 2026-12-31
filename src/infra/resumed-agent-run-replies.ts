import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const RESUMED_REPLY_TTL_MS = 10 * 60_000;

type ResumedReplies = {
  replies: Map<string, { payloads: unknown[]; at: number }>;
  waiters: Map<string, Set<() => void>>;
};

const state = resolveGlobalSingleton<ResumedReplies>(
  Symbol.for("openclaw.resumedAgentRunReplies"),
  () => ({ replies: new Map(), waiters: new Map() }),
  (current) => {
    current.replies.clear();
    const waiters = Array.from(current.waiters.values()).flatMap((set) => Array.from(set));
    current.waiters.clear();
    for (const waiter of waiters) {
      waiter();
    }
  },
);

export function recordResumedAgentRunReply(runId: string, payloads: readonly unknown[]) {
  const at = Date.now();
  for (const [key, reply] of state.replies) {
    if (at - reply.at > RESUMED_REPLY_TTL_MS) {
      state.replies.delete(key);
    }
  }
  state.replies.set(runId, { payloads: Array.from(payloads), at });
  for (const waiter of state.waiters.get(runId) ?? []) {
    waiter();
  }
}

const collected = new Set<Set<string>>();

const collectorOf = (runId: string) => [...collected].find((runs) => runs.has(runId));

/** The answer to this paused run goes to whoever asked for it, not to the chat's channel. */
export function collectRunAnswer(runId: string): () => void {
  const runs = new Set([runId]);
  collected.add(runs);
  return () => collected.delete(runs);
}

/** The turn that continues a collected run is collected too, in case it pauses again. */
export function continueCollecting(resumesRunId: string, runId: string): void {
  collectorOf(resumesRunId)?.add(runId);
}

export function isRunAnswerCollected(runId: string | undefined): boolean {
  return runId !== undefined && collectorOf(runId) !== undefined;
}

export function readResumedAgentRunReply(runId: string): unknown[] | undefined {
  const reply = state.replies.get(runId);
  return reply && Date.now() - reply.at <= RESUMED_REPLY_TTL_MS ? reply.payloads : undefined;
}

export function forgetResumedAgentRunReply(runId: string) {
  state.replies.delete(runId);
}

export function onResumedAgentRunReply(runId: string, waiter: () => void): () => void {
  const waiters = state.waiters.get(runId) ?? new Set<() => void>();
  waiters.add(waiter);
  state.waiters.set(runId, waiters);
  return () => {
    waiters.delete(waiter);
    if (waiters.size === 0) {
      state.waiters.delete(runId);
    }
  };
}
