// oxfmt-ignore
import { ttsMocks } from "./dispatch-from-config.shared.test-harness.js";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { TtsConfig } from "../../config/types.tts.js";
import { restoreMocksAndEnvs } from "../../test-utils/mock-cleanup.js";
import { setSpeechRuntimeAvailabilityGuard } from "../../tts/runtime-availability.js";
import * as ttsConfig from "../../tts/tts-config.js";
import { maybeApplyTtsToPayloadCore } from "../../tts/tts-payload.js";
import * as ttsProviderResolution from "../../tts/tts-provider-resolution.js";
import * as ttsSynthesis from "../../tts/tts-synthesis.js";
import type { GetReplyOptions } from "../get-reply-options.types.js";
import { setReplyPayloadMetadata, type ReplyPayload } from "../reply-payload.js";
import { createBlockReplyPipeline } from "./block-reply-pipeline.js";
import {
  describe0BeforeEach0,
  dispatchReplyFromConfig,
  globalBeforeAll0,
  installCaptionedVoiceTestPlugin,
  setNoAbort,
} from "./dispatch-from-config.test-support.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";
import { buildTestCtx } from "./test-ctx.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const audioPath = "https://example.com/good-night.opus";
const speech = "Good night, sleep well.";
let delivered: ReplyPayload[];
let dispatcher: ReturnType<typeof createReplyDispatcher>;

beforeAll(globalBeforeAll0);
beforeEach(() => {
  describe0BeforeEach0();
  setNoAbort();
  delivered = [];
  dispatcher = createReplyDispatcher({
    deliver: async (payload) => {
      delivered.push(payload);
    },
  });
  vi.stubEnv("OPENCLAW_TTS_PREFS", path.join(tempDirs.make("tagged-tts-"), "prefs.json"));
  ttsMocks.resolveTtsConfig.mockImplementation((cfg) => ({ mode: cfg.tts?.mode ?? "final" }));
  ttsMocks.maybeApplyTtsToPayload.mockImplementation((params) =>
    maybeApplyTtsToPayloadCore(
      params as Parameters<typeof maybeApplyTtsToPayloadCore>[0],
      async () => audioPath,
    ),
  );
  vi.spyOn(ttsProviderResolution, "resolveTtsProviderAsync").mockResolvedValue("openai");
  vi.spyOn(ttsSynthesis, "textToSpeechCore").mockResolvedValue({
    success: true,
    audioPath,
    audioAsVoice: true,
    provider: "openai",
  });
});
afterEach(restoreMocksAndEnvs);

it.each([
  { channel: "telegram", mode: "final", canonical: false },
  { channel: "telegram", mode: "all", canonical: false },
  { channel: "discord", mode: "final", canonical: false },
  { channel: "telegram", mode: "final", canonical: true },
  { channel: "telegram", mode: "all", canonical: true },
] as const)(
  "delivers tagged block speech once on $channel in $mode mode (canonical final: $canonical)",
  async ({ channel, mode, canonical }) => {
    installCaptionedVoiceTestPlugin(channel);
    await dispatchReplyFromConfig({
      ctx: buildTestCtx({ Provider: channel, Surface: channel }),
      cfg: { tts: { auto: "tagged", mode, provider: "openai" } },
      dispatcher,
      replyResolver: async (_ctx, opts) => {
        const pipeline = createBlockReplyPipeline({
          onBlockReply: (payload, context) => opts?.onBlockReply?.(payload, context),
          timeoutMs: 0,
        });
        try {
          for (const text of [
            "Welcome home.",
            "Rest well.",
            `[[tts:text]]${speech}[[/tts:text]]`,
          ]) {
            pipeline.enqueue({ text });
            await pipeline.flush({ force: true });
          }
        } finally {
          pipeline.stop();
        }
        const final = { text: "See you tomorrow." };
        return canonical
          ? setReplyPayloadMetadata(final, { tts: { tagged: true, text: speech } })
          : final;
      },
    });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();

    expect(ttsSynthesis.textToSpeechCore).toHaveBeenCalledOnce();
    expect(delivered.flatMap((payload) => (payload.text ? [payload.text] : []))).toEqual([
      "Welcome home.",
      "Rest well.",
      "See you tomorrow.",
    ]);
    expect(delivered.filter((payload) => payload.mediaUrl)).toEqual([
      expect.objectContaining({ mediaUrl: audioPath, audioAsVoice: true, spokenText: speech }),
    ]);
  },
);

it.each([true, false])(
  "does not replay all-mode block speech (directive parsing: %s)",
  async (enabled) => {
    await dispatchReplyFromConfig({
      ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram" }),
      cfg: { tts: { auto: "always", mode: "all", modelOverrides: { enabled } } },
      dispatcher,
      replyResolver: async (_ctx, opts) => {
        await opts?.onBlockReply?.({ text: "[[tts]]Welcome home.[[/tts]]" });
      },
    });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();

    expect(ttsSynthesis.textToSpeechCore).toHaveBeenCalledOnce();
    expect(delivered).toEqual([
      expect.objectContaining({ mediaUrl: audioPath, audioAsVoice: true }),
    ]);
  },
);

const spoken = "Three orders are due today.";
const speechOnly = `[[tts:text]]${spoken}[[/tts:text]]`;
const mixed = `${speechOnly}\nAll done for now.`;

it.each<{
  name: string;
  tts?: TtsConfig;
  blocks?: string[];
  final?: ReplyPayload;
  expected: string[];
}>([
  { name: "a mixed final", final: { text: mixed }, expected: ["All done for now."] },
  { name: "a speech-only final", final: { text: speechOnly }, expected: [spoken] },
  {
    name: "a speech-only final separated by the runtime",
    final: setReplyPayloadMetadata({ text: "" }, { tts: { tagged: true, text: spoken } }),
    expected: [spoken],
  },
  {
    name: "a voice setting",
    final: { text: "[[tts:voice=alloy]] Hello there." },
    expected: ["Hello there."],
  },
  {
    name: "tags split across blocks",
    blocks: ["Hi there. [[tts:te", `xt]]${spoken}[[/tts:text]]`, "Bye for now."],
    expected: ["Hi there.", "Bye for now."],
  },
  { name: "a speech-only block", blocks: [speechOnly], expected: [spoken] },
  {
    name: "two speech blocks in one final",
    final: { text: `${speechOnly}\n[[tts:text]]Use the side door.[[/tts:text]]` },
    expected: [`${spoken}\nUse the side door.`],
  },
  {
    name: "two streamed speech blocks",
    blocks: [speechOnly, "[[tts:text]]Use the side door.[[/tts:text]]"],
    expected: [`${spoken}\nUse the side door.`],
  },
  {
    name: "an indented example",
    blocks: [`Example:\n\n    ${speechOnly}`],
    expected: [`Example:\n\n    ${speechOnly}`],
  },
  {
    name: "a speech-only block in all mode",
    tts: { auto: "off", mode: "all" },
    blocks: [speechOnly],
    expected: [spoken],
  },
  {
    name: "a speech-only block without inbound audio",
    tts: { auto: "inbound", mode: "all" },
    blocks: [speechOnly],
    expected: [spoken],
  },
  {
    name: "a block repeated as the final",
    blocks: [mixed],
    final: { text: mixed },
    expected: ["All done for now."],
  },
  {
    name: "a speech-only block before a different final",
    blocks: [speechOnly],
    final: { text: "All done for now." },
    expected: ["All done for now."],
  },
  {
    name: "an unclosed speech block",
    blocks: [`Hi there. [[tts:text]]${spoken}`],
    expected: ["Hi there.", spoken],
  },
  {
    name: "an unclosed speech block with overrides disabled",
    tts: { auto: "tagged", mode: "all", modelOverrides: { enabled: false } },
    blocks: [`Hi there. [[tts:text]]${spoken}`],
    expected: ["Hi there.", spoken],
  },
  {
    name: "an unclosed speech block without inbound audio",
    tts: { auto: "inbound" },
    blocks: [`Hi there. [[tts:text]]${spoken}`],
    expected: ["Hi there.", spoken],
  },
  {
    name: "a reply that is an unclosed speech block",
    blocks: [`[[tts:text]]${spoken}`],
    expected: [spoken],
  },
  {
    name: "a quoted example",
    final: { text: `Write \`${speechOnly}\` to speak.` },
    expected: [`Write \`${speechOnly}\` to speak.`],
  },
  {
    name: "a mixed final with overrides disabled",
    tts: { auto: "off", modelOverrides: { enabled: false } },
    final: { text: mixed },
    expected: ["All done for now."],
  },
])(
  "delivers $name without tags when speech does not run",
  async ({ tts, blocks, final, expected }) => {
    const actual = await vi.importActual<typeof ttsConfig>("../../tts/tts-config.js");
    vi.spyOn(ttsConfig, "shouldAttemptTtsPayload").mockImplementation(
      actual.shouldAttemptTtsPayload,
    );
    await dispatchReplyFromConfig({
      ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram" }),
      cfg: { tts: tts ?? { auto: "off" } },
      dispatcher,
      replyResolver: async (_ctx, opts) => {
        for (const text of blocks ?? []) {
          await opts?.onBlockReply?.({ text });
        }
        return final;
      },
    });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();

    expect(ttsSynthesis.textToSpeechCore).not.toHaveBeenCalled();
    expect(delivered.map((payload) => payload.text?.trim())).toEqual(expected);
  },
);

it.each([
  { text: mixed, visible: "All done for now.", said: "All done for now." },
  { text: speechOnly, visible: spoken, said: spoken },
])("speaks $visible without tags when overrides are disabled", async ({ text, visible, said }) => {
  await dispatchReplyFromConfig({
    ctx: buildTestCtx({ Provider: "discord", Surface: "discord" }),
    cfg: { tts: { auto: "always", modelOverrides: { enabled: false } } },
    dispatcher,
    replyResolver: async () => ({ text }),
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();

  expect(ttsSynthesis.textToSpeechCore).toHaveBeenCalledOnce();
  expect(ttsSynthesis.textToSpeechCore).toHaveBeenCalledWith(
    expect.objectContaining({ text: said }),
    expect.anything(),
  );
  expect(delivered.map((payload) => payload.text).filter(Boolean)).toEqual([visible]);
});

it.each([
  { enabled: true, text: mixed, expected: "All done for now." },
  { enabled: true, text: speechOnly, expected: spoken },
  { enabled: false, text: mixed, expected: "All done for now." },
  { enabled: false, text: speechOnly, expected: spoken },
  {
    enabled: true,
    text: `${speechOnly}\n[[tts:text]]Use the side door.[[/tts:text]]`,
    expected: `${spoken}\nUse the side door.`,
  },
])(
  "keeps the words when captioned speech fails (directive parsing: $enabled): $text",
  async ({ enabled, text, expected }) => {
    installCaptionedVoiceTestPlugin("telegram");
    vi.mocked(ttsSynthesis.textToSpeechCore).mockResolvedValue({
      success: false,
      error: "offline",
    });
    await dispatchReplyFromConfig({
      ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram" }),
      cfg: { tts: { auto: "always", modelOverrides: { enabled } } },
      dispatcher,
      replyResolver: async () => ({ text }),
    });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();

    expect(ttsSynthesis.textToSpeechCore).toHaveBeenCalledOnce();
    expect(delivered.map((payload) => payload.text?.trim())).toEqual([expected]);
  },
);

it.each([
  { allowText: true, expected: [spoken] },
  { allowText: false, expected: [] },
])(
  "handles failed captioned speech after the reply streamed (allowText: $allowText)",
  async ({ allowText, expected }) => {
    installCaptionedVoiceTestPlugin("telegram");
    vi.mocked(ttsSynthesis.textToSpeechCore).mockResolvedValue({
      success: false,
      error: "offline",
    });
    await dispatchReplyFromConfig({
      ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram" }),
      cfg: { tts: { auto: "always", modelOverrides: { allowText } } },
      dispatcher,
      replyResolver: async (_ctx, opts) => {
        await opts?.onBlockReply?.({ text: speechOnly });
        return setReplyPayloadMetadata({ text: "" }, { tts: { tagged: true, text: spoken } });
      },
    });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();

    expect(
      delivered.map((payload) => payload.text).filter((text) => text?.includes("orders")),
    ).toEqual(expected);
  },
);

it("speaks a speech-only block in all mode when overrides are disabled", async () => {
  await dispatchReplyFromConfig({
    ctx: buildTestCtx({ Provider: "discord", Surface: "discord" }),
    cfg: { tts: { auto: "always", mode: "all", modelOverrides: { enabled: false } } },
    dispatcher,
    replyResolver: async (_ctx, opts) => {
      await opts?.onBlockReply?.({ text: speechOnly });
      return undefined;
    },
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();

  expect(delivered).toEqual([expect.objectContaining({ mediaUrl: audioPath, spokenText: spoken })]);
});

it("keeps speech tags out of live previews", async () => {
  const onPartialReply = vi.fn<NonNullable<GetReplyOptions["onPartialReply"]>>();
  await dispatchReplyFromConfig({
    ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram" }),
    cfg: { tts: { auto: "off" } },
    dispatcher,
    replyOptions: { onPartialReply },
    replyResolver: async (_ctx, opts) => {
      for (const text of [
        "Hello.",
        "Hello.\n[[tts:te",
        "Hello.\n[[tts:text]]Good ni",
        `Hello.\n[[tts:text]]${speech}[[/tts:text]]\nDone.`,
        `[[tts:text]]${speech}[[/tts:text]]`,
        "Write `[[tts:text]]hi[[/tts:text]]` or [[a link]].",
        "Example:\n\n    [[tts:text]]hi[[/tts:text]]",
        "    [[tts:text]]hi[[/tts:text]]",
        `[[tts:voice=alloy]]    [[tts:text]]${speech}[[/tts:text]] Done.`,
      ]) {
        await opts?.onPartialReply?.({ text });
      }
      return { text: "Done." };
    },
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();

  const previews = onPartialReply.mock.calls.map(([payload]) => payload.text);
  expect(previews.slice(0, 3)).toEqual(["Hello.", "Hello.", "Hello."]);
  expect(previews[3]?.replace(/\n+/g, "\n")).toBe("Hello.\nDone.");
  expect(previews.slice(4)).toEqual([
    "",
    "Write `[[tts:text]]hi[[/tts:text]]` or [[a link]].",
    "Example:\n\n    [[tts:text]]hi[[/tts:text]]",
    "    [[tts:text]]hi[[/tts:text]]",
    "Done.",
  ]);
});

it.each(["final", "block"] as const)(
  "puts the response prefix before the words of a speech-only %s",
  async (kind) => {
    dispatcher = createReplyDispatcher({
      responsePrefix: "[Bot]",
      deliver: async (payload) => {
        delivered.push(payload);
      },
    });
    const text = `[[tts:text]]${speech}[[/tts:text]]`;
    await dispatchReplyFromConfig({
      ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram" }),
      cfg: { tts: { auto: "off" } },
      dispatcher,
      replyResolver: async (_ctx, opts) => {
        if (kind === "final") {
          return { text };
        }
        await opts?.onBlockReply?.({ text });
        return undefined;
      },
    });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();

    expect(delivered.map((payload) => payload.text)).toEqual([`[Bot] ${speech}`]);
  },
);

it.each([
  { auto: "always", mode: "all" },
  { auto: "off", mode: "all" },
  { auto: "off", mode: "final" },
  { auto: "inbound", mode: "final" },
] as const)(
  "sends only the image when a streamed block hides speech beside it (auto: $auto, mode: $mode)",
  async ({ auto, mode }) => {
    await dispatchReplyFromConfig({
      ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram" }),
      cfg: { tts: { auto, mode } },
      dispatcher,
      replyResolver: async (_ctx, opts) => {
        await opts?.onBlockReply?.({
          text: `[[tts:text]]${speech}[[/tts:text]]`,
          mediaUrl: "https://example.com/chart.png",
        });
      },
    });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();

    expect(ttsSynthesis.textToSpeechCore).not.toHaveBeenCalled();
    expect(delivered.map(({ text, mediaUrl }) => ({ text, mediaUrl }))).toEqual([
      { text: undefined, mediaUrl: "https://example.com/chart.png" },
    ]);
  },
);

it.each([
  { text: mixed, visible: "All done for now." },
  { text: speechOnly, visible: undefined },
])(
  "sends an image once when its block is repeated as the final: $text",
  async ({ text, visible }) => {
    const payload = { text, mediaUrl: "https://example.com/chart.png" };
    await dispatchReplyFromConfig({
      ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram" }),
      cfg: { tts: { auto: "off" } },
      dispatcher,
      replyResolver: async (_ctx, opts) => {
        await opts?.onBlockReply?.({ ...payload });
        return { ...payload };
      },
    });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();

    expect(
      delivered.map((reply) => ({ text: reply.text?.trim(), mediaUrl: reply.mediaUrl })),
    ).toEqual([{ text: visible, mediaUrl: payload.mediaUrl }]);
  },
);

it.each([
  { text: mixed, expected: ["All done for now."] },
  { text: speechOnly, expected: [] },
])("keeps declined speech text out of a captioned reply: $text", async ({ text, expected }) => {
  installCaptionedVoiceTestPlugin("telegram");
  vi.mocked(ttsSynthesis.textToSpeechCore).mockResolvedValue({ success: false, error: "offline" });
  await dispatchReplyFromConfig({
    ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram" }),
    cfg: { tts: { auto: "always", modelOverrides: { allowText: false } } },
    dispatcher,
    replyResolver: async () => ({ text }),
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();

  const sent = delivered.flatMap((reply) => (reply.text?.trim() ? [reply.text.trim()] : []));
  expect(sent.filter((line) => line.includes("orders") || line.includes("All done"))).toEqual(
    expected,
  );
});

it.each(["final", "all"] as const)(
  "leaves tool output as written when overrides are disabled (mode: %s)",
  async (mode) => {
    const text = `Found ${speechOnly} in the source.`;
    const result = await maybeApplyTtsToPayloadCore(
      {
        payload: { text },
        cfg: { tts: { auto: "always", mode, modelOverrides: { enabled: false } } },
        channel: "telegram",
        kind: "tool",
      },
      async () => audioPath,
    );
    expect(result.text).toBe(text);
  },
);

it.each([
  { text: mixed, visible: "[Bot] All done for now." },
  { text: speechOnly, visible: undefined },
])("sends a prefixed image once when its block is repeated: $text", async ({ text, visible }) => {
  dispatcher = createReplyDispatcher({
    responsePrefix: "[Bot]",
    deliver: async (payload) => {
      delivered.push(payload);
    },
  });
  const payload = { text, mediaUrl: "https://example.com/chart.png" };
  await dispatchReplyFromConfig({
    ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram" }),
    cfg: { tts: { auto: "off" } },
    dispatcher,
    replyResolver: async (_ctx, opts) => {
      await opts?.onBlockReply?.({ ...payload });
      return { ...payload };
    },
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();

  expect(
    delivered.map((reply) => ({
      text: reply.text?.replace(/\s+/g, " ").trim(),
      mediaUrl: reply.mediaUrl,
    })),
  ).toEqual([{ text: visible, mediaUrl: payload.mediaUrl }]);
});

const chart = "https://example.com/chart.png";
const separated = (payload: ReplyPayload) =>
  setReplyPayloadMetadata(payload, { tts: { tagged: true, text: spoken } });
it.each<{
  name: string;
  tts: TtsConfig;
  blocks: ReplyPayload[];
  final?: ReplyPayload | ReplyPayload[];
  expected: ReplyPayload[];
}>([
  {
    name: "an image block after the speech",
    tts: { auto: "off" },
    blocks: [{ text: speechOnly }, { mediaUrl: chart }],
    expected: [{ mediaUrl: chart }],
  },
  {
    name: "an image block before the speech",
    tts: { auto: "off", mode: "all" },
    blocks: [{ mediaUrl: chart }, { text: speechOnly }],
    expected: [{ mediaUrl: chart }],
  },
  {
    name: "an image beside the speech with overrides disabled",
    tts: { auto: "tagged", mode: "all", modelOverrides: { enabled: false } },
    blocks: [{ text: speechOnly, mediaUrl: chart }],
    expected: [{ mediaUrl: chart }],
  },
  {
    name: "a different final with overrides disabled",
    tts: { auto: "tagged", modelOverrides: { enabled: false } },
    blocks: [{ text: speechOnly }],
    final: { text: "All done for now." },
    expected: [{ text: "All done for now." }],
  },
  {
    name: "an image already sent when the runtime separates the speech",
    tts: { auto: "off" },
    blocks: [separated({ mediaUrl: chart })],
    final: separated({ text: "" }),
    expected: [{ mediaUrl: chart }],
  },
  {
    name: "an image already sent with overrides disabled when the runtime separates the speech",
    tts: { auto: "tagged", mode: "all", modelOverrides: { enabled: false } },
    blocks: [separated({ mediaUrl: chart })],
    final: separated({ text: "" }),
    expected: [{ mediaUrl: chart }],
  },
  {
    name: "a text block before the speech",
    tts: { auto: "off" },
    blocks: [{ text: "Hi there." }],
    final: separated({ text: "" }),
    expected: [{ text: "Hi there." }],
  },
  {
    name: "an image final after the speech",
    tts: { auto: "inbound" },
    blocks: [],
    final: [{ text: speechOnly }, { mediaUrl: chart }],
    expected: [{ mediaUrl: chart }],
  },
])("keeps the words out of a reply that has $name", async ({ tts, blocks, final, expected }) => {
  await dispatchReplyFromConfig({
    ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram" }),
    cfg: { tts },
    dispatcher,
    replyResolver: async (_ctx, opts) => {
      for (const block of blocks) {
        await opts?.onBlockReply?.(block);
      }
      return final;
    },
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();

  expect(ttsSynthesis.textToSpeechCore).not.toHaveBeenCalled();
  expect(delivered.map(({ text, mediaUrl }) => ({ text, mediaUrl }))).toEqual(
    expected.map(({ text, mediaUrl }) => ({ text, mediaUrl })),
  );
});

it("sends an operator's voice request as text when the speech runtime is unavailable", async () => {
  setSpeechRuntimeAvailabilityGuard(() => {
    throw new Error("unavailable");
  });
  onTestFinished(() => setSpeechRuntimeAvailabilityGuard(undefined));
  const send = (payload: ReplyPayload) =>
    maybeApplyTtsToPayloadCore(
      { payload, cfg: { tts: { auto: "off" } }, kind: "final", literalText: true },
      async () => audioPath,
    );
  const request = setReplyPayloadMetadata(
    { text: "" },
    { tts: { tagged: true, text: spoken }, ttsExplicit: true },
  );
  expect((await send(request)).text).toBe(spoken);
  expect((await send({ text: mixed })).text).toBe(mixed);
});

it("leaves text an operator supplied as written when overrides are disabled", async () => {
  const result = await maybeApplyTtsToPayloadCore(
    {
      payload: { text: mixed },
      cfg: { tts: { auto: "tagged", modelOverrides: { enabled: false } } },
      channel: "telegram",
      kind: "final",
      literalText: true,
    },
    async () => audioPath,
  );
  expect(result.text).toBe(mixed);
});

it("keeps the words when the only other message is an error", async () => {
  await dispatchReplyFromConfig({
    ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram" }),
    cfg: { tts: { auto: "off" } },
    dispatcher,
    replyResolver: async () => [{ text: speechOnly }, { text: "A tool failed.", isError: true }],
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();
  expect(delivered.map(({ text }) => text)).toEqual([spoken, "A tool failed."]);
});
