import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionToolOverrides } from "../config/sessions/types.js";
import type { CronStoredJob } from "../cron/types.js";
import type { PluginToolMcpMeta } from "../plugins/tool-metadata.js";

export const KNOWLEDGE_CONVERSATION_SCRIBE = "knowledge:scribe:conversations";

export type MemoryScribeSource = "memory-md" | "daily-notes" | "dreams";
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
    sources.length <= 3 &&
    sources.every(
      (source) => source === "memory-md" || source === "daily-notes" || source === "dreams",
    ) &&
    new Set(sources).size === sources.length
  );
}

export function isKnowledgeScribeScope(
  value: unknown,
): value is "conversations" | "memory" | "source" | MemoryScribeSelection {
  return (
    value === "conversations" ||
    value === "memory" ||
    value === "source" ||
    isMemoryScribeSelection(value)
  );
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
  if (
    job?.payload.kind !== "agentTurn" ||
    !job.declarationKey?.startsWith("knowledge:scribe:") ||
    job.declarationKey === "knowledge:scribe:granola"
  ) {
    return undefined;
  }
  return {
    knowledge_scribe:
      job.declarationKey === KNOWLEDGE_CONVERSATION_SCRIBE ? "conversations" : "source",
  } as const;
}

export function scribeMcpSourceAllowed(readers: unknown, ownerPluginId: string | undefined) {
  return (
    readers === undefined ||
    (isRecord(readers) &&
      typeof readers.pluginId === "string" &&
      ownerPluginId === readers.pluginId)
  );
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
