import { describe, expect, it } from "vitest";
import { isNoReplyOnlyTextSendPayload } from "./message-tool-no-reply-guard.js";

describe("isNoReplyOnlyTextSendPayload", () => {
  it("fires only for a text payload that is exactly the control token", () => {
    expect(isNoReplyOnlyTextSendPayload({ message: "NO_REPLY" })).toBe(true);
    expect(isNoReplyOnlyTextSendPayload({ message: " no_reply\n " })).toBe(true);
    expect(isNoReplyOnlyTextSendPayload({ caption: "NO_REPLY" })).toBe(true);
  });

  it("stays off when any visible text field carries real content", () => {
    expect(isNoReplyOnlyTextSendPayload({ message: "NO_REPLY, then ping me" })).toBe(false);
    expect(isNoReplyOnlyTextSendPayload({ message: "Deploy finished." })).toBe(false);
    expect(isNoReplyOnlyTextSendPayload({ message: "NO_REPLY", caption: "hi" })).toBe(false);
    expect(isNoReplyOnlyTextSendPayload({ message: "NO_REPLY", content: "Report below" })).toBe(
      false,
    );
    expect(isNoReplyOnlyTextSendPayload({})).toBe(false);
    expect(isNoReplyOnlyTextSendPayload({ message: "   " })).toBe(false);
  });

  it("stays off when the payload carries media, rich content, or buffers", () => {
    expect(
      isNoReplyOnlyTextSendPayload({ message: "NO_REPLY", media: "https://example.com/a.png" }),
    ).toBe(false);
    expect(
      isNoReplyOnlyTextSendPayload({ message: "NO_REPLY", mediaUrl: "https://example.com/a.png" }),
    ).toBe(false);
    expect(
      isNoReplyOnlyTextSendPayload({
        message: "NO_REPLY",
        mediaUrls: ["https://example.com/a.png"],
      }),
    ).toBe(false);
    expect(
      isNoReplyOnlyTextSendPayload({ message: "NO_REPLY", attachments: [{ media: "a.png" }] }),
    ).toBe(false);
    expect(isNoReplyOnlyTextSendPayload({ message: "NO_REPLY", buffer: "aGVsbG8=" })).toBe(false);
    expect(
      isNoReplyOnlyTextSendPayload({
        message: "NO_REPLY",
        presentation: { blocks: [{ type: "text", text: "visible" }] },
      }),
    ).toBe(false);
    expect(
      isNoReplyOnlyTextSendPayload({
        message: "NO_REPLY",
        interactive: { blocks: [{ type: "text", text: "visible" }] },
      }),
    ).toBe(false);
    expect(
      isNoReplyOnlyTextSendPayload({
        message: "NO_REPLY",
        location: { latitude: 48.858844, longitude: 2.294351 },
      }),
    ).toBe(false);
  });
});
