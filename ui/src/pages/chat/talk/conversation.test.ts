import { beforeEach, describe, expect, it } from "vitest";
// @vitest-environment node
import { createRealtimeTalkConversationState } from "./conversation-state.ts";
import { orderRealtimeTalkConversation, updateRealtimeTalkConversation } from "./conversation.ts";

describe("realtime Talk conversation", () => {
  let state = createRealtimeTalkConversationState();
  beforeEach(() => {
    state = createRealtimeTalkConversationState();
  });
  function update(
    role: "user" | "assistant",
    text: string,
    final: boolean,
    options: Omit<
      Parameters<typeof updateRealtimeTalkConversation>[1],
      "role" | "text" | "final"
    > = {},
  ) {
    state = updateRealtimeTalkConversation(state, { role, text, final, ...options });
  }
  it("carries the durable relay identity when a preview becomes final", () => {
    update("user", "Hello", false, { textMode: "snapshot" });
    update("user", "Hello there", true, { transcriptId: "voice:call:1" });
    expect(state.entries).toHaveLength(1);
    expect(state.entries[0]).toMatchObject({
      text: "Hello there",
      transcriptId: "voice:call:1",
      isStreaming: false,
    });
  });
  it("replaces keyed rolling snapshots and keeps keyed deltas additive", () => {
    const snapshot = { itemId: "answer", order: 1, textMode: "snapshot" as const };
    update("assistant", "The", false, snapshot);
    update("assistant", "The car", false, snapshot);
    update("assistant", "The card says Mango", false, snapshot);
    update("user", "Read ", false, { itemId: "question", order: 2, textMode: "verbatim" });
    update("user", "it", false, { itemId: "question", order: 2, textMode: "verbatim" });
    expect(state.entries.map(({ text }) => text)).toEqual(["The card says Mango", "Read it"]);
    update("assistant", "The card says Mango sixty-four.", true, snapshot);
    expect(state.entries[0]).toMatchObject({
      text: "The card says Mango sixty-four.",
      isStreaming: false,
    });
  });

  it("closes an interrupted unkeyed caption when the provider ends with whitespace", () => {
    update("assistant", " Sure.", false, { textMode: "verbatim" });
    update("assistant", "\n\n", true, { textMode: "snapshot" });
    update("user", "Include a link.", false, { textMode: "verbatim" });
    update("assistant", " I’ll add", false, { textMode: "verbatim" });
    expect(state.entries).toMatchObject([
      { role: "assistant", text: " Sure.", isStreaming: false },
      { role: "user", text: "Include a link." },
      { role: "assistant", text: " I’ll add", isStreaming: true },
    ]);
  });

  it("grows the existing caption without moving it past an interruption", () => {
    update("assistant", "The", false, { itemId: "a" });
    update("user", "Wait", false, { itemId: "u" });
    update("assistant", " story", false, { itemId: "a" });
    expect(state.entries.map(({ text }) => text)).toEqual(["The story", "Wait"]);
    state = orderRealtimeTalkConversation(state, [{ itemId: "u", order: 2 }]);
    expect(state.entries.map(({ text }) => text)).toEqual(["The story", "Wait"]);
    update("assistant", "The story continues.", true, { itemId: "a", order: 1 });
    expect(state.entries.map(({ text }) => text)).toEqual(["The story continues.", "Wait"]);
  });

  it("removes a withdrawn keyed interim while keeping finalized speech", () => {
    const snapshot = { itemId: "u", textMode: "snapshot" as const };
    update("user", "first guess", false, snapshot);
    update("user", "", true, snapshot);
    expect(state.entries).toEqual([]);
    update("user", "committed", true, snapshot);
    update("user", "", true, snapshot);
    expect(state.entries).toMatchObject([{ text: "committed", isStreaming: false }]);
  });

  it("keeps each caption at the history position where it started", () => {
    update("user", "Hello", false, { afterMessageId: "m-1" });
    update("assistant", "Hi", false, { itemId: "a", afterMessageId: "m-1" });
    update("user", "Hello there", true, { afterMessageId: "m-2" });
    update("assistant", "Hi again", true, { itemId: "a", afterMessageId: "m-2" });
    update("user", "Next", true, { afterMessageId: "m-2" });
    expect(state.entries.map(({ text, afterMessageId }) => [text, afterMessageId])).toEqual([
      ["Hello there", "m-1"],
      ["Hi again", "m-1"],
      ["Next", "m-2"],
    ]);
  });

  it("keeps delayed speech beside the caption the provider orders after it", () => {
    update("assistant", "Answer", true, { itemId: "a", order: 2, afterMessageId: "m-1" });
    update("user", "Question", true, { itemId: "q", order: 1, afterMessageId: "m-2" });
    expect(state.entries.map(({ text, afterMessageId }) => [text, afterMessageId])).toEqual([
      ["Question", "m-1"],
      ["Answer", "m-1"],
    ]);
  });

  it("keeps a corrected snapshot before the answer without adding another user entry", () => {
    update("user", "How", false, { textMode: "snapshot" });
    update("assistant", "Earth is", false);
    update("user", "What size is Earth?", false, { textMode: "snapshot" });
    update("user", "What size is Earth?", true, { textMode: "snapshot" });
    expect(state.entries).toMatchObject([
      { role: "user", text: "What size is Earth?", isStreaming: false },
      { role: "assistant", text: "Earth is" },
    ]);
  });

  it.each([
    ["Turn off", "the lights", "Turn off the lights"],
    ["Ready.", "What next?", "Ready. What next?"],
  ])("joins user fragments %s and %s", (first, next, text) => {
    update("user", first, false, { nowMs: 1 });
    update("user", next, false, { nowMs: 2 });

    expect(state.entries).toMatchObject([{ role: "user", text, isStreaming: true }]);
  });

  it("reconstructs the same user caption across overlapping word windows", () => {
    const words = "Visit İstanbul and İzmit before taking the İzmir train.".split(" ");
    const spaces = [" ", "  ", "\u00a0", "\u2009", "\u3000"];
    let seed = 192484;
    const next = (limit: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 2 ** 32) * limit);
    };

    for (let sample = 0; sample < 32; sample++) {
      state = createRealtimeTalkConversationState();
      const tokens = words.map((word, i) => (i ? spaces[next(spaces.length)] + word : word));
      let end = 2;
      update("user", tokens.slice(0, end).join(""), false);
      while (end < tokens.length) {
        const start = end - 1 - next(Math.min(3, end - 1));
        const overlap = tokens.slice(start, end).join("").trimStart();
        const nextEnd = Math.min(tokens.length, end + 1 + next(3));
        const fragment =
          (next(2) ? overlap : overlap.toLowerCase()) + tokens.slice(end, nextEnd).join("");
        update("user", fragment, false);
        expect(state.entries, JSON.stringify({ sample, fragment })).toMatchObject([
          { role: "user", text: tokens.slice(0, nextEnd).join(""), isStreaming: true },
        ]);
        end = nextEnd;
      }
    }
  });

  it("keeps per-character assistant deltas verbatim across punctuation boundaries", () => {
    for (const [index, char] of "Version 1.2 is on docs.openclaw.ai today.".split("").entries()) {
      update("assistant", char, false, { nowMs: index + 1 });
    }

    expect(state.entries).toMatchObject([
      { role: "assistant", text: "Version 1.2 is on docs.openclaw.ai today.", isStreaming: true },
    ]);
  });

  it("appends a final assistant fragment that only carries the transcript tail", () => {
    update("assistant", "Sure, the lights are ", false, { nowMs: 1 });
    update("assistant", "off now.", true, { nowMs: 2 });

    expect(state.entries).toMatchObject([
      { role: "assistant", text: "Sure, the lights are off now.", isStreaming: false },
    ]);
  });

  it("bounds streamed assistant delta growth while retaining useful context", () => {
    const opening = "Opening context stays visible. ";

    update("assistant", `${opening}${"a".repeat(7_900)}`, false, { nowMs: 1 });
    update("assistant", "b".repeat(500), false, { nowMs: 2 });
    update("assistant", `${"c".repeat(500)}NEWEST`, false, { nowMs: 3 });

    expect(state.entries[0]?.text.length).toBeLessThanOrEqual(8_000);
    expect(state.entries[0]?.text.startsWith(opening)).toBe(true);
    expect(state.entries[0]?.text).toContain("\n…\n");
    expect(state.entries[0]?.text.split("\n…\n")).toHaveLength(2);
    expect(state.entries[0]?.text.endsWith("NEWEST")).toBe(true);
  });

  it("replaces a bounded assistant stream with the authoritative final transcript", () => {
    const opening = "Original opening context. ";

    update("assistant", `${opening}${"draft ".repeat(1_600)}`, false, { nowMs: 1 });
    expect(state.entries[0]?.text).toContain("\n…\n");

    update("assistant", `${opening}corrected ${"final ".repeat(1_600)}DONE`, true, { nowMs: 2 });

    expect(state.entries[0]?.text.length).toBeLessThanOrEqual(8_000);
    expect(state.entries[0]?.text.startsWith(`${opening}corrected `)).toBe(true);
    expect(state.entries[0]?.text).not.toContain("draft ");
    expect(state.entries[0]?.text.endsWith("DONE")).toBe(true);
    expect(state.entries[0]?.isStreaming).toBe(false);
  });

  it("does not expose dangling surrogates at a bounded transcript edge", () => {
    const transcript = `${"a".repeat(8_000)}🚀${"b".repeat(7_740)}`;

    update("assistant", transcript, true, { nowMs: 1 });

    const text = state.entries[0]?.text ?? "";
    expect(text.length).toBeLessThanOrEqual(8_000);
    expect(text).not.toMatch(
      /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/,
    );
  });

  it("does not trust a natural truncation marker outside the bounded prefix", () => {
    const transcript = `${"a".repeat(7_998)}\n…\n${"b".repeat(500)}NEWEST`;
    update("assistant", transcript, true, { nowMs: 1 });

    expect(state.entries[0]?.text.length).toBeLessThanOrEqual(8_000);
    expect(state.entries[0]?.text.startsWith("a".repeat(256))).toBe(true);
    expect(state.entries[0]?.text.endsWith("NEWEST")).toBe(true);
  });

  it.each([255, 256])(
    "does not retain a lone high surrogate before a natural marker at offset %i",
    (markerOffset) => {
      const retainedText = "a".repeat(markerOffset - 1);

      const transcript = `${retainedText}\uD800\n…\n${"b".repeat(8_000)}NEWEST`;
      update("assistant", transcript, true, { nowMs: 1 });

      const text = state.entries[0]?.text ?? "";
      expect(text.length).toBeLessThanOrEqual(8_000);
      expect(text.startsWith(`${retainedText}\n…\n`)).toBe(true);
      expect(text.endsWith("NEWEST")).toBe(true);
      expect(text).not.toMatch(
        /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/,
      );
    },
  );

  it.each(["user", "assistant"] as const)(
    "bounds oversized final %s entries while retaining the newest text",
    (role) => {
      update(role, `Useful opening. ${"x".repeat(9_000)}NEWEST`, true, { nowMs: 1 });

      expect(state.entries[0]?.text.length).toBeLessThanOrEqual(8_000);
      expect(state.entries[0]?.text.startsWith("Useful opening. ")).toBe(true);
      expect(state.entries[0]?.text.endsWith("NEWEST")).toBe(true);
      expect(state.entries[0]?.isStreaming).toBe(false);
    },
  );

  it("keeps alternating realtime turns as separate bubbles", () => {
    const turns = [
      { role: "user", text: "Hey, what time is it?", isStreaming: false },
      {
        role: "assistant",
        text: "Let me look into that for you. It's currently 7:55 PM UTC.",
        isStreaming: false,
      },
      { role: "user", text: "How's it going?", isStreaming: false },
      {
        role: "assistant",
        text: "Great! Ready for the next task. What can I do for you?",
        isStreaming: false,
      },
      { role: "user", text: "Turn on the basement lights", isStreaming: false },
      { role: "assistant", text: "Got it, let me check on that.", isStreaming: false },
    ] as const;
    for (const { role, text } of turns) {
      update(role, text, true);
    }

    expect(state.entries).toMatchObject(turns);
  });
});
