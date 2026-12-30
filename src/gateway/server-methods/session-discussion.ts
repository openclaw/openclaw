import {
  ErrorCodes,
  formatValidationErrors,
  validateSessionDiscussionInfoParams,
  validateSessionDiscussionInfoResult,
  validateSessionDiscussionOpenParams,
  validateSessionDiscussionOpenResult,
} from "../../../packages/gateway-protocol/src/index.js";
import { raceWithTimeout } from "../../../packages/retry/src/index.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getSessionDiscussionProvider } from "../../plugins/session-discussion-registry.js";
import {
  maybeGenerateSessionTitle,
  sessionTitleModelDeadline,
} from "../dashboard-session-title.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import { resolveStoredSessionKeyForAgentStore } from "../session-store-key.js";
import { hasExplicitSessionName } from "../session-title-state.js";
import { withGatewaySessionStoreTarget } from "../session-utils-store-lookup.js";
import { resolveCanonicalSessionEntryFromStoreKeys } from "../session-utils-store.js";
import { formatForLog } from "../ws-log.js";
import { respondError } from "./response.js";
import { emitSessionTitleChanged } from "./session-change-event.js";
import { measureSessionCollaborationPhase } from "./sessions-collaboration-diagnostics.js";
import type {
  GatewayRequestContext,
  GatewayRequestHandler,
  GatewayRequestHandlers,
} from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

async function maybeGenerateDiscussionTitle(params: {
  cfg: OpenClawConfig;
  context: GatewayRequestContext;
  sessionKey: string;
  agentId?: string;
}): Promise<void> {
  try {
    const { cfg } = params;
    const deadline = sessionTitleModelDeadline(cfg);
    const resolved = await withGatewaySessionStoreTarget(
      { cfg, key: params.sessionKey, agentId: params.agentId },
      (target) => ({
        agentId: target.agentId,
        entry: resolveCanonicalSessionEntryFromStoreKeys(target.store, target.storeKeys),
        canonicalKey: target.canonicalKey,
        storePath: target.storePath,
      }),
    );
    const { entry } = resolved;
    const sessionId = entry?.sessionId;
    if (!entry || !sessionId || hasExplicitSessionName(entry)) {
      return;
    }

    await maybeGenerateSessionTitle({
      cfg,
      deadline,
      agentId: resolved.agentId,
      entry,
      sessionId,
      sessionKey: resolved.canonicalKey,
      storePath: resolved.storePath,
      userMessage: "",
      onTitleStateChanged: () =>
        emitSessionTitleChanged(params.context, {
          sessionKey: resolved.canonicalKey,
          sessionId,
          agentId: resolved.agentId,
        }),
    });
  } catch (error) {
    params.context.logGateway.warn(
      `dashboard session title generation failed: ${formatForLog(error)}`,
    );
  }
}

function sessionDiscussionHandler(operation: "info" | "open"): GatewayRequestHandler {
  const method = operation === "info" ? "session.discussion.info" : "session.discussion.open";
  const validateParams =
    operation === "info"
      ? validateSessionDiscussionInfoParams
      : validateSessionDiscussionOpenParams;
  const validateResult =
    operation === "info"
      ? validateSessionDiscussionInfoResult
      : validateSessionDiscussionOpenResult;
  return defineValidatedGatewayHandler(
    method,
    validateParams,
    async ({ params, respond, context }) => {
      const cfg = context.getRuntimeConfig();
      const requestedAgent = resolveRequestedSessionAgentId(cfg, params.sessionKey, params.agentId);
      if (!requestedAgent.ok) {
        respond(false, undefined, requestedAgent.error);
        return;
      }
      const provider = getSessionDiscussionProvider();
      if (!provider) {
        respond(true, { state: "none" }, undefined);
        return;
      }
      try {
        if (operation === "open") {
          await raceWithTimeout(
            () =>
              maybeGenerateDiscussionTitle({
                cfg,
                context,
                sessionKey: params.sessionKey,
                agentId: requestedAgent.agentId,
              }),
            resolveTimeoutMs("gateway.discussion-title-wait", 10_000, cfg),
            () => undefined,
            { ref: false },
          );
        }
        const sessionKey = resolveStoredSessionKeyForAgentStore({
          cfg: context.getRuntimeConfig(),
          agentId: requestedAgent.agentId,
          sessionKey: params.sessionKey,
        });
        const result = await measureSessionCollaborationPhase(`${method}.provider`, () =>
          provider[operation]({ sessionKey, agentId: requestedAgent.agentId }),
        );
        if (!validateResult(result)) {
          respondError(
            respond,
            ErrorCodes.UNAVAILABLE,
            `invalid ${method} result: ${formatValidationErrors(validateResult.errors)}`,
          );
          return;
        }
        respond(true, result, undefined);
      } catch (error) {
        respondError(
          respond,
          ErrorCodes.UNAVAILABLE,
          error instanceof Error ? error.message : "session discussion provider failed",
        );
      }
    },
  );
}

export const sessionDiscussionHandlers: GatewayRequestHandlers = {
  "session.discussion.info": sessionDiscussionHandler("info"),
  "session.discussion.open": sessionDiscussionHandler("open"),
};
