import { describe, expect, it } from "vitest";
import { MAX_LIVE_CHAT_BUFFER_CHARS } from "./live-chat-projector.js";
import { createChatRunState } from "./server-chat-state.js";

const CAP = MAX_LIVE_CHAT_BUFFER_CHARS;
const PRIVATE_FILLER = "PRIVATE_PAYLOAD ";

function privateFiller(length: number): string {
  return PRIVATE_FILLER.repeat(Math.ceil(length / PRIVATE_FILLER.length)).slice(0, length);
}

function sourceAcrossBoundary(head: string, tail: string, cut: number): string {
  const payloadLength = CAP + cut - head.length - tail.length;
  if (payloadLength < 0) {
    throw new Error("test source does not fit across the live buffer cap");
  }
  return head + privateFiller(payloadLength) + tail;
}

function projectState(source: string) {
  const state = createChatRunState();
  state.updateBuffer("reply", { delta: source });
  return {
    live: state.resolveBuffer("reply").text,
    final: state.resolveBuffer("reply", { final: true }).text,
  };
}

function assertHidden(text: string, label: string) {
  for (const marker of [
    "PRIVATE_PAYLOAD",
    "PRIVATE_TAIL",
    "AFTER_LITERAL",
    "minimax",
    "<invoke",
    "</invoke>",
    "audio_as_voice",
  ]) {
    expect(text, label).not.toContain(marker);
  }
}

describe("live assistant eviction carry for quoted MiniMax arguments", () => {
  it.each([
    {
      name: "XML invocation",
      head: [
        "Before.",
        '<minimax:tool_call><invoke name="exec">{"command":"printf </invoke>","note":"',
      ].join("\n"),
      tail: [
        'PRIVATE_TAIL </invoke> AFTER_LITERAL"}',
        "</invoke></minimax:tool_call>",
        "[[audio_as_voice]]After.",
      ].join("\n"),
    },
    {
      name: "encoded envelope",
      head: [
        "Before.",
        "]<]minimax[>[<tool_call>",
        ']<]minimax[>[<invoke name="exec">{"command":"printf ',
      ].join("\n"),
      tail: [
        'PRIVATE_TAIL </invoke> AFTER_LITERAL"}',
        "]<]minimax[>[</invoke>]<]minimax[>[</tool_call>",
        "[[audio_as_voice]]After.",
      ].join("\n"),
    },
  ])("keeps a quoted closing tag in $name from ending the invocation early", ({ head, tail }) => {
    const source = sourceAcrossBoundary(head, tail, head.length + 100);
    const { live, final } = projectState(source);

    expect(live).toBe(final);
    expect(live).toContain("After.");
    assertHidden(live, "one-shot live");

    const chunked = createChatRunState();
    const splitAt = CAP + 50;
    chunked.updateBuffer("reply", { delta: source.slice(0, splitAt) });
    const beforeTail = chunked.resolveBuffer("reply").text;
    assertHidden(beforeTail, "chunked before tail");
    chunked.updateBuffer("reply", { delta: source.slice(splitAt) });
    const afterTail = chunked.resolveBuffer("reply").text;
    const afterFinal = chunked.resolveBuffer("reply", { final: true }).text;
    expect(afterTail).toBe(afterFinal);
    expect(afterTail).toContain("After.");
    assertHidden(afterTail, "chunked after tail");
  });
});
