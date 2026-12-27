import {
  ErrorCodes,
  errorShape,
  validateFirstRunWelcomeParams,
  validateFirstRunWelcomeStartParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { resolveAgentConfig, tryResolveSoleAgentId } from "../../agents/agent-scope-config.js";
import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import { loadAgentIdentityFromWorkspaceAsync } from "../../agents/identity-file.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { patchSessionEntryCore } from "../../config/sessions/session-accessor.sqlite-entry.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { sessionEntryCommitGuardOptions } from "../../config/sessions/session-source-authority.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { resolveNavigatorLocale } from "../../shared/control-ui-locale.js";
import {
  firstRunWelcomeCopy,
  firstRunWelcomePrompt,
  withFirstRunWelcomeCards,
  MOLTY_IDENTITY,
} from "../../shared/first-run-welcome.js";
import { isReservedSystemAgentId } from "../../system-agent/agent-id.js";
import { waitForAgentJob } from "../agent-turn/agent-job.js";
import { firstRunWelcomeSessionKey } from "../first-run-welcome-session.js";
import { resolveGatewayOperatorRoleActor } from "../operator-role-policy.js";
import { createGatewaySession } from "../session-create-service.js";
import { resolveOperatorSessionCreation } from "../session-creation-provenance.js";
import { requireSessionRowProjection } from "../session-row-projection-access.js";
import { listProjectedSessions } from "../session-utils-list.js";
import { buildWelcomePluginRecommendations } from "../welcome-plugin-recommendations.js";
import { agentsHandlers } from "./agents.js";
import { handleTrustedInternalChatSend } from "./chat-send-handler.js";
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
        limit: 2,
        archived: "all",
        excludeSystem: true,
        excludeCron: true,
        rowMode: "compact",
      },
    });
    const sessionKey = firstRunWelcomeSessionKey(agentId);
    if (roster.count) {
      const saved =
        roster.count === 1 && roster.sessions[0]?.key === sessionKey
          ? await readSessionEntryReadOnlyInWorker({
              agentId,
              sessionKey,
              storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId }),
            })
          : undefined;
      respond(
        true,
        saved?.pendingFirstRunWelcome && !saved.archivedAt
          ? { sessionKey, agentId }
          : { sessionKey: null },
      );
      return;
    }
    const authority = readGatewayRequestMutationAuthority(options);
    const identity = {
      ...(await loadAgentIdentityFromWorkspaceAsync(resolveAgentWorkspaceDir(cfg, agentId))),
      ...agent.identity,
    };
    const authoredName = agent.name ?? identity.name;
    const agentName = authoredName ?? MOLTY_IDENTITY.name;
    if (!authoredName) {
      let named = false;
      await agentsHandlers["agents.update"]!({
        ...options,
        req: { ...options.req, method: "agents.update" },
        params: {
          agentId,
          name: MOLTY_IDENTITY.name,
          ...(identity.avatar || identity.emoji ? {} : { avatar: MOLTY_IDENTITY.avatar }),
        },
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
    const locale = resolveNavigatorLocale(client?.connect.locale ?? "");
    const copy = firstRunWelcomeCopy(locale, agentName);
    const cards = await buildWelcomePluginRecommendations({
      config: context.getRuntimeConfig(),
      client,
      localMacCards: options.params.localMacCards,
    });
    const session = await createGatewaySession({
      cfg: context.getRuntimeConfig(),
      getCurrentConfig: context.getRuntimeConfig,
      agentId,
      key: sessionKey,
      displayName: copy.title,
      commandSource: "webchat",
      creation: resolveOperatorSessionCreation(client),
      requestingOperatorScopes: client?.connect.scopes,
      requestingOperatorProfileId: client?.authenticatedUserProfile?.profileId,
      operatorRoleActor: resolveGatewayOperatorRoleActor(client),
      commitGuard: authority.assertCurrent,
      firstRunWelcome: { locale, agentName, cards },
    });
    if (!session.ok) {
      respond(false, undefined, session.error);
      return;
    }
    emitSessionsChanged(context, { agentId, sessionKey: session.key, reason: "created" });
    respond(true, { sessionKey: session.key, agentId });
  },
);

export const startFirstRunWelcome = defineValidatedGatewayHandler(
  "openclaw.setup.welcome.start",
  validateFirstRunWelcomeStartParams,
  async (options) => {
    const {
      context,
      params: { sessionKey },
      respond,
    } = options;
    const cfg = context.getRuntimeConfig();
    const agentId = tryResolveSoleAgentId(cfg);
    if (
      !agentId ||
      sessionKey !== firstRunWelcomeSessionKey(agentId) ||
      isReservedSystemAgentId(agentId)
    ) {
      respond(true, { started: false });
      return;
    }
    const authority = readGatewayRequestMutationAuthority(options);
    let welcome: InternalSessionEntry["pendingFirstRunWelcome"];
    let sessionId: string | undefined;
    const scope = {
      agentId,
      sessionKey,
      storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId }),
    };
    const patchOptions = {
      preserveActivity: true,
      ...sessionEntryCommitGuardOptions(authority.assertCurrent),
    };
    const claimed = await patchSessionEntryCore(
      scope,
      (current) => {
        welcome = current.archivedAt ? undefined : current.pendingFirstRunWelcome;
        if (!welcome) {
          return null;
        }
        sessionId = current.sessionId;
        return { pendingFirstRunWelcome: undefined };
      },
      patchOptions,
    );
    if (!welcome || !claimed || !sessionId) {
      respond(true, { started: false });
      return;
    }
    const { locale, agentName, cards } = welcome;
    const copy = firstRunWelcomeCopy(locale, agentName);
    const runId = `welcome:${sessionId}`;
    const release = options.sessionMutationAuthorization?.retain?.();
    using _ = { [Symbol.dispose]: () => release?.() };
    let response: Parameters<typeof respond> | undefined;
    await handleTrustedInternalChatSend(
      {
        ...options,
        req: { ...options.req, method: "chat.send" },
        params: {
          sessionKey,
          agentId,
          expectedLeafEntryId: null,
          message: firstRunWelcomePrompt(copy, cards.length > 0),
          idempotencyKey: runId,
          deliver: false,
          suppressCommandInterpretation: true,
          systemInputProvenance: { kind: "internal_system", sourceTool: "first_run_welcome" },
        },
        respond: (...args) => {
          response ??= args;
        },
      },
      undefined,
      {
        transcript: { display: false },
        toolsAllow: [],
        deferWorkspaceBootstrap: true,
        ...(cards.length
          ? {
              prepareAssistantTranscriptMessage: (message) =>
                withFirstRunWelcomeCards(message, copy.matching, cards),
            }
          : {}),
      },
    );
    if (response && !response[0]) {
      const refused = welcome;
      await patchSessionEntryCore(
        scope,
        (current) => (current.archivedAt ? null : { pendingFirstRunWelcome: refused }),
        patchOptions,
      );
      respond(...response);
      return;
    }
    const result = await waitForAgentJob({
      runId,
      source: "chat",
      timeoutMs: resolveTimeoutMs("gateway.first-run-welcome", 120_000),
    });
    if (result?.status !== "ok" || result.terminalReply?.disposition !== "visible") {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.UNAVAILABLE,
          "Your model did not finish the welcome. The chat is saved; you can send a message to continue.",
        ),
      );
      return;
    }
    respond(true, { started: true });
  },
);
