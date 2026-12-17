import {
  visibleMessageText,
  type ProgressPost,
} from "../agents/embedded-agent-helpers/messaging-dedupe.js";

export function startReplyInput(previous?: { progress: ProgressPost[] }): {
  delivered: boolean;
  progress: ProgressPost[];
} {
  for (const post of previous?.progress.splice(0) ?? []) {
    Object.assign(post, visibleMessageText(""));
  }
  return { delivered: false, progress: [] };
}

export type ReplyOperationActivePhase =
  | "queued"
  | "waiting_for_deferred_maintenance"
  | "waiting_for_global_lane"
  | "preflight_compacting"
  | "memory_flushing"
  | "running";

type ReplyOperationPhase =
  | ReplyOperationActivePhase
  | "completed"
  | "yielded"
  | "failed"
  | "aborted";
export type ReplyOperationResult =
  | { kind: "completed" }
  | { kind: "yielded" }
  | {
      kind: "failed";
      code:
        | "gateway_draining"
        | "command_lane_cleared"
        | "aborted_by_user"
        | "session_corruption_reset"
        | "run_stalled"
        | "run_failed";
      cause?: unknown;
    }
  | {
      kind: "aborted";
      code: "aborted_by_user" | "aborted_for_restart" | "aborted_for_supersession";
    };

export type ReplyOperationObservation = Readonly<{
  abortSignal: AbortSignal;
  result: Exclude<ReplyOperationResult, { kind: "yielded" }> | null;
}>;

export type ReplyOperationState = Readonly<{
  phase: ReplyOperationPhase;
  phaseBeforeGlobalLaneWait?: "queued" | "running";
  phaseBeforeMaintenanceWait?: "queued" | "running";
  result: ReplyOperationResult | null;
  cleared: boolean;
  abortFrozen: boolean;
}>;

export type ReplyOperationEvent =
  | { type: "phase"; phase: ReplyOperationActivePhase }
  | { type: "maintenance-wait" | "maintenance-ready" | "lane-wait" | "lane-ready" }
  | { type: "freeze" | "clear" | "yield" }
  | { type: "result"; result: ReplyOperationResult };

export type ReplyOperationEffect =
  | "activity"
  | "maintenance-wait"
  | "maintenance-ready"
  | "lane-wait"
  | "lane-ready";

export const replyOperationWaitReasons = {
  "maintenance-wait": "deferred_maintenance:waiting",
  "maintenance-ready": "deferred_maintenance:wait_ended",
  "lane-wait": "global_lane:waiting",
  "lane-ready": "global_lane:wait_ended",
} as const satisfies Record<Exclude<ReplyOperationEffect, "activity">, string>;

export function initialReplyOperationState(): ReplyOperationState {
  return {
    phase: "queued",
    result: null,
    cleared: false,
    abortFrozen: false,
  };
}

export function transitionReplyOperation(
  state: ReplyOperationState,
  event: ReplyOperationEvent,
): { state: ReplyOperationState; effects: readonly ReplyOperationEffect[] } {
  const unchanged = { state, effects: [] };
  const active = state.result === null && !state.cleared && state.phase !== "yielded";
  switch (event.type) {
    case "clear":
      return { state: { ...state, cleared: true }, effects: [] };
    case "freeze":
      return { state: { ...state, abortFrozen: true }, effects: [] };
    case "yield":
      return active ? { state: { ...state, phase: "yielded" }, effects: ["activity"] } : unchanged;
    case "result":
      return state.result
        ? unchanged
        : {
            state: { ...state, result: event.result, phase: event.result.kind },
            effects: ["activity"],
          };
    case "phase":
      return active
        ? { state: { ...state, phase: event.phase }, effects: ["activity"] }
        : unchanged;
    case "maintenance-wait":
    case "lane-wait": {
      const maintenance = event.type === "maintenance-wait";
      const previous = maintenance ? "phaseBeforeMaintenanceWait" : "phaseBeforeGlobalLaneWait";
      const phase = maintenance ? "waiting_for_deferred_maintenance" : "waiting_for_global_lane";
      return active && (state.phase === "queued" || state.phase === "running")
        ? {
            state: { ...state, [previous]: state.phase, phase },
            effects: [event.type],
          }
        : unchanged;
    }
    case "maintenance-ready":
    case "lane-ready": {
      const maintenance = event.type === "maintenance-ready";
      const previous = maintenance ? "phaseBeforeMaintenanceWait" : "phaseBeforeGlobalLaneWait";
      const phase = maintenance ? "waiting_for_deferred_maintenance" : "waiting_for_global_lane";
      return active && state.phase === phase
        ? {
            state: { ...state, phase: state[previous] ?? "queued", [previous]: undefined },
            effects: [event.type],
          }
        : unchanged;
    }
  }
  return event satisfies never;
}
