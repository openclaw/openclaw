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
  turn: AgentTurnParams,
  runId: string,
  cfg: OpenClawConfig,
  admission: PreparedAgentRunAdmission,
): Promise<void> {
  const entry = turn.getActiveSessionEntry();
  const provenance = turn.followupRun.run.inputProvenance;
  const wake = turn.followupRun.run.internalEventExecution;
  const taskLimit = cfg.agents?.defaults?.subagents?.maxConcurrentPerTask;
  if (turn.sessionKey && wake?.resumesRunId && taskLimit) {
    const { inheritSubagentTaskExecWake } =
      await import("../../agents/subagents/registry/subagent-task-capacity.js");
    admission.assertSourceCurrent();
    inheritSubagentTaskExecWake(
      admission.operationalRunInstance,
      {
        sessionKey: turn.sessionKey,
        sessionId: turn.followupRun.run.sessionId,
        agentId: turn.followupRun.run.agentId,
      },
      wake.resumesRunId,
      wake.execRequestOwners,
      taskLimit,
    );
  }
  const handoff =
    provenance?.kind === "internal_system" &&
    (provenance.sourceTool === "tool_handoff" || provenance.sourceTool === "exec");
  const restart = provenance?.kind === "internal_system" && provenance.sourceTool === "restart";
  if (
    !turn.sessionKey ||
    (provenance && provenance.kind !== "external_user" && !handoff && !restart) ||
    !(entry?.spawnedBy || entry?.subagentRole || (entry?.spawnDepth ?? 0) > 0)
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
  if (restart) {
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
      await registry.settleRestartRetainedSubagentRun(childSessionKey);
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
    gatewayContextResolver,
    assertCurrent,
    session: { cfg, activeSessionAgentId: turn.followupRun.run.agentId, sessionEntry: entry },
  });
  assertCurrent();
}
