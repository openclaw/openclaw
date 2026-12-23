import type { AssistantMessage, HistoryUsage, ImageContent, TextContent } from "../llm/types.js";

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

export function projectWorkerTokenUsage(usage: HistoryUsage, acceptUnpricedCost = false) {
  const { cost } = usage;
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    totalTokens: usage.totalTokens,
    ...(usage.usageReport ? { usageReport: { ...usage.usageReport } } : {}),
    // An older peer rejects "unpriced". Without a cost it prices the tokens
    // itself instead of recording a partial total as complete.
    ...(cost && (cost.totalOrigin !== "unpriced" || acceptUnpricedCost)
      ? {
          cost: {
            input: cost.input,
            output: cost.output,
            cacheRead: cost.cacheRead,
            cacheWrite: cost.cacheWrite,
            total: cost.total,
            ...(cost.totalOrigin ? { totalOrigin: cost.totalOrigin } : {}),
          },
        }
      : {}),
  };
}
