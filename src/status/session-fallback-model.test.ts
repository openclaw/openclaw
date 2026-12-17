import { expect, it } from "vitest";
import { makeAgentAssistantMessage } from "../agents/test-helpers/agent-message-fixtures.js";
import { attachSessionTranscriptRunId } from "../sessions/transcript-events.js";
import { selectSessionTerminalFallbackModel } from "./session-fallback-model.js";

it("finds the last run's reply behind delivery mirrors and command echoes", () => {
  const message = attachSessionTranscriptRunId(
    makeAgentAssistantMessage({ content: [{ type: "text", text: "Reply" }] }),
    "run-1",
  );
  const events = [
    { event: { message } },
    { event: { message: { ...message, provider: "openclaw", model: "delivery-mirror" } } },
    { event: { message: { ...message, provider: "openclaw", model: "command" } } },
  ];
  expect(
    selectSessionTerminalFallbackModel(
      { sessionId: "test", updatedAt: 0, lastRunId: "run-1" },
      events,
    ),
  ).toEqual({
    modelProvider: "openai",
    model: "test-model",
  });
  expect(
    selectSessionTerminalFallbackModel(
      { sessionId: "test", updatedAt: 0, lastRunId: "other" },
      events,
    ),
  ).toBeUndefined();
  expect(
    selectSessionTerminalFallbackModel(
      { sessionId: "test", updatedAt: 0, lastRunId: "run-1" },
      events.slice(1),
    ),
  ).toBeUndefined();
});
