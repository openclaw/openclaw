import type {
  AssistantMessage,
  HistoryUsage,
  ImageContent,
  TextContent,
  Usage,
} from "../llm/types.js";

function projectWorkerTextContent(part: TextContent) {
  return {
    type: "text" as const,
    text: part.text,
    ...(part.textSignature ? { textSignature: part.textSignature } : {}),
  };
}

export function projectWorkerTextOrImageContent(part: TextContent | ImageContent) {
  return part.type === "text"
    ? projectWorkerTextContent(part)
    : { type: "image" as const, data: part.data, mimeType: part.mimeType };
}

export function projectWorkerAssistantContent(part: AssistantMessage["content"][number]) {
  if (part.type === "text") {
    return projectWorkerTextContent(part);
  }
  if (part.type === "thinking") {
    return {
      type: "thinking" as const,
      thinking: part.thinking,
      ...(part.thinkingSignature ? { thinkingSignature: part.thinkingSignature } : {}),
      ...(part.redacted !== undefined ? { redacted: part.redacted } : {}),
    };
  }
  return {
    type: "toolCall" as const,
    id: part.id,
    name: part.name,
    arguments: structuredClone(part.arguments),
    ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
    ...(part.thoughtSignatureFormat ? { thoughtSignatureFormat: part.thoughtSignatureFormat } : {}),
    ...(part.executionMode ? { executionMode: part.executionMode } : {}),
  };
}

export function projectWorkerTokenUsage(usage: Usage): Omit<Usage, "contextUsage">;
export function projectWorkerTokenUsage(usage: HistoryUsage): Omit<HistoryUsage, "contextUsage">;
export function projectWorkerTokenUsage(usage: HistoryUsage) {
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    totalTokens: usage.totalTokens,
    ...(usage.usageReport ? { usageReport: { ...usage.usageReport } } : {}),
    ...(usage.cost
      ? {
          cost: {
            input: usage.cost.input,
            output: usage.cost.output,
            cacheRead: usage.cost.cacheRead,
            cacheWrite: usage.cost.cacheWrite,
            total: usage.cost.total,
            ...(usage.cost.status ? { status: usage.cost.status } : {}),
            ...(usage.cost.totalOrigin ? { totalOrigin: usage.cost.totalOrigin } : {}),
          },
        }
      : {}),
  };
}
