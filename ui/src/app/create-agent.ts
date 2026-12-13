import { routeIdFromPath } from "../app-route-paths.ts";
import { t } from "../i18n/index.ts";
import { registerAgentCreationEnglish } from "../i18n/locales/en-agent-creation.ts";
import { AgentCreationUncertainError } from "../lib/agents/creation-recovery.runtime.ts";
import type { AgentCreationIdentity } from "../lib/agents/creation-recovery.ts";
import { formatUiError } from "../lib/format-error.ts";
import { canCallGatewayMethod, isGatewayMethodAdvertised } from "../lib/gateway-methods.ts";
import { sessionNavigationTarget } from "../lib/sessions/route-navigation.ts";
import {
  buildAgentMainSessionKey,
  resolveUiConfiguredMainKey,
} from "../lib/sessions/session-key.ts";
import { showToast } from "../lib/toast.ts";
import { selectApplicationSession } from "./agent-selection.ts";
import type { ApplicationContext } from "./context.ts";
import { patchSettings } from "./settings.ts";

registerAgentCreationEnglish();

/** Creation belongs to the application, so closing the selector cannot cancel it. */
export async function createApplicationAgent(
  context: ApplicationContext,
  identity?: AgentCreationIdentity,
): Promise<boolean> {
  const snapshot = context.gateway.snapshot;
  if (!canCallGatewayMethod(snapshot, "agents.create", "operator.admin")) {
    const reason =
      !snapshot.client || snapshot.phase !== "connected" || !snapshot.hello
        ? "agentChip.creationRequiresConnection"
        : isGatewayMethodAdvertised(snapshot, "agents.create") !== true
          ? "agentChip.creationUnsupported"
          : "agentChip.creationUnavailable";
    showToast({ severity: "error", message: t(reason), durationMs: 12_000 });
    return false;
  }
  const client = context.gateway.snapshot.client;
  const gatewayUrl = context.gateway.connection.gatewayUrl;
  const initialLocation = context.router.getState().location;
  const initialRouteId = routeIdFromPath(initialLocation.pathname, context.basePath);
  let location = initialLocation;
  const selectionRevision = context.agentSelection.intentRevision;
  const creation = { sessionKey: "", admitted: false };
  let clearPending = () => {};
  let created = false;
  const ownsForeground = () =>
    context.router.getState().location === location &&
    context.agentSelection.intentRevision === selectionRevision;
  const restoreUncreatedChat = () => {
    if (creation.sessionKey && ownsForeground() && initialRouteId) {
      context.replace(initialRouteId, initialLocation);
    }
  };
  try {
    const name = identity?.name.trim() || t("agentChip.newAgent");
    const result = await context.agents.create(
      name,
      (agentId) => {
        creation.sessionKey = buildAgentMainSessionKey({
          agentId,
          mainKey: resolveUiConfiguredMainKey({
            agentsList: context.agents.state.agentsList,
            hello: context.gateway.snapshot.hello,
          }),
        });
        const target = sessionNavigationTarget({
          context,
          face: "chat",
          sessionKey: creation.sessionKey,
          agentId,
          preferenceDerivedFace: true,
          exactKey: true,
        });
        clearPending = context.chatSubmissions.beginCreate({
          creation,
          message: null,
          displayName: name,
          canDisplay: () =>
            context.gateway.snapshot.client === client &&
            context.router.getState().location.pathname === target.options.pathname,
        });
        context.navigate("chat", target.options);
        location = context.router.getState().location;
      },
      identity,
    );
    if (!result || context.gateway.snapshot.client !== client || !client) {
      if (context.gateway.snapshot.client === client) {
        restoreUncreatedChat();
      }
      return false;
    }
    created = true;
    const { agentId, onboarding } = result;
    const sessionKey = onboarding.sessionKey;
    // A user who navigated away keeps their foreground; the agent and its chat
    // still exist and appear in the normal agent/session roster.
    creation.admitted = true;
    const foreground = ownsForeground();
    patchSettings(
      {
        gatewayUrl,
        sidebarRecentlyCreatedAgentId: agentId,
        ...(foreground ? { sidebarAgentsMode: "chip" as const } : {}),
      },
      { selectGateway: false },
    );
    if (foreground) {
      selectApplicationSession({
        selection: context.agentSelection,
        gateway: context.gateway,
        sessionKey,
        agentId,
      });
    }
    if (onboarding.status === "error") {
      throw new Error(onboarding.error);
    }
  } catch (error) {
    const current = context.gateway.snapshot.client === client;
    if (!created && current) {
      restoreUncreatedChat();
    }
    if (!created && identity) {
      throw error;
    }
    if (!current) {
      return false;
    }
    showToast({
      severity: created ? "warning" : "error",
      message:
        error instanceof AgentCreationUncertainError
          ? error.message
          : t(created ? "agentChip.chatStartFailed" : "agentChip.creationFailed", {
              error: formatUiError(error),
            }),
      durationMs: 12_000,
    });
  } finally {
    clearPending();
  }
  return created;
}
