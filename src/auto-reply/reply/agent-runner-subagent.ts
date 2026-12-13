import {
  readPreparedRunOperatorAuthority,
  type PreparedAgentRunAdmission,
} from "../../agents/admitted-run-context.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { readChannelContextGatewayContextResolver } from "../../channels/message-access/admission-evidence.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import type { AgentTurnParams } from "./agent-runner-execution.types.js";

/**
 * Human replies inherit the retained child's native custody. A tool handoff result or a
 * background command exit continues the task paused on this chat, whichever run paused it;
 * other internal turns stay separate follow-ups.
 */
export async function prepareReplySubagentContinuation(
  turn: AgentTurnParams,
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
    // Loaded lazily, like the reactivation module below: only child sessions need the registry.
    const registry = await import("../../agents/subagents/registry/subagent-registry.js");
    const childSessionKey = turn.sessionKey;
    try {
      // A graceful restart kept this child's row open; its resume run takes the row over.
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
  // Browser chat bypasses agent RPC admission. Bind its actual executing run,
  // not a queued/collected input, to the retained child's completion owner.
  const { reactivateCompletedSubagentSession } =
    await import("../../gateway/session-subagent-reactivation.js");
  await reactivateCompletedSubagentSession({
    sessionKey: turn.sessionKey,
    operatorAuthority: readPreparedRunOperatorAuthority(admission),
    runId,
    // Handoff results continue the original task rather than restating it.
    ...(handoff ? { continuesPausedTask: true as const } : { task: turn.followupRun.prompt }),
    gatewayContextResolver,
    assertCurrent,
    session: { cfg, activeSessionAgentId: turn.followupRun.run.agentId, sessionEntry: entry },
  });
  assertCurrent();
}
