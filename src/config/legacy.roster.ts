import { normalizeAgentId } from "@openclaw/normalization-core/agent-id";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AgentDefaultsConfig, AgentModelEntryConfig } from "./types.agent-defaults.js";
import type { AgentRuntimePolicyConfig, AgentToolModelConfig } from "./types.agents-shared.js";
import type { AgentConfig, AgentEntryConfig, AgentsConfig } from "./types.agents.js";
import type { OpenClawConfig } from "./types.openclaw.js";

type RetiredAgentEntryFields = {
  default?: boolean;
  agentRuntime?: AgentModelEntryConfig["agentRuntime"];
  compaction?: AgentDefaultsConfig["compaction"];
};

type RetiredAgentDefaultsFields = {
  imageGenerationModel?: AgentToolModelConfig;
  videoGenerationModel?: AgentToolModelConfig;
  musicGenerationModel?: AgentToolModelConfig;
  envelopeTimezone?: string;
  envelopeTimestamp?: "on" | "off";
  envelopeElapsed?: "on" | "off";
  timeFormat?: "auto" | "12" | "24";
  promptOverlays?: { gpt5?: { personality?: "friendly" | "on" | "off" } };
  agentRuntime?: AgentRuntimePolicyConfig;
};

export type LegacyAgentListEntry = AgentConfig & RetiredAgentEntryFields;
type LegacyAgentEntryConfig = AgentEntryConfig & RetiredAgentEntryFields;

export type OpenClawConfigWithLegacyRoster = Omit<OpenClawConfig, "agents"> & {
  agents?: Omit<AgentsConfig, "entries" | "defaults"> & {
    defaults?: AgentDefaultsConfig & RetiredAgentDefaultsFields;
    entries?: Record<string, LegacyAgentEntryConfig>;
    list?: LegacyAgentListEntry[];
  };
};

export function projectLegacyAgentRosterEntries(list: unknown[]) {
  const entries: { sourceIndex: number; id: string; config: Record<string, unknown> }[] = [];
  const diagnostics: string[] = [];
  const ids = new Set<string>();
  const nextSuffix = new Map<string, number>();
  for (const [sourceIndex, value] of list.entries()) {
    if (!isRecord(value)) {
      diagnostics.push(`Removed malformed agents.list[${sourceIndex}] entry.`);
      continue;
    }
    const rawId = typeof value.id === "string" && value.id.trim() ? value.id.trim() : "agent";
    const requestedId = normalizeAgentId(rawId);
    if (requestedId !== rawId) {
      diagnostics.push(`Normalized agents.list id "${rawId}" → agents.entries.${requestedId}.`);
    }
    let id = requestedId;
    let suffix = nextSuffix.get(requestedId) ?? 2;
    while (ids.has(id)) {
      id = `${requestedId}-${suffix}`;
      suffix += 1;
    }
    nextSuffix.set(requestedId, suffix);
    const { id: _id, ...config } = value;
    entries.push({ sourceIndex, id, config });
    ids.add(id);
    if (id !== requestedId) {
      diagnostics.push(`Moved duplicate agents.list id "${requestedId}" to agents.entries.${id}.`);
    }
  }
  return { entries, diagnostics };
}

export function parseLegacyAgentRoster(
  value: unknown,
): { entries: Record<string, Record<string, unknown>>; order: string[] } | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const ids = new Set<string>();
  const entries: [string, Record<string, unknown>][] = [];
  for (const entry of value) {
    if (!isRecord(entry)) {
      return undefined;
    }
    const { id, ...config } = entry;
    if (typeof id !== "string" || id.trim() !== id || !id) {
      return undefined;
    }
    const normalizedId = normalizeAgentId(id);
    if (normalizedId !== id || ids.has(normalizedId)) {
      return undefined;
    }
    ids.add(id);
    entries.push([id, config]);
  }
  return { entries: Object.fromEntries(entries), order: [...ids] };
}

export function resolveLegacyAgentRosterOwner(raw: unknown): string | undefined {
  const agents = isRecord(raw) && isRecord(raw.agents) ? raw.agents : undefined;
  if (!agents || agents.ownership === "explicit") {
    return undefined;
  }
  const entries = Object.hasOwn(agents, "entries")
    ? isRecord(agents.entries)
      ? Object.entries(agents.entries).map(([id, config]) => ({ id, config }))
      : []
    : Array.isArray(agents.list)
      ? projectLegacyAgentRosterEntries(agents.list).entries
      : [];
  if (
    entries.length < 2 ||
    entries.some(
      ({ config }) =>
        !isRecord(config) ||
        (Object.hasOwn(config, "default") && typeof config.default !== "boolean"),
    )
  ) {
    return undefined;
  }
  const marked = entries.filter(({ config }) => isRecord(config) && config.default === true);
  if (marked.length === 0 && !Object.hasOwn(agents, "entries")) {
    return normalizeAgentId(entries[0]!.id);
  }
  return marked.length === 1 ? normalizeAgentId(marked[0]!.id) : undefined;
}
