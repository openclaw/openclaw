import { randomUUID } from "node:crypto";
import { getRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { bindUserTurnInputActor } from "../../config/sessions/session-input-actor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { GatewayContextResolver } from "../../gateway/server-methods/types.js";
import { prepareSessionSystemTurnAuthority } from "../../gateway/session-sharing-authorization-async.js";
import { assertAgentRunLifecycleGenerationCurrent } from "../../infra/agent-events.js";
import { getInProcessGatewayRequestContext } from "../../plugins/runtime/gateway-request-scope.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { assertSessionControllerOperation } from "../../sessions/session-controller.identity.js";
import type { SessionControllerInput } from "../../sessions/session-controller.mailbox.js";
import {
  acquireReplyOperationSessionActor,
  getReplyOperationSessionTarget,
} from "../../sessions/session-controller.session-reader.js";
import { settleUserTurnPendingInput } from "../../sessions/user-turn-transcript-processing.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
import { getCommandOwnerAuthority } from "../command-owner-authority.js";
import { prepareCommandOwnerAuthority } from "../command-owner-facts.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
import { completeFollowupRunLifecycle } from "./queue/lifecycle.js";
import type { FollowupRun } from "./queue/types.js";

/** Acquire original input custody before maintenance or a provider can consume it. */
export async function prepareReplySourceAdmission(params: {
  operation: ReplyOperation;
  followupRun: FollowupRun;
  recorder?: UserTurnTranscriptRecorder;
  runId?: string;
}): Promise<(() => Promise<void>) | undefined> {
  const { operation, followupRun, recorder } = params;
  if (!recorder) {
    return undefined;
  }
  // Session events re-admit stale policy before their owner claims the durable source.
  // Early staging would bind that stable source to an attempt that never ran.
  if (followupRun.run.internalEventExecution) {
    return undefined;
  }
  const assertCurrent = () => {
    operation.abortSignal.throwIfAborted();
    if (operation.lifecycleGeneration) {
      assertAgentRunLifecycleGenerationCurrent(operation.lifecycleGeneration);
    }
    assertSessionControllerOperation(operation);
  };
  assertCurrent();
  await recorder.resolveMessage();
  assertCurrent();
  const ownsCustody = !recorder.getPendingInputMessage?.() && !recorder.hasPersisted();
  let admissionFailure: unknown;
  const release = ownsCustody
    ? () =>
        settleUserTurnPendingInput(
          recorder,
          operation.abortSignal,
          admissionFailure,
          false,
          "cancelled",
          operation.turnKind === "queued_followup",
        )
    : undefined;
  try {
    if (ownsCustody && getReplyOperationSessionTarget(operation)) {
      // First-turn staging precedes dispatch; use this operation's initialized
      // physical actor instead of the recorder's pre-initialization Gateway locator.
      bindUserTurnInputActor(recorder, {
        phase: "acceptInput",
        acquire: async () => {
          assertCurrent();
          const actor = await acquireReplyOperationSessionActor(operation);
          assertCurrent();
          const target = getReplyOperationSessionTarget(operation);
          if (!actor || !target) {
            throw new Error("Reply operation lost its session actor admission");
          }
          return { actor, target };
        },
      });
    }
    await recorder.stageApproved?.({ runId: params.runId ?? randomUUID(), assertCurrent });
    assertCurrent();
    return release;
  } catch (error) {
    admissionFailure = error;
    await release?.();
    throw error;
  }
}

/** Acquire caller-owned custody before publishing a queued execution. */
export async function enqueueReplySourceAdmission(params: {
  options?: Pick<InternalGetReplyOptions, "turnAdoptionLifecycle" | "userTurnTranscriptRecorder">;
  input: SessionControllerInput;
  followupRun: FollowupRun;
  runId: string;
  assertCurrent: () => void;
  enqueue: () => boolean;
}): Promise<boolean> {
  const { options, input, runId } = params;
  const recorder =
    options?.turnAdoptionLifecycle?.admission === "cancel-only"
      ? options.userTurnTranscriptRecorder
      : undefined;
  const assertCurrent = () => {
    input.abortSignal.throwIfAborted();
    params.assertCurrent();
    input.sourceAdapter?.authority?.assertCurrent?.();
  };
  let staged = false;
  if (recorder && !recorder.getPendingInputMessage?.() && !recorder.hasPersisted()) {
    // Gateway recorders own cleanup, but slash commands skip initial staging.
    // Execution policy still resolves when the queued turn is admitted.
    const accepted = await recorder.stageApproved?.({ runId, assertCurrent });
    assertCurrent();
    if (recorder.isPendingInputConsumed?.()) {
      completeFollowupRunLifecycle(params.followupRun, "consumed");
      return false;
    }
    if (accepted === false) {
      throw new Error("Followup input could not acquire durable custody");
    }
    staged = accepted === true;
  }
  const enqueued = params.enqueue();
  if (!enqueued && staged) {
    // Terminal overflow already records its own cause. Retryable capacity pressure
    // leaves the accepted row and its live owner with the mailbox.
    if (recorder?.isPendingInputConsumed?.()) {
      recorder.releasePendingInput?.();
    }
    await recorder?.waitForPendingInputSettlement?.();
  }
  return enqueued;
}

export async function prepareReplySystemPrincipalAuthority(params: {
  followupRun: FollowupRun;
  sessionKey?: string;
  sessionId: string;
  storePath?: string;
  resolveGatewayContext?: GatewayContextResolver;
  assertCurrent: () => void;
}) {
  const { followupRun, sessionKey } = params;
  if (followupRun.operatorAuthority || !followupRun.run.internalEventExecution) {
    return undefined;
  }
  const context = getInProcessGatewayRequestContext(params.resolveGatewayContext);
  if (!context || !sessionKey) {
    return undefined;
  }
  return prepareSessionSystemTurnAuthority({
    context,
    agentId: followupRun.run.agentId,
    sessionKey,
    sessionId: params.sessionId,
    storePath: params.storePath,
    pluginInput: followupRun.run.internalEventExecution.pluginInput,
    assertCurrent: params.assertCurrent,
  });
}

export async function prepareQueuedNativeOwner(run: FollowupRun["run"], config: OpenClawConfig) {
  const owner = getCommandOwnerAuthority(run);
  const person = owner?.channelPrincipal ?? owner?.operatorAuthority?.channelOwner;
  if (!owner || !person) {
    return false;
  }
  const cfg = getRuntimeConfigSnapshot() ?? config;
  const current = await prepareCommandOwnerAuthority(
    cfg,
    owner.recoveryReference ?? {
      channel: person.channelId,
      accountId: person.accountId,
      senderId: person.senderId,
    },
  );
  const allowed = owner.isCurrent() && current.isCurrent(cfg);
  if (!allowed && owner.operatorAuthority?.channelOwner) {
    throw new Error("Original channel-owner authority is no longer current.");
  }
  return allowed;
}
