// oxfmt-ignore
import { emptyConfig, ttsMocks } from "./dispatch-from-config.shared.test-harness.js";
import path from "node:path";
import { setImmediate as nextEventLoopTurn } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { PlatformMessageNotDispatchedError } from "../../infra/outbound/deliver-types.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import * as directives from "../../tts/directive-facts.js";
import { getReplyPayloadMetadata, setReplyPayloadMetadata } from "../reply-payload.js";
import type { GetReplyOptions, ReplyPayload } from "../types.js";
import { buildReplyPayloads } from "./agent-runner-payloads.js";
import { createBlockReplyPipeline } from "./block-reply-pipeline.js";
import { pendingFinalSessionEntry } from "./dispatch-from-config.session-fixtures.test-support.js";
import {
  describe0BeforeEach0,
  dispatchReplyFromConfig,
  globalBeforeAll0,
  installCaptionedVoiceTestPlugin,
  setNoAbort,
} from "./dispatch-from-config.test-support.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";
import { buildTestCtx } from "./test-ctx.js";

beforeAll(globalBeforeAll0);
beforeEach(() => {
  describe0BeforeEach0();
  setNoAbort();
});

function blockPipeline(options?: GetReplyOptions) {
  return createBlockReplyPipeline({
    onBlockReply: (payload, context) => options?.onBlockReply?.(payload, context),
    timeoutMs: 0,
  });
}

const fencedDirective = "~~~\n[[tts:sample]]\n~~~";

it.each([
  {
    name: "opening bracket pair",
    chunks: ["Intro [", "[tts:text]]hidden speech[[/tts:text]] visible"],
    visible: "Intro  visible",
  },
  {
    name: "closing tag bracket pair",
    chunks: ["Intro [[tts:text]]hidden speech[", "[/tts:text]] visible"],
    visible: "Intro  visible",
  },
  { name: "one complete tilde fence", chunks: [fencedDirective], visible: fencedDirective },
  {
    name: "tilde fence split after the first marker",
    chunks: [fencedDirective.slice(0, 1), fencedDirective.slice(1)],
    visible: fencedDirective,
  },
  {
    name: "two tildes followed by prose across blocks",
    chunks: ["~", "~pending"],
    visible: "~~pending",
    finalText: "~\n~pending",
  },
  { name: "hidden end", chunks: ["[[tts:text]]hidden speech["], visible: "" },
])("dispatchReplyFromConfig settles $name once", async ({ chunks, visible, finalText }) => {
  ttsMocks.state.synthesizeFinalAudio = true;
  const delivered: ReplyPayload[] = [];
  const dispatcher = createReplyDispatcher({
    deliver: async (payload) => {
      delivered.push(payload);
    },
  });
  await dispatchReplyFromConfig({
    ctx: buildTestCtx({ Provider: "qa-channel", Surface: "qa-channel" }),
    cfg: emptyConfig,
    dispatcher,
    replyResolver: async (_ctx, opts) => {
      const pipeline = blockPipeline(opts);
      try {
        for (const text of chunks) {
          pipeline.enqueue({ text, replyToId: "source-message" });
          await pipeline.flush({ force: true });
        }
      } finally {
        pipeline.stop();
      }
    },
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();

  expect(delivered.map((payload) => payload.text ?? "").join("")).toBe(visible);
  for (const payload of delivered.filter((entry) => entry.text)) {
    expect(payload.replyToId).toBe("source-message");
  }
  expect(ttsMocks.maybeApplyTtsToPayload).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: "final",
      payload: expect.objectContaining({ text: finalText ?? chunks.join("") }),
    }),
  );
});

it.each(["See [", "Example:\n```text\nkeep two spaces  \nkeep a tab\t\n```"])(
  "dispatchReplyFromConfig keeps deferred literal %j in its complete-text fallback",
  async (text) => {
    installCaptionedVoiceTestPlugin("telegram");
    const delivered: Array<{ text?: string; kind: string }> = [];
    const dispatcher = createReplyDispatcher({
      deliver: async (payload, { kind }) => {
        delivered.push({ text: payload.text, kind });
      },
    });
    await dispatchReplyFromConfig({
      ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram" }),
      cfg: { tts: { auto: "always" } },
      dispatcher,
      replyResolver: async (_ctx, opts) => {
        await opts?.onBlockReply?.({ text });
        return undefined;
      },
    });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();
    expect(delivered).toEqual([{ text, kind: "final" }]);
  },
);

const heldBlockText = "Untagged reasoning the channel holds back.";
const heldBlockMedia = "https://example.com/chart.png";

it.each([
  {
    name: "a text-only block",
    block: { text: heldBlockText },
    sentBlock: { text: heldBlockText, kind: "block" },
  },
  {
    name: "the text of a media-bearing block",
    block: { text: heldBlockText, mediaUrl: heldBlockMedia },
    sentBlock: { text: heldBlockText, mediaUrl: heldBlockMedia, kind: "block" },
  },
])(
  "dispatchReplyFromConfig keeps $name the channel holds back out of the captioned final",
  async ({ block, sentBlock }) => {
    installCaptionedVoiceTestPlugin("telegram");
    ttsMocks.state.synthesizeFinalAudio = true;
    const delivered: Array<{ text?: string; mediaUrl?: string; kind: string }> = [];
    const dispatcher = createReplyDispatcher({
      deliver: async (payload, { kind }) => {
        delivered.push({ text: payload.text, mediaUrl: payload.mediaUrl, kind });
      },
    });
    await dispatchReplyFromConfig({
      ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram" }),
      cfg: { tts: { auto: "always" } },
      dispatcher,
      replyOptions: { blockRepliesJoinFinalReply: () => false },
      replyResolver: async (_ctx, opts) => {
        await opts?.onBlockReply?.(block);
        return { text: "The actual reply." };
      },
    });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();
    expect(delivered).toEqual([
      sentBlock,
      { text: "The actual reply.", mediaUrl: "https://example.com/tts-synth.opus", kind: "final" },
    ]);
    const finalSpeech = (text: unknown) =>
      expect.objectContaining({ kind: "final", payload: expect.objectContaining({ text }) });
    expect(ttsMocks.maybeApplyTtsToPayload).toHaveBeenCalledWith(finalSpeech("The actual reply."));
    expect(ttsMocks.maybeApplyTtsToPayload).not.toHaveBeenCalledWith(
      finalSpeech(expect.stringContaining(heldBlockText)),
    );
  },
);

it.each([
  { name: "skips a block the channel holds back", joins: false, metadata: {}, spoken: false },
  { name: "speaks a block that joins the final", joins: true, metadata: {}, spoken: true },
  {
    name: "speaks a host notice beside held blocks",
    joins: false,
    metadata: { hostNotice: true as const },
    spoken: true,
  },
])("per-block speech $name", async ({ joins, metadata, spoken }) => {
  ttsMocks.resolveTtsConfig.mockReturnValue({ mode: "all" });
  const delivered: Array<{ text?: string; kind: string }> = [];
  const dispatcher = createReplyDispatcher({
    deliver: async (payload, { kind }) => {
      delivered.push({ text: payload.text, kind });
    },
  });
  await dispatchReplyFromConfig({
    ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram" }),
    cfg: { tts: { auto: "always" } },
    dispatcher,
    replyOptions: { blockRepliesJoinFinalReply: () => joins },
    replyResolver: async (_ctx, opts) => {
      await opts?.onBlockReply?.(setReplyPayloadMetadata({ text: heldBlockText }, metadata));
      return { text: "The actual reply." };
    },
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();
  expect(delivered).toEqual([
    { text: heldBlockText, kind: "block" },
    { text: "The actual reply.", kind: "final" },
  ]);
  const synthesized = ttsMocks.maybeApplyTtsToPayload.mock.calls.map(([params]) => params);
  const speech = (kind: string, text: string) =>
    expect.objectContaining({ kind, payload: expect.objectContaining({ text }) });
  expect(synthesized).toEqual([
    ...(spoken ? [speech("block", heldBlockText)] : []),
    speech("final", "The actual reply."),
  ]);
});

it("dispatchReplyFromConfig sends the answer once when the channel held it from a media block", async () => {
  installCaptionedVoiceTestPlugin("telegram");
  ttsMocks.state.synthesizeFinalAudio = true;
  const answer = { text: "Here is the chart.", mediaUrl: heldBlockMedia };
  const delivered: Array<{ text?: string; kind: string }> = [];
  const dispatcher = createReplyDispatcher({
    deliver: async (payload, { kind }) => {
      delivered.push({ text: payload.text, kind });
      return { visibleReplySent: kind === "final" || !payload.text };
    },
  });
  await dispatchReplyFromConfig({
    ctx: buildTestCtx({ Provider: "telegram", Surface: "telegram" }),
    cfg: { tts: { auto: "always" } },
    dispatcher,
    replyOptions: { blockRepliesJoinFinalReply: () => false },
    replyResolver: async (_ctx, opts) => {
      const pipeline = blockPipeline(opts);
      try {
        pipeline.enqueue(answer);
        await pipeline.flush({ force: true });
        const { replyPayloads } = await buildReplyPayloads({
          payloads: [{ ...answer }],
          blockStreamingEnabled: true,
          blockReplyPipeline: pipeline,
          replyToMode: "off",
        });
        return replyPayloads;
      } finally {
        pipeline.stop();
      }
    },
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();
  expect(delivered.filter(({ kind }) => kind === "final")).toEqual([
    { text: answer.text, kind: "final" },
  ]);
});

it("settles retained followup streams before external cleanup", async () => {
  let retained: GetReplyOptions | undefined;
  const delivered: string[] = [];
  const settled: string[] = [];
  const dispatcher = createReplyDispatcher({
    deliver: async (payload) => {
      if (payload.text) {
        delivered.push(payload.text);
      }
    },
  });
  await dispatchReplyFromConfig({
    ctx: buildTestCtx({ Provider: "qa-channel", Surface: "qa-channel" }),
    cfg: emptyConfig,
    dispatcher,
    replyOptions: {
      onQueuedFollowupSettled: () => {
        settled.push(delivered.join(""));
      },
    },
    replyResolver: async (_ctx, opts) => {
      retained = opts;
      return { text: "initial" };
    },
  });
  dispatcher.markComplete();
  await dispatcher.waitForIdle();
  for (const text of ["See [", "Intro [[tts:text]]hidden[", "After ["]) {
    await retained?.onBlockReply?.({ text });
    await dispatcher.waitForIdle();
    await retained?.onQueuedFollowupSettled?.();
  }
  expect(delivered.join("")).toBe("initialSee [Intro After [");
  expect(settled).toEqual(["initialSee [", "initialSee [Intro ", "initialSee [Intro After ["]);
});

describe("source completion", () => {
  afterEach(() => vi.restoreAllMocks());
  const tempDirs = useSessionStoreTempDirs(afterEach, "openclaw-source-completion-");

  // Hold parser output fixed to isolate source accounting.
  function mockBufferedBracket(onSuffix?: () => void) {
    let buffered = false;
    vi.spyOn(directives, "createTtsDirectiveTextStreamCleaner").mockReturnValue({
      push: (text) => {
        buffered = text === "See [";
        if (!buffered) {
          onSuffix?.();
        }
        return buffered ? "See " : text;
      },
      hasBufferedDirectiveText: () => buffered,
      pendingFenceLine: () => undefined,
      flush: () => "[",
    });
  }

  const fencedFirst = "```ts\nconst x = \n```";
  const fencedSecond = "```ts\n1;\n```";
  const fencedSource = "```ts\nconst x = 1;\n```";

  type Failure = "before-send" | "ambiguous" | "pending";

  type Scenario = {
    prefix?: Failure;
    suffix?: Failure;
    media?: boolean;
    priorBracket?: boolean;
    finalMedia?: boolean;
    prepared?: boolean;
    fenced?: boolean;
  };
  it.each<[string, Scenario, string[], number]>([
    ["successful suffix", { prepared: true }, ["See ", "["], 1],
    [
      "failed suffix after wrapped code",
      { fenced: true, suffix: "before-send" },
      [fencedFirst, fencedSecond, "See ", `${fencedSource}\n\nSee [`],
      1,
    ],
    ["pending prefix with final-only media", { prefix: "pending", finalMedia: true }, [], 0],
    [
      "ambiguous prefix with final-only media",
      { prefix: "ambiguous", prepared: true, finalMedia: true },
      ["See "],
      0,
    ],
    ["failed suffix with sent media", { suffix: "before-send", media: true }, ["See ", "["], 1],
    [
      "failed suffix after an unrelated bracket",
      { suffix: "before-send", priorBracket: true },
      ["[", "See ", "["],
      1,
    ],
  ])(
    "settles %s after producer filtering",
    async (_name, scenario, expected, suffixCallsExpected) => {
      const actualSessions = scenario.prepared
        ? await vi.importActual<typeof import("../../config/sessions/session-accessor.js")>(
            "../../config/sessions/session-accessor.js",
          )
        : undefined;
      const storePath = path.join(tempDirs.make(), "sessions.json");
      const preparedScope = actualSessions
        ? { storePath, sessionKey: "agent:main:discord:direct:source-completion" }
        : undefined;
      if (actualSessions) {
        const actorScope = await import("../../config/sessions/session-actor-scope.js");
        const actualActorScope = await vi.importActual<
          typeof import("../../config/sessions/session-actor-scope.js")
        >("../../config/sessions/session-actor-scope.js");
        vi.spyOn(actorScope, "withSessionActor").mockImplementation(
          actualActorScope.withSessionActor,
        );
        const sessionAccessors = await import("../../config/sessions/session-accessor.js");
        const patch = actualSessions.patchSessionEntryCore;
        vi.spyOn(sessionAccessors, "patchSessionEntryCore").mockImplementation((...args) =>
          patch(...args),
        );
        const sqliteEntries =
          await import("../../config/sessions/session-accessor.sqlite-entry.js");
        const actualSqliteEntries = await vi.importActual<
          typeof import("../../config/sessions/session-accessor.sqlite-entry.js")
        >("../../config/sessions/session-accessor.sqlite-entry.js");
        vi.spyOn(sqliteEntries, "applySessionEntryOperation").mockImplementation(
          actualSqliteEntries.applySessionEntryOperation,
        );
      }
      mockBufferedBracket();
      const delivered: ReplyPayload[] = [];
      let suffixCalls = 0;
      let sourceStarted = false;
      const dispatcher = createReplyDispatcher({
        deliver: async (payload, { kind }) => {
          const suffix = sourceStarted && kind === "block" && payload.text === "[";
          if (suffix) {
            suffixCalls++;
          }
          const failure =
            kind === "block" && payload.text === "See "
              ? scenario.prefix
              : suffix
                ? scenario.suffix
                : undefined;
          if (failure === "before-send") {
            throw new PlatformMessageNotDispatchedError("fragment was not sent", {
              cause: undefined,
            });
          }
          if (failure === "pending") {
            return {
              visibleReplySent: false,
              suppression: { reason: "adapter_returned_no_identity" },
            };
          }
          delivered.push(payload);
          if (failure === "ambiguous") {
            if (scenario.prepared) {
              return { visibleReplySent: true, ambiguous: true };
            }
            throw new Error("acknowledgement lost after sending");
          }
          return undefined;
        },
      });
      const source: ReplyPayload = {
        text: "See [",
        ...(scenario.media ? { mediaUrl: "https://example.com/image.png" } : {}),
      };
      const result = await dispatchReplyFromConfig({
        ctx: buildTestCtx({ Provider: "qa-channel", Surface: "qa-channel" }),
        cfg: emptyConfig,
        dispatcher,
        replyResolver: async (_ctx, options) => {
          if (scenario.priorBracket) {
            await options?.onBlockReply?.({ text: "[" });
            await dispatcher.waitForIdle();
          }
          sourceStarted = true;
          const pipeline = blockPipeline(options);
          try {
            if (scenario.fenced) {
              pipeline.enqueue(
                setReplyPayloadMetadata(
                  { text: fencedFirst },
                  { blockSourceText: "```ts\nconst x = " },
                ),
              );
              pipeline.enqueue(
                setReplyPayloadMetadata({ text: fencedSecond }, { blockSourceText: "1;\n```" }),
              );
            }
            pipeline.enqueue(source);
            await pipeline.flush({ force: true });
            if (!scenario.prefix) {
              expect(delivered.at(-1)).toMatchObject({
                text: "See ",
                ...(scenario.media ? { mediaUrl: source.mediaUrl } : {}),
              });
            }
            const finalPayload = {
              ...source,
              text: scenario.fenced ? `${fencedSource}\n\nSee [` : source.text,
              ...(scenario.finalMedia ? { mediaUrl: "https://example.com/final.opus" } : {}),
            };
            if (scenario.finalMedia) {
              setReplyPayloadMetadata(finalPayload, {
                pendingFinalDeliveryCompletion: {
                  deliveryId: "source-delivery",
                  intentId: "source-intent",
                  sessionId: "session-1",
                  sessionKey: "agent:main:main",
                  storePath,
                },
              });
            }
            const { replyPayloads } = await buildReplyPayloads({
              payloads: [finalPayload],

              blockStreamingEnabled: true,
              blockReplyPipeline: pipeline,
              replyToMode: "off",
            });
            if (actualSessions && preparedScope) {
              setReplyPayloadMetadata(expectDefined(replyPayloads[0], "retained final"), {
                pendingFinalDeliveryCompletion: {
                  ...preparedScope,
                  sessionId: "source-session",
                  intentId: "source-intent",
                  deliveryId: "source-delivery",
                },
              });
              await actualSessions.replaceSessionEntry(
                preparedScope,
                pendingFinalSessionEntry(
                  {
                    sessionId: "source-session",
                    intentId: "source-intent",
                    deliveryId: "source-delivery",
                  },
                  "See [",
                ),
              );
              expect(
                actualSessions.loadSessionEntry(preparedScope)?.pendingFinalDelivery?.deliveries,
              ).toEqual([{ id: "source-delivery", state: "prepared" }]);
            }
            await options?.onBlockReply?.({ text: "[" });
            return replyPayloads;
          } finally {
            pipeline.stop();
          }
        },
      });
      dispatcher.markComplete();
      await dispatcher.waitForIdle();
      if (actualSessions && preparedScope) {
        const pending = actualSessions.loadSessionEntry(preparedScope)?.pendingFinalDelivery;
        if (scenario.prefix === "ambiguous") {
          expect(pending?.deliveries).toEqual([{ id: "source-delivery", state: "unknown" }]);
        } else {
          expect(pending).toBeUndefined();
        }
      }
      expect(delivered.flatMap((payload) => payload.text ?? [])).toEqual(expected);
      expect(suffixCalls).toBe(suffixCallsExpected);
      if (scenario.media) {
        expect(delivered.filter((payload) => payload.mediaUrl === source.mediaUrl)).toHaveLength(1);
      }
      if (scenario.finalMedia) {
        expect(delivered).toHaveLength(expected.length + 1);
        const media = delivered.filter(
          (payload) => payload.mediaUrl === "https://example.com/final.opus",
        );
        expect(media).toHaveLength(1);
        expect(result.queuedFinal).toBe(true);
        expect(
          getReplyPayloadMetadata(expectDefined(media[0], "final media"))
            ?.pendingFinalDeliveryCompletion,
        ).toBeUndefined();
      }
    },
  );

  it("dispatchReplyFromConfig reserves a source before concurrent fragment preparation", async () => {
    const prefixPreparing = createDeferred();
    const suffixParsed = createDeferred();
    const releasePrefix = createDeferred();
    mockBufferedBracket(() => suffixParsed.resolve());
    ttsMocks.maybeApplyTtsToPayload.mockImplementation(async (input: unknown) => {
      const { payload, kind } = input as { payload: ReplyPayload; kind: string };
      if (kind === "block" && payload.text === "See ") {
        prefixPreparing.resolve();
        await releasePrefix.promise;
      }
      return payload;
    });
    const delivered: string[] = [];
    const attempted: string[] = [];
    const dispatcher = createReplyDispatcher({
      deliver: async (payload, { kind }) => {
        if (payload.text) {
          attempted.push(payload.text);
        }
        if (kind === "block" && payload.text === "See ") {
          throw new PlatformMessageNotDispatchedError("prefix was not sent", { cause: undefined });
        }
        if (payload.text) {
          delivered.push(payload.text);
        }
      },
    });
    await dispatchReplyFromConfig({
      ctx: buildTestCtx({ Provider: "qa-channel", Surface: "qa-channel" }),
      cfg: emptyConfig,
      dispatcher,
      replyResolver: async (_ctx, options) => {
        const pipeline = blockPipeline(options);
        try {
          pipeline.enqueue({ text: "See [" });
          const prefix = pipeline.flush({ force: true });
          await prefixPreparing.promise;
          const suffix = options?.onBlockReply?.({ text: "[" });
          await suffixParsed.promise;
          await nextEventLoopTurn();
          expect(attempted).toEqual([]);
          releasePrefix.resolve();
          await Promise.all([prefix, suffix]);
          const { replyPayloads } = await buildReplyPayloads({
            payloads: [{ text: "See [" }],

            blockStreamingEnabled: true,
            blockReplyPipeline: pipeline,
            replyToMode: "off",
          });
          return replyPayloads;
        } finally {
          releasePrefix.resolve();
          pipeline.stop();
        }
      },
    });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();
    expect(attempted).toEqual(["See ", "See ["]);
    expect(delivered).toEqual(["See ["]);
  });
});
