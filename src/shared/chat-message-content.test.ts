import { expect, it, vi } from "vitest";
import {
  extractAssistantTextForPhase as extract,
  extractAssistantPhaseText as phaseText,
  extractFirstTextBlock as firstText,
  labelUnphasedInterimCommentary as labelInterim,
  labelUnphasedToolCallCommentary as labelCommentary,
  parseAssistantTextSignature as signature,
  resolveAssistantMessagePhase as messagePhase,
} from "./chat-message-content.js";

function phasedText(text: string, phase: "commentary" | "final_answer", id: string) {
  return { type: "text", text, textSignature: JSON.stringify({ v: 1, id, phase }) };
}
const assistant = (content: unknown) => ({ role: "assistant", content });
const commentary = phasedText("thinking like caveman", "commentary", "msg_commentary");
const finalAnswer = phasedText("Actual final answer", "final_answer", "msg_final");
function expectPhaseText(content: unknown, expected: string | undefined) {
  expect(phaseText(assistant(content))).toBe(expected);
}

it("lets explicit blocks override top-level final_answer without reviving unphased siblings", () => {
  const phase = "final_answer";
  const opposite = "commentary";
  const explicit = phasedText("Selected", opposite, "selected");
  const message = { phase, content: [{ type: "text", text: "Unphased sibling" }, explicit] };
  expect(extract(message, { phase })).toBeUndefined();
  expect(extract(message, { phase: opposite })).toBe("Selected");
});

it("returns plain string content", () => {
  expect(firstText({ content: "hello" })).toBe("hello");
});

it("returns undefined for missing, empty, or non-text content", () => {
  expect(firstText(null)).toBeUndefined();
  expect(firstText({ content: [] })).toBeUndefined();
  expect(firstText({ content: [{ type: "image" }] })).toBeUndefined();
  expect(firstText({ content: ["hello"] })).toBeUndefined();
  expect(firstText({ content: [{ text: 1 }, { text: "later" }] })).toBeUndefined();
});
it("preserves boundary spacing when newline-joining adjacent final_answer text blocks", () => {
  const content = ["Hi ", "there"].map((text, i) => phasedText(text, "final_answer", `msg_${i}`));
  expect(extract(assistant(content), { phase: "final_answer" })).toBe("Hi \nthere");
});

it.each<[string, unknown, string | undefined]>([
  ["prefers final over commentary", [commentary, finalAnswer], "Actual final answer"],
  ["rejects commentary-only text", [commentary], undefined],
  [
    "rejects legacy text with an empty final answer",
    [{ type: "text", text: "Legacy answer" }, phasedText("   ", "final_answer", "msg_final")],
    undefined,
  ],
  [
    "extracts persisted output_text",
    [{ type: "output_text", text: "Persisted answer" }],
    "Persisted answer",
  ],
])("%s", (_name, content, expected) => {
  expectPhaseText(content, expected);
});
it.each([
  [{ role: "assistant", phase: "commentary" }, "commentary"],
  [assistant([finalAnswer]), "final_answer"],
  [assistant([commentary, finalAnswer]), undefined],
])("resolves top-level or unanimous block phase: %j", (message, expected) => {
  expect(messagePhase(message)).toBe(expected);
});

it("reuses a block signature parse until the live block signature changes", () => {
  const block = phasedText("streaming text", "commentary", "msg_1");
  const parseSpy = vi.spyOn(JSON, "parse");

  expect(signature(block)).toEqual({ id: "msg_1", phase: "commentary" });
  block.text += " delta";
  expect(signature(block)).toEqual({ id: "msg_1", phase: "commentary" });
  expect(parseSpy).toHaveBeenCalledTimes(1);

  block.textSignature = JSON.stringify({ v: 1, id: "msg_2", phase: "final_answer" });
  expect(signature(block)).toEqual({ id: "msg_2", phase: "final_answer" });
  expect(parseSpy).toHaveBeenCalledTimes(2);

  parseSpy.mockRestore();
});

it("retains selected phase source", () => {
  const text = "\n\n    code";
  expectPhaseText(text, text);
  expect(phaseText({ ...assistant([{ type: "text", text }]), phase: "final_answer" })).toBe(text);
});

it("labels unlabelled narration beside a tool call as commentary", () => {
  const message = {
    role: "assistant",
    content: [
      { type: "text", text: "Let me check the repo." },
      { type: "toolCall", id: "call-1", name: "read", arguments: {} },
    ],
    stopReason: "toolUse",
  };
  const labelled = labelCommentary(message);
  expect(messagePhase(labelled)).toBe("commentary");
  expect(extract(labelled, { phase: "commentary" })).toBe("Let me check the repo.");
  expect(labelled.content[1]).toBe(message.content[1]);
  expect(labelCommentary(labelled)).toBe(labelled);
});

it("labels tool-use narration followed by tool activity within its turn", () => {
  const narration = {
    role: "assistant",
    content: [{ type: "text", text: "Let me check the repo." }],
    stopReason: "toolUse",
  };
  const toolCall = {
    role: "assistant",
    content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }],
    stopReason: "toolUse",
  };
  const answer = { role: "assistant", content: "Done.", stopReason: "stop" };
  const labeled = labelInterim([{ role: "user", content: "go" }, narration, toolCall, answer]);
  expect(messagePhase(labeled[1])).toBe("commentary");
  expect(labeled[2]).toBe(toolCall);
  expect(labeled[3]).toBe(answer);
  expect(labelInterim(labeled)).toEqual(labeled);
});

it("labels consecutive tool-use narration before tool activity", () => {
  const narration = {
    role: "assistant",
    content: [{ type: "text", text: "Looking first." }],
    stopReason: "toolUse",
  };
  const nextNarration = {
    role: "assistant",
    content: [{ type: "text", text: "Checking details." }],
    stopReason: "toolUse",
  };
  const toolCall = {
    role: "assistant",
    content: [{ type: "toolCall", id: "call-1", name: "read" }],
    stopReason: "toolUse",
  };
  const labeled = labelInterim([
    { role: "user", content: "go" },
    narration,
    nextNarration,
    toolCall,
  ]);
  expect(messagePhase(labeled[1])).toBe("commentary");
  expect(messagePhase(labeled[2])).toBe("commentary");
  expect(labeled[3]).toBe(toolCall);
});

it.each([
  [
    "a final answer without tool activity",
    [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: [{ type: "text", text: "Here it is." }],
        stopReason: "toolUse",
      },
      { role: "assistant", content: "Done.", stopReason: "stop" },
    ],
  ],
  [
    "an unlabelled reply before a later tool call",
    [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "text", text: "Narration." }], stopReason: "toolUse" },
      {
        role: "assistant",
        content: [{ type: "text", text: "Earlier reply." }],
        stopReason: "stop",
      },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "read" }],
        stopReason: "toolUse",
      },
    ],
  ],
  [
    "a stopped message",
    [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "text", text: "Stopped." }], stopReason: "aborted" },
      { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "read" }] },
    ],
  ],
  [
    "another turn",
    [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "text", text: "Narration." }], stopReason: "toolUse" },
      { role: "user", content: "next" },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "read" }],
        stopReason: "toolUse",
      },
    ],
  ],
  [
    "an unlabelled reply without stopReason before a later tool call",
    [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "text", text: "Narration." }], stopReason: "toolUse" },
      { role: "assistant", content: [{ type: "text", text: "Legacy reply." }] },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "read" }],
        stopReason: "toolUse",
      },
    ],
  ],
  [
    "an unlabelled reply with a non-string stopReason before a later tool call",
    [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "text", text: "Narration." }], stopReason: "toolUse" },
      { role: "assistant", content: [{ type: "text", text: "Malformed reply." }], stopReason: 123 },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "read" }],
        stopReason: "toolUse",
      },
    ],
  ],
])("leaves a tool-use message without following tool activity unchanged: %s", (_name, messages) => {
  expect(labelInterim(messages)).toEqual(messages);
});

it.each([
  ["final text", { ...assistant([{ type: "text", text: "Done." }]), stopReason: "stop" }],
  [
    "explicit commentary",
    {
      ...assistant([
        {
          type: "text",
          text: "Checking.",
          textSignature: JSON.stringify({ v: 1, phase: "commentary" }),
        },
        { type: "toolCall", id: "call-1", name: "read", arguments: {} },
      ]),
      stopReason: "toolUse",
    },
  ],
  [
    "stopped partial reply",
    {
      ...assistant([
        { type: "text", text: "I started checking." },
        { type: "toolCall", id: "call-1", name: "read", arguments: {} },
      ]),
      stopReason: "aborted",
    },
  ],
  [
    "blank narration",
    {
      ...assistant([
        { type: "text", text: "  " },
        { type: "toolCall", id: "call-1", name: "read", arguments: {} },
      ]),
      stopReason: "toolUse",
    },
  ],
  [
    "tool call only",
    {
      ...assistant([{ type: "toolCall", id: "call-1", name: "read", arguments: {} }]),
      stopReason: "toolUse",
    },
  ],
])("leaves %s unchanged", (_name, message) => {
  expect(labelCommentary(message)).toBe(message);
});
