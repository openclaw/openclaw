// Transcript echo tests cover destination resolution, custom formatting,
// channel filtering, metadata forwarding, and failure swallowing.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MsgContext } from "../auto-reply/templating.js";
import type { OpenClawConfig } from "../config/types.js";

const mockDeliverOutboundPayloads = vi.hoisted(() => vi.fn());

vi.mock("../channels/message/runtime.js", () => ({
  sendDurableMessageBatchCore: (...args: unknown[]) => mockDeliverOutboundPayloads(...args),
}));

vi.mock("../utils/message-channel.js", () => ({
  isDeliverableMessageChannel: (channel: string) =>
    channel === "voicechat" || channel === "telegram",
}));

import {
  AUDIO_TRANSCRIPT_LABEL,
  formatAudioTranscriptForAgent,
  LEGACY_AUDIO_TRANSCRIPT_LABEL,
  sendTranscriptEcho,
  projectAudioTranscriptSegmentsForMemory,
  stripAudioTranscriptLabelsForMemory,
} from "./echo-transcript.js";

const EMPTY_CONFIG = {} as OpenClawConfig;

function createCtx(overrides?: Partial<MsgContext>): MsgContext {
  return {
    Provider: "voicechat",
    From: "+10000000001",
    AccountId: "acc1",
    ...overrides,
  };
}

describe("sendTranscriptEcho", () => {
  beforeEach(() => {
    mockDeliverOutboundPayloads.mockReset();
    mockDeliverOutboundPayloads.mockResolvedValue({
      status: "sent",
      results: [{ channel: "voicechat", messageId: "echo-1" }],
      receipt: { platformMessageIds: ["echo-1"], parts: [], sentAt: 1 },
    });
  });

  it("keeps dollar sequences in the transcript literal", async () => {
    await sendTranscriptEcho({
      ctx: createCtx(),
      cfg: EMPTY_CONFIG,
      transcript: "tickets cost $$40, wait for the deal & confirm with $&",
    });

    expect(mockDeliverOutboundPayloads).toHaveBeenCalledWith(
      expect.objectContaining({
        payloads: [{ text: '📝 "tickets cost $$40, wait for the deal & confirm with $&"' }],
      }),
    );
  });

  it("skips non-deliverable channels", async () => {
    await sendTranscriptEcho({
      ctx: createCtx({ Provider: "internal-system", From: "some-source" }),
      cfg: EMPTY_CONFIG,
      transcript: "hello world",
    });

    expect(mockDeliverOutboundPayloads).not.toHaveBeenCalled();
  });

  it("skips when ctx has no resolved destination", async () => {
    await sendTranscriptEcho({
      ctx: createCtx({ From: undefined, OriginatingTo: undefined }),
      cfg: EMPTY_CONFIG,
      transcript: "hello world",
    });

    expect(mockDeliverOutboundPayloads).not.toHaveBeenCalled();
  });

  it("swallows delivery failures", async () => {
    mockDeliverOutboundPayloads.mockRejectedValueOnce(new Error("delivery timeout"));

    await expect(
      sendTranscriptEcho({
        ctx: createCtx(),
        cfg: EMPTY_CONFIG,
        transcript: "hello world",
      }),
    ).resolves.toBeUndefined();
  });
});

describe("audio transcript label", () => {
  it("keeps the model-facing wrapper", () => {
    expect(formatAudioTranscriptForAgent("call the plumber")).toBe(
      `${AUDIO_TRANSCRIPT_LABEL}: "call the plumber"`,
    );
  });

  it.each([
    ["current label", AUDIO_TRANSCRIPT_LABEL],
    ["stored legacy label", LEGACY_AUDIO_TRANSCRIPT_LABEL],
  ])("unwraps a standalone %s to the spoken text", (_kind, label) => {
    expect(
      stripAudioTranscriptLabelsForMemory(`${label}: ${JSON.stringify("add milk\nand eggs")}`),
    ).toBe("add milk and eggs");
  });

  it("unwraps the segment Slack composes with the raw body", () => {
    // extensions/slack/src/monitor/message-handler/preflight-audio.ts joins
    // the framed transcript and the raw body with a newline.
    const body = [
      formatAudioTranscriptForAgent("Remind me to call the plumber tomorrow"),
      "[Slack file: voice.mp4 (fileId: F1)]",
    ].join("\n");
    expect(stripAudioTranscriptLabelsForMemory(body)).toBe(
      "Remind me to call the plumber tomorrow\n[Slack file: voice.mp4 (fileId: F1)]",
    );
  });

  it("unwraps the segment Matrix composes after the caption", () => {
    const body = `Book the room\n${formatAudioTranscriptForAgent("for Tuesday")}`;
    expect(stripAudioTranscriptLabelsForMemory(body)).toBe("Book the room\nfor Tuesday");
  });

  it("flattens line breaks a decoded transcript carries", () => {
    expect(
      stripAudioTranscriptLabelsForMemory(formatAudioTranscriptForAgent("add milk\nand eggs")),
    ).toBe("add milk and eggs");
  });

  it("keeps trailing text on the same line", () => {
    expect(
      stripAudioTranscriptLabelsForMemory(`${formatAudioTranscriptForAgent("add milk")} and eggs`),
    ).toBe("add milk and eggs");
  });

  it("keeps spoken content inside the segment a receipt was recorded for", () => {
    // The label makes the first segment longer. Projecting by length alone would
    // pull words from the next segment into this one, so a receipt recorded for
    // the second segment would never see them.
    const note = `${"apple ".repeat(120)}orchard ladder at the gate ${"pear ".repeat(100)}`.trim();
    const raw = `User: ${formatAudioTranscriptForAgent(note)}`;
    const cut = raw.lastIndexOf(" ", 800);
    const wrapped = [raw.slice(0, cut), `User: ${raw.slice(cut + 1)}`];
    const projected = projectAudioTranscriptSegmentsForMemory(wrapped, "User");
    expect(projected).toHaveLength(wrapped.length);
    expect(projected[0]!.length).toBeLessThanOrEqual(wrapped[0]!.length);
    expect(projected[1]!.length).toBeLessThanOrEqual(wrapped[1]!.length);
    expect(
      projected
        .join(" ")
        .replace(/User: /g, "")
        .replace(/\s+/g, " ")
        .trim(),
    ).toBe(note);
  });

  it.each([
    ["unlabeled text", "add milk and eggs"],
    ["label without a quoted transcript", `${AUDIO_TRANSCRIPT_LABEL}: add milk`],
    ["empty string", ""],
  ])("leaves %s alone", (_kind, text) => {
    expect(stripAudioTranscriptLabelsForMemory(text)).toBe(text);
  });
});
