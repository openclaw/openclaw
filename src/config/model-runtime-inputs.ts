import { isDeepStrictEqual } from "node:util";
import { collectConfiguredModelRefs } from "@openclaw/model-catalog-core/configured-model-refs";
import { parseModelAliasSelector } from "../agents/model-ref-profile.js";
import { selectedModelAliases } from "../agents/model-selection-shared.js";
import type { AgentDefaultsConfig } from "./types.agent-defaults.js";
import type { AgentEntryConfig } from "./types.agents.js";
import type { OpenClawConfig } from "./types.openclaw.js";

function catalogInputs(config: OpenClawConfig) {
  const agents = config.agents;
  const refs = collectConfiguredModelRefs(config);
  const shared = new Set<string>();
  const local = new Map<string, Set<string>>();
  for (const { kind, path, value } of refs) {
    if (kind !== "selector") {
      continue;
    }
    const agentId = /^agents\.entries\.([^.]+)\./.exec(path)?.[1];
    const keys = agentId ? (local.get(agentId) ?? new Set<string>()) : shared;
    for (const key of parseModelAliasSelector(value).aliasKeys) {
      keys.add(key);
    }
    if (agentId) {
      local.set(agentId, keys);
    }
  }
  const agentInputs = (agent: AgentDefaultsConfig | AgentEntryConfig = {}) => ({
    workspace: agent.workspace,
    model: agent.model,
    utilityModel: agent.utilityModel,
    subagentModel: agent.subagents?.model,
    modelProfile: agent.modelProfile,
    modelPolicy: agent.modelPolicy,
    params: agent.params,
    models: Object.entries(agent.models ?? {}).map(
      ([ref, { alias: _alias, streaming: _streaming, ...options }]) => [ref, options],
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
        catalog: agentInputs(entry),
      })),
    selection: {
      defaults: selectedModelAliases(config, undefined, shared),
      entries: Object.entries(agents?.entries ?? {}).flatMap(([id, entry]) => {
        const selectors = local.get(id);
        if (!selectors && !entry.models) {
          return [];
        }
        const aliases = selectedModelAliases(
          config,
          id,
          selectors ? new Set([...shared, ...selectors]) : shared,
        );
        return aliases.length ? [{ id, aliases }] : [];
      }),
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
