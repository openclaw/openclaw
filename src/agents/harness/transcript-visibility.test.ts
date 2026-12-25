import { expect, it } from "vitest";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import type { AgentMessage } from "../runtime/index.js";
import { makeAgentAssistantMessage } from "../test-helpers/agent-message-fixtures.js";
import { projectAgentHarnessTranscriptMessageForDisplay } from "./transcript-visibility.js";

const scheduled = { kind: "internal_system", sourceTool: "cron_execution" } as const;
const project = (message: AgentMessage, inputProvenance?: InputProvenance) =>
  projectAgentHarnessTranscriptMessageForDisplay({ hidden: false, inputProvenance, message });

it("hides scheduled and internal plugin artifacts without a run registry, but preserves errors and ordinary replies", () => {
  const input = { role: "user", content: "Check the queue", timestamp: 1 } as const;
  const reply = makeAgentAssistantMessage({ content: [{ type: "text", text: "Still waiting." }] });
  const call = makeAgentAssistantMessage({
    content: [
      { type: "toolCall", id: "call", name: "automations", arguments: { action: "record_result" } },
    ],
  });
  const result: AgentMessage = {
    role: "toolResult",
    toolCallId: "call",
    toolName: "automations",
    content: [{ type: "text", text: "Result recorded." }],
    isError: false,
    timestamp: 0,
  };
  const internal = {
    kind: "internal_system",
    sourceTool: "plugin",
    internalPluginId: "fixture",
  } as const;
  for (const message of [input, reply, call, result]) {
    expect(project(message, scheduled)).toMatchObject({ display: false });
    expect(project(message, internal)).toMatchObject({ display: false });
  }
  const human = { ...input, provenance: { kind: "external_user" } };
  expect(project(human, internal)).toBe(human);
  expect(project(reply, { kind: "internal_system", sourceTool: "plugin" })).toBe(reply);
  expect(Reflect.get(reply, "display")).toBeUndefined();
  for (const stopReason of ["error", "aborted"] as const) {
    const error = makeAgentAssistantMessage({
      content: [{ type: "text", text: "The check failed." }],
      stopReason,
    });
    expect(project(error, scheduled)).toBe(error);
    expect(project(error, internal)).toBe(error);
    const failedCall = { ...call, stopReason };
    expect(project(failedCall, internal)).toBe(failedCall);
  }
  const errorResult = { ...result, isError: true };
  expect(project(errorResult, scheduled)).toBe(errorResult);
  expect(project(reply)).toBe(reply);
});

const refresh = { kind: "internal_system", sourceTool: "progress_card_refresh" } as const;
it("hides status-only user, assistant and tool messages", () => {
  for (const role of ["user", "assistant", "toolResult"] as const) {
    const message = {
      role,
      content: [{ type: "text", text: "Refresh-only content" }],
    } as AgentMessage;
    expect(project(message, refresh)).toMatchObject({ display: false });
    expect(Reflect.get(message, "display")).toBeUndefined();
  }
});
it("hides steered refresh input using its own provenance", () => {
  const input = {
    role: "user",
    content: "Update the card",
    timestamp: 1,
    provenance: refresh,
  } as AgentMessage;
  expect(project(input)).toMatchObject({ display: false });
});

it("keeps only the final reply of a private completion turn out of later context", () => {
  const text = { type: "text", text: "1. Ask first. 2. Drop it." } as const;
  const reply = makeAgentAssistantMessage({ content: [text] });
  const call = makeAgentAssistantMessage({
    content: [text, { type: "toolCall", id: "call-1", name: "message", arguments: {} }],
    stopReason: "toolUse",
  });
  const error = makeAgentAssistantMessage({ content: [text], stopReason: "error" });
  const intermediate = [
    makeAgentAssistantMessage({
      content: [
        { ...text, textSignature: JSON.stringify({ v: 1, id: "note-1", phase: "commentary" }) },
      ],
    }),
    makeAgentAssistantMessage({
      content: [{ type: "thinking", thinking: "Compare both results." }],
    }),
    { ...reply, endTurn: false },
    { ...reply, openclawAsyncDelivery: { itemId: "async-1" } },
    { ...reply, openclawStreamFallback: { source: "segment", itemId: "segment-1" } },
  ] as AgentMessage[];
  const projectPrivate = (message: AgentMessage) =>
    projectAgentHarnessTranscriptMessageForDisplay({
      hidden: true,
      privateCompletion: true,
      message,
    });

  expect(projectPrivate(reply)).toEqual({
    ...reply,
    display: false,
    excludeFromContext: true,
  });
  expect(projectPrivate(call)).toEqual({ ...call, display: false });
  expect(projectPrivate(error)).toEqual({ ...error, display: false });
  for (const message of intermediate) {
    expect(projectPrivate(message)).toEqual({ ...message, display: false });
  }
  expect(projectAgentHarnessTranscriptMessageForDisplay({ hidden: true, message: reply })).toEqual({
    ...reply,
    display: false,
  });
});
