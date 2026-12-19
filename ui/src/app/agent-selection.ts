import { registerListener } from "../../../src/shared/listeners.js";
import type { AgentsListResult } from "../api/types.ts";
import { normalizeAgentId, parseAgentSessionKey } from "../lib/sessions/session-key.ts";
import type { UiPreferences } from "./settings.ts";

type AgentSelectionGateway = {
  readonly connection: {
    gatewayUrl: string;
  };
  readonly snapshot: {
    assistantAgentId: string | null;
  };
  subscribe: (listener: (snapshot: AgentSelectionGateway["snapshot"]) => void) => () => void;
};

type AgentSelectionState = {
  selectedId: string | null;
  scopeId: string | null;
};

export type AgentSelectionCapability = Omit<
  ReturnType<typeof createAgentSelectionCapability>,
  "dispose"
>;

export function selectApplicationSession(params: {
  selection: Pick<AgentSelectionCapability, "set">;
  gateway: { setSessionKey: (sessionKey: string) => void };
  sessionKey: string;
  agentId?: string | null;
  background?: boolean;
}): void {
  const agentId = params.agentId?.trim() || parseAgentSessionKey(params.sessionKey)?.agentId;
  if (agentId) {
    if (params.background) {
      params.selection.set(normalizeAgentId(agentId), { background: true });
    } else {
      params.selection.set(normalizeAgentId(agentId));
    }
  }
  params.gateway.setSessionKey(params.sessionKey);
}

export function createAgentSelectionCapability(
  gateway: AgentSelectionGateway,
  roster: {
    readonly state: { agentsList: AgentsListResult | null };
    subscribe: (listener: () => void) => () => void;
  },
  persistence?: {
    load: (gatewayUrl: string) => string | null;
    save: (gatewayUrl: string, selectedAgentId: string | null) => void;
  },
  preferences?: {
    readonly settings: Pick<
      UiPreferences,
      "gatewayUrl" | "sidebarAgentsMode" | "sidebarPreTeamScope"
    >;
    patch: (patch: Pick<UiPreferences, "sidebarPreTeamScope">) => void;
    subscribe: (listener: () => void) => () => void;
  },
  options: { requireConfiguredAgent?: boolean } = {},
) {
  const reconcileSelectedId = (value: string | null): string | null => {
    const selectedId = value?.trim() ? normalizeAgentId(value) : null;
    const agentsList = roster.state.agentsList;
    if (!agentsList && !options.requireConfiguredAgent) {
      return selectedId;
    }
    const agents =
      agentsList?.agents.filter(
        (agent) => !options.requireConfiguredAgent || agent.kind !== "system",
      ) ?? [];
    const hasAgent = (id: string | null) =>
      agents.some((agent) => normalizeAgentId(agent.id) === id);
    const defaultId = agentsList ? normalizeAgentId(agentsList.defaultId) : null;
    return hasAgent(selectedId)
      ? selectedId
      : hasAgent(defaultId)
        ? defaultId
        : agents[0]
          ? normalizeAgentId(agents[0].id)
          : null;
  };
  const resolveScopeId = (value: string | null): string | null => {
    const scopeId = value?.trim() ? normalizeAgentId(value) : null;
    const isSystem = roster.state.agentsList?.agents.some(
      (agent) => agent.kind === "system" && normalizeAgentId(agent.id) === scopeId,
    );
    return isSystem ? null : scopeId;
  };
  let gatewayUrl = gateway.connection.gatewayUrl;
  const persistedId = persistence?.load(gatewayUrl)?.trim();
  const initialId = persistedId
    ? normalizeAgentId(persistedId)
    : gateway.snapshot.assistantAgentId
      ? normalizeAgentId(gateway.snapshot.assistantAgentId)
      : null;
  const initialSelectedId = reconcileSelectedId(initialId);
  let pendingConfiguredId =
    options.requireConfiguredAgent && !roster.state.agentsList && persistedId
      ? normalizeAgentId(persistedId)
      : null;
  let teamMode = preferences?.settings.sidebarAgentsMode === "roster";
  const rememberedScope = (fallback: string | null) =>
    resolveScopeId(
      preferences?.settings.sidebarPreTeamScope === undefined
        ? fallback
        : preferences.settings.sidebarPreTeamScope,
    );
  let previousScopeId = rememberedScope(initialSelectedId);
  let previousScopeNeedsRoster =
    preferences?.settings.sidebarPreTeamScope === undefined && !roster.state.agentsList;
  let scopeNeedsRoster = !teamMode && previousScopeNeedsRoster;
  let configuredIds = new Set(
    roster.state.agentsList?.agents.map((agent) => normalizeAgentId(agent.id)),
  );
  let state: AgentSelectionState = {
    selectedId: initialSelectedId,
    scopeId: options.requireConfiguredAgent ? initialSelectedId : teamMode ? null : previousScopeId,
  };
  let assistantAgentId = gateway.snapshot.assistantAgentId
    ? normalizeAgentId(gateway.snapshot.assistantAgentId)
    : null;
  let followsGatewayDefault =
    !persistedId || (!pendingConfiguredId && initialSelectedId !== normalizeAgentId(persistedId));
  if (persistedId && followsGatewayDefault) {
    persistence?.save(gatewayUrl, null);
  }
  const listeners = new Set<(next: AgentSelectionState) => void>();
  let intentRevision = 0;
  let publishedIntentRevision = intentRevision;

  const publish = (next: AgentSelectionState) => {
    const selectedId = reconcileSelectedId(next.selectedId);
    const scopeId = options.requireConfiguredAgent
      ? selectedId
      : teamMode || selectedId === next.selectedId
        ? next.scopeId
        : selectedId;
    const reconciled = { selectedId, scopeId: resolveScopeId(scopeId) };
    if (
      state.selectedId === reconciled.selectedId &&
      state.scopeId === reconciled.scopeId &&
      publishedIntentRevision === intentRevision
    ) {
      return;
    }
    publishedIntentRevision = intentRevision;
    state = reconciled;
    for (const listener of listeners) {
      listener(state);
    }
  };

  const stopPreferences = preferences?.subscribe(() => {
    if (gateway.connection.gatewayUrl !== gatewayUrl) {
      return;
    }
    const nextTeamMode = preferences.settings.sidebarAgentsMode === "roster";
    if (nextTeamMode === teamMode) {
      return;
    }
    intentRevision += 1;
    teamMode = nextTeamMode;
    if (teamMode) {
      previousScopeId = state.scopeId;
      previousScopeNeedsRoster = scopeNeedsRoster;
    } else {
      previousScopeId = rememberedScope(previousScopeId);
    }
    scopeNeedsRoster = !teamMode && previousScopeNeedsRoster;
    preferences.patch({ sidebarPreTeamScope: teamMode ? previousScopeId : undefined });
    publish({ ...state, scopeId: teamMode ? null : previousScopeId });
  });
  const stopGateway = gateway.subscribe((next) => {
    const nextAssistantAgentId = next.assistantAgentId
      ? normalizeAgentId(next.assistantAgentId)
      : null;
    const assistantChanged = nextAssistantAgentId !== assistantAgentId;
    assistantAgentId = nextAssistantAgentId;
    const nextGatewayUrl = gateway.connection.gatewayUrl;
    if (nextGatewayUrl !== gatewayUrl) {
      gatewayUrl = nextGatewayUrl;
      intentRevision += 1;
      pendingConfiguredId = null;
      const nextPersistedId = persistence?.load(gatewayUrl)?.trim();
      followsGatewayDefault = !nextPersistedId;
      const selectedId = nextPersistedId ? normalizeAgentId(nextPersistedId) : nextAssistantAgentId;
      teamMode = preferences?.settings.sidebarAgentsMode === "roster";
      previousScopeId = rememberedScope(selectedId);
      previousScopeNeedsRoster =
        preferences?.settings.sidebarPreTeamScope === undefined && !roster.state.agentsList;
      scopeNeedsRoster = !teamMode && previousScopeNeedsRoster;
      configuredIds.clear();
      publish({ selectedId, scopeId: teamMode ? null : previousScopeId });
      return;
    }
    if (assistantChanged && followsGatewayDefault && nextAssistantAgentId) {
      if (!teamMode) {
        scopeNeedsRoster = !roster.state.agentsList;
      }
      publish({
        selectedId: nextAssistantAgentId,
        scopeId: teamMode ? state.scopeId : nextAssistantAgentId,
      });
    }
  });
  const stopRoster = roster.subscribe(() => {
    if (options.requireConfiguredAgent) {
      const requestedId =
        pendingConfiguredId ?? (followsGatewayDefault ? assistantAgentId : state.selectedId);
      const selectedId = reconcileSelectedId(requestedId);
      if (roster.state.agentsList) {
        pendingConfiguredId = null;
        if (!followsGatewayDefault && selectedId !== requestedId) {
          followsGatewayDefault = true;
          persistence?.save(gatewayUrl, null);
        }
      } else if (!followsGatewayDefault) {
        pendingConfiguredId = requestedId;
      }
      publish({ selectedId, scopeId: selectedId });
      return;
    }
    const nextIds = new Set(
      roster.state.agentsList?.agents.map((agent) => normalizeAgentId(agent.id)),
    );
    let scopeId = state.scopeId;
    if (roster.state.agentsList) {
      if (
        previousScopeId &&
        (previousScopeNeedsRoster || configuredIds.has(previousScopeId)) &&
        !nextIds.has(previousScopeId)
      ) {
        previousScopeId = resolveScopeId(reconcileSelectedId(previousScopeId));
        if (teamMode) {
          preferences?.patch({ sidebarPreTeamScope: previousScopeId });
        }
      }
      previousScopeNeedsRoster = false;
      scopeNeedsRoster = false;
      if (
        teamMode &&
        state.scopeId &&
        configuredIds.has(state.scopeId) &&
        !nextIds.has(state.scopeId)
      ) {
        scopeId = null;
      }
      configuredIds = nextIds;
    }
    if (!followsGatewayDefault && reconcileSelectedId(state.selectedId) !== state.selectedId) {
      followsGatewayDefault = true;
      persistence?.save(gatewayUrl, null);
    }
    if (followsGatewayDefault && assistantAgentId) {
      publish({
        selectedId: assistantAgentId,
        scopeId: teamMode || state.selectedId === assistantAgentId ? scopeId : assistantAgentId,
      });
    } else {
      publish({ ...state, scopeId });
    }
  });

  const setSelectedId = (agentId: string | null, intent?: { background?: boolean }) => {
    if (!intent?.background) {
      intentRevision += 1;
    }
    const selectedId = agentId?.trim() ? normalizeAgentId(agentId) : null;
    pendingConfiguredId =
      options.requireConfiguredAgent && !roster.state.agentsList ? selectedId : null;
    followsGatewayDefault =
      !selectedId || (!pendingConfiguredId && reconcileSelectedId(selectedId) !== selectedId);
    if (!teamMode) {
      scopeNeedsRoster = !roster.state.agentsList;
    }
    persistence?.save(gatewayUrl, followsGatewayDefault ? null : selectedId);
    publish({ selectedId, scopeId: teamMode ? state.scopeId : selectedId });
  };
  return {
    get state() {
      return state;
    },
    get intentRevision() {
      return intentRevision;
    },
    set: setSelectedId,
    setScope(agentId: string | null) {
      if (options.requireConfiguredAgent) {
        setSelectedId(agentId);
        return;
      }
      intentRevision += 1;
      scopeNeedsRoster = false;
      const scopeId = agentId?.trim() ? normalizeAgentId(agentId) : null;
      publish({ ...state, scopeId });
    },
    subscribe: (listener: (state: AgentSelectionState) => void) =>
      registerListener(listeners, listener),
    dispose() {
      stopPreferences?.();
      stopGateway();
      stopRoster();
      listeners.clear();
    },
  };
}
