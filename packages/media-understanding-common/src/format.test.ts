import { describe, expect, it } from "vitest";
import {
  formatAudioTranscriptForDisplay,
  formatAudioTranscripts,
  formatDecisionSummary,
  formatMediaUnderstandingBody,
  formatModelDecisionLabel,
} from "./format.js";
import type { MediaUnderstandingDecision, MediaUnderstandingOutput } from "./types.js";

function output(
  kind: MediaUnderstandingOutput["kind"],
  text: string,
  attachmentIndex = 0,
  provider = "groq",
): MediaUnderstandingOutput {
  return { kind, text, attachmentIndex, provider };
}

it("pairs the first reported failure with only that attachment's provider code", () => {
  const decision: MediaUnderstandingDecision = {
    capability: "audio",
    outcome: "failed",
    attachments: [
      {
        attachmentIndex: 2,
        attempts: [
          { type: "provider", outcome: "skipped", reason: "empty output" },
          { type: "provider", outcome: "failed", reason: " \t " },
        ],
      },
      {
        attachmentIndex: 9,
        attempts: [
          {
            type: "provider",
            outcome: "failed",
            reason: "  ProviderHttpError: upload rejected [request_id=synthetic]  ",
          },
          { type: "provider", outcome: "failed", reason: "another attempt failed" },
        ],
      },
      {
        attachmentIndex: 5,
        attempts: [{ type: "provider", outcome: "failed", reason: "later upload failed" }],
      },
    ],
  };
  const otherDispositions = {
    2: { kind: "failed", code: "earlier_code" },
    5: { kind: "failed", code: "later_code" },
  } satisfies NonNullable<MediaUnderstandingDecision["attachmentDispositions"]>;
  const summary = "audio: failed (0/3) reason=upload rejected";
  expect(
    formatDecisionSummary({
      ...decision,
      attachmentDispositions: {
        ...otherDispositions,
        9: { kind: "failed", code: "upload_rejected" },
      },
    }),
  ).toBe(`${summary} code=upload_rejected`);
  expect(formatDecisionSummary({ ...decision, attachmentDispositions: otherDispositions })).toBe(
    summary,
  );
  expect(
    formatDecisionSummary({
      ...decision,
      attachmentDispositions: { ...otherDispositions, 9: { kind: "no-model" } },
    }),
  ).toBe(summary);
});

describe("formatAudioTranscripts", () => {
  it.each([
    { texts: [], expected: "" },
    { texts: [" raw transcript\n"], expected: " raw transcript\n" },
    { texts: ["first", "second"], expected: "Audio 1:\nfirst\n\nAudio 2:\nsecond" },
  ])("formats $texts without changing transcript whitespace", ({ texts, expected }) => {
    expect(formatAudioTranscripts(texts.map((text) => output("audio.transcription", text)))).toBe(
      expected,
    );
  });
});

describe("formatMediaUnderstandingBody", () => {
  it("includes user text when body is meaningful", () => {
    const body = formatMediaUnderstandingBody({
      body: "caption here",
      outputs: [output("audio.transcription", "transcribed")],
    });
    expect(body).toBe("[Audio]\nUser text:\ncaption here\nTranscript:\ntranscribed");
  });

  it("keeps user text once when multiple outputs exist", () => {
    const body = formatMediaUnderstandingBody({
      body: "caption here",
      outputs: [
        output("audio.transcription", "audio text"),
        output("video.description", "video text", 1, "google"),
      ],
    });
    expect(body).toBe(
      [
        "User text:\ncaption here",
        "[Audio]\nTranscript:\naudio text",
        "[Video]\nDescription:\nvideo text",
      ].join("\n\n"),
    );
  });

  it("formats image outputs", () => {
    const body = formatMediaUnderstandingBody({
      outputs: [output("image.description", "a cat", 0, "openai")],
    });
    expect(body).toBe("[Image]\nDescription:\na cat");
  });

  it("labels audio transcripts by their attachment order", () => {
    const body = formatMediaUnderstandingBody({
      outputs: [
        output("audio.transcription", "first clip was silent", 0, "openclaw"),
        output("audio.transcription", "second clip has speech", 1),
      ],
    });
    expect(body).toBe(
      [
        "[Audio 1/2]\nTranscript:\nfirst clip was silent",
        "[Audio 2/2]\nTranscript:\nsecond clip has speech",
      ].join("\n\n"),
    );
  });
});

it.each([
  [{ provider: "openai", model: "whisper-1" }, "openai/whisper-1"],
  [{ provider: "whisper-cli", model: "whisper-cli" }, "whisper-cli"],
  [
    { provider: "whisper-cli", model: "/models/ggml-base.bin" },
    "whisper-cli /models/ggml-base.bin",
  ],
  [{ provider: "/usr/bin/whisper", model: "/usr/bin/whisper" }, "/usr/bin/whisper"],
  [{ provider: " ", model: "whisper-1" }, undefined],
])("labels %j as %s", (decision, label) => {
  expect(formatModelDecisionLabel(decision)).toBe(label);
});

describe("formatAudioTranscriptForDisplay", () => {
  it.each([
    "",
    "A genuine caption",
    "[Telegram example 2026-01-01T12:00Z] authored caption",
    "    indented code",
    "```text\n[Audio]\nUser text:\ncaption\nTranscript:\nexample\n```",
  ])("preserves authored caption %j without parsing or escaping", (caption) => {
    const transcript = 'Say **hello**, `world`, and "goodbye".\nSecond line.';
    expect(formatAudioTranscriptForDisplay({ caption, transcript })).toBe(
      `Transcript:\n${transcript}${caption ? `\n\n${caption}` : ""}`,
    );
  });

  it("does not invent speech for silence", () => {
    expect(formatAudioTranscriptForDisplay({ caption: "    Keep this\n", transcript: "  " })).toBe(
      "    Keep this\n",
    );
    expect(formatAudioTranscriptForDisplay({ transcript: "" })).toBe("");
  });
});
