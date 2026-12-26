import { randomUUID } from "node:crypto";
import type { OpenClawConfig } from "../../config/config.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { withSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { resolveExternalBestEffortDeliveryTarget } from "../../infra/outbound/best-effort-delivery.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  captureSessionControllerSettlement,
  captureSessionTarget,
  getCurrentSessionControllerOwner,
} from "../../sessions/session-controller.lifecycle.js";
import { findSessionControllerOperationByRunId } from "../../sessions/session-controller.queries.js";
import { readSessionControllerOperationState } from "../../sessions/session-controller.state.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel-constants.js";
import { jsonResult, ToolInputError } from "./common.js";
import {
  getGatewayToolCallerIdentity,
  resolveGatewayToolOperatorSelection,
} from "./gateway-caller-context.js";
import {
  getInProcessGatewayToolContext,
  runWithGatewayToolContinuationContext,
  type AgentToolGatewayRequestCaller,
} from "./in-process-gateway.js";
import { recordSessionToolActionFact } from "./sessions-access.js";
import { reportDeferredSessionVisibilityFailure } from "./sessions-tool-deferred-notice.js";

const log = createSubsystemLogger("agents/sessions");
const latestResets = new Map<string, symbol>();

export async function scheduleSelfReset(params: {
  cfg: OpenClawConfig;
  key: string;
  agentId: string;
  agentScope: { agentId?: string };
  message?: string;
  runId?: string;
  inProcessGatewayAvailable: boolean;
  callGateway: AgentToolGatewayRequestCaller;
}) {
  const { cfg, key, agentId, message } = params;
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
          sessionId: read.value.sessionId,
          lifecycleRevision: read.value.lifecycleRevision,
        };
      },
    );
  const { lifecycleRevision } = await readEntry();
  const gateway = getInProcessGatewayToolContext();
  const caller = getGatewayToolCallerIdentity();
  const delivery = resolveExternalBestEffortDeliveryTarget({
    channel: caller?.turnSourceChannel,
    to: caller?.turnSourceTo,
    accountId: caller?.turnSourceAccountId,
    threadId: caller?.turnSourceThreadId,
  });
  const resetKey = `${storePath}\0${key}`;
  const request = Symbol(resetKey);
  latestResets.set(resetKey, request);
  const startFollowUp = async (followUp: string) => {
    const requester = getGatewayToolCallerIdentity();
    await params.callGateway({
      method: "agent",
      ...(requester
        ? {
            agentToolCaller: {
              agentId: requester.agentId,
              sessionKey: requester.sessionKey,
              runtimePolicySessionKey: requester.runtimePolicySessionKey,
              requesterOrigin: resolveGatewayToolOperatorSelection({ requireRequesterOrigin: true })
                .requesterOrigin,
            },
          }
        : {}),
      params: {
        sessionKey: key,
        ...params.agentScope,
        message: `You reset this session and left this for the fresh one:\n\n${followUp}`,
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: key,
          sourceTool: "sessions_reset",
        },
        ...(delivery.deliver
          ? { ...delivery, bestEffortDeliver: true }
          : { deliver: false, channel: INTERNAL_MESSAGE_CHANNEL }),
        idempotencyKey: randomUUID(),
      },
    });
  };
  void runWithGatewayToolContinuationContext(
    async () => {
      await requestingTurn.ownerSettlement;
      if (turnState.phase !== "completed") {
        return;
      }
      const chat = captureSessionTarget({ storeScope: storePath, sessionKey: key, agentId });
      let busy = captureSessionControllerSettlement({ target: chat });
      while (busy) {
        await busy;
        busy = captureSessionControllerSettlement({ target: chat });
      }
      if (latestResets.get(resetKey) !== request) {
        return;
      }
      const current = await readEntry();
      if (current.lifecycleRevision !== lifecycleRevision) {
        return;
      }
      const reportFailure = (operation: "reset" | "reset-message") =>
        reportDeferredSessionVisibilityFailure({
          operation,
          target: { ...target, sessionId: current.sessionId },
          gateway,
          assertCurrent: () => {},
        });
      try {
        await params.callGateway({
          method: "sessions.reset",
          params: {
            key,
            ...params.agentScope,
            reason: "reset",
            expectedSessionId: current.sessionId,
          },
        });
      } catch {
        if (getInProcessGatewayToolContext() !== gateway) {
          return;
        }
        if ((await readEntry()).lifecycleRevision === lifecycleRevision) {
          await reportFailure("reset");
          return;
        }
      }
      if (message) {
        try {
          await startFollowUp(message);
        } catch (error) {
          log.warn(`self-reset follow-up did not start for ${key}: ${formatErrorMessage(error)}`);
          await reportFailure("reset-message");
        }
      }
    },
    { retainRequester: true, agentId },
  )
    .catch((error: unknown) => {
      log.warn(`deferred self-reset outcome unavailable for ${key}: ${formatErrorMessage(error)}`);
    })
    .finally(() => {
      if (latestResets.get(resetKey) === request) {
        latestResets.delete(resetKey);
      }
    });
  recordSessionToolActionFact({
    operation: "reset",
    fact: "scheduled",
    targetAgentId: agentId,
    targetSessionKey: key,
  });
  return jsonResult({
    status: "scheduled",
    sessionKey: key,
    message: message
      ? "Once this chat is idle, the session resets and your message starts the fresh session. Do not also do that work now."
      : "Once this chat is idle, the session resets. The next message starts fresh.",
  });
}
