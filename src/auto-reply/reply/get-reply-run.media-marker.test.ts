import { assert, expect, it } from "vitest";
import { normalizeMessage } from "../../../ui/src/lib/chat/message-normalizer.js";
import { projectChatDisplayMessages } from "../../gateway/chat-display-projection.js";
import { applyMediaUnderstanding } from "../../media-understanding/apply.js";
import { readPersistedMediaFacts } from "../../media/media-facts.js";
import {
  buildPersistedUserTurnMessage,
  prepareModelPromptProjection,
  projectRecordedModelPrompt,
  resolvePersistedUserTurnText,
} from "../../sessions/user-turn-transcript.message.js";
import { formatAudioTranscriptForAgent } from "../../shared/audio-transcript.js";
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

it.each([
  "",
  "    indented example",
  "[Telegram example 2026-01-01T12:00Z] caption",
  "```text\n[Audio]\nTranscript:\nexample\n[message_id: authored]\n```",
])(
  "carries typed audio caption %j through persistence and Gateway-to-UI projection",
  async (caption) => {
    const speech = 'Spoken **words**, "quotes", and `code`.\nSecond line.';
    const framed = formatAudioTranscriptForAgent(speech);
    const agentText = [caption, framed].filter(Boolean).join("\n");
    const ctx = baseParams(
      createPreparedReplyTurn(caption, {
        Provider: "telegram",
        ChatType: "direct",
        Transcript: speech,
        agentText,
        media: [
          { path: "/tmp/voice.ogg", contentType: "audio/ogg", transcribed: true },
          { path: "/tmp/photo.jpg", contentType: "image/jpeg" },
        ],
      }),
    ).ctx;
    await applyMediaUnderstanding({
      ctx,
      cfg: { tools: { media: { image: { enabled: false } } } },
    });
    const { buildPromptBodies } = await prepareReadyReply({ ctx, sessionCtx: ctx });
    const { queuedBody, transcriptBody } = buildPromptBodies({});
    const canonical = `Transcript:\n${speech}${caption ? `\n\n${caption}` : ""}`;
    expect(transcriptBody).toBe(canonical);
    expect(queuedBody).toContain(framed);
    expect(queuedBody).toContain(
      "[Image attachment not analyzed: image understanding is disabled]",
    );
    const message = buildPersistedUserTurnMessage({
      text: resolvePersistedUserTurnText(transcriptBody),
      media: ctx.media,
    });
    const captured = prepareModelPromptProjection(message, queuedBody);
    assert(captured, "Expected a captured model prompt projection");
    const reloaded = structuredClone(captured);
    expect(reloaded.content).toBe(canonical);
    expect(readPersistedMediaFacts(reloaded)).toHaveLength(2);
    expect(projectRecordedModelPrompt(reloaded).content).toBe(queuedBody);
    const [display] = projectChatDisplayMessages([reloaded]);
    expect(display).not.toHaveProperty("__openclaw.modelPromptProjection");
    expect(
      normalizeMessage(display)
        .content.flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n"),
    ).toBe(canonical);
    expect(reloaded).toEqual(captured);
    const [historical] = projectChatDisplayMessages([{ role: "user", content: framed }]);
    expect(historical).toMatchObject({ content: framed });
  },
);
