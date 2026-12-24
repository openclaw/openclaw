import { randomUUID } from "node:crypto";
import type { AssistantMessage } from "openclaw/plugin-sdk/llm";
import { assert, beforeEach, describe, expect, it, vi } from "vitest";
import { buildPayloads } from "../../agents/embedded-agent-runner/run/payloads.test-helpers.js";
import {
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../../auto-reply/reply-payload.js";
import { parseReplyDirectives } from "../../auto-reply/reply/reply-directives.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { TtsAutoMode, TtsConfig } from "../../config/types.tts.js";
import {
  createOutboundPayloadPlan,
  projectOutboundPayloadPlanForOutbound,
} from "../../infra/outbound/payloads.js";
import { hasReplyPayloadContent } from "../../interactive/payload.js";
import { setSpeechRuntimeAvailabilityGuard } from "../../tts/runtime-availability.js";
import { normalizeSpeechText } from "../../tts/speech-text.js";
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
import {
  dropRepeatedOrSilentSpeech,
  maybeApplyTtsToCronPayloads,
} from "./delivery-dispatch-policy.js";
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
    mock.mockReset();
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

const SPOKEN = "Three orders are due today.";
const HIDDEN_SPEECH = `[[tts:text]]${SPOKEN}[[/tts:text]]`;
const ORDERS_FILE = "https://example.com/orders.png";
const ORDERS_MEDIA = `MEDIA:${ORDERS_FILE}`;
const FILE = `file ${ORDERS_FILE}`;
const AUDIO = `audio ${SPOKEN}`;

async function announce(params: {
  replies: string[];
  final: string;
  mode?: TtsAutoMode;
  tts?: TtsConfig;
  config?: Partial<OpenClawConfig>;
  notices?: ReplyPayload[];
}): Promise<string[]> {
  const { deliveryPayloads, earlierFilesAndSpeech = [] } = resolveCronPayloadOutcome({
    payloads: params.replies.map((text) => ({ text })),
    notices: params.notices,
    finalAssistantVisibleText: params.final,
    preferFinalAssistantVisibleText: true,
  });
  const cfg = {
    ...createTtsConfig(`openclaw-cron-final-${randomUUID()}`, params.tts),
    ...params.config,
  };
  const spokenTexts = new Set<string>();
  const payloads: ReplyPayload[] = [];
  for (const send of [deliveryPayloads, ...earlierFilesAndSpeech.map((extra) => [extra])]) {
    const normalized = normalizeDirectCronDeliveryPayloads({ deliveryPayloads: send });
    if (normalized.kind === "suppress") {
      continue;
    }
    const synthesized = await maybeApplyTtsToCronPayloads({
      cfg,
      payloads: normalized.payload,
      delivery: { channel: "telegram" },
      agentId: "main",
      ttsAuto: params.mode ?? "tagged",
      spokenTexts,
    });
    const sent = dropRepeatedOrSilentSpeech(normalized.payload, synthesized);
    sent.forEach(({ spokenText = "" }) => spokenTexts.add(normalizeSpeechText(spokenText)));
    payloads.push(...sent);
  }
  return payloads
    .filter((payload) => hasReplyPayloadContent(payload, { trimText: true }))
    .flatMap((payload) =>
      projectOutboundPayloadPlanForOutbound(createOutboundPayloadPlan([payload])).map((sent) =>
        [
          sent.text.trim().replace(/\s+/g, " "),
          payload.spokenText ? `audio ${payload.spokenText}` : "",
          ...sent.mediaUrls
            .filter((url) => url !== "/tmp/cron-speech-proof.ogg")
            .map((url) => `file ${url}`),
        ]
          .filter(Boolean)
          .join(" + "),
      ),
    );
}

const joinedAndSeparate = (reply: string, final: string) => [
  [reply, final],
  [`${reply}\n\n${final}`],
];
const captioned = `Report ready.\n${ORDERS_MEDIA}`;
const speechAndFile = `${HIDDEN_SPEECH}\n${ORDERS_MEDIA}`;
const answerWithFile = `Done.\n${ORDERS_MEDIA}`;

describe.each(["working", "empty", "throwing", "no credentials"] as const)(
  "candidates offered to the sender after the final answer, speech %s",
  (speech) => {
    beforeEach(({ onTestFinished }) => {
      if (speech === "empty") {
        synthesizeMock.mockResolvedValue({
          audioBuffer: Buffer.alloc(0),
          fileExtension: "",
          outputFormat: "ogg",
          voiceCompatible: false,
        });
      } else if (speech === "throwing") {
        synthesizeMock.mockRejectedValue(new Error("speech provider failed"));
      } else if (speech === "no credentials") {
        onTestFinished(() => setSpeechRuntimeAvailabilityGuard(undefined));
        setSpeechRuntimeAvailabilityGuard(() => {
          throw new Error("speech credentials are missing");
        });
      }
    });

    it.each([
      ["speech, then a different answer", HIDDEN_SPEECH, "Done.", [AUDIO]],
      ["speech, then the same words", HIDDEN_SPEECH, SPOKEN, [AUDIO]],
      ["speech, then the identical reply", HIDDEN_SPEECH, HIDDEN_SPEECH, []],
      ["speech, then an answer with a file", HIDDEN_SPEECH, answerWithFile, [AUDIO]],
      ["visible speech that is the answer", `[[tts:${SPOKEN}]]`, SPOKEN, [AUDIO]],
      ["a captioned file", captioned, "Done.", [`Report ready. + ${FILE}`]],
      ["a file captioned with the answer", captioned, "Report ready.", [FILE]],
      [
        "a captioned file the answer repeats",
        captioned,
        answerWithFile,
        [`Report ready. + ${FILE}`],
      ],
      ["the identical captioned file", captioned, captioned, [FILE]],
      ["a captioned file, then speech", captioned, HIDDEN_SPEECH, [`Report ready. + ${FILE}`]],
      ["a file", ORDERS_MEDIA, "Done.", [FILE]],
      ["a file the answer repeats", ORDERS_MEDIA, answerWithFile, [FILE]],
      ["the identical file", ORDERS_MEDIA, ORDERS_MEDIA, [FILE]],
      ["speech and a file", speechAndFile, "Done.", [FILE]],
      ["speech and a file the answer repeats", speechAndFile, answerWithFile, [FILE]],
      ["plain progress", "Reading back.", "Done.", []],
    ])("%s", async (_name, reply, final, extras) => {
      const answer = await announce({ replies: [final], final });
      for (const replies of joinedAndSeparate(reply, final)) {
        await expect(announce({ replies, final })).resolves.toEqual([
          ...answer,
          ...extras.filter((extra) => speech === "working" || extra !== AUDIO),
        ]);
      }
    });
  },
);

const mediaReferences = [
  [
    'MEDIA:"https://example.com/report.png?token=ends,"',
    "https://example.com/report.png?token=ends,",
  ],
  ["MEDIA:https://example.com/report.png?a=1&b=2", "https://example.com/report.png?a=1&b=2"],
  ['MEDIA:"/work/orders, final.png"', "/work/orders, final.png"],
  ["MEDIA:/work/orders final.png", "/work/orders final.png"],
  ["MEDIA:`/work/orders.png`", "/work/orders.png"],
  ["MEDIA:./orders.png", "./orders.png"],
  ["MEDIA:file:///work/orders%20final.png", "/work/orders final.png"],
  ["[Orders](file:///work/orders.png)", "/work/orders.png"],
  ['MEDIA:"/work/a.png"\nMEDIA:"/work/b,.png"', "/work/a.png", "/work/b,.png"],
] as const;

describe.each(["off", "tagged", "always", "inbound"] as const)("with %s speech", (mode) => {
  it.each([SPOKEN, HIDDEN_SPEECH, `[[tts:${SPOKEN}]]`, "Done.\nMEDIA:/work/final.png"])(
    "adds files after the unchanged answer: %s",
    async (final) => {
      const answer = await announce({ replies: [final], final, mode });
      const repeatsCaption = final === SPOKEN || final.startsWith("[[tts:T");
      for (const [reference, ...urls] of mediaReferences) {
        const files = urls.map((url) => `file ${url}`).join(" + ");
        for (const [caption, extra] of [
          ["", files],
          ["Report ready.\n", `Report ready. + ${files}`],
          [`${SPOKEN}\n`, repeatsCaption ? files : `${SPOKEN} + ${files}`],
        ] as const) {
          for (const replies of joinedAndSeparate(caption + reference, final)) {
            await expect(announce({ replies, final, mode }), caption + reference).resolves.toEqual([
              ...answer,
              extra,
            ]);
          }
        }
      }
    },
  );
});

describe("speech settings", () => {
  const bare = `[[tts]]${SPOKEN}`;
  const hiddenInAnswer = `${HIDDEN_SPEECH}\nDone.`;
  const noHiddenText = { modelOverrides: { enabled: true, allowText: false } };
  const spokenAnswer = `Done. + ${AUDIO}`;
  const spokenExtra = `${SPOKEN} + ${AUDIO}`;

  it.each<[string, TtsConfig, TtsAutoMode, string, string, string[]]>([
    ["hidden text off", noHiddenText, "tagged", bare, hiddenInAnswer, ["Done.", spokenExtra]],
    ["hidden text off, same words", noHiddenText, "tagged", bare, SPOKEN, [SPOKEN, AUDIO]],
    ["hidden text off in the reply", noHiddenText, "tagged", HIDDEN_SPEECH, "Done.", ["Done."]],
    ["the answer already speaks it", {}, "tagged", bare, hiddenInAnswer, [spokenAnswer]],
    [
      "voices and providers off",
      { modelOverrides: { enabled: true, allowVoice: false, allowProvider: false } },
      "tagged",
      `[[tts:provider=other voice=x]]${bare}`,
      hiddenInAnswer,
      [spokenAnswer],
    ],
    [
      "overrides off",
      { modelOverrides: { enabled: false } },
      "always",
      HIDDEN_SPEECH,
      SPOKEN,
      [spokenExtra],
    ],
    [
      "a cap below the automatic minimum",
      { maxTextLength: 9 },
      "always",
      HIDDEN_SPEECH,
      SPOKEN,
      [SPOKEN, "audio Three ..."],
    ],
    [
      "an answer too short to speak",
      {},
      "always",
      "[[tts:text]]Done.[[/tts:text]]",
      "Done.",
      ["Done.", "audio Done."],
    ],
    ["always-on speech of the same words", {}, "always", HIDDEN_SPEECH, SPOKEN, [spokenExtra]],
    ["inbound-only speech", {}, "inbound", bare, "Done.", ["Done."]],
    ["speech off", {}, "off", bare, "Done.", ["Done."]],
  ])("%s", async (_name, tts, mode, reply, final, expected) => {
    for (const replies of joinedAndSeparate(reply, final)) {
      await expect(announce({ replies, final, mode, tts })).resolves.toEqual(expected);
    }
  });

  it.each<[string, Partial<OpenClawConfig>]>([
    [
      "channel",
      { channels: { telegram: Object.assign({ enabled: true }, { tts: noHiddenText }) } },
    ],
    ["agent", { agents: { entries: { main: { tts: noHiddenText } } } }],
  ])("uses the %s setting for hidden text", async (_owner, config) => {
    await expect(
      announce({ replies: [bare, hiddenInAnswer], final: hiddenInAnswer, config }),
    ).resolves.toEqual(["Done.", spokenExtra]);
  });

  it("keeps the authored voice and leaves a conflict notice to the run record", async () => {
    await expect(
      announce({
        replies: [`[[tts:voice=nova]]${HIDDEN_SPEECH}`, "Done."],
        final: "Done.",
        notices: [{ text: "Workspace conflict: [[tts:notes.md]]", isStatusNotice: true }],
      }),
    ).resolves.toEqual(["Done.", AUDIO]);
  });
});

it.each([
  ["the same words", SPOKEN, SPOKEN, {}, SPOKEN],
  ["the words of an earlier reply in bold", `**${SPOKEN}**`, SPOKEN, {}, SPOKEN],
  ["them in bold", SPOKEN, `**${SPOKEN}**`, {}, `**${SPOKEN}**`],
  [
    "them after shortening",
    `${SPOKEN} More.`,
    `${SPOKEN} Less.`,
    { maxTextLength: 14 },
    "Three order...",
  ],
])(
  "requests no speech when the answer already spoke %s",
  async (_name, reply, final, tts, spoken) => {
    const replies = [`[[tts:text]]${reply}[[/tts:text]]`, final];
    await expect(announce({ replies, final, mode: "always", tts })).resolves.toEqual([
      `${final} + audio ${spoken}`,
    ]);
    expect(synthesizeMock).toHaveBeenCalledTimes(1);
  },
);

it("cancels a stalled speech request at the deadline without trying the fallback", async () => {
  const deadline = new AbortController();
  const requests: AbortSignal[] = [];
  const fallback = vi.fn();
  installSpeechProviders([
    createMockSpeechProvider("mock", {
      synthesize: async ({ signal }) => {
        requests.push(signal!);
        return await new Promise<never>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("out of time")));
          deadline.abort(new Error("out of time"));
        });
      },
    }),
    createMockSpeechProvider("other", { synthesize: fallback }),
  ]);
  await expect(
    maybeApplyTtsToCronPayloads({
      cfg: createTtsConfig(`openclaw-cron-deadline-${randomUUID()}`),
      payloads: [{ text: HIDDEN_SPEECH }],
      delivery: { channel: "telegram" },
      agentId: "main",
      ttsAuto: "tagged",
      signal: deadline.signal,
    }),
  ).rejects.toThrow("out of time");
  expect(requests.map(({ aborted }) => aborted)).toEqual([true]);
  expect(fallback).not.toHaveBeenCalled();
});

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
