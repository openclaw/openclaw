import { expect, it } from "vitest";
import { projectAssistantCommentaryFallbacks } from "../../gateway/chat-display-projection.commentary.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { projectAssistantDisplayContent } from "../../shared/assistant-display-content.js";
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

it("keeps final content and hook overrides while keying media-only commentary", () => {
  const message = makeAgentAssistantMessage({ content: [{ type: "text", text: "Answer." }] });
  const projectPhase = (value: AgentMessage, phase: "commentary" | "final_answer") =>
    projectAgentHarnessTranscriptMessageForDisplay({
      hidden: false,
      assistantPhase: { phase, itemId: "native-fixture" },
      message: value,
    });
  expect(projectPhase(message, "final_answer")).toBe(message);
  const media = Object.assign(makeAgentAssistantMessage({ content: [] }), {
    content: [{ type: "attachment", url: "https://example.test/artifact.json" }],
  });
  const projected = projectPhase(media, "commentary");
  expect(projected.content).toBe(media.content);
  const display = projectAssistantDisplayContent(projected);
  expect(projectAssistantCommentaryFallbacks(display, 1000).fallbacks).toMatchObject([
    {
      content: [{ type: "attachment", url: "https://example.test/artifact.json" }],
      openclawStreamFallback: { itemId: "native-fixture", source: "segment" },
    },
  ]);
  const mixed = makeAgentAssistantMessage({
    content: [
      {
        type: "text",
        text: "Progress.",
        textSignature: JSON.stringify({ v: 1, id: "hook-a", phase: "commentary" }),
      },
      {
        type: "text",
        text: "Answer.",
        textSignature: JSON.stringify({ v: 1, id: "hook-b", phase: "final_answer" }),
      },
    ],
  });
  const prepared = Object.assign({}, message, { openclawDisplayContent: [] });
  const hookPhase = Object.assign({}, message, { phase: "final_answer" });
  for (const value of [mixed, prepared, hookPhase]) {
    expect(projectPhase(value, "commentary")).toBe(value);
  }
});
