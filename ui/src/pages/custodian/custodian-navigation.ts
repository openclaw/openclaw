import { selectApplicationSession } from "../../app/agent-selection.ts";
import { chatInputOwnerForContext } from "../../app/chat-input-owner.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { CUSTODIAN_PANEL_TOGGLE_EVENT } from "../../components/panel-toggle-contract.ts";
import { t } from "../../i18n/index.ts";
import { registerPluginManagementEnglish } from "../../i18n/locales/en-plugin-management.ts";
import {
  resolveSessionNavigationAgentId,
  sessionNavigationTarget,
} from "../../lib/sessions/route-navigation.ts";
import {
  buildAgentMainSessionKey,
  resolveUiConfiguredMainKey,
} from "../../lib/sessions/session-key.ts";
import { requestExplicitAgentStart } from "../chat/explicit-agent-start-action.ts";
import type { CustodianConfiguredInferenceState } from "./custodian-session-variant.ts";

registerPluginManagementEnglish();

export function navigateFromCustodianSetup(
  context: ApplicationContext | null,
  destination: "chat" | "model-setup" | "profile",
  inferenceState: CustodianConfiguredInferenceState,
): void {
  if (destination === "chat" && inferenceState === "utility") {
    context?.navigate("model-providers", { search: "?firstRun=1" });
  } else {
    context?.navigate(destination);
  }
}

/**
 * Route an `open-agent` reply to the destination agent chat. Resolves the
 * target session (refreshing the roster for an explicit agent), navigates to
 * it, focuses its composer, and closes the Ask OpenClaw dock when present.
 * Returns "stale" when the store's request context moved on mid-refresh.
 */
export async function performCustodianAgentHandoff(params: {
  context: ApplicationContext;
  agentId?: string;
  hatchDraft: boolean;
  startFirstTurn?: boolean;
  sessionKey?: string;
  isCurrent: () => boolean;
}): Promise<"navigated" | "exit-setup" | "stale"> {
  const { context } = params;
  if (!params.isCurrent()) {
    return "stale";
  }
  let sessionKey = params.sessionKey ?? context.gateway.snapshot.sessionKey?.trim();
  if (params.agentId) {
    const roster = await context.agents.refreshList();
    if (!params.isCurrent()) {
      return "stale";
    }
    if (!roster) {
      throw new Error(context.agents.state.agentsError ?? t("custodian.handoffUnavailable"));
    }
    sessionKey = buildAgentMainSessionKey({ agentId: params.agentId, mainKey: roster.mainKey });
    selectApplicationSession({
      selection: context.agentSelection,
      gateway: context.gateway,
      sessionKey,
      agentId: params.agentId,
    });
  }
  if (!sessionKey) {
    return "exit-setup";
  }
  const target = sessionNavigationTarget({
    face: "chat",
    sessionKey,
    fallbackAgentId: resolveSessionNavigationAgentId(context),
    basePath: context.basePath,
    mainKey: resolveUiConfiguredMainKey({
      agentsList: context.agents.state.agentsList,
      hello: context.gateway.snapshot.hello,
    }),
    focusComposer: !params.hatchDraft,
  });
  const navigation = {
    pathname: target.options.pathname,
    ...(params.hatchDraft
      ? { search: `?draft=${encodeURIComponent(t("custodian.hatchDraft"))}` }
      : target.options.search
        ? { search: target.options.search }
        : {}),
  };
  const client = context.gateway.snapshot.client;
  if (params.startFirstTurn) {
    context.assistantDock.closingForNavigation = true;
    try {
      await context.navigateAndWait("chat", navigation);
    } finally {
      context.assistantDock.closingForNavigation = false;
    }
    if (
      context.gateway.snapshot.client !== client ||
      context.router.getState().location.pathname !== target.options.pathname
    ) {
      return "stale";
    }
  } else {
    context.navigate("chat", navigation);
  }
  window.dispatchEvent(new CustomEvent(CUSTODIAN_PANEL_TOGGLE_EVENT, { detail: { open: false } }));
  if (params.startFirstTurn) {
    chatInputOwnerForContext(context).claim("page");
    requestExplicitAgentStart(context, sessionKey);
  }
  return "navigated";
}
