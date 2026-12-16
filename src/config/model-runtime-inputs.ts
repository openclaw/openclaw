import { isDeepStrictEqual } from "node:util";
import { collectConfiguredModelRefs } from "@openclaw/model-catalog-core/configured-model-refs";
import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import {
  listModelAliasCandidates,
  resolveConfiguredModelRef,
  resolveModelRefWithConfiguredAliases,
} from "../agents/model-selection-shared.js";
import type { AgentDefaultsConfig } from "./types.agent-defaults.js";
import type { AgentEntryConfig } from "./types.agents.js";
import type { OpenClawConfig } from "./types.openclaw.js";

function catalogInputs(config: OpenClawConfig) {
  const agents = config.agents;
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
    refs: collectConfiguredModelRefs(config),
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
      systemAgent: agents?.defaults?.systemAgent,
      authInheritance: agents?.defaults?.authInheritance,
    },
  };
}

function aliasSelectionChanged(
  before: OpenClawConfig,
  after: OpenClawConfig,
  refs: ReturnType<typeof collectConfiguredModelRefs>,
): boolean {
  const shared = new Set<string>();
  const local = new Map<string, Set<string>>();
  for (const { kind, path, value } of refs) {
    if (
      kind !== "selector" ||
      /^agents\.(defaults|entries\.[^.]+)\.model(\.primary)?$/.test(path)
    ) {
      continue;
    }
    const agentId = /^agents\.entries\.([^.]+)\./.exec(path)?.[1];
    if (agentId) {
      const selectors = local.get(agentId) ?? new Set<string>();
      selectors.add(value);
      local.set(agentId, selectors);
    } else {
      shared.add(value);
    }
  }
  const changed = (agentId?: string) => {
    if (
      isDeepStrictEqual(
        listModelAliasCandidates(before, agentId),
        listModelAliasCandidates(after, agentId),
      )
    ) {
      return false;
    }
    const selectors = new Set([...shared, ...(agentId ? (local.get(agentId) ?? []) : [])]);
    const resolved = (cfg: OpenClawConfig) => {
      const params = { cfg, agentId, defaultProvider: DEFAULT_PROVIDER };
      return {
        primary: resolveConfiguredModelRef(params),
        acp:
          agentId && cfg.agents?.entries?.[agentId]?.runtime?.type === "acp"
            ? resolveConfiguredModelRef(params, "acp")
            : undefined,
        other: Array.from(
          selectors,
          (raw) => resolveModelRefWithConfiguredAliases({ ...params, raw })?.ref,
        ),
      };
    };
    return !isDeepStrictEqual(resolved(before), resolved(after));
  };
  return changed() || Object.keys(after.agents?.entries ?? {}).some(changed);
}

export function compareCatalogInputs(before: OpenClawConfig, after: OpenClawConfig) {
  const previous = catalogInputs(before);
  const next = catalogInputs(after);
  const selectionChanged =
    !isDeepStrictEqual(previous.selection, next.selection) ||
    aliasSelectionChanged(before, after, next.refs);
  return {
    selectionChanged,
    sameCatalogInputs: !selectionChanged && isDeepStrictEqual(previous, next),
  };
}
