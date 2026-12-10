import { expect, it } from "vitest";
import { parseReplyDirectives } from "./reply-directives.js";
import { createStreamingDirectiveAccumulator } from "./streaming-directives.js";
it("strips recap metadata before interpreting media and delivery directives", () => {
  const result = parseReplyDirectives(
    "Visible answer.\n<openclaw_activity_recap>\nMEDIA:https://example.com/private.png\n[[reply_to:other]] [[audio_as_voice]]\n</openclaw_activity_recap>",
  );
  expect(result.text.trim()).toBe("Visible answer.");
  expect(result.mediaUrls ?? []).toEqual([]);
  expect(result.replyToId).toBeUndefined();
  expect(result.audioAsVoice).not.toBe(true);
});

it("does not interpret private delivery directives split across streaming chunks", () => {
  const stream = createStreamingDirectiveAccumulator();
  const chunks = [
    "Visible answer.\n",
    "<openclaw_activity_",
    "recap>\n[[reply_to:other]] ",
    "[[audio_as_voice]]\nMEDIA:https://example.com/private.png\n",
    "</openclaw_activity_recap>",
  ];
  const replies = chunks.flatMap((chunk, index) => {
    const reply = stream.consume(chunk, { final: index === chunks.length - 1 });
    return reply ? [reply] : [];
  });
  expect(
    replies
      .map((reply) => reply.text)
      .join("")
      .trim(),
  ).toBe("Visible answer.");
  expect(
    replies.some((reply) => reply.replyToId || reply.audioAsVoice || reply.mediaUrls?.length),
  ).toBe(false);
});

it("retains canonical raw annotation source while stripping interpretation suffixes", () => {
  const stream = createStreamingDirectiveAccumulator();
  const first = "Answer.\n<openclaw_activity_recap>";
  const second = "[[reply_to:other]] [[audio_as_voice]]\nMEDIA: ./private.txt";
  stream.consume(first);
  const hidden = stream.consume(second);
  expect(hidden).toBeNull();
  expect(stream.sourceText).toBe(first + second);
  expect(stream.sourceAppend).toBe(second);
  const end = stream.consume("</openclaw_activity_recap>\nVisible continuation.", { final: true });
  expect(end?.text.trim()).toBe("Visible continuation.");
  expect(end?.replyToId).toBeUndefined();
  expect(end?.audioAsVoice).not.toBe(true);
});

it("preserves literal code annotations during full and streamed parsing", () => {
  const source =
    "```xml\n<openclaw_activity_recap>\n[[reply_to:literal]] [[audio_as_voice]]\nMEDIA: ./literal.txt\n</openclaw_activity_recap>\n```";
  const full = parseReplyDirectives(source);
  const streamed = createStreamingDirectiveAccumulator().consume(source, { final: true });
  expect(full.text).toBe(source);
  expect(streamed?.text).toBe(source);
  expect(full.replyToId).toBeUndefined();
  expect(streamed?.replyToId).toBeUndefined();
  expect(streamed?.audioAsVoice).not.toBe(true);
});

it("restores a held opener prefix when the following chunk proves it literal", () => {
  const stream = createStreamingDirectiveAccumulator();
  const first = stream.consume("Answer.\n<openclaw_");
  const second = stream.consume("example> literal", { final: true });
  expect((first?.text ?? "") + (second?.text ?? "")).toBe("Answer.\n<openclaw_example> literal");
  expect(stream.sourceText).toBe("Answer.\n<openclaw_example> literal");
});

it("keeps recap private after leading delivery controls", () => {
  for (const prefix of ["[[reply_to_current]] ", "[[reply_to:visible]] "]) {
    for (const closed of [true, false]) {
      const source =
        prefix +
        "<openclaw_activity_recap>Private recap. [[reply_to:other]] [[audio_as_voice]]\nMEDIA: ./private.txt" +
        (closed ? "</openclaw_activity_recap>\nVisible continuation." : "");
      const full = parseReplyDirectives(source);
      expect(full.text.trim()).toBe(closed ? "Visible continuation." : "");
      expect(full.mediaUrls ?? []).toEqual([]);
      expect(full.replyToId).not.toBe("other");
      expect(full.audioAsVoice).not.toBe(true);
      for (let split = 0; split <= source.length; split++) {
        const stream = createStreamingDirectiveAccumulator();
        const replies = [
          stream.consume(source.slice(0, split)),
          stream.consume(source.slice(split), { final: true }),
        ].filter((reply) => reply !== null);
        expect(
          replies
            .map((reply) => reply.text)
            .join("")
            .trim(),
        ).toBe(closed ? "Visible continuation." : "");
        expect(
          replies.some(
            (reply) => reply.replyToId === "other" || reply.audioAsVoice || reply.mediaUrls?.length,
          ),
        ).toBe(false);
      }
    }
  }
});
