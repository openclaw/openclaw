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
      const { model } = splitTrailingAuthProfile(value.toLowerCase());
      selectors.add(model);
      selectors.add(model.slice(model.indexOf("/") + 1));
    }
  }
  const agentInputs = (agent: AgentDefaultsConfig | AgentEntryConfig = {}) => ({
    workspace: agent.workspace,
    modelProfile: agent.modelProfile,
    modelPolicy: agent.modelPolicy,
    params: agent.params,
    models: Object.entries(agent.models ?? {}).map(
      ([ref, { alias, streaming: _streaming, ...options }]) => [
        ref,
        options,
        alias && selectors.has(alias.trim().toLowerCase()) ? alias : undefined,
      ],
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
  };
}

export function haveSameCatalogInputs(before: OpenClawConfig, after: OpenClawConfig): boolean {
  return isDeepStrictEqual(catalogInputs(before), catalogInputs(after));
}
