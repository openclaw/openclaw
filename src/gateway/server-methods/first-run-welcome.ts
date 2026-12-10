import { validateSystemAgentSetupAutoParams } from "../../../packages/gateway-protocol/src/index.js";
import { resolveAgentConfig, tryResolveSoleAgentId } from "../../agents/agent-scope-config.js";
import { buildAssistantMessage, buildUsageWithNoCost } from "../../agents/stream-message-shared.js";
import { resolveNavigatorLocale } from "../../shared/control-ui-locale.js";
import { firstRunWelcomeCopy } from "../../shared/first-run-welcome.js";
import {
  OPENCLAW_TRANSCRIPT_ARTIFACT_API,
  OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
} from "../../shared/transcript-only-openclaw-assistant.js";
import { isReservedSystemAgentId } from "../../system-agent/agent-id.js";
import { resolveGatewayOperatorRoleActor } from "../operator-role-policy.js";
import { createGatewaySession } from "../session-create-service.js";
import { resolveOperatorSessionCreation } from "../session-creation-provenance.js";
import { requireSessionRowProjection } from "../session-row-projection-access.js";
import { listProjectedSessions } from "../session-utils-list.js";
import { emitSessionsChanged } from "./session-change-event.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import { defineValidatedGatewayHandler } from "./validation.js";

export const openFirstRunWelcome = defineValidatedGatewayHandler(
  "openclaw.setup.welcome",
  validateSystemAgentSetupAutoParams,
  async (options) => {
    const { context, client, respond } = options;
    const cfg = context.getRuntimeConfig();
    const agentId = tryResolveSoleAgentId(cfg);
    const agent = agentId && resolveAgentConfig(cfg, agentId);
    if (
      !agentId ||
      isReservedSystemAgentId(agentId) ||
      !agent ||
      agent.name ||
      agent.identity?.name
    ) {
      respond(true, { sessionKey: null });
      return;
    }
    const roster = await listProjectedSessions({
      projection: requireSessionRowProjection(context),
      context,
      client,
      opts: {
        limit: 1,
        archived: "all",
        excludeSystem: true,
        excludeCron: true,
        rowMode: "compact",
      },
    });
    if (roster.count) {
      respond(true, { sessionKey: null });
      return;
    }
    const copy = firstRunWelcomeCopy(resolveNavigatorLocale(client?.connect.locale ?? ""));
    const authority = readGatewayRequestMutationAuthority(options);
    const session = await createGatewaySession({
      cfg,
      getCurrentConfig: context.getRuntimeConfig,
      agentId,
      key: `agent:${agentId}:dashboard:welcome`,
      displayName: copy.title,
      commandSource: "webchat",
      creation: resolveOperatorSessionCreation(client),
      requestingOperatorScopes: client?.connect.scopes,
      requestingOperatorProfileId: client?.authenticatedUserProfile?.profileId,
      operatorRoleActor: resolveGatewayOperatorRoleActor(client),
      commitGuard: authority.assertCurrent,
      initialAssistantMessage: {
        message: buildAssistantMessage({
          model: {
            api: OPENCLAW_TRANSCRIPT_ARTIFACT_API,
            provider: OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
            id: "onboarding",
          },
          content: [
            { type: "text", text: [copy.intro, copy.fallback, copy.question].join("\n\n") },
          ],
          stopReason: "stop",
          usage: buildUsageWithNoCost({}),
        }),
      },
    });
    if (!session.ok) {
      respond(false, undefined, session.error);
      return;
    }
    emitSessionsChanged(context, { agentId, sessionKey: session.key, reason: "created" });
    respond(true, { sessionKey: session.key, agentId });
  },
);
