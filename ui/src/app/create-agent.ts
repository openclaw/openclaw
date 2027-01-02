import { isGatewayProtocolResponseError } from "@openclaw/gateway-client/browser";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { routeIdFromPath } from "../app-route-paths.ts";
import { t } from "../i18n/index.ts";
import { registerAgentCreationEnglish } from "../i18n/locales/en-agent-creation.ts";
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

function reconnected(gateway: ApplicationContext["gateway"], client: unknown): Promise<void> {
  const ready = () =>
    gateway.snapshot.client !== client ||
    !["starting", "connecting", "reconnecting"].includes(gateway.snapshot.phase);
  if (ready()) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const stop = gateway.subscribe(() => {
      if (ready()) {
        stop();
        resolve();
      }
    });
  });
}

export async function createApplicationAgent(
  context: ApplicationContext,
  identity?: { name: string; avatar: string | null },
  onFailed?: (error: string) => void,
): Promise<void> {
  const snapshot = context.gateway.snapshot;
  if (!canCallGatewayMethod(snapshot, "agents.create", "operator.admin")) {
    const reason =
      !snapshot.client || snapshot.phase !== "connected" || !snapshot.hello
        ? "agentChip.creationRequiresConnection"
        : isGatewayMethodAdvertised(snapshot, "agents.create") !== true
          ? "agentChip.creationUnsupported"
          : "agentChip.creationUnavailable";
    if (onFailed) {
      onFailed(t(reason));
    } else {
      showToast({ severity: "error", message: t(reason), durationMs: 12_000 });
    }
    return;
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
    const attempt = { started: false };
    const create = () => {
      attempt.started = false;
      return context.agents.create(
        name,
        open,
        identity?.avatar ? { avatar: identity.avatar } : undefined,
      );
    };
    const open = (agentId: string) => {
      attempt.started = true;
      if (creation.sessionKey) {
        return;
      }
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
    };
    let result = await create();
    while (!result && attempt.started && context.gateway.snapshot.client === client) {
      await reconnected(context.gateway, client);
      if (context.gateway.snapshot.client !== client) {
        break;
      }
      if (context.gateway.snapshot.phase !== "connected") {
        throw new Error(
          context.gateway.snapshot.lastError ?? t("agentChip.creationRequiresConnection"),
        );
      }
      result = await create();
    }
    if (!result || context.gateway.snapshot.client !== client || !client) {
      if (context.gateway.snapshot.client === client) {
        restoreUncreatedChat();
      }
      return;
    }
    created = true;
    const { agentId, onboarding } = result;
    const sessionKey = onboarding.sessionKey;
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
    if (context.gateway.snapshot.client !== client) {
      return;
    }
    const accountProblem =
      isGatewayProtocolResponseError(error) &&
      isRecord(error.details) &&
      error.details.accountProblem === true;
    const message = t(
      created
        ? "agentChip.chatStartFailed"
        : accountProblem
          ? "agentChip.creationAccountFailed"
          : "agentChip.creationFailed",
      { error: formatUiError(error) },
    );
    if (!created) {
      const waiting = ownsForeground();
      restoreUncreatedChat();
      if (waiting && onFailed) {
        onFailed(message);
        return;
      }
    }
    showToast({ severity: created ? "warning" : "error", message, durationMs: 12_000 });
  } finally {
    clearPending();
  }
}
