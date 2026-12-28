/// <reference lib="es2024.collection" />
import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { AgentsListResult } from "../../api/types.ts";
import { t } from "../../i18n/index.ts";
import { listSelectableAgents } from "../../lib/agents/display.ts";
import type { WorkboardCard, WorkboardUiState } from "../../lib/workboard/types.ts";

export type WorkboardAgentsList = Pick<AgentsListResult, "defaultId" | "agents">;
type WorkboardAgentRow = AgentsListResult["agents"][number];
type WorkboardConfiguredAgentOption = { id: string; label: string; isDefault: boolean };
type WorkboardAgentFilterOption = {
  id: WorkboardUiState["agentFilter"];
  label: string;
  description?: string;
};

export function workboardAgentsList(
  agents: Pick<ControlUiHost["agents"], "defaultId" | "rows">,
): WorkboardAgentsList | null {
  const defaultId = agents.defaultId;
  return defaultId === null ? null : { defaultId, agents: [...agents.rows] };
}

export function agentDisplayName(agent: WorkboardAgentRow | undefined, fallback: string): string {
  return agent?.name ?? agent?.identity?.name ?? agent?.id ?? fallback;
}

function cardAgentId(card: WorkboardCard, agentsList: WorkboardAgentsList | null): string {
  return card.agentId?.trim() || agentsList?.defaultId || "";
}

export function findCardAgent(card: WorkboardCard, agentsList: WorkboardAgentsList | null) {
  const id = cardAgentId(card, agentsList);
  return id ? agentsList?.agents.find((agent) => agent.id === id) : undefined;
}

export function cardAgentLabel(
  card: WorkboardCard,
  agentsList: WorkboardAgentsList | null,
): string {
  const fallback = card.agentId?.trim() || t("workboard.defaultAgent");
  return agentDisplayName(findCardAgent(card, agentsList), fallback);
}

export function matchesAgentFilter(
  card: WorkboardCard,
  filter: WorkboardUiState["agentFilter"],
): boolean {
  if (filter === "all") {
    return true;
  }
  const explicitAgentId = card.agentId?.trim();
  if (filter === "default") {
    return !explicitAgentId;
  }
  return explicitAgentId === filter;
}

export function matchesAgentScope(
  card: Pick<WorkboardCard, "agentId">,
  defaultAgentId: string | null | undefined,
  agentId: string | null | undefined,
): boolean {
  if (!agentId) {
    return true;
  }
  const explicitAgentId = card.agentId?.trim();
  return explicitAgentId === agentId || (!explicitAgentId && defaultAgentId === agentId);
}

function buildConfiguredAgentOptions(
  agentsList: WorkboardAgentsList | null,
): WorkboardConfiguredAgentOption[] {
  const seen = new Set<string>();
  const defaultAgentId = normalizeOptionalString(agentsList?.defaultId) ?? "";
  const options: WorkboardConfiguredAgentOption[] = [];
  for (const agent of agentsList?.agents ?? []) {
    const id = normalizeOptionalString(agent.id) ?? "";
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    options.push({
      id,
      label: agentDisplayName(agent, id),
      isDefault: Boolean(defaultAgentId && id === defaultAgentId),
    });
  }
  return options;
}

function defaultAgentFilterLabel(configuredAgents: readonly WorkboardConfiguredAgentOption[]) {
  return configuredAgents.find((agent) => agent.isDefault)?.label ?? t("workboard.defaultAgent");
}

function disambiguateAgentLabels<T extends { label: string }>(
  options: readonly T[],
  readId: (option: T) => string,
  selectable: (option: T) => boolean = (option) => Boolean(readId(option)),
): void {
  const byName = Map.groupBy(options, (option) => option.label);
  const ambiguous = new Set<string>();
  for (const [name, choices] of byName) {
    if (choices.filter((choice) => selectable(choice)).length > 1) {
      ambiguous.add(name);
    }
  }
  for (const name of ambiguous) {
    for (const choice of byName.get(name) ?? []) {
      const id = readId(choice);
      if (id && name !== id) {
        choice.label = `${name} (${id})`;
        if (byName.has(choice.label)) {
          ambiguous.add(choice.label);
        }
      }
    }
  }
}

export function buildAgentFilterOptions(
  agentsList: WorkboardAgentsList | null,
  cards: readonly WorkboardCard[],
) {
  const configuredAgents = buildConfiguredAgentOptions(agentsList);
  const configuredIds = new Set(configuredAgents.map((agent) => agent.id));
  const cardAgentIds = [
    ...new Set(
      cards
        .map((card) => normalizeOptionalString(card.agentId) ?? "")
        .filter((id) => id && !configuredIds.has(id)),
    ),
  ].toSorted((left, right) => left.localeCompare(right));
  const options: WorkboardAgentFilterOption[] = [
    { id: "all", label: t("workboard.allAgents") },
    {
      id: "default",
      label: t("workboard.agentFilterUnassigned", {
        agent: defaultAgentFilterLabel(configuredAgents),
      }),
      description: t("workboard.agentFilterUnassignedHelp"),
    },
  ];
  for (const agent of configuredAgents) {
    options.push({
      id: agent.id,
      label: agent.isDefault
        ? t("workboard.agentFilterConfiguredDefault", { agent: agent.label })
        : agent.label,
      ...(agent.isDefault ? { description: t("workboard.agentFilterConfiguredDefaultHelp") } : {}),
    });
  }
  for (const id of cardAgentIds) {
    options.push({ id, label: t("workboard.agentCurrentUnconfigured", { agent: id }) });
  }
  return options;
}

export function buildScopeAgentOptions(agentsList: WorkboardAgentsList | null) {
  const options = listSelectableAgents(agentsList?.agents ?? []).map((agent) => ({
    value: agent.id,
    label: agentDisplayName(agent, agent.id),
    agent,
  }));
  disambiguateAgentLabels(options, (option) => option.value);
  return options;
}

export function buildAssignableAgentPickerOptions(
  agentsList: WorkboardAgentsList | null,
  currentAgentId: string,
  defaultAgentId = agentsList?.defaultId ?? "",
) {
  const selectableList = agentsList
    ? { ...agentsList, agents: listSelectableAgents(agentsList.agents) }
    : null;
  const configuredAgents = buildConfiguredAgentOptions(selectableList);
  const currentId = normalizeOptionalString(currentAgentId) ?? "";
  const currentIsSystem = agentsList?.agents.some(
    (agent) => agent.id === currentId && agent.kind === "system",
  );
  const hasCurrent = currentId
    ? configuredAgents.some((agent) => agent.id === currentId) || currentIsSystem
    : true;
  const agentsById = new Map<string, WorkboardAgentRow>();
  for (const agent of agentsList?.agents ?? []) {
    const id = agent.id;
    if (!agentsById.has(id)) {
      agentsById.set(id, agent);
    }
  }
  const options = [
    {
      id: "",
      label: t("workboard.agentFilterUnassigned", {
        agent: defaultAgentFilterLabel(configuredAgents),
      }),
    },
    ...configuredAgents.map((agent) => ({
      id: agent.id,
      label: agent.isDefault
        ? t("workboard.agentFilterConfiguredDefault", { agent: agent.label })
        : agent.label,
    })),
    ...(hasCurrent
      ? []
      : [
          {
            id: currentId,
            label: agentsList
              ? t("workboard.agentCurrentUnconfigured", { agent: currentId })
              : currentId,
          },
        ]),
  ].map((option) => {
    const effectiveId = option.id || defaultAgentId;
    const agent = agentsById.get(effectiveId);
    return {
      value: option.id,
      label: agentDisplayName(agent, option.id ? option.label : defaultAgentId || option.label),
      badge: !option.id && defaultAgentId ? t("workboard.defaultAgentBadge") : undefined,
      agent: effectiveId ? (agent ?? { id: effectiveId }) : undefined,
      icon: effectiveId ? undefined : ("bot" as const),
    };
  });
  disambiguateAgentLabels(
    options,
    (option) => option.value || defaultAgentId,
    (option) => Boolean(option.value),
  );
  return options;
}

export function normalizeActiveAgentFilter(
  options: readonly WorkboardAgentFilterOption[],
  filter: WorkboardUiState["agentFilter"],
): WorkboardUiState["agentFilter"] {
  return options.some((option) => option.id === filter) ? filter : "all";
}
