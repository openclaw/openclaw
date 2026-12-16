import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionToolOverrides } from "../config/sessions/types.js";
import type { CronStoredJob } from "../cron/types.js";
import type { PluginToolMcpMeta } from "../plugins/tool-metadata.js";

export const KNOWLEDGE_CONVERSATION_SCRIBE = "knowledge:scribe:conversations";

export type MemoryScribeSource = "memory-md" | "lancedb" | "daily-notes" | "dreams";
export type MemoryScribeSelection = { kind: "memory"; sources: MemoryScribeSource[] };

export function isMemoryScribeSelection(value: unknown): value is MemoryScribeSelection {
  if (
    !value ||
    typeof value !== "object" ||
    !("kind" in value) ||
    value.kind !== "memory" ||
    !("sources" in value)
  ) {
    return false;
  }
  const sources = value.sources;
  return (
    Object.keys(value).length === 2 &&
    Array.isArray(sources) &&
    sources.length > 0 &&
    sources.length <= 4 &&
    (!sources.includes("lancedb") || sources.includes("memory-md")) &&
    sources.every(
      (source) =>
        source === "memory-md" ||
        source === "lancedb" ||
        source === "daily-notes" ||
        source === "dreams",
    ) &&
    new Set(sources).size === sources.length
  );
}

export function isKnowledgeScribeScope(
  value: unknown,
): value is "conversations" | "memory" | MemoryScribeSelection {
  return value === "conversations" || value === "memory" || isMemoryScribeSelection(value);
}

export function scheduledKnowledgeScribeBindings(
  job?: Pick<CronStoredJob, "declarationKey" | "payload">,
) {
  if (
    job?.payload.kind === "agentTurn" &&
    (job.payload.scribeReaders !== undefined ||
      job.declarationKey?.startsWith("knowledge:scribe:knowledge:"))
  ) {
    return { scribeReaders: job.payload.scribeReaders ?? { skills: [] } };
  }
  return job?.declarationKey === KNOWLEDGE_CONVERSATION_SCRIBE && job.payload.kind === "agentTurn"
    ? { knowledge_scribe: "conversations" as const }
    : undefined;
}

export function scribeMcpSourceIdentity(readers: unknown): string | null | undefined {
  if (readers === undefined) {
    return undefined;
  }
  return isRecord(readers) && typeof readers.pluginId === "string" ? readers.pluginId : null;
}

export function scribeMcpSourceAllowed(readers: unknown, ownerPluginId: string | undefined) {
  const identity = scribeMcpSourceIdentity(readers);
  return identity === undefined || (identity !== null && ownerPluginId === identity);
}

export function restrictScribeMcpToolOverrides(
  readers: unknown,
  configured: { mcpServers: Record<string, unknown>; pluginIdsByServer?: Record<string, string> },
  overrides?: SessionToolOverrides,
): SessionToolOverrides | undefined {
  if (readers === undefined) {
    return overrides;
  }
  const mcpServers = { ...overrides?.mcpServers };
  for (const name of Object.keys(configured.mcpServers)) {
    if (!scribeMcpSourceAllowed(readers, configured.pluginIdsByServer?.[name])) {
      mcpServers[name] = false;
    }
  }
  return { ...overrides, mcpServers };
}

export function scribeMcpToolAllowed(readers: unknown, mcp: PluginToolMcpMeta | undefined) {
  return (
    readers === undefined ||
    (scribeMcpSourceAllowed(readers, mcp?.ownerPluginId) &&
      mcp?.operation === "tool" &&
      mcp.codexApproval?.annotations?.readOnlyHint === true)
  );
}
