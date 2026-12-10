import { validateFirstRunWelcomeParams } from "../../../packages/gateway-protocol/src/index.js";
import { resolveAgentConfig, tryResolveSoleAgentId } from "../../agents/agent-scope-config.js";
import { buildAssistantMessage, buildUsageWithNoCost } from "../../agents/stream-message-shared.js";
import { ASSISTANT_DISPLAY_CONTENT_FIELD } from "../../shared/assistant-display-content.js";
import { resolveNavigatorLocale } from "../../shared/control-ui-locale.js";
import { firstRunWelcomeCopy, MOLTY_IDENTITY } from "../../shared/first-run-welcome.js";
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
import { buildWelcomePluginRecommendations } from "../welcome-plugin-recommendations.js";
import { agentsHandlers } from "./agents.js";
import { emitSessionsChanged } from "./session-change-event.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import { defineValidatedGatewayHandler } from "./validation.js";

export const openFirstRunWelcome = defineValidatedGatewayHandler(
  "openclaw.setup.welcome",
  validateFirstRunWelcomeParams,
  async (options) => {
    const { context, client, respond } = options;
    const cfg = context.getRuntimeConfig();
    const agentId = tryResolveSoleAgentId(cfg);
    const agent = agentId && resolveAgentConfig(cfg, agentId);
    if (!agentId || isReservedSystemAgentId(agentId) || !agent) {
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
    const authority = readGatewayRequestMutationAuthority(options);
    // A name chosen during setup wins; only an unnamed default agent becomes Molty.
    const agentName = agent.name ?? agent.identity?.name ?? MOLTY_IDENTITY.name;
    if (!agent.name && !agent.identity?.name) {
      let named = false;
      await agentsHandlers["agents.update"]!({
        ...options,
        req: { ...options.req, method: "agents.update" },
        params: { agentId, ...MOLTY_IDENTITY },
        respond: (ok, payload, error, meta) => {
          if (ok) {
            named = true;
          } else {
            respond(false, payload, error, meta);
          }
        },
      });
      if (!named) {
        return;
      }
    }
    const copy = firstRunWelcomeCopy(
      resolveNavigatorLocale(client?.connect.locale ?? ""),
      agentName,
    );
    const cards = await buildWelcomePluginRecommendations({
      config: context.getRuntimeConfig(),
      client,
      localMacCards: options.params.localMacCards,
    });
    const text = cards.length
      ? [copy.intro, copy.matching, copy.secondary, copy.invitation]
      : [copy.intro, copy.fallback, copy.question];
    const message = buildAssistantMessage({
      model: {
        api: OPENCLAW_TRANSCRIPT_ARTIFACT_API,
        provider: OPENCLAW_TRANSCRIPT_ARTIFACT_PROVIDER,
        id: "onboarding",
      },
      content: [{ type: "text", text: text.join("\n\n") }],
      stopReason: "stop",
      usage: buildUsageWithNoCost({}),
    });
    const session = await createGatewaySession({
      cfg: context.getRuntimeConfig(),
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
        // Matched app identities belong to the card renderer, not the model context.
        message: cards.length
          ? {
              ...message,
              [ASSISTANT_DISPLAY_CONTENT_FIELD]: [
                { type: "text", text: [copy.intro, copy.matching].join("\n\n") },
                ...cards,
                { type: "text", text: [copy.secondary, copy.invitation].join("\n\n") },
              ],
            }
          : message,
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
