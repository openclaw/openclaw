import {
  readPreparedRunOperatorAuthority,
  type PreparedAgentRunAdmission,
} from "../../agents/admitted-run-context.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { readChannelContextGatewayContextResolver } from "../../channels/message-access/admission-evidence.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import type { AgentTurnParams } from "./agent-runner-execution.types.js";

export async function prepareReplySubagentContinuation(
  turn: Pick<
    AgentTurnParams,
    | "followupRun"
    | "getActiveSessionEntry"
    | "opts"
    | "replyOperation"
    | "resumedCollector"
    | "sessionCtx"
    | "sessionKey"
  >,
  runId: string,
  cfg: OpenClawConfig,
  admission: PreparedAgentRunAdmission,
): Promise<void> {
  const entry = turn.getActiveSessionEntry();
  const provenance = turn.followupRun.run.inputProvenance;
  const handoff =
    provenance?.kind === "internal_system" &&
    (provenance.sourceTool === "tool_handoff" || provenance.sourceTool === "exec");
  const restart = provenance?.kind === "internal_system" && provenance.sourceTool === "restart";
  const resentRunId =
    provenance?.kind === "inter_session" &&
    provenance.sourceTool === "sessions_send" &&
    turn.sessionCtx.MessageSid !== runId
      ? turn.sessionCtx.MessageSid
      : undefined;
  if (
    !turn.sessionKey ||
    (provenance && provenance.kind !== "external_user" && !handoff && !restart && !resentRunId) ||
    !(
      resentRunId ||
      entry?.spawnedBy ||
      entry?.subagentRole ||
      (entry?.spawnDepth ?? 0) > 0 ||
      (restart && entry?.$reportsToParent)
    )
  ) {
    return;
  }
  const assertCurrent = () => {
    admission.assertSourceCurrent();
    turn.replyOperation?.abortSignal.throwIfAborted();
    turn.opts?.abortSignal?.throwIfAborted();
  };
  assertCurrent();
  const gatewayContextResolver =
    readChannelContextGatewayContextResolver(turn.sessionCtx) ??
    getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext;
  if (restart || resentRunId) {
    const registry = await import("../../agents/subagents/registry/subagent-registry.js");
    const childSessionKey = turn.sessionKey;
    try {
      const adopted = await withGatewayToolCallerIdentity(
        {
          agentId: turn.followupRun.run.agentId,
          sessionKey: childSessionKey,
          operatorAuthority: readPreparedRunOperatorAuthority(admission),
          gatewayContextResolver,
        },
        () =>
          registry.adoptRestartRetainedSubagentRun({
            childSessionKey,
            runId,
            interruptedRunId: resentRunId ?? provenance?.runId,
            resentRunId,
            sessionEntry: entry && {
              sessionId: entry.sessionId,
              lifecycleRevision: entry.lifecycleRevision,
            },
            gatewayContextResolver,
            assertCurrent,
          }),
      );
      if (adopted && entry?.swarmCollector) {
        turn.resumedCollector = {
          swarmCollector: true,
          swarmOutputSchema: entry.swarmOutputSchema,
        };
      }
    } catch (error) {
      await registry.settleRestartRetainedSubagentRun(childSessionKey, resentRunId);
      throw error;
    }
    return;
  }
  const { reactivateCompletedSubagentSession } =
    await import("../../gateway/session-subagent-reactivation.js");
  await reactivateCompletedSubagentSession({
    sessionKey: turn.sessionKey,
    operatorAuthority: readPreparedRunOperatorAuthority(admission),
    runId,
    ...(handoff ? { continuesPausedTask: true as const } : { task: turn.followupRun.prompt }),
    announceToRequester: false,
    gatewayContextResolver,
    assertCurrent,
    session: { cfg, activeSessionAgentId: turn.followupRun.run.agentId, sessionEntry: entry },
  });
  assertCurrent();
}
