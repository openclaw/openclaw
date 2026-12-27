import { randomUUID } from "node:crypto";
import { GatewayClientRequestError } from "../../../packages/gateway-client/src/request-error.js";
import { ErrorCodes } from "../../../packages/gateway-protocol/src/index.js";
import { captureSessionEventTargetForHost } from "../../auto-reply/reply/session-event-handoff.js";
import { readSessionEventTargetScheduledOrigin } from "../../auto-reply/reply/session-event-target.js";
import type { OpenClawConfig } from "../../config/config.js";
import type { SessionConversation } from "../../config/sessions/lifecycle.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { withSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { bindInProcessIdleSessionReset } from "../../gateway/in-process-idle-reset.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import {
  captureSessionControllerSettlement,
  captureSessionTarget,
  getCurrentSessionControllerOwner,
} from "../../sessions/session-controller.lifecycle.js";
import { readReplyOperationPermissionCeiling } from "../../sessions/session-controller.message-injection.js";
import { findSessionControllerOperationByRunId } from "../../sessions/session-controller.queries.js";
import { readSessionControllerOperationState } from "../../sessions/session-controller.state.js";
import { isCronRunSessionKey } from "../../sessions/session-key-utils.js";
import { jsonResult, ToolInputError } from "./common.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import {
  getInProcessGatewayToolContext,
  runWithGatewayToolContinuationContext,
  type AgentToolGatewayRequestCaller,
} from "./in-process-gateway.js";
import { enqueueForReplacedSession, resolveInternalResumeRoute } from "./session-tool-handoff.js";
import { recordSessionToolActionFact } from "./sessions-access.js";
import { reportDeferredSessionVisibilityFailure } from "./sessions-tool-deferred-notice.js";

const log = createSubsystemLogger("agents/sessions");
const AUTOMATION_MESSAGE_ERROR =
  "An automation run ends with this turn, so message can't start another";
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
  if (isIncognitoSessionKey(key)) {
    throw new ToolInputError("Resetting an incognito session deletes it, so it can't reset itself");
  }
  if (message && isCronRunSessionKey(key)) {
    throw new ToolInputError(AUTOMATION_MESSAGE_ERROR);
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
        const { sessionId, lifecycleRevision } = read.value;
        return { sessionId, lifecycleRevision };
      },
    );
  const conversation = await readEntry();
  const gateway = getInProcessGatewayToolContext();
  const origin = message
    ? await captureSessionEventTargetForHost(agentId, key, {
        retainRequesterOwner: true,
        retainScheduledOrigin: true,
      })
    : undefined;
  if (origin && readSessionEventTargetScheduledOrigin(origin)) {
    throw new ToolInputError(AUTOMATION_MESSAGE_ERROR);
  }
  const resumeRoute = origin && resolveInternalResumeRoute(getGatewayToolCallerIdentity(), origin);
  const permissionCeiling = readReplyOperationPermissionCeiling(requestingTurn);
  const resetKey = `${storePath}\0${key}`;
  const request = Symbol(resetKey);
  latestResets.set(resetKey, request);
  void runWithGatewayToolContinuationContext(
    async () => {
      await requestingTurn.ownerSettlement;
      if (turnState.phase !== "completed") {
        return;
      }
      const chat = captureSessionTarget({ storeScope: storePath, sessionKey: key, agentId });
      const reportFailure = async (operation: "reset" | "reset-message", refusal?: string) =>
        reportDeferredSessionVisibilityFailure({
          operation,
          refusal,
          target: { ...target, sessionId: (await readEntry()).sessionId },
          gateway,
          assertCurrent: () => {},
        });
      let outcome: "busy" | "superseded" | "committed" | undefined;
      let fresh: SessionConversation = conversation;
      do {
        let working = captureSessionControllerSettlement({ target: chat });
        while (working) {
          await working;
          working = captureSessionControllerSettlement({ target: chat });
        }
        if (latestResets.get(resetKey) !== request) {
          return;
        }
        outcome = undefined;
        try {
          await params.callGateway({
            method: "sessions.reset",
            params: bindInProcessIdleSessionReset(
              { key, ...params.agentScope, reason: "reset" },
              {
                conversation,
                onSuperseded: () => {
                  outcome = "superseded";
                },
                onBusy: () => {
                  outcome = "busy";
                },
                onCommitted: (committed) => {
                  fresh = committed;
                  outcome = "committed";
                },
              },
            ),
            timeoutMs: null,
          });
        } catch (error) {
          if (!outcome) {
            log.warn(`self-reset failed for ${key}: ${formatErrorMessage(error)}`);
            await reportFailure(
              "reset",
              error instanceof GatewayClientRequestError &&
                error.gatewayCode === ErrorCodes.INVALID_REQUEST
                ? error.message
                : undefined,
            );
            return;
          }
        }
      } while (outcome === "busy");
      if (!outcome) {
        await reportFailure("reset");
        return;
      }
      if (!message || !origin) {
        return;
      }
      if (outcome === "superseded") {
        await reportFailure("reset-message");
        return;
      }
      try {
        const receipt = await enqueueForReplacedSession(
          origin,
          `You reset this session and left this for the fresh one:\n\n${message}`,
          {
            agentId,
            sessionKey: key,
            source: "tool_handoff",
            sourceRunId: params.runId,
            expectedConversation: fresh,
            contextKey: `self-reset:${randomUUID()}`,
            ...(resumeRoute ? { deliveryContext: resumeRoute } : {}),
          },
          permissionCeiling,
        );
        const accepted = await receipt.accepted;
        if (!accepted.ok) {
          throw new Error(accepted.error);
        }
        const settled = await receipt.settled;
        if (settled.executionStarted) {
          return;
        }
        if (settled.status === "cancelled") {
          await reportFailure(
            "reset-message",
            "It was canceled before it started. Send it again if you still want it.",
          );
        } else if (settled.status === "failed") {
          throw new Error(settled.error ?? "The follow-up did not start");
        }
      } catch (error) {
        log.warn(`self-reset follow-up did not start for ${key}: ${formatErrorMessage(error)}`);
        await reportFailure("reset-message");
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
