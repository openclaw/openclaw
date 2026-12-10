// @vitest-environment node
// Control UI tests cover message extract behavior.
import { describe, expect, it } from "vitest";
import { extractText, extractTextCached, extractThinkingCached } from "./message-extract.ts";

describe("nullish messages", () => {
  // Chat events can arrive without a message (tool-only or heartbeat finals);
  // every unknown-typed extractor must read that as "no text", not throw.
  it("returns null instead of throwing for absent messages", () => {
    for (const message of [undefined, null]) {
      expect(extractText(message)).toBeNull();
      expect(extractTextCached(message)).toBeNull();
      expect(extractThinkingCached(message)).toBeNull();
    }
  });

  it.each(["user", "assistant", "toolResult"])(
    "preserves %s text and thinking around malformed content blocks",
    (role) => {
      const message = {
        role,
        content: [
          null,
          { type: "text", text: "Visible reply" },
          undefined,
          { type: "thinking", thinking: "Plan A" },
          [],
        ],
      };
      expect(extractText(message)).toBe("Visible reply");
      expect(extractTextCached(message)).toBe("Visible reply");
      expect(extractThinkingCached(message)).toBe("Plan A");
      expect(extractText({ role, content: [null], text: "Fallback text" })).toBe("Fallback text");
      expect(extractText({ role, content: [null] })).toBeNull();
    },
  );
});

it("hides private recap metadata from assistant history without changing canonical content", () => {
  const authored =
    "Visible answer.\n<openclaw_activity_recap>private recap</openclaw_activity_recap>";
  const message = { role: "assistant", content: [{ type: "text", text: authored }] };
  expect(extractText(message)?.trim()).toBe("Visible answer.");
  expect(extractTextCached(message)?.trim()).toBe("Visible answer.");
  expect(message.content[0]?.text).toBe(authored);
});

it("preserves recap examples in canonical code and user-authored messages", () => {
  const literal =
    "Use this example:\n\n~~~xml\n<openclaw_activity_recap>example</openclaw_activity_recap>\n~~~";
  const authored = literal + "\n\n<openclaw_activity_recap>private recap</openclaw_activity_recap>";
  expect(extractText({ role: "assistant", content: authored })?.trim()).toBe(literal);
  expect(extractText({ role: "user", content: authored })).toBe(authored);
});
