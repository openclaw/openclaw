import { isDeepStrictEqual } from "node:util";
import { collectConfiguredModelRefs } from "@openclaw/model-catalog-core/configured-model-refs";
import { parseModelAliasSelector } from "../agents/model-ref-profile.js";
import type { AgentDefaultsConfig } from "./types.agent-defaults.js";
import type { AgentEntryConfig } from "./types.agents.js";
import type { OpenClawConfig } from "./types.openclaw.js";

function catalogInputs(config: OpenClawConfig) {
  const agents = config.agents;
  const refs = collectConfiguredModelRefs(config);
  const selectors = new Set(
    refs.flatMap(({ kind, value }) =>
      kind === "selector" ? [...parseModelAliasSelector(value).aliasKeys] : [],
    ),
  );
  const selectedRefs = new Set<string>();
  const aliases: Array<{ agentId?: string; ref: string; alias: string }> = [];
  const agentInputs = (agent: AgentDefaultsConfig | AgentEntryConfig = {}, agentId?: string) => ({
    workspace: agent.workspace,
    model: agent.model,
    utilityModel: agent.utilityModel,
    subagentModel: agent.subagents?.model,
    modelProfile: agent.modelProfile,
    modelPolicy: agent.modelPolicy,
    params: agent.params,
    models: Object.entries(agent.models ?? {}).map(
      ([ref, { alias, streaming: _streaming, ...options }]) => {
        if (alias !== undefined) {
          if (selectors.has(alias.trim().toLowerCase())) {
            selectedRefs.add(ref);
          }
          aliases.push({ agentId, ref, alias });
        }
        return [ref, options];
      },
    ),
  });
  return {
    models: config.models,
    refs,
    ownership: agents?.ownership,
    defaults: agentInputs(agents?.defaults),
    entries:
      agents?.entries &&
      Object.entries(agents.entries).map(([id, entry]) => ({
        id,
        agentDir: entry.agentDir,
        runtime: entry.runtime,
        catalog: agentInputs(entry, id),
      })),
    selection: {
      selectedAliases: aliases.filter(({ ref }) => selectedRefs.has(ref)),
      systemAgent: agents?.defaults?.systemAgent,
      authInheritance: agents?.defaults?.authInheritance,
    },
  };
}

export function compareCatalogInputs(before: OpenClawConfig, after: OpenClawConfig) {
  const previous = catalogInputs(before);
  const next = catalogInputs(after);
  const selectionChanged = !isDeepStrictEqual(previous.selection, next.selection);
  return {
    selectionChanged,
    sameCatalogInputs: !selectionChanged && isDeepStrictEqual(previous, next),
  };
}
