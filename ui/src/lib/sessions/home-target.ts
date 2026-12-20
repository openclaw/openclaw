import type { ApplicationContext } from "../../app/context.ts";
import type { ApplicationGatewaySnapshot } from "../../app/gateway.ts";
import { listSelectableAgents } from "../agents/display.ts";
import {
  buildAgentMainSessionKey,
  normalizeAgentId,
  resolveUiConfiguredMainKey,
  resolveUiConversationIdentity,
  resolveUiDefaultAgentId,
} from "./session-key.ts";

/** Home and contextual help use the sidebar's one agent selection. */
export function selectedHomeTarget(
  context: Pick<ApplicationContext, "agents" | "gateway" | "agentSelection"> | undefined,
  defaults: {
    agentsList?: ApplicationContext["agents"]["state"]["agentsList"];
    hello?: ApplicationGatewaySnapshot["hello"];
  } = {
    agentsList: context?.agents.state.agentsList,
    hello: context?.gateway.snapshot.hello,
  },
) {
  const agents = listSelectableAgents(defaults.agentsList?.agents ?? []);
  const rawSelected = context?.agentSelection.state.selectedId;
  const selected = rawSelected ? normalizeAgentId(rawSelected) : "";
  const defaultId = resolveUiDefaultAgentId(defaults);
  const agentId =
    agents.find((agent) => agent.id === selected)?.id ??
    agents.find((agent) => agent.id === defaultId)?.id ??
    agents[0]?.id ??
    defaultId;
  return {
    ...resolveUiConversationIdentity(
      defaults,
      buildAgentMainSessionKey({ agentId, mainKey: resolveUiConfiguredMainKey(defaults) }),
      agentId,
    ),
    agentId,
  };
}

export function captureHomeHelpTarget(context: ApplicationContext) {
  const target = selectedHomeTarget(context);
  const { client, selfUser, hello } = context.gateway.snapshot;
  const connectionRevision = context.gateway.connectionRevision;
  const selectionRevision = context.agentSelection.intentRevision;
  const selectedId = context.agentSelection.state.selectedId;
  const recoveryScope = hello?.auth?.recoveryScope;
  return {
    ...target,
    isCurrent: () => {
      const snapshot = context.gateway.snapshot;
      const current = selectedHomeTarget(context);
      return (
        snapshot.client === client &&
        snapshot.selfUser?.id === selfUser?.id &&
        snapshot.hello?.auth?.recoveryScope === recoveryScope &&
        context.gateway.connectionRevision === connectionRevision &&
        context.agentSelection.intentRevision === selectionRevision &&
        context.agentSelection.state.selectedId === selectedId &&
        current.agentId === target.agentId &&
        current.sessionKey === target.sessionKey
      );
    },
  };
}
