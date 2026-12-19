import { isRecord, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";

export function readClaudeWebSearchOutput(
  value: unknown,
): { query: string; citations: Array<{ url: string; title?: string }> } | undefined {
  if (
    !isRecord(value) ||
    typeof value.query !== "string" ||
    !value.query.trim() ||
    !Array.isArray(value.results) ||
    typeof value.durationSeconds !== "number" ||
    !Number.isFinite(value.durationSeconds) ||
    value.durationSeconds < 0
  ) {
    return undefined;
  }
  const citations = new Map<string, { url: string; title?: string }>();
  for (const result of value.results) {
    if (typeof result === "string") {
      continue;
    }
    if (
      !isRecord(result) ||
      typeof result.tool_use_id !== "string" ||
      !result.tool_use_id ||
      !Array.isArray(result.content)
    ) {
      return undefined;
    }
    for (const hit of result.content) {
      if (!isRecord(hit) || typeof hit.url !== "string" || typeof hit.title !== "string") {
        return undefined;
      }
      const url = URL.parse(hit.url);
      if (
        !url ||
        (url.protocol !== "https:" && url.protocol !== "http:") ||
        url.username ||
        url.password
      ) {
        continue;
      }
      const title = normalizeOptionalString(hit.title);
      citations.set(url.href, { url: url.href, ...(title ? { title } : {}) });
    }
  }
  return { query: value.query.trim(), citations: [...citations.values()] };
}

export function readClaudeWebSearchResults(records: readonly unknown[]) {
  const pending = new Set<string>();
  const searches: NonNullable<ReturnType<typeof readClaudeWebSearchOutput>>[] = [];
  for (const record of records) {
    if (
      !isRecord(record) ||
      record.parent_tool_use_id != null ||
      !isRecord(record.message) ||
      !Array.isArray(record.message.content)
    ) {
      continue;
    }
    const content = record.message.content.filter(isRecord);
    if (record.type === "assistant" && record.message.role === "assistant") {
      for (const block of content) {
        if (
          block.type === "tool_use" &&
          block.name === "WebSearch" &&
          typeof block.id === "string" &&
          block.id.trim()
        ) {
          pending.add(block.id);
        }
      }
    }
    if (record.type !== "user" || record.message.role !== "user") {
      continue;
    }
    const results = content.filter((block) => block.type === "tool_result");
    for (const result of results) {
      const id = result.tool_use_id;
      if (typeof id !== "string" || !pending.has(id)) {
        continue;
      }
      if (results.length !== 1) {
        throw new Error("Claude CLI native web search returned an ambiguous tool result.");
      }
      pending.delete(id);
      if (result.is_error === true) {
        throw new Error("Claude CLI native web search failed.");
      }
      const output = readClaudeWebSearchOutput(record.tool_use_result);
      if (!output) {
        throw new Error("Claude CLI native web search returned malformed output.");
      }
      searches.push(output);
    }
  }
  if (searches.length === 0) {
    throw new Error("Claude CLI native search completed without a WebSearch result.");
  }
  return searches;
}
