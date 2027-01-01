import { setImmediate as nextTurn } from "node:timers/promises";
import { createTestInboundDebounceFlush } from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { draftReplySession } from "../draft-message-boundaries.js";
import { requireSlackMessageEvent, type SlackMessageEvent } from "../types.js";
import { resolveSlackMessageText } from "./block-text.js";
import { resolveSlackIngressTurnLifecycle } from "./ingress.js";
import {
  attachBoltIngress,
  createReceiverEvent,
  type SlackIngressQueue,
  withQueue,
} from "./ingress.test-support.js";
import type { SlackMediaPreparation } from "./media-types.js";
import * as mediaRuntime from "./media.runtime.js";
import * as dedupe from "./message-dispatch-dedupe.js";
import { buildSlackDebounceKey } from "./message-handler/debounce-key.js";
import { resolveSlackMessageContent } from "./message-handler/prepare-content.js";
import { createInboundSlackTestContext } from "./message-handler/prepare.test-helpers.js";
import type { PreparedSlackMessage } from "./message-handler/types.js";
import * as sessionRuns from "./session-run-targets.js";

type HandlerParams = Parameters<typeof createSlackMessageHandler>[0];
type DispatchReplayGuard = ReturnType<typeof dedupe.createSlackMessageDispatchReplayGuard>;

function makeMessage(
  ts: string,
  text = "hello",
  overrides: Partial<SlackMessageEvent> = {},
): SlackMessageEvent {
  return { type: "message", channel: "C111", user: "U111", ts, text, ...overrides };
}

function expectPrepared(
  message: Partial<SlackMessageEvent> | undefined,
  opts: Record<string, unknown>,
) {
  expect(prepareMock).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      ...(message ? { message: expect.objectContaining(message) } : {}),
      opts: expect.objectContaining(opts),
    }),
  );
}

function queuedEntries() {
  return enqueueMock.mock.calls.map(([entry]) => entry);
}

function testHandler({ cfg, rememberSlackChannelType, ...params }: HandlerOverrides = {}) {
  const handler = createSlackMessageHandler({
    ...params,
    ctx: params.ctx ?? createContext({ cfg, rememberSlackChannelType }),
  });
  return (message: SlackMessageEvent, opts: Partial<Parameters<typeof handler>[1]> = {}) =>
    handler(message, { source: "message", ...opts });
}

function expectUncalled(...mocks: unknown[]) {
  for (const mock of mocks) {
    expect(mock).not.toHaveBeenCalled();
  }
}

function makeClaim(key: string) {
  return { keys: [key] as const, commit: vi.fn(async () => true), release: vi.fn() };
}

function mockReplayGuard(guard: Partial<DispatchReplayGuard>) {
  vi.spyOn(dedupe, "createSlackMessageDispatchReplayGuard").mockReturnValueOnce(
    guard as DispatchReplayGuard,
  );
}

async function prepareTextBatch(params: Parameters<typeof prepareMock>[0]) {
  assert(params);
  const content = await resolveSlackMessageContent({
    message: params.message,
    isThreadReply: false,
    threadStarter: null,
    isBotMessage: false,
    botToken: "xoxb-fixture",
    mediaLimit: createInboundSlackTestContext({ cfg: {} }).mediaLimit,
    preparedMedia: params.opts.preparedMedia,
  });
  assert(content);
  return {
    ...content,
    message: params.message,
    replyToMode: "all" as const,
    isDirectMessage: true,
    ctxPayload: {
      BodyForAgent: content.rawBody,
      MessageSid: params.message.ts,
      MessageThreadId: params.message.ts,
      ...(content.effectiveDirectMedia ? { media: content.effectiveDirectMedia } : {}),
    },
    route: { sessionKey: "shared" },
  };
}

const debouncedConfig = { messages: { inbound: { debounceMs: 10 } } };
const thinkingConfig = (thinkingDefault: "max" | "high" | "ultra"): OpenClawConfig => ({
  agents: { defaults: { thinkingDefault } },
});
const lifecycle = () => ({
  admission: "exclusive" as const,
  abortSignal: new AbortController().signal,
  onAdopted: vi.fn(),
  onDeferred: vi.fn(),
  onAbandoned: vi.fn(),
});

const { createChannelInboundDebouncer: createRealDebouncer } = await vi.importActual<
  typeof import("openclaw/plugin-sdk/channel-inbound")
>("openclaw/plugin-sdk/channel-inbound");
let useRealDebouncer: DebouncerFactory | undefined;
const enqueueMock = vi.fn(async (_entry: Record<string, unknown>) => {});
const flushKeyMock = vi.fn(async (_key: string) => {});
type DebouncerFactory =
  typeof import("openclaw/plugin-sdk/channel-inbound").createChannelInboundDebouncer<
    Record<string, unknown>
  >;
const onFlushCallbacks: Array<Parameters<DebouncerFactory>[0]["onFlush"]> = [];
const prepareMock = vi.fn(
  async (_params?: {
    message: SlackMessageEvent;
    ctx: HandlerParams["ctx"];
    opts: { onVisibleDrop?: () => void; preparedMedia?: SlackMediaPreparation };
  }): Promise<{
    ctxPayload: Record<string, unknown>;
    route?: { sessionKey: string };
  } | null> => ({ ctxPayload: {} }),
);
const dispatchMock = vi.fn(async (_prepared: PreparedSlackMessage) => {});
const resolveThreadTsMock = vi.fn(async ({ message }: { message: Record<string, unknown> }) => ({
  ...message,
}));
const { createSlackRuntimeContextReader } = await import("./runtime-policy.js");
const { createSlackMessageHandler } = await import("./message-handler.js");

vi.mock("openclaw/plugin-sdk/channel-inbound", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/channel-inbound")>(
    "openclaw/plugin-sdk/channel-inbound",
  );
  return {
    ...actual,
    createChannelInboundDebouncer: (
      params: Parameters<typeof actual.createChannelInboundDebouncer<Record<string, unknown>>>[0],
    ) => {
      onFlushCallbacks.push(params.onFlush);
      if (useRealDebouncer) {
        return useRealDebouncer(params);
      }
      return {
        debounceMs: 10,
        debouncer: {
          enqueue: (entry: Record<string, unknown>) => enqueueMock(entry),
          flushKey: (key: string) => flushKeyMock(key),
          cancelKey: () => false,
          drain: async () => {},
        },
      };
    },
    shouldDebounceTextInbound: ({ hasMedia }: { hasMedia?: boolean }) => !hasMedia,
  };
});

vi.mock("./thread-resolution.js", () => ({
  createSlackThreadTsResolver: () => ({
    resolve: (entry: { message: Record<string, unknown> }) => resolveThreadTsMock(entry),
  }),
}));

function runOnFlush(entries = queuedEntries()): Promise<void> {
  const flush = onFlushCallbacks[0]?.(entries, createTestInboundDebounceFlush);
  if (!flush) {
    throw new Error("Slack inbound debounce callback missing");
  }
  return flush.completion;
}

// mock-isolation: Exercise debounce and adoption dispatch without a real agent run or channel send.
vi.mock("./message-handler/pipeline.runtime.js", () => ({
  prepareSlackMessage: prepareMock,
  dispatchPreparedSlackMessage: dispatchMock,
}));

type HandlerOverrides = Partial<HandlerParams> & {
  cfg?: OpenClawConfig;
  rememberSlackChannelType?: HandlerParams["ctx"]["rememberSlackChannelType"];
};

function createContext(overrides?: HandlerOverrides) {
  const ctx = {
    installationIdentity: { kind: "degraded", reason: "auth_test_failed" },
    cfg: overrides?.cfg ?? {},
    accountId: "default",
    app: { client: {} },
    runtime: {},
    isSlackAgentView: async () => false,
    rememberSlackChannelType: (
      channel: string | null | undefined,
      channelType: string | null | undefined,
    ) => overrides?.rememberSlackChannelType?.(channel, channelType),
  } as HandlerParams["ctx"];
  ctx.readRuntimeContext = createSlackRuntimeContextReader(ctx, "synthetic-lookup");
  return ctx;
}

function attachDurableDms(queue: SlackIngressQueue) {
  const pending: Array<{ ts: string | undefined; flush: () => void }> = [];
  let manual = true;
  useRealDebouncer = (params) => {
    const result = createRealDebouncer(params);
    const { enqueue, flushKey } = result.debouncer;
    result.debouncer.enqueue = (entry) => {
      if (!manual || !result.debouncer.shouldBuffer(entry)) {
        return enqueue(entry);
      }
      using timer = vi.spyOn(globalThis, "setTimeout");
      const queued = enqueue(entry);
      const timeout = timer.mock.results[0];
      if (timeout?.type === "return") {
        clearTimeout(timeout.value);
        const key = params.buildKey(entry)!;
        pending.push({
          ts: requireSlackMessageEvent(entry.message).ts,
          flush: () => void flushKey(key),
        });
      }
      return queued;
    };
    return result;
  };
  const waitForBuffered = (...timestamps: string[]) =>
    vi.waitFor(() => expect(pending.map(({ ts }) => ts)).toEqual(timestamps));
  const flushPending = () => pending.splice(0).forEach(({ flush }) => flush());
  const flush = async (...timestamps: string[]) => {
    await waitForBuffered(...timestamps);
    flushPending();
  };
  const ctx = createContext({ cfg: debouncedConfig });
  const handler = testHandler({ ctx });
  const { app, ingress, receive } = attachBoltIngress(queue);
  app.event("message", async ({ event, context }) => {
    if ("subtype" in event && event.subtype === "message_deleted") {
      return;
    }
    await handler(event as SlackMessageEvent, {
      awaitDispatch: true,
      turnAdoptionLifecycle: resolveSlackIngressTurnLifecycle(context) ?? undefined,
    });
  });
  const receiveDm = (id: string, ts: string, overrides: Partial<SlackMessageEvent> = {}) => {
    const envelope = createReceiverEvent(id);
    envelope.body.event = makeMessage(ts, id, {
      channel: "D_TEST",
      channel_type: "im",
      user: "U_TEST",
      ...overrides,
    });
    return receive(envelope);
  };
  return {
    ctx,
    app,
    ingress,
    receive,
    receiveDm,
    queue,
    handler,
    flush,
    waitForBuffered,
    resumeTimers: () => {
      manual = false;
      flushPending();
    },
  };
}

async function withDurableDms(
  run: (fixture: ReturnType<typeof attachDurableDms>) => Promise<void>,
) {
  await withQueue(async (queue) => {
    const fixture = attachDurableDms(queue);
    fixture.ingress.start();
    try {
      await run(fixture);
    } finally {
      fixture.resumeTimers();
      for (const [turn] of dispatchMock.mock.calls) {
        await turn.turnAdoptionLifecycle?.onAbandoned?.();
      }
      await fixture.ingress.stop();
    }
  });
}

describe("createSlackMessageHandler", () => {
  beforeEach(() => {
    useRealDebouncer = undefined;
    clearRuntimeConfigSnapshot();
    enqueueMock.mockClear();
    flushKeyMock.mockClear();
    onFlushCallbacks.length = 0;
    prepareMock.mockReset();
    dispatchMock.mockReset();
    resolveThreadTsMock.mockClear();
  });

  afterEach(clearRuntimeConfigSnapshot);
  afterEach(() => vi.restoreAllMocks());

  it.each([
    "ordinary",
    "channel-thread",
    "agent-roots",
    "agent-followups",
    "agent-contexts",
    "agent-context-cleared",
  ])("preserves conversation boundaries when buffering durable messages (%s)", async (scenario) => {
    await withDurableDms(async ({ ctx, flush, ingress, receiveDm, queue }) => {
      ctx.isSlackAgentView = async () => scenario.startsWith("agent-");
      const separateRoots = scenario === "agent-roots";
      const separateContexts = scenario.startsWith("agent-context");
      const separateTurns = separateRoots || separateContexts;
      prepareMock.mockImplementation(async (params) => ({
        ctxPayload: {},
        route: { sessionKey: separateRoots ? `thread:${params?.message.ts}` : "shared" },
      }));
      dispatchMock.mockImplementation(async ({ turnAdoptionLifecycle }) => {
        turnAdoptionLifecycle?.onDeferred?.();
      });
      const thread =
        scenario === "channel-thread"
          ? { channel: "C_TEST", channel_type: "channel" as const, thread_ts: "0.9" }
          : scenario === "agent-followups" || separateContexts
            ? { thread_ts: "0.9", parent_user_id: "U_TEST" }
            : {};
      const firstContext =
        thread.thread_ts && scenario.startsWith("agent-")
          ? { entities: [{ type: "slack#/types/channel_id", value: "C_FIRST" }] }
          : undefined;
      const secondContext =
        scenario === "agent-contexts"
          ? { entities: [{ type: "slack#/types/channel_id", value: "C_SECOND" }] }
          : scenario === "agent-context-cleared"
            ? undefined
            : firstContext;
      await receiveDm("first", "1.0", { ...thread, app_context: firstContext });
      await receiveDm("second", "1.1", { ...thread, app_context: secondContext });
      await flush("1.0", "1.1");
      await ingress.waitForIdle();
      expect(prepareMock.mock.calls.map(([params]) => params?.message.text)).toEqual(
        separateTurns ? ["first", "second"] : ["first\nsecond"],
      );
      if (firstContext) {
        expect(prepareMock.mock.calls.map(([params]) => params?.message.app_context)).toEqual(
          separateTurns ? [firstContext, secondContext] : [firstContext],
        );
      }
      if (!separateTurns) {
        expectPrepared({ text: "first\nsecond", ...thread }, { sourceMessageIds: ["1.0", "1.1"] });
      }
      expect((await queue.listClaims()).map((row) => row.id).toSorted()).toEqual([
        "first",
        "second",
      ]);
      expect(dispatchMock).toHaveBeenCalledTimes(separateTurns ? 2 : 1);
      for (const [turn] of dispatchMock.mock.calls) {
        await turn.turnAdoptionLifecycle!.onAdopted();
      }
      expect([await queue.listClaims(), await queue.listPending()]).toEqual([[], []]);
    });
  });

  it.each([
    [0, "file"],
    [1, "file"],
    [2, "file"],
    ["all", "file"],
    [1, "shared-file"],
    [1, "image"],
    [0, "image"],
    [1, "image-present"],
  ] as const)(
    "keeps a queued batch's survivors in place after deleting %s (%s)",
    async (deleted, media) => {
      await withDurableDms(async ({ flush, receive, receiveDm, queue }) => {
        const queued: PreparedSlackMessage[] = [];
        const texts = ["first", "middle", "last"];
        const missingFile = { id: "F12345678", name: "missing.pdf", mimetype: "application/pdf" };
        if (media === "image") {
          vi.spyOn(mediaRuntime, "saveRemoteMedia").mockRejectedValue(new Error("HTTP 404"));
        } else if (media === "image-present") {
          vi.spyOn(mediaRuntime, "saveRemoteMedia").mockResolvedValue({
            id: "saved-image",
            path: "proof-image.png",
            size: 128,
            contentType: "image/png",
            fileName: "proof-image.png",
          });
        }
        const timestamps = ["1.0", "1.1", "1.2"];
        prepareMock.mockImplementation(prepareTextBatch);
        dispatchMock.mockImplementation(async (prepared) => {
          prepared.turnAdoptionLifecycle?.onDeferred?.();
          queued.push(prepared);
        });
        try {
          for (const [index, text] of texts.entries()) {
            await receiveDm(text, timestamps[index]!, {
              text,
              ...(index === 0 || (index === 2 && media === "shared-file")
                ? {
                    attachments: [
                      {
                        is_share: true,
                        ...(media.startsWith("image")
                          ? { image_url: "https://files.slack.com/missing.png" }
                          : { files: [missingFile] }),
                      },
                    ],
                  }
                : {}),
            });
          }
          await flush(...timestamps);
          await vi.waitFor(() => expect(queued).toHaveLength(1));
          await receiveDm("later", "2.0", { text: "later" });
          await flush("2.0");
          await vi.waitFor(() => expect(queued).toHaveLength(2));
          for (const [index, ts] of timestamps.entries()) {
            if (deleted !== "all" && index !== deleted) {
              continue;
            }
            const notification = createReceiverEvent("delete-" + index);
            notification.body.event = {
              type: "message",
              subtype: "message_deleted",
              channel: "D_TEST",
              deleted_ts: ts,
            };
            await receive(notification);
            await vi.waitFor(async () =>
              expect((await queue.listClaims()).some((row) => row.id === texts[index])).toBe(false),
            );
          }
          const delivered: string[] = [];
          for (const turn of queued) {
            const turnLifecycle = turn.turnAdoptionLifecycle!;
            if (turnLifecycle.abortSignal?.aborted) {
              await turnLifecycle.onAbandoned?.();
              continue;
            }
            const legacyRead = async (): Promise<string | undefined> =>
              turnLifecycle.queuedMessage?.read(new AbortController().signal);
            const body = (await legacyRead()) ?? turn.ctxPayload.BodyForAgent!;
            if (turn === queued[0]) {
              const latest = timestamps.findLast((_, index) => index !== deleted);
              expect(turnLifecycle.readQueuedReplyTarget?.()).toEqual({
                messageId: latest,
                threadId: latest,
                replyToId: undefined,
                promptThreadId: latest,
                timestamp: Math.round(Number(latest) * 1000),
              });
            }
            await turnLifecycle.onAdopted();
            delivered.push(body);
          }
          const survivors = texts.filter((_, index) => deleted !== "all" && index !== deleted);
          let expected = survivors.join("\n");
          if (
            survivors.includes("first") ||
            (media === "shared-file" && survivors.includes("last"))
          ) {
            if (media === "image-present") {
              expected += "\n[Forwarded image: proof-image.png]";
            } else {
              if (media !== "image") {
                expected +=
                  "\n[Slack file: missing.pdf (application/pdf, fileId: F12345678) unavailable (no private download URL)]";
              }
              expected += "\n\n[slack attachment unavailable]";
            }
          }
          expect(delivered).toEqual([...(survivors.length ? [expected] : []), "later"]);
          expect([await queue.listClaims(), await queue.listPending()]).toEqual([[], []]);
        } finally {
          dispatchMock.mockImplementation(async (prepared) => {
            await prepared.turnAdoptionLifecycle?.onAdopted();
          });
        }
      });
    },
  );

  it.each([
    ["buffered", 0],
    ["buffered", 2],
    ["preparing", 0],
    ["preparing", 2],
  ] as const)("assembles surviving entries after %s deletion of %s", async (phase, deleted) => {
    await withDurableDms(async ({ flush, receive, receiveDm, queue }) => {
      const texts = ["first", "middle", "last"];
      const timestamps = ["3.0", "3.1", "3.2"];
      const delivered: Array<{ text?: string; messageId?: string; sourceIds?: unknown }> = [];
      const remove = async () => {
        const notification = createReceiverEvent("delete-before-assembly");
        notification.body.event = {
          type: "message",
          subtype: "message_deleted",
          channel: "D_TEST",
          deleted_ts: timestamps[deleted]!,
        };
        await receive(notification);
        await vi.waitFor(async () =>
          expect((await queue.listClaims()).some((row) => row.id === texts[deleted])).toBe(false),
        );
      };
      let removed = false;
      prepareMock.mockImplementation(async (params) => {
        if (phase === "preparing" && !removed) {
          removed = true;
          await remove();
        }
        return prepareTextBatch(params);
      });
      dispatchMock.mockImplementation(async (turn) => {
        await turn.turnAdoptionLifecycle?.onAdopted();
        delivered.push({
          text: turn.ctxPayload.BodyForAgent,
          messageId: turn.ctxPayload.MessageSid,
          sourceIds: turn.ctxPayload.MessageSids,
        });
      });
      for (const [index, text] of texts.entries()) {
        await receiveDm(text, timestamps[index]!, { text });
      }
      if (phase === "buffered") {
        await vi.waitFor(async () => expect(await queue.listClaims()).toHaveLength(3));
        await remove();
      }
      await flush(...timestamps);
      await vi.waitFor(() => expect(delivered).toHaveLength(1));
      const remaining = texts.filter((_, index) => index !== deleted);
      const sourceIds = timestamps.filter((_, index) => index !== deleted);
      expect(delivered).toEqual([
        { text: remaining.join("\n"), messageId: sourceIds.at(-1), sourceIds },
      ]);
      expect([await queue.listClaims(), await queue.listPending()]).toEqual([[], []]);
    });
  });

  it.for([0, 1])(
    "keeps the session reservation when waiting member %s is deleted",
    async (deleted) => {
      await withDurableDms(async ({ flush, ingress, receive, receiveDm, queue }) => {
        const parentStarted = createDeferred<void>();
        const releaseParent = createDeferred<void>();
        const rebuilding = createDeferred<void>();
        const mediaPrepared = createDeferred<void>();
        const releaseRebuild = createDeferred<void>();
        const laterDelivered = createDeferred<void>();
        const texts = ["first", "last"];
        const timestamps = ["3.0", "3.1"];
        const survivor = texts[1 - deleted]!;
        const saved = vi
          .spyOn(mediaRuntime, "saveRemoteMedia")
          .mockResolvedValueOnce({
            id: "prepared-image",
            path: "prepared-image.png",
            size: 128,
            contentType: "image/png",
            fileName: "prepared-image.png",
          })
          .mockRejectedValue(new Error("HTTP 403"));
        const delivered: Array<{
          text?: string;
          id?: string;
          mediaPaths?: (string | undefined)[];
        }> = [];
        prepareMock.mockImplementation(async (params) => {
          const prepared = await prepareTextBatch(params);
          if (params?.message.text === texts.join("\n")) {
            mediaPrepared.resolve();
          }
          if (params?.message.text === survivor) {
            rebuilding.resolve();
            await releaseRebuild.promise;
          }
          return prepared;
        });
        dispatchMock.mockImplementation(async (turn) => {
          if (turn.ctxPayload.BodyForAgent === "slow") {
            parentStarted.resolve();
            await releaseParent.promise;
          }
          await turn.turnAdoptionLifecycle?.onAdopted();
          delivered.push({
            text: turn.ctxPayload.BodyForAgent,
            id: turn.ctxPayload.MessageSid,
            ...(turn.ctxPayload.media?.length
              ? { mediaPaths: turn.ctxPayload.media.map((item) => item.path) }
              : {}),
          });
          if (turn.ctxPayload.BodyForAgent === "later") {
            laterDelivered.resolve();
          }
        });
        try {
          await receiveDm("slow", "2.0", { thread_ts: "1.0" });
          await flush("2.0");
          await parentStarted.promise;
          await receiveDm("first", timestamps[0]!, {
            attachments: [{ is_share: true, image_url: "https://files.slack.com/prepared.png" }],
          });
          await receiveDm("last", timestamps[1]!);
          await flush(...timestamps);
          await vi.waitFor(() => expect(prepareMock).toHaveBeenCalledTimes(2));
          await mediaPrepared.promise;
          await receiveDm("later", "4.0", { thread_ts: "1.1" });
          await flush("4.0");
          await vi.waitFor(() => expect(prepareMock).toHaveBeenCalledTimes(3));
          const notification = createReceiverEvent("delete-session-waiter");
          notification.body.event = {
            type: "message",
            subtype: "message_deleted",
            channel: "D_TEST",
            deleted_ts: timestamps[deleted]!,
          };
          await receive(notification);
          await vi.waitFor(async () =>
            expect((await queue.listClaims()).some((row) => row.id === texts[deleted])).toBe(false),
          );
          releaseParent.resolve();
          await Promise.race([rebuilding.promise, laterDelivered.promise]);
          expect(delivered).toEqual([{ text: "slow", id: "2.0" }]);
        } finally {
          releaseParent.resolve();
          releaseRebuild.resolve();
        }
        await ingress.waitForIdle();
        expect(delivered).toEqual([
          { text: "slow", id: "2.0" },
          {
            text: deleted === 1 ? "first\n[Forwarded image: prepared-image.png]" : survivor,
            id: timestamps[1 - deleted],
            ...(deleted === 1 ? { mediaPaths: ["prepared-image.png"] } : {}),
          },
          { text: "later", id: "4.0" },
        ]);
        expect([await queue.listClaims(), await queue.listPending()]).toEqual([[], []]);
        expect(saved).toHaveBeenCalledOnce();
      });
    },
  );

  it("keeps a buffered survivor ahead of a later immediate thread", async () => {
    await withDurableDms(async ({ flush, waitForBuffered, ingress, receive, receiveDm, queue }) => {
      const delivered: string[] = [];
      prepareMock.mockImplementation(async (params) => {
        assert(params);
        return {
          ctxPayload: { BodyForAgent: params.message.text },
          route: { sessionKey: "shared" },
        };
      });
      dispatchMock.mockImplementation(async (turn) => {
        await turn.turnAdoptionLifecycle?.onAdopted();
        delivered.push(turn.ctxPayload.BodyForAgent!);
      });
      await receiveDm("first", "3.0");
      await receiveDm("last", "3.1");
      await waitForBuffered("3.0", "3.1");
      const notification = createReceiverEvent("delete-buffered-last");
      notification.body.event = {
        type: "message",
        subtype: "message_deleted",
        channel: "D_TEST",
        deleted_ts: "3.1",
      };
      await receive(notification);
      await vi.waitFor(async () =>
        expect((await queue.listClaims()).some((row) => row.id === "last")).toBe(false),
      );
      await receiveDm("later", "4.0", { thread_ts: "2.0", files: [{ id: "F23456789" }] });
      await vi.waitFor(async () =>
        expect(
          delivered.includes("later") ||
            [...(await queue.listClaims()), ...(await queue.listPending())].some(
              (row) => row.id === "later",
            ),
        ).toBe(true),
      );
      await nextTurn();
      expect(delivered).toEqual([]);
      await flush("3.0", "3.1");
      await ingress.waitForIdle();
      expect(delivered).toEqual(["first", "later"]);
      expect([await queue.listClaims(), await queue.listPending()]).toEqual([[], []]);
    });
  });

  it.each(["D", "C"])("retries message batches before migrations (%s)", async (prefix) => {
    const now = Date.now.bind(Date);
    let clockOffset = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now() + clockOffset);
    await withDurableDms(async ({ app, flush, ingress, receive, receiveDm, queue }) => {
      const order: string[] = [];
      const thread: Partial<SlackMessageEvent> = {
        channel: `${prefix}_TEST`,
        channel_type: prefix === "D" ? "im" : "channel",
        ...(prefix === "C" ? { thread_ts: "1.9" } : {}),
      };
      const migration = createReceiverEvent("third");
      migration.body.event = {
        type: "channel_id_changed",
        old_channel_id: `${prefix}_OLD`,
        new_channel_id: thread.channel,
      };
      app.event("channel_id_changed", async () => {
        order.push("migration");
      });
      const claim = queue.claim.bind(queue);
      let migrationClaimCount = 0;
      vi.spyOn(queue, "claim").mockImplementation(async (...args) => {
        const row = await claim(...args);
        if (row?.id === "third" && ++migrationClaimCount === 1) {
          await vi.waitFor(async () =>
            expect(await queue.listPending()).toMatchObject([
              { id: "first", attempts: 1 },
              { id: "second", attempts: 1 },
            ]),
          );
        }
        return row;
      });
      for (const attempt of [1, 2]) {
        prepareMock.mockImplementationOnce(async () => {
          await vi.waitFor(() => expect(migrationClaimCount).toBeGreaterThanOrEqual(attempt));
          throw new Error("temporary preparation failure");
        });
      }
      prepareMock.mockResolvedValueOnce({ ctxPayload: {}, route: { sessionKey: "shared" } });
      dispatchMock.mockImplementationOnce(async ({ turnAdoptionLifecycle }) => {
        order.push("messages");
        await turnAdoptionLifecycle?.onAdopted();
      });
      await receiveDm("first", "2.0", thread);
      await receiveDm("second", "2.1", thread);
      await receive(migration);
      for (const attempts of [1, 2]) {
        await flush("2.0", "2.1");
        await ingress.waitForIdle();
        expect(await queue.listPending()).toMatchObject([
          { id: "first", attempts },
          { id: "second", attempts },
          { id: "third", attempts: 0 },
        ]);
        expect(order).toEqual([]);
        clockOffset += 10_000;
        await receive(migration);
      }
      await flush("2.0", "2.1");
      await ingress.waitForIdle();
      expect(order).toEqual(["messages", "migration"]);
      expect([await queue.listClaims(), await queue.listPending()]).toEqual([[], []]);
    });
  });

  it("requeues a later same-key flush when the earlier flush fails before routing", async () => {
    await withDurableDms(async ({ flush, ingress, receiveDm, queue }) => {
      const fail = createDeferred<void>();
      prepareMock.mockImplementationOnce(async () => {
        await fail.promise;
        throw new Error("temporary preparation failure");
      });
      try {
        await receiveDm("first", "4.0");
        await flush("4.0");
        await vi.waitFor(() => expect(prepareMock).toHaveBeenCalledOnce());
        await receiveDm("second", "4.1");
        await flush("4.1");
      } finally {
        fail.resolve();
      }
      await ingress.waitForIdle();
      expect(prepareMock).toHaveBeenCalledOnce();
      expect(dispatchMock).not.toHaveBeenCalled();
      expect(await queue.listPending()).toMatchObject([
        { id: "first", attempts: 1 },
        { id: "second", attempts: 0 },
      ]);
    });
  });

  it("keeps native and relay DMs independently replayable after deferred turns are abandoned", async () => {
    await withDurableDms(async ({ flush, handler, ingress, receiveDm, queue, waitForBuffered }) => {
      ingress.attachRelayDispatch(async (raw, turnAdoptionLifecycle) => {
        const message = requireSlackMessageEvent(raw);
        await handler(message, { awaitDispatch: true, turnAdoptionLifecycle });
      });
      for (let i = 0; i < 2; ++i) {
        prepareMock.mockResolvedValueOnce({ ctxPayload: {}, route: { sessionKey: "shared" } });
        dispatchMock.mockImplementationOnce(async ({ turnAdoptionLifecycle }) => {
          turnAdoptionLifecycle?.onDeferred?.();
        });
      }
      await receiveDm("native", "3.0");
      await waitForBuffered("3.0");
      await ingress.acceptRelayEvent({
        deliveryId: "relay",
        message: makeMessage("3.1", "relay", { channel: "D_TEST", user: "U_TEST" }),
      });
      await flush("3.0", "3.1");
      await ingress.waitForIdle();
      expect(prepareMock.mock.calls).toMatchObject([
        [{ message: { text: "native" } }],
        [{ message: { text: "relay" } }],
      ]);
      const ids = ["message:D_TEST:3.1", "native"];
      expect((await queue.listClaims()).map((row) => row.id).toSorted()).toEqual(ids);
      for (const [turn] of dispatchMock.mock.calls) {
        await turn.turnAdoptionLifecycle!.onAbandoned!();
      }
      expect((await queue.listPending()).map((row) => row.id).toSorted()).toEqual(ids);
      expect(await queue.listClaims()).toEqual([]);
    });
  });

  it("keeps each in-flight message on its captured config snapshot", async () => {
    const startupConfig = thinkingConfig("max");
    const firstConfig = thinkingConfig("high");
    const secondConfig = thinkingConfig("ultra");
    setRuntimeConfigSnapshot(startupConfig, startupConfig);
    const context = createContext({ cfg: startupConfig });
    const handler = testHandler({ ctx: context });
    const firstPreparation = createDeferred<void>();
    prepareMock.mockImplementationOnce(async () => {
      await firstPreparation.promise;
      return { ctxPayload: {} };
    });

    setRuntimeConfigSnapshot(firstConfig, firstConfig);
    await handler(makeMessage("1.9002", "first", { channel: "D1", user: "U1" }));
    const firstFlush = runOnFlush([queuedEntries()[0]!]);
    await vi.waitFor(() => expect(prepareMock).toHaveBeenCalledTimes(1));

    setRuntimeConfigSnapshot(secondConfig, secondConfig);
    await handler(makeMessage("1.9003", "second", { channel: "D2", user: "U2" }));
    await runOnFlush([queuedEntries()[1]!]);
    firstPreparation.resolve();
    await firstFlush;

    expect(prepareMock.mock.calls.map(([params]) => params?.ctx.cfg)).toEqual([
      firstConfig,
      secondConfig,
    ]);
    expect(context.cfg).toBe(startupConfig);
  });

  it("uses the media limits published after the monitor started", async () => {
    const startupConfig: OpenClawConfig = { channels: { slack: { mediaMaxMb: 20 } } };
    const raisedConfig: OpenClawConfig = { channels: { slack: { mediaMaxMb: 250 } } };
    setRuntimeConfigSnapshot(startupConfig, startupConfig);
    const handler = testHandler({ ctx: createContext({ cfg: startupConfig }) });

    setRuntimeConfigSnapshot(raisedConfig, raisedConfig);
    await handler(makeMessage("1.9004", "archive", { channel: "D1", user: "U1" }));
    await runOnFlush([queuedEntries()[0]!]);

    expect(
      prepareMock.mock.calls.map(([params]) => ({
        inbound: params?.ctx.mediaLimit,
        outboundReplies: params?.ctx.mediaMaxBytes,
      })),
    ).toEqual([
      {
        inbound: {
          maxBytes: 250 * 1024 * 1024,
          source: "channel",
          channel: "slack",
          configKey: "channels.slack.mediaMaxMb",
          accountId: "default",
        },
        outboundReplies: 250 * 1024 * 1024,
      },
    ]);
  });

  it.each([
    { type: "reaction_added", channel: "D1", ts: "123.456" },
    makeMessage("1.400", "joined", { subtype: "channel_join" }),
  ])("does not track or enqueue non-user events: $type $subtype", async (message) => {
    const trackEvent = vi.fn();
    const handler = testHandler({ trackEvent });
    await handler(message as never);
    expectUncalled(trackEvent, resolveThreadTsMock, enqueueMock);
  });

  it("records explicit channel type before thread resolution", async () => {
    const threadResolution = createDeferred<void>();
    resolveThreadTsMock.mockImplementationOnce(
      async ({ message }: { message: Record<string, unknown> }) => {
        await threadResolution.promise;
        return { ...message };
      },
    );
    const rememberSlackChannelType = vi.fn();
    const handler = testHandler({ rememberSlackChannelType });
    const handled = handler(
      makeMessage("123.456", "human seed", {
        channel: "C0MPDM42",
        channel_type: "mpim",
        user: "U_HUMAN",
      }),
    );

    expect(rememberSlackChannelType).toHaveBeenCalledWith("C0MPDM42", "mpim");
    expect(enqueueMock).not.toHaveBeenCalled();
    threadResolution.resolve();
    await handled;
    expect(enqueueMock).toHaveBeenCalledOnce();
  });

  it("flushes buffered text before a table-bearing message", async () => {
    const handler = testHandler({ cfg: debouncedConfig });

    await handler(makeMessage("1.100"));
    await handler(
      makeMessage("1.200", "table", {
        attachments: [
          { blocks: [{ type: "table", rows: [[{ type: "raw_text", text: "kept" }]] }] },
        ],
      }),
    );

    expect(flushKeyMock).toHaveBeenCalledWith("slack:default:C111:1.100:U111");
  });

  it("separates replies received before and after a group DM task finishes", async () => {
    useRealDebouncer = createRealDebouncer;
    const handler = testHandler({ cfg: debouncedConfig });
    const thread = { channel_type: "mpim", thread_ts: "77.001" } as const;
    const sessionKey = "agent:main:slack:group:c111";
    vi.spyOn(sessionRuns, "getSlackThreadReplySessionKey").mockReturnValueOnce(sessionKey);
    vi.useFakeTimers();
    try {
      await handler(makeMessage("77.002", "while running", thread));
      await handler(makeMessage("77.003", "after completion", thread));
      await vi.advanceTimersByTimeAsync(10);
      await vi.waitFor(() =>
        expect(prepareMock.mock.calls).toMatchObject([
          [{ message: { text: "while running", [draftReplySession]: sessionKey } }],
          [{ message: { text: "after completion", [draftReplySession]: undefined } }],
        ]),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("retires a buffered key when replay filtering drops every entry", async () => {
    const handler = testHandler({ cfg: debouncedConfig });
    const bufferedMessage = makeMessage("1.300");

    await handler(bufferedMessage);
    await runOnFlush([queuedEntries()[0]!]);

    await handler(bufferedMessage);
    await runOnFlush([queuedEntries()[1]!]);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
    flushKeyMock.mockClear();

    await handler(makeMessage("1.401", "file", { subtype: "file_share", files: [{ id: "F1" }] }));

    expect(flushKeyMock).not.toHaveBeenCalled();
  });

  it.each([
    ["adopted", undefined],
    ["queue-cap-old", undefined],
    ["queue-cap-new", "async"],
    ["queue-cap-new", "sync"],
  ] as const)(
    "carries durable ingress ownership through %s (%s failure)",
    async (outcome, failureKind) => {
      const handle = makeClaim("terminal-source");
      const peerDrop = vi.fn();
      mockReplayGuard({ claim: async () => ({ kind: "claimed", handle }) });
      prepareMock.mockResolvedValueOnce({
        ctxPayload: {},
        route: { sessionKey: "agent:main:slack:channel:C111" },
      });
      const turnAdoptionLifecycle = {
        ...lifecycle(),
        onSessionRouted: vi.fn(async () => {}),
        onDropped: vi.fn(() => {
          const failure = new Error("terminal settlement failed");
          if (failureKind === "sync") {
            throw failure;
          }
          return failureKind ? Promise.reject(failure) : undefined;
        }),
      };
      dispatchMock.mockImplementationOnce(async (prepared) => {
        prepared.turnAdoptionLifecycle?.onDeferred?.();
      });
      const handler = testHandler();
      const handled = handler(makeMessage("1.550"), {
        awaitDispatch: true,
        turnAdoptionLifecycle,
      });

      await vi.waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(1));
      expect(resolveThreadTsMock).toHaveBeenCalledWith(
        expect.objectContaining({ turnAdoptionLifecycle }),
      );
      const settled = vi.fn();
      void handled.then(settled);
      await Promise.resolve();
      expect(settled).not.toHaveBeenCalled();
      await onFlushCallbacks[0]!(queuedEntries(), (params) =>
        createTestInboundDebounceFlush({
          ...params,
          dispatch: (admission) => params.dispatch({ ...admission, onDropped: peerDrop }),
        }),
      ).completion;
      await expect(handled).resolves.toBe(false);

      expect(dispatchMock).toHaveBeenCalledTimes(1);
      expect(turnAdoptionLifecycle.onSessionRouted).toHaveBeenCalledExactlyOnceWith(
        "agent:main:slack:channel:C111",
      );
      expect(turnAdoptionLifecycle.onSessionRouted.mock.invocationCallOrder[0]).toBeLessThan(
        dispatchMock.mock.invocationCallOrder[0] ?? 0,
      );
      const prepared = dispatchMock.mock.calls[0]![0];
      expect(prepared.turnAdoptionLifecycle?.admission).toBe("exclusive");
      expect(prepared.turnAdoptionLifecycle?.abortSignal).toBe(turnAdoptionLifecycle.abortSignal);
      if (outcome === "adopted") {
        await prepared.turnAdoptionLifecycle?.onAdopted();
        expect(turnAdoptionLifecycle.onAdopted).toHaveBeenCalledOnce();
      } else {
        const drop = prepared.turnAdoptionLifecycle?.onDropped?.(outcome);
        if (outcome === "queue-cap-new") {
          await expect(drop).rejects.toThrow("terminal settlement failed");
        } else {
          await drop;
        }
        expect(turnAdoptionLifecycle.onDropped).toHaveBeenCalledExactlyOnceWith(outcome);
        expect(peerDrop).toHaveBeenCalledExactlyOnceWith(outcome);
        expect(turnAdoptionLifecycle.onAbandoned).not.toHaveBeenCalled();
      }
      expect(handle.commit).toHaveBeenCalledTimes(outcome === "queue-cap-new" ? 0 : 1);
      expect(handle.release).toHaveBeenCalledTimes(outcome === "queue-cap-new" ? 1 : 0);
      expect(turnAdoptionLifecycle.onDeferred).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])(
    "prepares twins once and dispatches only when allowed (denied=%s)",
    async (denied) => {
      if (denied) {
        prepareMock.mockImplementationOnce(async (params) => {
          params?.opts.onVisibleDrop?.();
          return null;
        });
      }
      const handler = testHandler();
      const twinTs = denied ? "1.1881" : "1.1778";
      const message = makeMessage(twinTs, "<@UBOT> hello");
      const handleTwin = (source: "message" | "app_mention") =>
        handler(message as never, {
          source,
          awaitDispatch: true,
          ...(source === "app_mention" ? { wasMentioned: true } : {}),
        });

      const first = handleTwin(denied ? "message" : "app_mention");
      const second = handleTwin(denied ? "app_mention" : "message");
      await vi.waitFor(() => expect(enqueueMock).toHaveBeenCalledTimes(2));

      await runOnFlush();

      await expect(Promise.all([first, second])).resolves.toEqual([false, false]);
      expectPrepared(denied ? undefined : { text: message.text, ts: twinTs }, {
        source: "app_mention",
        wasMentioned: true,
      });
      expect(dispatchMock).toHaveBeenCalledTimes(denied ? 0 : 1);
      if (!denied) {
        expect(dispatchMock.mock.calls[0]![0].ctxPayload.MessageSids).toBeUndefined();
      }
    },
  );

  it.each(["verified", "asserted"] as const)(
    "preserves coalesced messages, forwarded attachments, and %s sender assurance",
    async (authentication) => {
      const handler = testHandler();
      const forward = { is_share: true, author_name: "Ada", text: "Review the release notes" };
      const messages = [
        { ts: "1.1779", text: "first message" },
        { ts: "1.1780", text: "second message" },
      ] as const;
      const handled = messages.map((message, index) =>
        handler(
          makeMessage(message.ts, message.text, {
            channel: authentication === "verified" ? "D111" : "D112",
            attachments: index === 0 ? [forward] : undefined,
          }),
          { source: "message", senderAuthentication: index === 0 ? authentication : "verified" },
        ),
      );
      await expect(Promise.all(handled)).resolves.toEqual([false, false]);
      expect(enqueueMock).toHaveBeenCalledTimes(2);

      await runOnFlush();

      expectPrepared(undefined, { senderAuthentication: authentication });
      const content = await resolveSlackMessageContent({
        message: prepareMock.mock.calls[0]![0]!.message,
        isThreadReply: false,
        threadStarter: null,
        isBotMessage: false,
        botToken: "token",
        mediaLimit: createInboundSlackTestContext({ cfg: {} }).mediaLimit,
      });
      expect(content?.rawBody).toBe(
        "first message\n[Forwarded message from Ada]\nReview the release notes\nsecond message",
      );
      expect(content?.commandSourceText).toBe("first message\nsecond message");
      expect(dispatchMock).toHaveBeenCalledOnce();
      expect(dispatchMock.mock.calls[0]![0].ctxPayload).toMatchObject({
        MessageSids: [messages[0].ts, messages[1].ts],
        MessageSidFirst: messages[0].ts,
        MessageSidLast: messages[1].ts,
      });
    },
  );

  it.each(["rich-first", "rich-last"])(
    "keeps complete text from both batched DMs (%s)",
    async (order) => {
      const fullText = `First paragraph ${"keeps going ".repeat(14)}\nSecond paragraph should still reach the agent after Slack's preview cutoff.`;
      const plain = "Scope: staging only.";
      const rich = {
        text: `${fullText.slice(0, 200).replace(/\n/g, " ")}...`,
        blocks: [
          {
            type: "rich_text",
            elements: [{ type: "rich_text_section", elements: [{ type: "text", text: fullText }] }],
          },
        ],
      };
      const messages = order === "rich-first" ? [rich, { text: plain }] : [{ text: plain }, rich];
      const handler = testHandler();
      for (const [index, message] of messages.entries()) {
        await handler(
          makeMessage(`1.51${index}`, message.text, {
            ...message,
            channel: order === "rich-first" ? "D121" : "D122",
          }),
        );
      }
      await runOnFlush();
      expect(resolveSlackMessageText(prepareMock.mock.calls[0]![0]!.message)).toBe(
        (order === "rich-first" ? [fullText, plain] : [plain, fullText]).join("\n"),
      );
    },
  );

  it("releases every acquired claim when cancellation interrupts the next claim", async () => {
    const controller = new AbortController();
    const pending = createDeferred<{ kind: "claimed"; handle: ReturnType<typeof makeClaim> }>();
    const first = makeClaim("first");
    const second = makeClaim("second");
    const claim = vi
      .fn()
      .mockResolvedValueOnce({ kind: "claimed", handle: first })
      .mockReturnValueOnce(pending.promise);
    const { createChannelReplayGuard } = await import("openclaw/plugin-sdk/persistent-dedupe");
    const guard = createChannelReplayGuard<{ keys: readonly string[] }>({
      dedupe: { ttlMs: 0, memoryMaxSize: 10 },
      buildReplayKey: (event) => event.keys,
    });
    guard.claim = claim;
    vi.spyOn(dedupe, "createSlackMessageDispatchReplayGuard").mockReturnValueOnce(guard);
    const handler = testHandler({ abortSignal: controller.signal });
    for (const ts of ["1.4001", "1.4002"]) {
      await handler(makeMessage(ts));
    }
    expect(queuedEntries()).toHaveLength(2);
    const flushing = runOnFlush();
    const rejected = expect(flushing).rejects.toThrow("cancelled during claim");
    await vi.waitFor(() => expect(claim).toHaveBeenCalledTimes(2));
    controller.abort(new Error("cancelled during claim"));
    pending.resolve({ kind: "claimed", handle: second });
    await rejected;
    for (const handle of [first, second]) {
      expect(handle.release).toHaveBeenCalledOnce();
    }
    expectUncalled(first.commit, second.commit, prepareMock, dispatchMock);
  });

  it("defers ingress before waiting for a duplicate's dispatch claim", async () => {
    const duplicate = createDeferred<boolean>();
    const onDispatchWaiting = vi.fn();
    mockReplayGuard({
      claim: async () => ({ kind: "inflight", pending: duplicate.promise }),
    });
    const handler = testHandler({ ctx: createContext() });
    const handled = handler(makeMessage("1.9999"), {
      awaitDispatch: true,
      turnAdoptionLifecycle: { ...lifecycle(), onDispatchWaiting },
    });
    await vi.waitFor(() => expect(enqueueMock).toHaveBeenCalledOnce());
    const { debouncer } = createRealDebouncer<Record<string, unknown>>({
      cfg: {},
      channel: "slack",
      debounceMsOverride: 0,
      buildKey: () => "thread",
      serializeImmediate: true,
      onFlush: (entries, createFlush) => onFlushCallbacks[0]!(entries, createFlush),
    });
    let admitted = false;
    const admission = debouncer.enqueue(queuedEntries()[0]!);
    void admission.then(() => {
      admitted = true;
    });
    try {
      await vi.waitFor(() => expect(onDispatchWaiting).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(admitted).toBe(true));
      expect(prepareMock).not.toHaveBeenCalled();
    } finally {
      duplicate.resolve(true);
      await admission;
      await debouncer.drain();
      await handled;
    }
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("requeues a released twin and releases other claims from its flush", async () => {
    const owner = createDeferred<boolean>();
    const release = vi.fn();
    const claim = vi
      .fn()
      .mockResolvedValue({ kind: "claimed", handle: { commit: vi.fn(), release: vi.fn() } })
      .mockResolvedValueOnce({ kind: "claimed", handle: { commit: vi.fn(), release } })
      .mockResolvedValueOnce({ kind: "inflight", pending: owner.promise });
    mockReplayGuard({ claim });
    const handler = testHandler();
    for (const ts of ["1.701", "1.702"]) {
      await handler(makeMessage(ts, "retry me"));
    }
    const flushing = runOnFlush();
    await vi.waitFor(() => expect(claim).toHaveBeenCalledTimes(2));
    vi.useFakeTimers();
    try {
      owner.reject(new Error("original dispatch failed"));
      await vi.advanceTimersByTimeAsync(0);
      expect(release).toHaveBeenCalledOnce();
      expect(claim).toHaveBeenCalledTimes(2);
      expect(prepareMock).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      await flushing;
      expect(enqueueMock).toHaveBeenCalledTimes(4);
      expect(queuedEntries().slice(2)).toMatchObject([
        { retry: { attempt: 1 } },
        { retry: { attempt: 1 } },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles rejected policy admission and dispatches after configuration is repaired", async () => {
    useRealDebouncer = createRealDebouncer;
    const cfg: OpenClawConfig = {
      channels: { slack: { dmPolicy: "allowlist", allowFrom: ["U12345678"] } },
    };
    setRuntimeConfigSnapshot(cfg, cfg);
    const ctx = createInboundSlackTestContext({ cfg });
    ctx.installationIdentity = { kind: "enterprise", enterpriseId: "E12345678" };
    const onError = vi.fn();
    ctx.runtime.error = onError;
    const handler = testHandler({ ctx });
    const invalid: OpenClawConfig = {
      channels: { slack: { dmPolicy: "allowlist", allowFrom: ["@invalid-name"] } },
    };
    setRuntimeConfigSnapshot(invalid, invalid);
    const message = makeMessage("300.001", "hello", {
      channel: "D12345678",
      channel_type: "im" as const,
      user: "U12345678",
    });
    await expect(handler(message, { awaitDispatch: true })).rejects.toThrow("stable Slack IDs");
    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expectUncalled(prepareMock, dispatchMock);

    setRuntimeConfigSnapshot(cfg, cfg);
    await handler({ ...message, ts: "300.002" }, { awaitDispatch: true });
    expect(prepareMock).toHaveBeenCalledOnce();
    expect(dispatchMock).toHaveBeenCalledOnce();
  });

  it.each([
    [
      makeMessage("1.200", "hello", { channel: "C123", user: "U456", parent_user_id: "U789" }),
      "slack:default:C123:maybe-thread:1.200:U456",
    ],
    [
      { type: "message", channel: "C123", user: "U456", text: "hello" } satisfies SlackMessageEvent,
      "slack:default:C123:U456",
    ],
  ] as const)("isolates debounce key %s", (message, key) => {
    expect(buildSlackDebounceKey(message, "default")).toBe(key);
  });
});
