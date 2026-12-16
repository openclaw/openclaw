import { expect } from "vitest";
import type { Message } from "../llm/types.js";
import { extractAssistantPhaseText } from "../shared/chat-message-content.js";
import { isProjectedForwardedMessage } from "./chat-display-projection.helpers.js";

export type CronHistoryMessage = (Message | { role: "assistant"; content: string }) & {
  openclawStreamFallback?: { source?: string };
};

export function expectCronToolHistory(
  history: { messages: CronHistoryMessage[] },
  runtime: "openclaw" | "codex",
  cap: string,
  marker: string,
) {
  const assistants = history.messages.filter(
    (message) => message.role === "assistant" && !isProjectedForwardedMessage({ ...message }),
  );
  const calls = assistants.flatMap((message) =>
    Array.isArray(message.content)
      ? message.content.filter((block) => block.type === "toolCall")
      : [],
  );
  const results = history.messages.filter((message) => message.role === "toolResult");
  expect(assistants.length, JSON.stringify(history)).toBeGreaterThan(0);
  if (cap === "") {
    const inertProbes = new Set(runtime === "codex" ? ["exec", "wait"] : []);
    expect(calls.filter((call) => !inertProbes.has(call.name))).toEqual([]);
    expect(results.filter((result) => !inertProbes.has(result.toolName))).toEqual([]);
    expect(JSON.stringify(results)).not.toContain(marker);
    expect(JSON.stringify(assistants)).not.toContain(marker);
    // Keep all phases in the leak checks above; only the answer must match exactly.
    const assistantText = assistants
      .filter((message) => message.openclawStreamFallback?.source !== "segment")
      .map((message) => extractAssistantPhaseText(message)?.trim())
      .filter(Boolean)
      .join(" ");
    expect(assistantText).toBe("NO_TOOLS");
  } else {
    const toolName = cap === "bash" ? "exec" : "read";
    const call = calls.find((entry) => entry.name === toolName);
    expect(call, `${runtime} cap ${cap}: expected ${toolName} call`).toBeDefined();
    const result = results.find((entry) => entry.toolCallId === call?.id);
    expect(result).toMatchObject({ toolName, isError: false });
    expect(JSON.stringify(result?.content)).toContain(marker);
  }
}
