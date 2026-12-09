import { getGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { isDispatchedUserTurnFallback } from "../../../sessions/user-turn-transcript-admission.js";
import { captureHarnessApprovalOrigin } from "../../harness/host-requester.js";
import { agentHarnessExposesOpenClawTools } from "../../harness/tool-surface.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../../tools/gateway-caller-context.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

/** Prepare Gateway tools once at the shared dispatch boundary, including internal continuations. */
export function withPreparedEmbeddedGatewayTools<T>(
  attempt: Pick<
    EmbeddedRunAttemptParams,
    | "admittedRunContext"
    | "requesterOrigin"
    | "inputProvenance"
    | "cronCreatorAuthorityCapability"
    | "messageChannel"
    | "messageProvider"
    | "currentMessagingTarget"
    | "currentChannelId"
    | "agentAccountId"
    | "currentThreadTs"
    | "sessionId"
    | "userTurnTranscriptRecorder"
    | "suppressNextUserMessagePersistence"
    | "fallbackActive"
    | "modelRun"
    | "promptMode"
    | "skipPreparedUserTurnMessage"
    | "trigger"
    | "sandboxSessionKey"
    | "disableTools"
    | "sessionPersistence"
    | "githubPublicationAvailable"
  > & { agentId: string; sessionKey: string; agentHarnessId: string },
  run: () => Promise<T>,
): Promise<T> {
  const recorder = attempt.userTurnTranscriptRecorder;
  const callerIdentity = createAdmittedGatewayToolCallerIdentity({
    admittedRunContext: attempt.admittedRunContext,
    agentId: attempt.agentId,
    sessionKey: attempt.sessionKey,
    userTurnEntryId:
      attempt.agentHarnessId === "openclaw" &&
      (!attempt.suppressNextUserMessagePersistence ||
        (attempt.modelRun !== true &&
          attempt.promptMode !== "none" &&
          isDispatchedUserTurnFallback(attempt))) &&
      !attempt.skipPreparedUserTurnMessage &&
      attempt.trigger !== "memory" &&
      recorder
        ? () => recorder.getAdmissionReceipt()?.entryId
        : undefined,
    runtimePolicySessionKey: attempt.sandboxSessionKey,
    approvalOrigin: captureHarnessApprovalOrigin({
      ...attempt,
      runId: attempt.admittedRunContext.operationalRunInstance.runId,
    }),
    turnSourceChannel: attempt.messageChannel ?? attempt.messageProvider,
    turnSourceLocal:
      (!attempt.messageChannel &&
        !attempt.messageProvider &&
        attempt.cronCreatorAuthorityCapability?.callerOrigin.kind === "local") ||
      undefined,
    turnSourceTo: attempt.currentMessagingTarget ?? attempt.currentChannelId,
    turnSourceAccountId: attempt.agentAccountId,
    turnSourceThreadId: attempt.currentThreadTs,
  });
  return withGatewayToolCallerIdentity(callerIdentity, () => {
    const resolveGatewayContext = getGatewayContextResolver(attempt.admittedRunContext);
    const gateway = resolveGatewayContext?.();
    if (
      !attempt.disableTools &&
      attempt.sessionPersistence !== "detached" &&
      agentHarnessExposesOpenClawTools(attempt.agentHarnessId) &&
      gateway &&
      !gateway.localEmbedded
    ) {
      // This is a brokered request capability, not a credential or workspace grant.
      // The publisher qualifies the current target and identity when invoked.
      attempt.githubPublicationAvailable = true;
    }
    return run();
  });
}
