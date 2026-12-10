import { expect, it } from "vitest";
import { applyMediaUnderstanding } from "../../media-understanding/apply.js";
import { prepareReadyReply } from "./get-reply-run-context.test-support.js";
import { baseParams, createPreparedReplyTurn } from "./get-reply-run.test-support.js";

it.each([
  ["video", "video/mp4", "Can you review this clip?", "user_request"],
  ["video", "video/mp4", "", "room_event"],
  ["audio", "audio/ogg", "Keep this caption.", "user_request"],
  [
    "image",
    "image/jpeg",
    "[Image attachment not analyzed: image understanding is disabled]",
    "user_request",
  ],
] as const)(
  "keeps the generated %s marker in the model prompt, not the user turn",
  async (kind, contentType, caption, eventKind) => {
    const ctx = baseParams(
      createPreparedReplyTurn(caption, {
        Provider: "whatsapp",
        ChatType: eventKind === "room_event" ? "group" : "direct",
        InboundEventKind: eventKind,
        SenderName: "Sam",
        media: [{ path: "/tmp/clip", contentType }],
      }),
    ).ctx;
    await applyMediaUnderstanding({
      ctx,
      cfg: { tools: { media: { [kind]: { enabled: false } } } },
    });
    const { buildPromptBodies } = await prepareReadyReply({ ctx, sessionCtx: ctx });
    const { queuedBody, transcriptBody } = buildPromptBodies({});
    const marker = `[${kind.charAt(0).toUpperCase()}${kind.slice(1)} attachment not analyzed: ${kind} understanding is disabled]`;
    expect(queuedBody.split(marker)).toHaveLength(caption === marker ? 3 : 2);
    expect(transcriptBody).toBe(caption);
  },
);
