import { expect, it } from "vitest";
import type { ReplyMediaFailureCode } from "../../auto-reply/reply-payload.js";
import { applyPreparedReplyMedia } from "../../auto-reply/reply/reply-media-paths.js";
import { splitMediaFromOutput } from "../../media/parse.js";
import { ASSISTANT_DISPLAY_CONTENT_FIELD } from "../../shared/assistant-display-content.js";
import { buildAssistantReplyContent } from "./chat-assistant-content.js";
import { buildAssistantDisplayRewrite } from "./chat-transcript-persistence.js";

const url = "file:///ws/hello.html";
const authored = `Created [\`hello.html\`](${url}) — [Open](${url}).`;

async function displayAfterFailure(code: ReplyMediaFailureCode) {
  const parsed = splitMediaFromOutput(authored);
  const payload = applyPreparedReplyMedia({ text: parsed.text, mediaUrls: parsed.mediaUrls }, [
    {
      source: url,
      outcome: { failure: { code, kind: "document", label: "hello.html", mimeType: "text/html" } },
    },
  ]);
  const { persistedAssistantContent, mediaBySource } = await buildAssistantReplyContent({
    sessionKey: "agent:main:webchat:direct:user",
    payloads: [payload],
  });
  return buildAssistantDisplayRewrite({
    message: { role: "assistant", content: [{ type: "text", text: authored }] },
    displayContent: persistedAssistantContent ?? [],
    mediaBySource,
  })[ASSISTANT_DISPLAY_CONTENT_FIELD];
}

it("keeps a file link the attachment policy cannot send as a link in chat", async () => {
  expect(await displayAfterFailure("unsupported-format")).toEqual([
    { type: "text", text: authored },
  ]);
});

it("still reports a linked file that could not be found", async () => {
  const display = await displayAfterFailure("file-not-found");
  expect(display).toContainEqual(
    expect.objectContaining({
      type: "attachment_error",
      attachment: expect.objectContaining({ code: "file-not-found" }),
    }),
  );
  expect(JSON.stringify(display)).not.toContain(url);
});
