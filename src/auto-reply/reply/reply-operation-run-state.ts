import type { EmbeddedAgentRunResult } from "../../agents/embedded-agent-runner/types.js";
import type { RequesterOrigin } from "../../agents/requester-origin.js";
import type {
  FollowupRun,
  ReplyOperation,
  ReplyOperationRunState,
  ReplyPreRunRejectionCode,
} from "../../sessions/session-controller.contracts.js";
import type { SessionEventExecution } from "./session-event-contract.js";
export type {
  ReplyOperationRunState,
  ReplyPreRunRejectionCode,
} from "../../sessions/session-controller.contracts.js";

export const REPLY_OPERATION_RUN_STATE = Symbol("openclaw.replyOperationRunState");

export type ReplyOptionsWithOperationRunState = {
  [REPLY_OPERATION_RUN_STATE]?: ReplyOperationRunState;
};

export function resolveReplyOperationRunState(
  options: object | undefined,
): ReplyOperationRunState | undefined {
  return (options as ReplyOptionsWithOperationRunState | undefined)?.[REPLY_OPERATION_RUN_STATE];
}

export function resolveReplySessionEventDelivery(
  options: object | undefined,
  run: {
    internalEventExecution?: Pick<SessionEventExecution, "deliver">;
    sessionEventOrigin?: { deliver?: false };
  },
): false | undefined {
  return run.internalEventExecution?.deliver === false ||
    run.sessionEventOrigin?.deliver === false ||
    resolveReplyOperationRunState(options)?.sessionEventDelivery === false
    ? false
    : undefined;
}

export function resolveReplyToolPolicyCeilingOrigin(run: {
  internalEventExecution?: Pick<SessionEventExecution, "toolPolicyCeilingOrigin">;
  sessionEventOrigin?: { toolPolicyCeilingOrigin?: RequesterOrigin };
}): RequesterOrigin | undefined {
  return (
    run.internalEventExecution?.toolPolicyCeilingOrigin ??
    run.sessionEventOrigin?.toolPolicyCeilingOrigin
  );
}

export function recordReplyOperationAgentTurn(
  states: readonly ReplyOperationRunState[] | undefined,
  owner: ReplyOperation | undefined,
  outcome?:
    | { kind: "aborted" | "rejected" }
    | {
        kind: "settled";
        status: "ok" | "failed";
        result: Pick<
          EmbeddedAgentRunResult,
          "messagingToolSentTargets" | "asyncWorkStarted" | "acceptedSessionSpawns"
        >;
      },
): void {
  for (const state of states ?? []) {
    if (outcome?.kind === "settled") {
      state.messagingToolSentTargets = outcome.result.messagingToolSentTargets;
      state.backgroundWorkStarted = Boolean(
        outcome.result.asyncWorkStarted || outcome.result.acceptedSessionSpawns?.length,
      );
    } else if (!owner || state.agentTurnOwner !== owner) {
      state.messagingToolSentTargets = undefined;
      state.backgroundWorkStarted = false;
    }
    state.agentTurnOwner = owner;
  }
}

export function recordReplyFollowupAdmission(
  state: ReplyOperationRunState | undefined,
  params: {
    explicitFollowup: boolean;
    requesterMismatch: boolean;
    collaborationBlocked?: boolean;
    unavailableSteer: boolean;
    followupRun: FollowupRun;
  },
): void {
  if (!state) {
    return;
  }
  state.admission = {
    status: "accepted",
    mode: "followup",
    ...(params.explicitFollowup
      ? { reason: "explicit-followup" as const }
      : params.collaborationBlocked
        ? { reason: "collaborative-steering-disabled" as const }
        : params.requesterMismatch
          ? { reason: "requester-mismatch" as const }
          : params.unavailableSteer &&
              params.followupRun.currentInboundEventKind !== "room_event" &&
              (!params.followupRun.run.inputProvenance ||
                params.followupRun.run.inputProvenance.kind === "external_user")
            ? { reason: "steering-unavailable" as const }
            : {}),
  };
}

export function recordReplyPreparationFailure(
  opts: { internalEventExecution?: SessionEventExecution } | undefined,
  error: Error,
  rejection?: ReplyPreRunRejectionCode,
): void {
  opts?.internalEventExecution?.onFailed?.(error);
  recordReplyPreRunRejection(resolveReplyOperationRunState(opts), rejection);
}

export function recordReplyPreRunRejection(
  state: ReplyOperationRunState | undefined,
  rejection: ReplyPreRunRejectionCode | undefined,
): void {
  if (state && rejection) {
    state.preRunRejection ??= rejection;
  }
}
