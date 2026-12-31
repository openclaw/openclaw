import { expect, it, vi } from "vitest";
import {
  extractAssistantTextForPhase as extract,
  extractAssistantPhaseText as phaseText,
  extractFirstTextBlock as firstText,
  isSilentAssistantTranscriptMessage,
  parseAssistantTextSignature as signature,
  resolveAssistantMessagePhase as messagePhase,
  resolveAssistantEventPhase,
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

it.each(["The final answer.", "NO_REPLY"])(
  "does not revive a draft before a split explicit answer: %s",
  (text) => {
    const message = {
      ...assistant([
        { type: "text", text: "Unsent draft." },
        phasedText(text, "final_answer", "msg_final"),
      ]),
      openclawSplitAnswer: true,
    };
    expect(phaseText(message)).toBe(text);
    expect(isSilentAssistantTranscriptMessage(message)).toBe(text === "NO_REPLY");
  },
);

it.each([
  ["<fi", "nal>Done</final>", false],
  ["<final>Done</fi", "nal>", false],
  ["<fi", "nal>NO_REPLY</final>", true],
  ["<final>NO_REPLY</fi", "nal>", true],
] as const)("keeps split tag fragments together after %s", (first, second, silent) => {
  const blocks = [first, second].map((text) => ({ type: "text", text }));
  const message = { ...assistant(blocks), openclawSplitAnswer: true };
  expect(phaseText(message)).toBe(first + second);
  expect(extract(message, { phase: "final_answer" })).toBe(first + second);
  expect(isSilentAssistantTranscriptMessage(message)).toBe(silent);
  expect(
    isSilentAssistantTranscriptMessage({
      ...message,
      openclawDelivery: { mediaUrls: ["https://example.test/counter.png"] },
    }),
  ).toBe(false);
});

it.each([true, false])(
  "joins adjacent silence fragments only within one item (same=%s)",
  (same) => {
    const message = {
      ...assistant([
        phasedText("NO_", "final_answer", "first"),
        phasedText("REPLY", "final_answer", same ? "first" : "second"),
      ]),
      openclawSplitAnswer: true,
    };
    expect(isSilentAssistantTranscriptMessage(message)).toBe(same);
  },
);

it.each([commentary, { type: "thinking", thinking: "Checking." }])(
  "keeps untagged text separate across $type",
  (middle) => {
    const message = {
      ...assistant([{ type: "text", text: "NO_" }, middle, { type: "text", text: "REPLY" }]),
      openclawSplitAnswer: true,
    };
    expect(phaseText(message)).toBe("NO_\nREPLY");
    expect(isSilentAssistantTranscriptMessage(message)).toBe(false);
  },
);

it("does not join a split silence token through a thinking block", () => {
  const message = {
    ...assistant([
      { type: "text", text: "<fin" },
      { type: "thinking", thinking: "Checking." },
      { type: "text", text: "al>NO_REPLY</final>" },
    ]),
    openclawSplitAnswer: true,
  };
  expect.soft(isSilentAssistantTranscriptMessage(message)).toBe(false);
  expect(phaseText(message)).toBe("<fin\nal>NO_REPLY</final>");
});

it.each(["commentary", "final_answer"] as const)(
  "prefers a signed %s block to the settled split row phase",
  (phase) => {
    const message = {
      ...assistant([phasedText("Selected.", phase, "selected")]),
      openclawSplitAnswer: true,
      phase: phase === "commentary" ? "final_answer" : "commentary",
      stopReason: "stop",
    };
    expect(extract(message, { phase })).toBe("Selected.");
    expect(messagePhase(message)).toBe(phase);
    expect(resolveAssistantEventPhase({ message })).toBe(phase);
    expect(resolveAssistantEventPhase({ message, phase: message.phase })).toBe(message.phase);
    expect.soft(resolveAssistantEventPhase(message)).toBe(phase);
    expect.soft(resolveAssistantEventPhase({ ...message, endTurn: false })).toBe("commentary");
    expect(resolveAssistantEventPhase({ message: { ...message, endTurn: false } })).toBe(
      "commentary",
    );
    expect(messagePhase({ ...message, endTurn: false })).toBe("commentary");
  },
);

it("keeps unsigned split text in the message's explicit commentary phase", () => {
  const message = {
    ...assistant([{ type: "text", text: "Checking the counter." }]),
    openclawSplitAnswer: true,
    phase: "commentary",
    stopReason: "stop",
  };
  expect(messagePhase(message)).toBe("commentary");
  expect(extract(message, { phase: "commentary" })).toBe("Checking the counter.");
  expect(phaseText(message)).toBeUndefined();
});

it.each([undefined, "commentary"])(
  "retains a pending tool lead without reviving the unselected draft (phase=%s)",
  (phase) => {
    const explicit = phasedText("Selected.", "final_answer", "answer");
    const message = {
      ...assistant([
        { type: "text", text: "Checking." },
        { type: "toolCall", id: "lookup", name: "lookup", arguments: {} },
        { type: "text", text: "Unsent draft." },
        explicit,
      ]),
      phase,
      openclawSplitAnswer: true,
      stopReason: "toolUse",
    };
    expect(extract(message, { phase: "commentary" })).toBe("Checking.\nSelected.");
    expect(extract(message, { phase: "final_answer" })).toBeUndefined();
  },
);

it.each(["The final answer.", "NO_REPLY"])(
  "keeps signed narration out of an unphased split answer: %s",
  (text) => {
    const progress = {
      type: "text",
      text: "Checking.",
      textSignature: JSON.stringify({ v: 1, anthropicProgressUpdate: "narration" }),
    };
    const message = { ...assistant([progress, { type: "text", text }]), openclawSplitAnswer: true };
    expect(phaseText(message)).toBe(text);
    expect(isSilentAssistantTranscriptMessage(message)).toBe(text === "NO_REPLY");
    expect(extract(message, { phase: "commentary" })).toBe(progress.text);
  },
);

it("retains signed post-call progress beside an explicit pending selection", () => {
  const progress = {
    type: "text",
    text: "Looking.",
    textSignature: JSON.stringify({ v: 1, anthropicProgressUpdate: "progress" }),
  };
  const message = {
    ...assistant([
      { type: "toolCall", id: "lookup", name: "lookup", arguments: {} },
      progress,
      { type: "text", text: "Unselected." },
      finalAnswer,
    ]),
    openclawSplitAnswer: true,
    stopReason: "toolUse",
  };
  expect(extract(message, { phase: "commentary" })).toBe("Looking.\nActual final answer");
  expect(phaseText(message)).toBeUndefined();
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
