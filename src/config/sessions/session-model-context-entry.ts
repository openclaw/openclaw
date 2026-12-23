import type { SessionTreeEntry } from "@openclaw/agent-core";
import { projectModelContextMessages } from "../../shared/model-context-message.js";

export function isRetiredCompactionReplay(replay: unknown): boolean {
  const type = replay && typeof replay === "object" ? Reflect.get(replay, "type") : undefined;
  return (
    type === "anthropic-compaction" ||
    type === "openai-responses-compaction" ||
    type === "openai-responses-retained-compaction"
  );
}

export function projectSessionModelContextEntry(
  original: SessionTreeEntry,
  {
    entry,
    omitCheckpoint,
    toolResultOmission,
  }: { entry: SessionTreeEntry; omitCheckpoint: boolean; toolResultOmission?: string },
  hydrate = false,
): SessionTreeEntry {
  const event = {
    ...original,
    parentId: entry.parentId,
    ...(entry.type === "compaction" || entry.type === "reset"
      ? { firstKeptEntryId: entry.firstKeptEntryId }
      : {}),
  };
  if (event.type !== "message") {
    return event;
  }
  const [message] = projectModelContextMessages([event.message]);
  const projected = { ...event, message: message! };
  if (
    !hydrate &&
    projected.message.role === "toolResult" &&
    Reflect.get(projected.message, "openclawUnsettledToolResult") === true
  ) {
    projected.message = { ...projected.message };
    Reflect.deleteProperty(projected.message, "openclawUnsettledToolResult");
  }
  if (omitCheckpoint && projected.message.role === "assistant") {
    projected.message = { ...projected.message };
    delete projected.message.providerReplay;
  }
  if (toolResultOmission !== undefined && projected.message.role === "toolResult") {
    projected.message = {
      ...projected.message,
      content: [{ type: "text", text: toolResultOmission }],
    };
  }
  return projected;
}
