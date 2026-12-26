import type { OpenClawConfig } from "../../config/config.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { withSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  captureSessionControllerSettlement,
  captureSessionTarget,
  getCurrentSessionControllerOwner,
} from "../../sessions/session-controller.lifecycle.js";
import { findSessionControllerOperationByRunId } from "../../sessions/session-controller.queries.js";
import { readSessionControllerOperationState } from "../../sessions/session-controller.state.js";
import { captureSelfReset } from "../../sessions/session-self-snooze.js";
import { jsonResult, ToolInputError } from "./common.js";
import {
  getInProcessGatewayToolContext,
  runWithGatewayToolContinuationContext,
  type AgentToolGatewayRequestCaller,
} from "./in-process-gateway.js";
import { recordSessionToolActionFact } from "./sessions-access.js";
import { reportDeferredSessionVisibilityFailure } from "./sessions-tool-deferred-notice.js";

const log = createSubsystemLogger("agents/sessions");

export async function scheduleSelfReset(params: {
  cfg: OpenClawConfig;
  key: string;
  agentId: string;
  agentScope: { agentId?: string };
  runId?: string;
  inProcessGatewayAvailable: boolean;
  callGateway: AgentToolGatewayRequestCaller;
}) {
  const { cfg, key, agentId } = params;
  if (!params.inProcessGatewayAvailable) {
    throw new ToolInputError("Self-reset requires the running Gateway");
  }
  const storePath = resolveSessionStorePathCore(cfg.session?.store, { agentId });
  const target = { agentId, sessionKey: key, storePath };
  const requestingTurn = params.runId
    ? findSessionControllerOperationByRunId(params.runId)
    : getCurrentSessionControllerOwner();
  const turnState = readSessionControllerOperationState(requestingTurn);
  if (
    !turnState ||
    requestingTurn?.key !== key ||
    (requestingTurn.agentId && requestingTurn.agentId !== agentId)
  ) {
    throw new ToolInputError("Self-reset requires the active requesting turn");
  }
  const readEntry = () =>
    withSessionEntryReadOnlyInWorker(
      target,
      () => {},
      async (read, owner) => {
        if (!read.ok) {
          throw read.error;
        }
        if (!read.value || !owner.scope) {
          throw new ToolInputError("The chat selected for self-reset is unavailable.");
        }
        return {
          lifecycleRevision: read.value.lifecycleRevision,
          storePath: owner.scope.storePath,
        };
      },
    );
  const intent = captureSelfReset(target);
  const gateway = getInProcessGatewayToolContext();
  try {
    intent.bindStore((await readEntry()).storePath);
    intent.admit();
    void runWithGatewayToolContinuationContext(
      async () => {
        await requestingTurn.ownerSettlement;
        const expectedSessionId = requestingTurn.sessionId;
        const competingTarget = captureSessionTarget({
          storeScope: storePath,
          sessionKey: key,
          incarnation: expectedSessionId,
          agentId,
        });
        let competing = captureSessionControllerSettlement({ target: competingTarget });
        while (competing) {
          await competing;
          competing = captureSessionControllerSettlement({ target: competingTarget });
        }
        if (!intent.current() || turnState.phase !== "completed") {
          return;
        }
        const { lifecycleRevision } = await readEntry();
        try {
          await params.callGateway({
            method: "sessions.reset",
            params: { key, ...params.agentScope, reason: "reset", expectedSessionId },
            sessionMutationCommitGuard: composeSessionSourceAssertion([], intent.assertCurrent, {
              synchronousCheck: true,
            }),
          });
        } catch {
          if (!intent.current() || getInProcessGatewayToolContext() !== gateway) {
            return;
          }
          if ((await readEntry()).lifecycleRevision !== lifecycleRevision) {
            return;
          }
          await reportDeferredSessionVisibilityFailure({
            operation: "reset",
            target: { ...target, sessionId: expectedSessionId },
            gateway,
            assertCurrent: intent.assertCurrent,
          });
        }
      },
      { agentId },
    )
      .catch(() => {
        if (intent.current()) {
          log.warn("deferred self-reset outcome unavailable for " + key);
        }
      })
      .finally(intent.release);
  } catch (error) {
    intent.release();
    throw error;
  }
  recordSessionToolActionFact({
    operation: "reset",
    fact: "scheduled",
    targetAgentId: agentId,
    targetSessionKey: key,
  });
  return jsonResult({
    status: "scheduled",
    sessionKey: key,
    message:
      "After this reply the session will be reset unless newer user input arrives. The next message starts fresh.",
  });
}
