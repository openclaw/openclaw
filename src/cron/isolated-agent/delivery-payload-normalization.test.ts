import { randomUUID } from "node:crypto";
import type { AssistantMessage } from "openclaw/plugin-sdk/llm";
import { assert, beforeEach, expect, it, vi } from "vitest";
import { buildPayloads } from "../../agents/embedded-agent-runner/run/payloads.test-helpers.js";
import {
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
} from "../../auto-reply/reply-payload.js";
import { parseReplyDirectives } from "../../auto-reply/reply/reply-directives.js";
import { SPEECH_OFF_ONLY_FALLBACK_TEXT } from "../../tts/payload-directives.js";
import {
  clearRuntimeConfigSnapshot,
  createMockSpeechProvider,
  createTtsConfig,
  installSpeechProviders,
  maybeApplyTtsToPayloadCore,
  prepareSynthesisMock,
  setTtsMachinePrefsPathResolver,
  synthesizeMock,
  transcodeAudioBufferMock,
} from "../../tts/tts-runtime.test-support.js";
import { maybeApplyTtsToCronPayloads } from "./delivery-dispatch-policy.js";
import {
  labelCronDeliveryPayloads,
  normalizeDirectCronDeliveryPayloads,
} from "./delivery-payload-normalization.js";
import { resolveCronPayloadOutcome } from "./helpers.js";

vi.mock("../../tts/tts.runtime.js", () => ({
  maybeApplyTtsToPayload: (params: Parameters<typeof maybeApplyTtsToPayloadCore>[0]) =>
    maybeApplyTtsToPayloadCore(params, async () => "/tmp/cron-speech-proof.ogg"),
}));

beforeEach(async ({ onTestFinished }) => {
  const { getLastTtsAttempt, setLastTtsAttempt } = await import("../../tts/tts-payload.js");
  const previousTtsAttempt = getLastTtsAttempt();
  onTestFinished(() => {
    setLastTtsAttempt(previousTtsAttempt);
    setTtsMachinePrefsPathResolver();
    clearRuntimeConfigSnapshot();
    vi.restoreAllMocks();
  });
  for (const mock of [synthesizeMock, prepareSynthesisMock, transcodeAudioBufferMock]) {
    mock.mockClear();
  }
  installSpeechProviders([createMockSpeechProvider()]);
});

it("preserves prepared literal text and direct-delivery ownership", () => {
  const text = "NO_REPLY";
  const metadata = {
    tts: { tagged: true as const, text: "The report is complete." },
    channelReplyTransformOwner: {},
    sourceReplyTranscriptMirror: { sessionKey: "agent:main:source" },
  };
  const source = setReplyPayloadMetadata({ text }, metadata);
  const normalized = normalizeDirectCronDeliveryPayloads({ deliveryPayloads: [source] });

  assert(normalized.kind === "deliver", "expected visible report after normalization");
  expect(normalized.payload).toEqual([{ text }]);
  expect(getReplyPayloadMetadata(normalized.payload[0]!)).toEqual(metadata);
  expect(source.text).toBe(text);
});

it.each(["whatsapp", "telegram", "slack"] as const)(
  "preserves authored speech for %s",
  async (channel) => {
    const visibleText = "Your report is ready.";
    const spokenText = "The report has finished successfully.";
    const payloads = buildPayloads({
      isCronTrigger: true,
      lastAssistant: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: visibleText }],
        openclawDelivery: { tts: { tagged: true, text: spokenText } },
      } as AssistantMessage,
    });
    const normalized = normalizeDirectCronDeliveryPayloads(
      resolveCronPayloadOutcome({
        payloads,
        finalAssistantVisibleText: visibleText,
        preferFinalAssistantVisibleText: channel !== "whatsapp",
      }),
    );
    assert(normalized.kind === "deliver", "expected deliverable canonical reply");
    const notice = { text: "Workspace conflict", isStatusNotice: true };

    const result = await maybeApplyTtsToCronPayloads({
      cfg: createTtsConfig(`openclaw-cron-speech-${randomUUID()}`),
      payloads: [notice, ...normalized.payload],
      delivery: { channel },
      agentId: "main",
      ttsAuto: channel === "telegram" ? "always" : "tagged",
    });

    expect(synthesizeMock).toHaveBeenCalledTimes(1);
    expect(synthesizeMock.mock.calls[0]?.[0].text).toBe(spokenText);
    expect(result).toMatchObject([
      notice,
      { text: visibleText, spokenText, mediaUrl: "/tmp/cron-speech-proof.ogg" },
    ]);
    expect(getReplyPayloadMetadata(payloads[0]!)?.tts?.text).toBe(spokenText);
  },
);

const labelsOn = { cron: { labelResults: true } };

it.each([undefined, {}, { cron: {} }, { cron: { labelResults: false } }])(
  "leaves results unlabeled unless cron.labelResults is on (%j)",
  (cfg) => {
    const payloads = [{ text: "tick" }];
    expect(labelCronDeliveryPayloads(payloads, { id: "job-1", name: "nightly" }, cfg)).toBe(
      payloads,
    );
  },
);

it("labels the report instead of a status notice in front of it", () => {
  const notice = { text: "Workspace conflict", isStatusNotice: true };
  expect(
    labelCronDeliveryPayloads([notice, { text: "tick" }], { id: "nightly" }, labelsOn),
  ).toEqual([notice, { text: "[nightly]\ntick" }]);
});

it("heads the first text payload with the job name and keeps its metadata", () => {
  const metadata = { channelReplyTransformOwner: {} };
  const source = setReplyPayloadMetadata({ text: "tick" }, metadata);
  const labeled = labelCronDeliveryPayloads(
    [source, { text: "more" }],
    { id: "job-1", name: " nightly " },
    labelsOn,
  );

  expect(labeled).toEqual([{ text: "[nightly]\ntick" }, { text: "more" }]);
  expect(getReplyPayloadMetadata(labeled[0]!)).toEqual(metadata);
  expect(source.text).toBe("tick");
});

it.each([
  ["[[Daily Notes]] report ready", "[nightly]\n[[Daily Notes]] report ready"],
  ["[[1,2]]", "[nightly]\n[[1,2]]"],
  [
    "[[reply_to_current]] [[audio_as_voice]][[Daily Notes]] report ready",
    "[[reply_to_current]] [[audio_as_voice]][nightly]\n[[Daily Notes]] report ready",
  ],
  ["[[reply_to:42]] \n [[Daily Notes]] ready", "[[reply_to:42]][nightly]\n[[Daily Notes]] ready"],
  [
    "[[reply_to:42]]\n    [[reply_to:99]] ready",
    "[[reply_to:42]]\n    [[reply_to:99]][nightly]\nready",
  ],
])("labels the report after directives only: %s", (input, expected) => {
  const labeled = labelCronDeliveryPayloads([{ text: input }], { id: "nightly" }, labelsOn);
  expect(labeled[0]?.text).toBe(expected);
});

it("keeps indented code blocks inert when labeling cron reports", () => {
  const labeled = labelCronDeliveryPayloads(
    [{ text: "    [[Daily Notes]] [[reply_to:42]] ready" }],
    { id: "nightly" },
    labelsOn,
  );
  expect(labeled[0]?.text).toBe("[nightly]\n\n    [[Daily Notes]] [[reply_to:42]] ready");
  expect(parseReplyDirectives(labeled[0]!.text!).replyToTag).toBe(false);
  const afterTag = labelCronDeliveryPayloads(
    [{ text: "[[reply_to:42]]\n\n    [[reply_to:99]] ready" }],
    { id: "nightly" },
    labelsOn,
  );
  expect(afterTag[0]?.text).toBe("[[reply_to:42]][nightly]\n\n    [[reply_to:99]] ready");
  expect(parseReplyDirectives(afterTag[0]!.text!).replyToId).toBe("42");
});

it("labels with the job id when the job has no name", () => {
  expect(labelCronDeliveryPayloads([{ text: "tick" }], { id: "job-1" }, labelsOn)).toEqual([
    { text: "[job-1]\ntick" },
  ]);
});

it("leaves payloads without text unlabeled so a label never stands in for the report", () => {
  const media = [{ mediaUrl: "https://example.test/report.png" }];
  expect(labelCronDeliveryPayloads(media, { id: "job-1", name: "nightly" }, labelsOn)).toBe(media);
});

it("keeps a fallback text in step with the labeled payload", () => {
  const labeled = labelCronDeliveryPayloads(
    [{ text: "tick" }, { text: "tick", fallbackText: { text: "tick", replacesPayloadIndex: 0 } }],
    { id: "job-1", name: "nightly" },
    labelsOn,
  );
  expect(labeled[1]?.fallbackText?.text).toBe("[nightly]\ntick");
});

it("drops the whitespace a stripped directive leaves before the labeled text", () => {
  expect(
    labelCronDeliveryPayloads([{ text: " tick" }], { id: "job-1", name: "nightly" }, labelsOn),
  ).toEqual([{ text: "[nightly]\ntick" }]);
});

it("keeps a raw MEDIA-only result deliverable and unlabeled", () => {
  const source = { text: "MEDIA:https://example.test/report.png" };
  const normalized = normalizeDirectCronDeliveryPayloads({
    deliveryPayloads: [source],
    outputText: source.text,
  });

  assert(normalized.kind === "deliver", "expected media-only result to be delivered");
  expect(normalized.payload).toEqual([source]);
  expect(
    labelCronDeliveryPayloads(normalized.payload, { id: "job-1", name: "nightly" }, labelsOn),
  ).toBe(normalized.payload);
});

it("still suppresses a reply-directive-only result", () => {
  expect(
    normalizeDirectCronDeliveryPayloads({
      deliveryPayloads: [{ text: "[[reply_to:42]]" }],
      outputText: "[[reply_to:42]]",
    }),
  ).toMatchObject({ kind: "suppress", reason: "empty" });
});

it("strips speech-only tags from scheduled announcements when speech is off", async () => {
  const result = await maybeApplyTtsToCronPayloads({
    cfg: createTtsConfig(`openclaw-cron-speech-off-${randomUUID()}`, { auto: "off" }),
    payloads: [{ text: "[[tts:text]]Three orders are due today.[[/tts:text]]\nDone." }],
    delivery: { channel: "telegram" },
    agentId: "main",
    ttsAuto: "off",
  });

  expect(synthesizeMock).not.toHaveBeenCalled();
  expect(result).toEqual([{ text: "Done." }]);
});

it("uses a neutral visible fallback for speech-only scheduled announcements when speech is off", async () => {
  const rawResult = await maybeApplyTtsToCronPayloads({
    cfg: createTtsConfig(`openclaw-cron-speech-only-off-${randomUUID()}`, { auto: "off" }),
    payloads: [{ text: "[[tts:text]]Three orders are due today.[[/tts:text]]" }],
    delivery: { channel: "telegram" },
    agentId: "main",
    ttsAuto: "off",
  });
  const canonicalPayload = setReplyPayloadMetadata(
    { text: "" },
    { tts: { tagged: true, text: "Three orders are due today." } },
  );
  const normalizedCanonical = normalizeDirectCronDeliveryPayloads({
    deliveryPayloads: [canonicalPayload],
  });
  assert(
    normalizedCanonical.kind === "deliver",
    "expected canonical speech-only payload to survive normalization",
  );
  const canonicalResult = await maybeApplyTtsToCronPayloads({
    cfg: createTtsConfig(`openclaw-cron-canonical-speech-only-off-${randomUUID()}`, {
      auto: "off",
    }),
    payloads: normalizedCanonical.payload,
    delivery: { channel: "telegram" },
    agentId: "main",
    ttsAuto: "off",
  });

  expect(synthesizeMock).not.toHaveBeenCalled();
  for (const result of [rawResult, canonicalResult]) {
    expect(result).toHaveLength(1);
    expect(result[0]?.text).toBe(SPEECH_OFF_ONLY_FALLBACK_TEXT);
  }
});

it("preserves code-quoted tts tags in scheduled announcements when speech is off", async () => {
  const literal = "Example: `[[tts:text]]Three orders are due today.[[/tts:text]]`";
  const result = await maybeApplyTtsToCronPayloads({
    cfg: createTtsConfig(`openclaw-cron-code-off-${randomUUID()}`, { auto: "off" }),
    payloads: [{ text: literal }],
    delivery: { channel: "telegram" },
    agentId: "main",
    ttsAuto: "off",
  });

  expect(synthesizeMock).not.toHaveBeenCalled();
  expect(result).toEqual([{ text: literal }]);
});

it("applies the scheduled speech-off fallback at most once per result", async () => {
  const mixedTextResult = await maybeApplyTtsToCronPayloads({
    cfg: createTtsConfig(`openclaw-cron-batch-text-off-${randomUUID()}`, { auto: "off" }),
    payloads: [{ text: "[[tts:text]]Three orders are due today.[[/tts:text]]" }, { text: "Done." }],
    delivery: { channel: "telegram" },
    agentId: "main",
    ttsAuto: "off",
  });
  const mixedMediaResult = await maybeApplyTtsToCronPayloads({
    cfg: createTtsConfig(`openclaw-cron-batch-media-off-${randomUUID()}`, { auto: "off" }),
    payloads: [
      { text: "[[tts:text]]Three orders are due today.[[/tts:text]]" },
      { mediaUrl: "https://example.test/chart.png" },
    ],
    delivery: { channel: "telegram" },
    agentId: "main",
    ttsAuto: "off",
  });
  const multipleSpeechOnlyResult = await maybeApplyTtsToCronPayloads({
    cfg: createTtsConfig(`openclaw-cron-batch-multi-speech-off-${randomUUID()}`, { auto: "off" }),
    payloads: [
      { text: "[[tts:text]]First spoken block.[[/tts:text]]" },
      { text: "[[tts:text]]Second spoken block.[[/tts:text]]" },
    ],
    delivery: { channel: "telegram" },
    agentId: "main",
    ttsAuto: "off",
  });

  expect(synthesizeMock).not.toHaveBeenCalled();
  expect(mixedTextResult).toEqual([{ text: "Done." }]);
  expect(mixedMediaResult).toEqual([{ mediaUrl: "https://example.test/chart.png" }]);
  expect(multipleSpeechOnlyResult).toHaveLength(1);
  expect(multipleSpeechOnlyResult[0]?.text).toBe(SPEECH_OFF_ONLY_FALLBACK_TEXT);
});
