import { describe, expect, it } from "vitest";
import * as replyDispatch from "./reply-dispatch-runtime.js";

describe("reply dispatch runtime title boundary", () => {
  it("exports generic title-source filtering without Telegram topic state or helpers", () => {
    expect(replyDispatch.resolveSessionTitleSource("Summarize the photo")).toBe(
      "Summarize the photo",
    );
    expect(replyDispatch.resolveSessionTitleSource("/status")).toBeNull();
    expect(replyDispatch.SESSION_TITLE_SOURCE_MAX_CHARS).toBe(1_000);
    expect(replyDispatch).not.toHaveProperty("advanceConversationLabelRefinement");
    expect(replyDispatch).not.toHaveProperty("buildConversationLabelRefinementSource");
    expect(replyDispatch).not.toHaveProperty("resolveConversationLabelTaskSource");
  });
});
