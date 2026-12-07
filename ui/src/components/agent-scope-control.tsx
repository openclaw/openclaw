import { createMemo, Show } from "solid-js";
import type { GatewayAgentRow } from "../api/types.ts";
import type { AgentSelectionCapability } from "../app/agent-selection.ts";
import { listSelectableAgents, normalizeAgentLabel } from "../lib/agents/display.ts";
import { t } from "../lib/reactive/i18n.ts";
import { normalizeAgentId } from "../lib/sessions/session-key.ts";
import type { AgentSelectOption } from "./agent-select-types.ts";
import "./agent-select-registration.ts";

export type AgentScopeParams = {
  agents: readonly GatewayAgentRow[];
  additionalAgentIds?: readonly string[];
  selection: AgentSelectionCapability;
  allowAll?: boolean;
  selectedId?: string | null;
};

/** The picker's options and current value; undefined when there is nothing to choose. */
export function createAgentScopeChoice(params: AgentScopeParams) {
  const roster = createMemo(() => params.agents);
  const additionalAgentIds = createMemo(() => params.additionalAgentIds);
  const requestedSelected = createMemo(
    () => params.selectedId ?? params.selection.state.scopeId ?? "",
  );
  const includeAll = createMemo(() => params.allowAll !== false);
  const selection = createMemo(() => {
    const configuredAgents = roster();
    const requestedId = requestedSelected();
    const selectedId = requestedId ? normalizeAgentId(requestedId) : "";
    const allowAll = includeAll();
    // Do not let historical or selected IDs reintroduce a typed system row.
    const systemAgentIds = new Set(
      configuredAgents
        .filter((agent) => agent.kind === "system")
        .map((agent) => normalizeAgentId(agent.id)),
    );
    const selectableAgents = listSelectableAgents(configuredAgents);
    if (selectableAgents.length <= 1) {
      return undefined;
    }
    const agentsById = new Map(
      selectableAgents.map((agent) => {
        const agentId = normalizeAgentId(agent.id);
        return [agentId, agentId === agent.id ? agent : { ...agent, id: agentId }] as const;
      }),
    );
    for (const value of additionalAgentIds() ?? []) {
      if (!value.trim()) {
        continue;
      }
      const agentId = normalizeAgentId(value);
      if (!systemAgentIds.has(agentId) && !agentsById.has(agentId)) {
        agentsById.set(agentId, { id: agentId });
      }
    }
    if (selectedId && !systemAgentIds.has(selectedId) && !agentsById.has(selectedId)) {
      agentsById.set(selectedId, { id: selectedId });
    }
    const agents = [...agentsById.values()].toSorted((left, right) =>
      normalizeAgentLabel(left).localeCompare(normalizeAgentLabel(right)),
    );
    const selected = systemAgentIds.has(selectedId)
      ? allowAll
        ? ""
        : (agents[0]?.id ?? "")
      : selectedId;
    const options: AgentSelectOption[] = [
      ...(allowAll
        ? [{ value: "", label: t("agentScope.allAgents"), icon: "users" as const }]
        : []),
      ...agents.map((agent) => ({
        value: agent.id,
        label: normalizeAgentLabel(agent),
        agent,
      })),
    ];
    return { options, selected, allowAll };
  });
  return selection;
}

/** Applies a picked value through the same capability the header picker uses. */
export function selectAgentScope(params: AgentScopeParams, allowAll: boolean, value: string) {
  if (allowAll) {
    params.selection.setScope(value || null);
  } else {
    params.selection.set(value || null);
  }
}

export function AgentScopeControl(params: AgentScopeParams) {
  const selection = createAgentScopeChoice(params);
  return (
    <Show when={selection()}>
      {(control) => (
        <div class="agent-scope-control">
          <openclaw-agent-select
            prop:disabled={false}
            prop:options={control().options}
            prop:value={control().selected}
            prop:accessibleLabel={t("agentScope.label")}
            prop:menuLabel={t("agentScope.label")}
            prop:onSelect={(value: string) => selectAgentScope(params, control().allowAll, value)}
          />
        </div>
      )}
    </Show>
  );
}
