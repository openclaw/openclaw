// Live-chat visibility: streamed deltas and the terminal snapshot must hide the same
// private inbound content. Kept out of server-chat-state.test.ts to stay within the
// oxlint max-lines budget.
import { beforeEach, describe, expect, it } from "vitest";
import { createChatRunState } from "./server-chat-state.js";

describe("live chat visibility projection", () => {
  let state: ReturnType<typeof createChatRunState>;
  beforeEach(() => {
    state = createChatRunState();
  });

  it.each([1, 4])(
    "filters private live-chat metadata and tool text with %i-character deltas",
    (chunkSize) => {
      const source = [
        "Before.",
        "Conversation info: ⟦openclaw:ctx⟧",
        "```json",
        '{"id":"synthetic"}',
        "```",
        "",
        '<minimax:tool_call><invoke name="exec">MINIMAX_PRIVATE</invoke></minimax:tool_call>',
        "",
        "<relevant-memories>",
        "RELEVANT_MEMORY_PRIVATE",
        "</relevant-memories>",
        "",
        "Context:",
        "<active_memory_plugin>",
        "ACTIVE_MEMORY_PRIVATE",
        "</active_memory_plugin>",
        "",
        "After.",
      ].join("\n");

      for (let offset = 0; offset < source.length; offset += chunkSize) {
        state.updateBuffer("reply", { delta: source.slice(offset, offset + chunkSize) });
        const visible = state.resolveBuffer("reply").text;
        expect(visible).not.toContain("MINIMAX_PRIVATE");
        expect(visible).not.toContain("RELEVANT_MEMORY_PRIVATE");
        expect(visible).not.toContain("ACTIVE_MEMORY_PRIVATE");
      }

      const visible = state.resolveBuffer("reply").text;
      expect(visible).toContain("Before.");
      expect(visible).toContain("After.");
      expect(state.resolveBuffer("reply", { final: true }).text).toBe(visible);
    },
  );

  it("releases ordinary multiline Context text before the next newline", () => {
    const source = "Context:\nThis is plain user text";

    state.updateBuffer("reply", { delta: source });

    expect(state.resolveBuffer("reply").text).toBe(source);
    expect(state.resolveBuffer("reply", { final: true }).text).toBe(source);
  });

  it("keeps an unfinished active-memory block out of the terminal projection", () => {
    const source = "Before.\nContext:\n<active_memory_plugin>\nACTIVE_MEMORY_PRIVATE";

    state.updateBuffer("reply", { delta: source });

    expect(state.resolveBuffer("reply").text).toBe("Before.\n");
    // The terminal event must not republish what the stream withheld.
    expect(state.resolveBuffer("reply", { final: true }).text).toBe("Before.\n");
  });
});
