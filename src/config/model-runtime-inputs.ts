import { isDeepStrictEqual } from "node:util";
import { collectConfiguredModelRefs } from "@openclaw/model-catalog-core/configured-model-refs";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import type { AgentDefaultsConfig } from "./types.agent-defaults.js";
import type { AgentEntryConfig } from "./types.agents.js";
import type { OpenClawConfig } from "./types.openclaw.js";

function catalogInputs(config: OpenClawConfig) {
  const agents = config.agents;
  const refs = collectConfiguredModelRefs(config);
  const selectors = new Set<string>();
  for (const { kind, value } of refs) {
    if (kind === "selector") {
      const raw = value.trim().toLowerCase();
      const { model } = splitTrailingAuthProfile(raw);
      selectors.add(model);
      const slash = model.indexOf("/");
      if (slash > 0) {
        selectors.add(raw.slice(slash + 1).trim());
        selectors.add(model.slice(slash + 1).trim());
      }
    }
  }
  const selectedAliases: Array<[string | undefined, string, string]> = [];
  const agentInputs = (agent: AgentDefaultsConfig | AgentEntryConfig = {}, agentId?: string) => ({
    workspace: agent.workspace,
    modelProfile: agent.modelProfile,
    modelPolicy: agent.modelPolicy,
    params: agent.params,
    models: Object.entries(agent.models ?? {}).map(
      ([ref, { alias, streaming: _streaming, ...options }]) => {
        if (alias && selectors.has(alias.trim().toLowerCase())) {
          selectedAliases.push([agentId, ref, alias]);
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
      selectedAliases,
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
