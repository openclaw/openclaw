import { createAgentRunRestartAbortError } from "../../agents/run-termination.js";
import { runSessionMutation } from "../../sessions/session-controller.lifecycle.js";
import {
  SessionMutationPreemptTimeoutError,
  type SessionMutationPreemptOptions,
} from "../../sessions/session-controller.mutation-preemption.js";
import { ReplySessionInitConflictError } from "./session-init-conflict-retry.js";
import { SessionResetCleanupConflictError } from "./session-reset-cleanup.js";

type StopChildren = NonNullable<SessionMutationPreemptOptions["stopChildren"]>;

/** Runs one reply-session rollover through the controller's reset policy. */
export async function runReplySessionRolloverMutation<T>(params: {
  storePath: string;
  sessionKey: string;
  sessionId: string;
  explicitReset: boolean;
  signal?: AbortSignal;
  shouldPreempt: () => boolean;
  stopChildren: StopChildren;
  prepare: () => Promise<void>;
  run: () => Promise<T>;
  finalize?: () => Promise<void>;
}): Promise<T> {
  try {
    return await runSessionMutation({
      scope: params.storePath,
      identities: [params.sessionKey, params.sessionId],
      // Implicit rollover must not stop a newer session generation. Explicit
      // reset instead reacquires and preempts the current generation as before.
      requiredSessionId: params.explicitReset ? undefined : params.sessionId,
      signal: params.signal,
      kind: "reset",
      policy: "preempt",
      preempt: {
        activeRun: "abort",
        waitingInputs: "cancel",
        reason: createAgentRunRestartAbortError(),
        cause: "restart",
        shouldPreempt: params.shouldPreempt,
        stopChildren: params.stopChildren,
      },
      prepare: params.prepare,
      run: params.run,
      finalize: params.finalize,
    });
  } catch (error) {
    if (params.explicitReset && error instanceof SessionResetCleanupConflictError) {
      // Retry only after the mutation has joined the interrupted owners and released its fence.
      throw new ReplySessionInitConflictError(params.sessionKey);
    }
    if (error instanceof SessionMutationPreemptTimeoutError) {
      throw new Error(
        `timed out draining work before reply session rollover: ${params.sessionKey}`,
        { cause: error },
      );
    }
    throw error;
  }
}
