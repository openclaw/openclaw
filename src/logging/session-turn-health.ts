import {
  getInternalDiagnosticEventSequence,
  onInternalDiagnosticEvent,
  type DiagnosticEventPayload,
} from "../infra/diagnostic-events.js";

type Turn = { at: number; seq: number; failed: boolean; durationMs?: number };
type Event = Extract<
  DiagnosticEventPayload,
  { type: "run.completed" | "harness.run.error" | "message.processed" }
>;

export class SessionTurnHealthWindow {
  private readonly turns = new Map<string, Turn>();

  constructor(private readonly capacity = 4096) {}

  terminal(runId: string, turn: Turn) {
    if (!runId) {
      return;
    }
    const previous = this.turns.get(runId);
    if (previous && previous.seq > turn.seq) {
      return;
    }
    this.turns.delete(runId);
    this.turns.set(runId, turn);
    if (this.turns.size > this.capacity) {
      const oldest = this.turns.keys().next();
      if (!oldest.done) {
        this.turns.delete(oldest.value);
      }
    }
  }

  record(event: Event) {
    const id = event.runId;
    if (!id) {
      return;
    }
    const prior = this.turns.get(id);
    if (
      event.type === "message.processed" &&
      event.outcome !== "error" &&
      (event.outcome !== "completed" || !prior || prior.failed || prior.durationMs === undefined)
    ) {
      return;
    }
    const failed =
      event.type === "harness.run.error" ||
      event.outcome === "error" ||
      (prior?.failed === true && event.outcome !== "completed");
    this.terminal(id, {
      at: event.ts,
      seq: event.seq,
      failed,
      durationMs:
        !failed && event.outcome === "completed"
          ? (event.durationMs ?? prior?.durationMs)
          : undefined,
    });
  }

  snapshot(now: number) {
    let turnErrors = 0;
    const durations: number[] = [];
    for (const [id, turn] of this.turns) {
      if (turn.at <= now - 300_000) {
        this.turns.delete(id);
      } else if (turn.failed) {
        turnErrors++;
      } else if (
        turn.durationMs !== undefined &&
        Number.isFinite(turn.durationMs) &&
        turn.durationMs >= 0
      ) {
        durations.push(turn.durationMs);
      }
    }
    durations.sort((a, b) => a - b);
    return {
      turnErrors,
      replyLatency: {
        p95Ms: durations[Math.ceil(durations.length * 0.95) - 1] ?? null,
        sampleCount: durations.length,
      },
    };
  }
}

let active: SessionTurnHealthWindow | undefined;
let unsubscribe: (() => void) | undefined;

export function startSessionTurnHealth() {
  if (unsubscribe) {
    return;
  }
  const window = new SessionTurnHealthWindow();
  const after = getInternalDiagnosticEventSequence();
  active = window;
  unsubscribe = onInternalDiagnosticEvent(
    (event, metadata) => {
      if (
        event.seq > after &&
        (metadata.trusted || metadata.internal) &&
        (event.type === "run.completed" ||
          event.type === "harness.run.error" ||
          event.type === "message.processed")
      ) {
        window.record(event);
      }
    },
    {
      include: ["run.completed", "harness.run.error", "message.processed"],
      includePromptStats: false,
    },
  );
}

export function stopSessionTurnHealth() {
  unsubscribe?.();
  unsubscribe = undefined;
  active = undefined;
}

export function recordResolvedSessionTurn(runId: string, failed: boolean, durationMs?: number) {
  active?.terminal(runId, {
    at: Date.now(),
    seq: getInternalDiagnosticEventSequence() + 0.5,
    failed,
    durationMs,
  });
}

export function readSessionTurnHealth() {
  return (
    active?.snapshot(Date.now()) ?? { turnErrors: 0, replyLatency: { p95Ms: null, sampleCount: 0 } }
  );
}
