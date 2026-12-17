import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const steps = [
  "openclaw-trajectory-flush",
  "embedded-abort-settle",
  "sessions_yield-abort-settle",
  "embedded-tool-preparation",
  "bundle-mcp-retire",
  "transport-lease-dispose",
  "context-engine-dispose",
  "context-engine-turn-settlement",
  "memory-search-managers",
  "cron-script-mcp-retire",
  "other",
] as const;

const maxStarts = 256;
function createStep() {
  return {
    pending: 0,
    starts: new Set<{ at: number }>(),
    overflow: 0,
    overflowStart: 0,
    timeouts: 0,
    success: 0,
    rejection: 0,
  };
}

function createMetrics() {
  const byStep = new Map<string, ReturnType<typeof createStep>>();
  for (const step of steps) {
    byStep.set(step, createStep());
  }
  return {
    subscribers: 0,
    byStep,
    transcript_drain: { sessions: 0, messages: 0 },
    streaming_idle: { sessions: 0, messages: 0 },
  };
}

const state = resolveGlobalSingleton<{ metrics?: ReturnType<typeof createMetrics> }>(
  Symbol.for("openclaw.agentCleanupMetrics"),
  () => ({}),
);

export function beginCleanupStep(step: string) {
  const metrics = state.metrics;
  if (!metrics) {
    return undefined;
  }
  const counts = metrics.byStep.get(step) ?? metrics.byStep.get("other")!;
  counts.pending++;
  const start = { at: performance.now() };
  if (counts.starts.size === maxStarts) {
    if (counts.overflow++ === 0) {
      counts.overflowStart = start.at;
    }
    return { counts, start: undefined };
  }
  counts.starts.add(start);
  return { counts, start };
}

export function finishCleanupStep(
  ticket: ReturnType<typeof beginCleanupStep>,
  late?: "success" | "rejection",
) {
  if (!ticket) {
    return;
  }
  const { counts, start } = ticket;
  counts.pending--;
  if (start === undefined) {
    counts.overflow--;
  } else {
    counts.starts.delete(start);
  }
  if (late) {
    counts[late]++;
  }
}

export function beginTranscriptWait(
  reason: "transcript_drain" | "streaming_idle",
  messages: number,
) {
  const counts = state.metrics?.[reason];
  if (!counts) {
    return undefined;
  }
  counts.sessions++;
  counts.messages += messages;
  return () => {
    counts.sessions--;
    counts.messages -= messages;
  };
}

export function collectAgentCleanupMetrics() {
  const metrics = (state.metrics ??= createMetrics());
  metrics.subscribers++;
  let stopped = false;
  return {
    read: () => {
      if (stopped) {
        return undefined;
      }
      const now = performance.now();
      return {
        steps: Array.from(metrics.byStep, ([step, counts]) => {
          const { pending, timeouts, success, rejection, starts, overflow, overflowStart } = counts;
          const oldest = Math.min(
            starts.values().next().value?.at ?? now,
            overflow ? overflowStart : now,
          );
          return {
            step,
            pending,
            timeouts,
            success,
            rejection,
            oldestSeconds: (now - oldest) / 1000,
          };
        }),
        waits: [
          { reason: "transcript_drain", ...metrics.transcript_drain },
          { reason: "streaming_idle", ...metrics.streaming_idle },
        ],
      };
    },
    stop: () => {
      if (!stopped) {
        stopped = true;
        if (--metrics.subscribers === 0) {
          state.metrics = undefined;
        }
      }
    },
  };
}
