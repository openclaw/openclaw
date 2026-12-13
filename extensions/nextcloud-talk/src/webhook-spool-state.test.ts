import { expect, it } from "vitest";

it("resolveMentionTextFromContent: Talk's empty `parameters: []` array shape still unwraps the message text", async () => {
  // Plain-text messages sent by Talk REST senders arrive as a rich envelope with
  // an EMPTY ARRAY for parameters. The empty shape must count as a valid rich
  // envelope so the decoded message reaches the mention gate unwrapped.
  const { resolveMentionTextFromContent } = await import("./webhook-spool-state.js");
  const emptyArray = JSON.stringify({ message: "wake Jack", parameters: [] });
  const emptyObject = JSON.stringify({
    message: "{mention-user1} hello",
    parameters: { "mention-user1": { type: "user", id: "jack", name: "Jack" } },
  });
  expect(resolveMentionTextFromContent(emptyArray)).toBe("wake Jack");
  expect(resolveMentionTextFromContent(emptyObject)).toBe("@Jack hello");
});
