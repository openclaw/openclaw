import { expect, it } from "vitest";
import type { ReplyMediaFailureCode } from "../../auto-reply/reply-payload.js";
import { applyPreparedReplyMedia } from "../../auto-reply/reply/reply-media-paths.js";
import { normalizeMediaReferenceForComparison } from "../../media/media-reference-comparison.js";
import { splitMediaFromOutput } from "../../media/parse.js";
import { ASSISTANT_DISPLAY_CONTENT_FIELD } from "../../shared/assistant-display-content.js";
import { buildAssistantReplyContent } from "./chat-assistant-content.js";
import { buildAssistantDisplayRewrite } from "./chat-transcript-persistence.js";

const page = "file:///ws/hello.html";
const data = "file:///ws/data.csv";
const sentData = {
  type: "image",
  artifactId: "artifact_managed_data",
  url: "/api/chat/media/outgoing/agent%3Amain/data/full",
  alt: "data.csv",
  mimeType: "image/png",
};

async function display(authored: string, failures: Record<string, ReplyMediaFailureCode>) {
  const parsed = splitMediaFromOutput(authored);
  const failed = Object.entries(failures);
  const payload = applyPreparedReplyMedia(
    { text: parsed.text, mediaUrls: failed.map(([source]) => source) },
    failed.map(([source, code]) => ({
      source,
      outcome: {
        failure: { code, kind: "document", label: source.split("/").at(-1) ?? source },
      },
    })),
  );
  const sent = parsed.mediaUrls?.includes(data) && !failures[data];
  const { persistedAssistantContent, mediaBySource } = await buildAssistantReplyContent({
    sessionKey: "agent:main:webchat:direct:user",
    payloads: [payload],
  });
  if (sent) {
    mediaBySource.set(normalizeMediaReferenceForComparison(data), [sentData]);
  }
  return buildAssistantDisplayRewrite({
    message: { role: "assistant", content: [{ type: "text", text: authored }] },
    displayContent: [...(persistedAssistantContent ?? []), ...(sent ? [sentData] : [])],
    mediaBySource,
  })[ASSISTANT_DISPLAY_CONTENT_FIELD];
}

it("keeps a file link the attachment policy cannot send as a link in chat", async () => {
  const authored = `Created [\`hello.html\`](${page}) — [Open](${page}).`;
  expect(await display(authored, { [page]: "unsupported-format" })).toEqual([
    { type: "text", text: authored },
  ]);
});

it("keeps an unsendable link beside a sent attachment at its authored position", async () => {
  expect(
    await display(`See [Page](${page}) and [Data](${data}).`, { [page]: "unsupported-format" }),
  ).toEqual([
    { type: "text", text: `See [Page](${page}) and` },
    sentData,
    { type: "text", text: "." },
  ]);
});

it("keeps an unsendable link when a sibling file could not be found", async () => {
  const shown = await display(`See [Page](${page}) and [Data](${data}).`, {
    [page]: "unsupported-format",
    [data]: "file-not-found",
  });
  expect(shown).toContainEqual(expect.objectContaining({ text: `See [Page](${page}) and` }));
  expect(shown.filter((block) => block.type === "attachment_error")).toEqual([
    expect.objectContaining({ attachment: expect.objectContaining({ code: "file-not-found" }) }),
  ]);
  expect(JSON.stringify(shown)).not.toContain(data);
});

it("keeps rejected media directives out of the restored text", async () => {
  const shown = await display(`[Page](${page})\nMEDIA:media://inbound/image.png?token=value`, {
    [page]: "unsupported-format",
  });
  expect(shown).toEqual([{ type: "text", text: `[Page](${page})` }]);
});

it("keeps a sandbox link the attachment policy cannot send", async () => {
  const authored = "[Open](sandbox:/ws/hello.html)";
  expect(await display(authored, { [page]: "unsupported-format" })).toEqual([
    { type: "text", text: authored },
  ]);
});

it("still reports a linked file that could not be found", async () => {
  const shown = await display(`[Open](${page})`, { [page]: "file-not-found" });
  expect(shown).toContainEqual(
    expect.objectContaining({
      type: "attachment_error",
      attachment: expect.objectContaining({ code: "file-not-found" }),
    }),
  );
  expect(JSON.stringify(shown)).not.toContain(page);
});
