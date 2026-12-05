import { describe, expect, it } from "vitest";
import { resolveCronPayloadOutcome } from "../cron/isolated-agent/helpers.js";
import { buildPayloads } from "./embedded-agent-runner/run/payloads.test-helpers.js";
import { createToolTerminalObserver } from "./tool-terminal-outcome.js";

describe("failed read-only action of an action-classified tool", () => {
  it("clears after later successful work, like other replay-safe reads", () => {
    const observe = createToolTerminalObserver("run-cron-message-read");
    observe({
      toolName: "message",
      arguments: { action: "read", channel: "whatsapp", target: "+6500000000" },
      outcome: "failure",
      executionStarted: true,
      failure: { error: "Message action read not supported for channel whatsapp." },
    });
    const terminal = observe({
      toolName: "read",
      arguments: { path: "notes.md" },
      outcome: "success",
      executionStarted: true,
    });
    const payloads = buildPayloads({
      isCronTrigger: true,
      assistantTexts: ["NO_REPLY"],
      lastToolError: terminal.lastToolError,
    });
    expect(resolveCronPayloadOutcome({ payloads }).hasFatalErrorPayload).toBe(false);
    expect(terminal.lastToolError).toBeUndefined();
  });

  it("keeps a failed send until the same tool succeeds", () => {
    const observe = createToolTerminalObserver("run-cron-message-send");
    observe({
      toolName: "message",
      arguments: { action: "send", channel: "whatsapp", target: "+6500000000", message: "hi" },
      outcome: "failure",
      executionStarted: true,
      failure: { error: "Message send failed." },
    });
    const afterRead = observe({
      toolName: "read",
      arguments: { path: "notes.md" },
      outcome: "success",
      executionStarted: true,
    });
    expect(afterRead.lastToolError?.toolName).toBe("message");
  });
});
