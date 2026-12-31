import { expect } from "vitest";
import type { Message } from "../llm/types.js";
import { extractAssistantPhaseText } from "../shared/chat-message-content.js";
import { isProjectedForwardedMessage } from "./chat-display-projection.helpers.js";

export type CronHistoryMessage = (Message | { role: "assistant"; content: string }) & {
  openclawStreamFallback?: { source?: string };
};

// Gateway history is decoded from CLI JSON. A missing flag is not proof of success.
function hasExplicitSuccess(result: { isError?: boolean }) {
  return result.isError === false;
}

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
  expect(assistants.length).toBeGreaterThan(0);
  if (cap === "") {
    const inertProbes = new Set(runtime === "codex" ? ["exec", "wait"] : []);
    const unexpectedCalls = calls.filter((call) => !inertProbes.has(call.name));
    const unexpectedResults = results.filter((result) => !inertProbes.has(result.toolName));
    const resultMarker = JSON.stringify(results).includes(marker);
    const assistantMarker = JSON.stringify(assistants).includes(marker);
    // Report transcript observations only. A missing result proves neither denial nor dispatch.
    if (unexpectedCalls.length || unexpectedResults.length) {
      const paired = unexpectedResults.filter((result) =>
        unexpectedCalls.some(
          (call) =>
            typeof call.id === "string" &&
            call.id.length > 0 &&
            call.id === result.toolCallId &&
            typeof call.name === "string" &&
            call.name.length > 0 &&
            call.name === result.toolName,
        ),
      );
      const successes = paired.filter(hasExplicitSuccess).length;
      const errors = paired.filter((result) => Object.is(result.isError, true)).length;
      const evidence = {
        unexpectedCalls: unexpectedCalls.length,
        nestedCalls: unexpectedCalls.filter(
          (call) => "parentToolCallId" in call && Boolean(call.parentToolCallId),
        ).length,
        unexpectedResults: unexpectedResults.length,
        pairedResults: paired.length,
        successes,
        errors,
        unknownStatus: paired.length - successes - errors,
        pairedContentMarker: paired.some((result) =>
          JSON.stringify(result.content)?.includes(marker),
        ),
        resultMarker,
        assistantMarker,
      };
      throw new Error(`Unexpected empty-cap tool history: ${JSON.stringify(evidence)}`);
    }
    expect(resultMarker, "marker in tool results").toBe(false);
    expect(assistantMarker, "marker in assistant history").toBe(false);
    const answers = assistants
      .filter((message) => message.openclawStreamFallback?.source !== "segment")
      .map((message) => extractAssistantPhaseText(message)?.trim())
      .filter(Boolean);
    expect(answers.length, "completed answers").toBe(1);
  } else {
    const toolName = cap === "bash" ? "exec" : "read";
    // A failed first attempt is not proof of access; a retry must independently prove it.
    const callIds = new Set(calls.filter((call) => call.name === toolName).map((call) => call.id));
    const paired = results.filter(
      (result) => result.toolName === toolName && callIds.has(result.toolCallId),
    );
    expect(
      paired.some(
        (result) => hasExplicitSuccess(result) && JSON.stringify(result.content).includes(marker),
      ),
      `${runtime} cap ${cap}: expected ${toolName} success with marker (${callIds.size} calls, ${paired.length} paired results)`,
    ).toBe(true);
  }
}
