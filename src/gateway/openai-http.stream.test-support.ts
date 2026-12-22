import type OpenAI from "openai";
export type AgentResult = {
  payloads: Array<{ text?: string }>;
  meta?: {
    stopReason?: string;
    pendingToolCalls?: Array<{ id: string; name: string; arguments: string }>;
    agentMeta?: { usage?: Record<string, number>; lastCallUsage?: Record<string, number> };
  };
};

export function toolResult<T extends AgentResult["payloads"]>(
  payloads: T,
  pendingToolCalls: Array<{ id: string; name: string; arguments: string }>,
  agentMeta?: NonNullable<AgentResult["meta"]>["agentMeta"],
) {
  return {
    payloads,
    meta: { stopReason: "tool_calls", pendingToolCalls, ...(agentMeta && { agentMeta }) },
  };
}

export function weatherCall() {
  return { id: "call_1", name: "get_weather", arguments: '{"city":"Taipei"}' };
}

export function usageResult(
  text: string,
  agentMeta: NonNullable<AgentResult["meta"]>["agentMeta"],
): AgentResult {
  return { payloads: [{ text }], meta: { agentMeta } };
}

export type ErrorResponse = { error?: { type?: string; message?: string } };
type StreamChunk = OpenAI.ChatCompletionChunk & { error?: ErrorResponse["error"] };

export function parseChunks(data: string[]): StreamChunk[] {
  return data.filter((line) => line !== "[DONE]").map((line) => JSON.parse(line) as StreamChunk);
}

export function streamChoices(chunks: StreamChunk[]) {
  return chunks.flatMap((chunk) => chunk.choices ?? []);
}

export function streamContent(chunks: StreamChunk[]) {
  return streamChoices(chunks)
    .map((choice) => choice.delta.content ?? "")
    .join("");
}

export async function readSdkStream(stream: AsyncIterable<OpenAI.ChatCompletionChunk>) {
  const choices: OpenAI.ChatCompletionChunk["choices"] = [];
  for await (const chunk of stream) {
    choices.push(...chunk.choices);
  }
  return {
    content: choices.map((choice) => choice.delta.content ?? "").join(""),
    finishReasons: choices.map((choice) => choice.finish_reason),
  };
}
