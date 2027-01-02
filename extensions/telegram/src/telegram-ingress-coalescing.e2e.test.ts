import fs from "node:fs/promises";
import path from "node:path";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { MediaFetchError } from "openclaw/plugin-sdk/media-runtime";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import {
  createTestRegistry,
  getActivePluginRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import type { MsgContext } from "openclaw/plugin-sdk/reply-runtime";
import { getSessionEntry, upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { useSessionStoreTempDirs } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { withinTest } from "openclaw/plugin-sdk/test-fixtures";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TelegramTurnAdoptionLifecycle } from "./bot-handlers.types.js";
import {
  holdTelegramMediaTimeouts,
  resolveFlushTimerForDelay,
} from "./bot-media-timers.test-support.js";
import { telegramBotInfoForTest } from "./bot.create-telegram-bot.test-support.js";
import { runTelegramChannelInboundEventWithHarness } from "./bot.test-helpers.js";
import { telegramPlugin } from "./channel.js";
import { telegramPromptContextHistory } from "./group-history-window.js";
import type {
  TelegramIngressMonitorOptions,
  TelegramIngressResources,
} from "./telegram-ingress-coalescing-fixture.test-support.js";
import {
  holdForwardWindow,
  photoUpdate,
  forwardedPhotoUpdate,
  forwardedTextUpdate,
  textUpdate,
  voiceUpdate,
} from "./telegram-ingress-coalescing.test-support.js";

const nativeSkillCommands = [
  { name: "buffer_skill", skillName: "buffer-skill", description: "Fixture skill" },
];

const downstreamTurns = vi.hoisted(() =>
  vi.fn(
    async (
      _ctx: MsgContext,
      _abortSignal?: AbortSignal,
      _turnAdoptionLifecycle?: TelegramTurnAdoptionLifecycle,
    ) => ({
      queuedFinal: false,
      counts: { block: 0, final: 0, tool: 0 },
    }),
  ),
);
const inboundTurns = vi.hoisted(() => ({
  active: new Set<Promise<void>>(),
}));
const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-telegram-album-ingress-");
const scheduleStoragePoll = globalThis.setTimeout;
const saveRemoteMedia = vi.hoisted(() =>
  vi.fn(async (params: { filePathHint?: string }) => ({
    id: path.basename(params.filePathHint ?? "photo"),
    path: `/tmp/${path.basename(params.filePathHint ?? "photo.jpg")}`,
    size: 4,
    contentType: "image/jpeg",
  })),
);

vi.mock("./fetch.js", () => ({
  resolveTelegramApiBase: (apiRoot?: string) => apiRoot ?? "https://api.telegram.org",
  resolveTelegramFetch: (proxyFetch?: typeof fetch) => proxyFetch ?? globalThis.fetch,
  resolveTelegramTransport: (proxyFetch?: typeof fetch) => {
    const fetchImpl = proxyFetch ?? globalThis.fetch;
    return { fetch: fetchImpl, sourceFetch: fetchImpl, close: async () => {} };
  },
  shouldRetryTelegramTransportFallback: () => false,
}));

vi.mock("openclaw/plugin-sdk/channel-inbound", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/channel-inbound")>();
  return {
    ...actual,
    runChannelInboundEvent: async (params: Parameters<typeof actual.runChannelInboundEvent>[0]) => {
      const turn = (async () => {
        return await runTelegramChannelInboundEventWithHarness(
          actual,
          params,
          async (dispatchParams) => {
            return await downstreamTurns(
              dispatchParams.ctx,
              dispatchParams.replyOptions?.abortSignal,
              dispatchParams.replyOptions?.turnAdoptionLifecycle,
            );
          },
        );
      })();
      const settled = turn.then(
        () => {},
        () => {},
      );
      inboundTurns.active.add(settled);
      void settled.then(() => {
        inboundTurns.active.delete(settled);
      });
      return await turn;
    },
  };
});

vi.mock("openclaw/plugin-sdk/media-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/media-runtime")>();
  return {
    ...actual,
    saveRemoteMedia,
  };
});

vi.mock("openclaw/plugin-sdk/agent-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/agent-runtime")>()),
  resolveAgentDir: vi.fn(() => "/tmp/agent"),
  resolveDefaultModelForAgent: vi.fn(() => ({ provider: "openai", model: "gpt-test" })),
  resolveHumanDelayConfig: vi.fn(() => undefined),
}));

await import("./bot.js");
await import("openclaw/plugin-sdk/reply-runtime");
await import("./telegram-ingress-drain-factory.js");
const { getTelegramRuntime } = await import("./runtime.js");
await import("./runtime.test-support.js");
const ingressSpool = await import("./telegram-ingress-spool.js");
const { openTelegramIngressQueue, telegramQueueEventId } = ingressSpool;
const { writeTelegramSpooledUpdate } = await import("./telegram-ingress-spool.test-support.js");
const messageDispatchDedupe = await import("./message-dispatch-dedupe.js");
const processingOutcome = await import("./bot-processing-outcome.js");
const {
  admitAlbum,
  assertSpoolTombstoned,
  createDownstreamTurnFixture,
  createIngressMonitor,
  flushHeldQuietWindow,
  interceptReplayGuard,
  resetTelegramIngressRuntime,
  runtimeErrors,
  releaseIngressCase,
  spoolBehindPausedPump,
  expectOnlyPending,
  useIngressTimers,
} = await import("./telegram-ingress-coalescing-fixture.test-support.js");
const { captureNextDownstreamTurn, holdFirstDownstreamTurn, holdDownstreamLane } =
  createDownstreamTurnFixture(downstreamTurns);

describe("Telegram durable ingress coalescing", () => {
  const originalStateDir = process.env.OPENCLAW_STATE_DIR;
  let stateDir: string;
  let activeResources: TelegramIngressResources[];

  beforeEach(async () => {
    stateDir = sessionDirs.make();
    process.env.OPENCLAW_STATE_DIR = stateDir;
    activeResources = [];
    runtimeErrors.length = 0;
    downstreamTurns
      .mockReset()
      .mockResolvedValue({ queuedFinal: false, counts: { block: 0, final: 0, tool: 0 } });
    saveRemoteMedia.mockReset();
    resetTelegramIngressRuntime();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await releaseIngressCase(activeResources, inboundTurns.active, stateDir);
    resetPluginStateStoreForTests({ closeDatabase: false });
    if (originalStateDir === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = originalStateDir;
    }
  });

  async function createMonitor(options: TelegramIngressMonitorOptions = {}) {
    const resources = await createIngressMonitor(stateDir, options);
    activeResources.push(resources);
    return resources;
  }

  const tombstones = (...updateIds: number[]) => assertSpoolTombstoned({ stateDir, updateIds });
  async function spool(...updates: Parameters<typeof writeTelegramSpooledUpdate>[0]["update"][]) {
    for (const update of updates) {
      await writeTelegramSpooledUpdate({ stateDir, update });
    }
  }

  function videoUpdate(id: number, caption: string, group?: string) {
    const {
      update_id,
      message: { text: _text, ...message },
    } = textUpdate({
      updateId: id,
      messageId: id,
      text: caption,
    });
    return {
      update_id,
      message: {
        ...message,
        caption,
        ...(group ? { media_group_id: group } : {}),
        video: {
          file_id: `video-${id}`,
          file_unique_id: `video-unique-${id}`,
          width: 1920,
          height: 1080,
          duration: 120,
          file_size: 340 * 1024 * 1024,
          file_name: `video-${id}.mp4`,
          mime_type: "video/mp4",
        },
      },
    };
  }

  async function createLocalMediaMonitor(responseDelayMs?: number, publicApiRoot?: string) {
    const filePath = publicApiRoot ? "videos/fixture.mp4" : path.join(stateDir, "fixture.mp4");
    if (!publicApiRoot) {
      await fs.writeFile(
        filePath,
        Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex"),
      );
    }
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
    });
    const requests: { id: string; origin: string; startedAt: number; abortedAt?: number }[] = [];
    const warnings: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname.endsWith("/sendMessage")) {
        const payload =
          typeof init?.body === "string" ? (JSON.parse(init.body) as { text: string }) : undefined;
        warnings.push(payload?.text ?? "");
      }
      if (!url.pathname.endsWith("/getFile")) {
        return Response.json({ ok: true, result: true });
      }
      const { file_id: id } =
        typeof init?.body === "string" ? (JSON.parse(init.body) as { file_id?: string }) : {};
      const request: (typeof requests)[number] = {
        id: id ?? "<missing file_id>",
        origin: url.origin,
        startedAt: Date.now(),
      };
      requests.push(request);
      const signal = init?.signal;
      return await new Promise<Response>((resolve, reject) => {
        const abort = () => {
          clearTimeout(timer);
          request.abortedAt = Date.now();
          const reason: unknown = signal?.reason;
          reject(
            reason instanceof Error ? reason : new Error("getFile aborted", { cause: reason }),
          );
        };
        const timer =
          responseDelayMs === undefined
            ? undefined
            : setTimeout(() => {
                signal?.removeEventListener("abort", abort);
                resolve(
                  Response.json({
                    ok: true,
                    result: {
                      file_id: request.id,
                      file_unique_id: request.id,
                      file_path: filePath,
                    },
                  }),
                );
              }, responseDelayMs);
        if (signal?.aborted) {
          abort();
        } else {
          signal?.addEventListener("abort", abort, { once: true });
        }
      });
    };
    const resources = await createMonitor({
      localFileRoot: stateDir,
      apiRoot: publicApiRoot,
      telegramTransport: {
        fetch: fetchImpl,
        sourceFetch: (input, init) => fetchImpl(input, init),
        close: async () => {},
      },
      pollIntervalMs: 60_000,
    });
    resources.monitor.start();
    return { ...resources, requests, warnings };
  }

  const slowLocalGetFileMs = 129_000;

  const awaitLocalRequests = (
    requests: Awaited<ReturnType<typeof createLocalMediaMonitor>>["requests"],
    expectedIds: readonly string[],
    signal: AbortSignal,
  ) =>
    withinTest(
      vi.waitFor(
        () =>
          expect(
            requests.map(({ id }) => id),
            runtimeErrors.map(String).join("\n"),
          ).toEqual(expectedIds),
        { timeout: 60_000, interval: 20 },
      ),
      signal,
    );

  async function finishLocalFiles(
    requests: Awaited<ReturnType<typeof createLocalMediaMonitor>>["requests"],
    expectedIds: readonly string[],
    signal: AbortSignal,
  ) {
    for (const index of expectedIds.keys()) {
      await awaitLocalRequests(requests, expectedIds.slice(0, index + 1), signal);
      const request = requests[index]!;
      if (index > 0) {
        expect(request.startedAt - requests[index - 1]!.startedAt).toBeGreaterThanOrEqual(
          slowLocalGetFileMs,
        );
      }
      expect(request.origin).toBe("http://127.0.0.1:8081");
      expect(downstreamTurns).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(slowLocalGetFileMs);
      expect(request.abortedAt).toBeUndefined();
    }
  }

  it.for([{ quoted: false }, { quoted: true }])(
    "delivers a slow local Bot API video with quoted media=$quoted",
    async ({ quoted }, { signal }) => {
      const { monitor, requests } = await createLocalMediaMonitor(slowLocalGetFileMs);
      const dispatched = captureNextDownstreamTurn();
      const video = videoUpdate(921, "review the video");
      const update = quoted
        ? {
            ...video,
            message: {
              ...video.message,
              reply_to_message: videoUpdate(920, "earlier video").message,
              quote: { text: "earlier video", position: 0, is_manual: true },
            },
          }
        : video;
      await withinTest(monitor.admit(update), signal);
      const expected = quoted ? ["video-921", "video-920"] : ["video-921"];
      await finishLocalFiles(requests, expected, signal);
      const turn = await withinTest(dispatched, signal);
      expect(turn.RawBody).toContain("review the video");
      expect(turn.media?.filter((media) => media.path).map((media) => media.kind)).toEqual(
        quoted ? ["video", "video"] : ["video"],
      );
      expect(turn.ReplyChain?.[0]).toEqual(
        quoted
          ? expect.objectContaining({ isQuote: true, mediaPath: expect.any(String) })
          : undefined,
      );
      expect(saveRemoteMedia).not.toHaveBeenCalled();
      await withinTest(monitor.waitForIdle(), signal);
      await tombstones(921);
      await withinTest(monitor.admit(update), signal);
      await withinTest(monitor.waitForIdle(), signal);
      expect(downstreamTurns).toHaveBeenCalledOnce();
      expect(requests.map((request) => request.id)).toEqual(expected);
    },
  );

  it("delivers four sequential 129-second local getFile responses in one album turn", async ({
    signal,
  }) => {
    const { monitor, requests } = await createLocalMediaMonitor(slowLocalGetFileMs);
    const dispatched = captureNextDownstreamTurn();
    const album = [931, 932, 933, 934].map((id, index) =>
      videoUpdate(id, index === 0 ? "four videos" : "", "slow-local-videos"),
    );
    const expectedIds = album.map(({ message }) => message.video.file_id);
    for (const update of album) {
      await withinTest(monitor.admit(update), signal);
      await withinTest(monitor.waitForIdle(), signal);
    }
    await vi.advanceTimersByTimeAsync(40);
    await finishLocalFiles(requests, expectedIds, signal);
    const turn = await withinTest(dispatched, signal);
    expect(turn.RawBody).toContain("four videos");
    expect(turn.media?.filter((media) => media.path).map((media) => media.kind)).toEqual([
      "video",
      "video",
      "video",
      "video",
    ]);
    await withinTest(monitor.waitForDeferredClaims(), signal);
    await tombstones(...album.map(({ update_id }) => update_id));
    expect(requests.map((request) => request.id)).toEqual(expectedIds);
    expect(downstreamTurns).toHaveBeenCalledOnce();
  });

  it.for(["video", "album", "quote"] as const)(
    "bounds stalled local %s hydration and releases the next update without a replay",
    async (mode, { signal }) => {
      const { monitor, requests, warnings } = await createLocalMediaMonitor();
      const queue = openTelegramIngressQueue({ stateDir });
      const failedTurn = captureNextDownstreamTurn();
      const nextTurn = captureNextDownstreamTurn();
      const video = videoUpdate(941, "stalled video");
      const album = [941, 943, 944, 945].map((id) =>
        videoUpdate(id, id === 941 ? "stalled video" : "", "stalled-local-videos"),
      );
      const text = textUpdate({ updateId: 941, messageId: 941, text: "stalled video" });
      const quote = {
        ...text,
        message: { ...text.message, reply_to_message: videoUpdate(940, "earlier video").message },
      };
      const updates = mode === "album" ? album : [mode === "quote" ? quote : video];
      const sourceIds = new Set(updates.map(({ update_id }) => telegramQueueEventId(update_id)));
      for (const update of updates) {
        await withinTest(monitor.admit(update), signal);
        if (mode === "album") {
          await withinTest(monitor.waitForIdle(), signal);
        }
      }
      if (mode === "album") {
        await vi.advanceTimersByTimeAsync(40);
      }
      const expectedIds =
        mode === "album"
          ? album.map(({ message }) => message.video.file_id)
          : [mode === "quote" ? "video-940" : "video-941"];
      await awaitLocalRequests(requests, expectedIds.slice(0, 1), signal);
      await withinTest(
        monitor.admit(textUpdate({ updateId: 946, messageId: 946, text: "following text" })),
        signal,
      );
      for (const index of expectedIds.keys()) {
        await awaitLocalRequests(requests, expectedIds.slice(0, index + 1), signal);
        const request = requests[index]!;
        const deadline = request.startedAt + 150_000;
        await vi.advanceTimersByTimeAsync(deadline - Date.now() - 1);
        expect(request.abortedAt).toBeUndefined();
        expect(downstreamTurns).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(request.abortedAt).toBe(deadline);
      }
      await withinTest(
        vi.waitFor(() => expect(downstreamTurns.mock.calls.length).toBeGreaterThan(0), {
          timeout: 45_000,
          interval: 20,
        }),
        signal,
      );
      await withinTest(failedTurn, signal);
      for (;;) {
        const [pending, claims] = await withinTest(
          Promise.all([queue.listPending({ limit: "all" }), queue.listClaims()]),
          signal,
        );
        if (![...pending, ...claims].some(({ id }) => sourceIds.has(id))) {
          break;
        }
        await withinTest(
          new Promise<void>((resolve) => {
            scheduleStoragePoll(resolve, 25);
          }),
          signal,
        );
      }
      await withinTest(
        vi.waitFor(() => expect(downstreamTurns).toHaveBeenCalledTimes(2), {
          timeout: 45_000,
          interval: 20,
        }),
        signal,
      );
      await withinTest(nextTurn, signal);
      await withinTest(monitor.waitForIdle(), signal);
      await withinTest(monitor.waitForDeferredClaims(), signal);
      expect(downstreamTurns.mock.calls.map(([turn]) => turn.RawBody)).toEqual([
        "stalled video",
        "following text",
      ]);
      const first = downstreamTurns.mock.calls[0]?.[0];
      if (mode === "quote") {
        expect(first?.ReplyChain?.[0]?.body).toBe("earlier video");
        expect(first?.ReplyChain?.[0]?.mediaPath).toBeUndefined();
        expect(first?.Body).not.toContain("[media unavailable");
        expect(warnings).toEqual([]);
      } else {
        expect(first?.Body).toContain(
          mode === "album"
            ? "[media unavailable: 4 of 4 attachments could not be downloaded]"
            : "[media unavailable: download failed]",
        );
        expect(warnings).toEqual([
          expect.stringContaining(
            mode === "album" ? "Received 0 of 4 videos" : "Failed to download media",
          ),
        ]);
      }
      expect(first?.media?.some((media) => media.path)).not.toBe(true);
      expect(requests.map(({ id }) => id)).toEqual(expectedIds);
      await tombstones(...updates.map(({ update_id }) => update_id), 946);
      for (const update of updates) {
        await withinTest(monitor.admit(update), signal);
      }
      await withinTest(monitor.waitForIdle(), signal);
      expect(requests.map(({ id }) => id)).toEqual(expectedIds);
      expect(downstreamTurns).toHaveBeenCalledTimes(2);
    },
  );

  it("downloads a relative getFile path over HTTP on a public API root with trusted roots", async ({
    signal,
  }) => {
    const apiRoot = "https://fixture.example";
    const { monitor, requests } = await createLocalMediaMonitor(10_000, apiRoot);
    const dispatched = captureNextDownstreamTurn();
    saveRemoteMedia.mockResolvedValueOnce({
      id: "fixture.mp4",
      path: path.join(stateDir, "fixture.mp4"),
      size: 4,
      contentType: "video/mp4",
    });
    await withinTest(monitor.admit(videoUpdate(961, "remote video")), signal);
    await awaitLocalRequests(requests, ["video-961"], signal);
    expect(requests[0]?.origin).toBe(apiRoot);
    await vi.advanceTimersByTimeAsync(10_000);
    const turn = await withinTest(dispatched, signal);
    expect(turn.media).toEqual([
      expect.objectContaining({ kind: "video", path: expect.any(String) }),
    ]);
    expect(saveRemoteMedia).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ url: `${apiRoot}/file/bottok/videos/fixture.mp4` }),
    );
    await withinTest(monitor.waitForIdle(), signal);
    await tombstones(961);
  });

  it("cancels an in-flight local getFile without dispatching or completing the update", async ({
    signal,
  }) => {
    const { abortController, monitor, requests } =
      await createLocalMediaMonitor(slowLocalGetFileMs);
    const video = videoUpdate(951, "cancel this video");
    await withinTest(monitor.admit(video), signal);
    await awaitLocalRequests(requests, ["video-951"], signal);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(requests[0]?.abortedAt).toBeUndefined();
    await monitor.pause();
    const canceledAt = Date.now();
    abortController.abort(new Error("Telegram account stopped"));
    await withinTest(monitor.waitForIdle(), signal);
    expect(requests[0]?.abortedAt).toBe(canceledAt);
    await vi.advanceTimersByTimeAsync(slowLocalGetFileMs);
    expect(requests).toHaveLength(1);
    expect(downstreamTurns).not.toHaveBeenCalled();
    await expectOnlyPending(openTelegramIngressQueue({ stateDir }), [
      { id: telegramQueueEventId(951), payload: { update: video } },
    ]);
  });

  function createHangingGetFileTransport() {
    const firstGetFile = createDeferred<number>();
    const getFileCalls: string[] = [];
    const getFileAborts: number[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
      if (!url.includes("/getFile")) {
        return Response.json({ ok: true, result: true });
      }
      getFileCalls.push(url);
      firstGetFile.resolve(Date.now());
      return await new Promise<Response>((_resolve, reject) => {
        const requestSignal = init?.signal;
        const abort = () => {
          getFileAborts.push(Date.now());
          reject(new Error("getFile aborted"));
        };
        if (requestSignal?.aborted) {
          abort();
        } else {
          requestSignal?.addEventListener("abort", abort, { once: true });
        }
      });
    }) as unknown as typeof fetch;
    return {
      firstGetFile: firstGetFile.promise,
      getFileCalls,
      getFileAborts,
      telegramTransport: { fetch: fetchImpl, sourceFetch: fetchImpl, close: async () => {} },
    };
  }

  async function advanceInsideWatchdog(totalMs: number, signal: AbortSignal) {
    for (let elapsedMs = 0; elapsedMs < totalMs; elapsedMs += 5_000) {
      await withinTest(vi.advanceTimersByTimeAsync(5_000), signal);
    }
  }

  it.for([
    { label: "public", hostname: "api.telegram.org", trusted: false },
    {
      label: "public with roots",
      hostname: "fixture.example",
      trusted: true,
      apiRoot: "https://fixture.example",
    },
    {
      label: "loopback without roots",
      hostname: "127.0.0.1",
      trusted: false,
      apiRoot: "http://127.0.0.1:8081",
    },
  ])("$label keeps its 30-second getFile cutoff", async (fixture, { signal }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { firstGetFile, getFileCalls, getFileAborts, telegramTransport } =
      createHangingGetFileTransport();
    const { bot } = await createMonitor({
      telegramTransport,
      apiRoot: fixture.apiRoot,
      localFileRoot: fixture.trusted ? stateDir : undefined,
    });
    const request = bot.api.getFile("fixture");
    const rejection = expect(request).rejects.toThrow();
    await withinTest(
      vi.waitFor(() => expect(getFileCalls).toHaveLength(1), { timeout: 30_000, interval: 20 }),
      signal,
    );
    const startedAt = await withinTest(firstGetFile, signal);
    expect(new URL(getFileCalls[0]!).hostname).toBe(fixture.hostname);
    await vi.advanceTimersByTimeAsync(startedAt + 29_999 - Date.now());
    expect(getFileAborts).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(getFileAborts).toEqual([startedAt + 30_000]);
    await rejection;
    expect(getFileCalls).toHaveLength(1);
  });

  it("delivers a voice note whose getFile hangs as text and does not hold the chat behind it", async ({
    signal,
  }) => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
    });
    const { firstGetFile, getFileCalls, telegramTransport } = createHangingGetFileTransport();
    const { monitor } = await createMonitor({
      telegramTransport,
      adoptionStallTimeoutMs: 300_000,
      pollIntervalMs: 60_000,
      onRuntimeError: vi.fn(),
    });
    const queue = openTelegramIngressQueue({ stateDir });
    try {
      const dispatched = captureNextDownstreamTurn();
      monitor.start();
      await withinTest(monitor.admit(voiceUpdate({ updateId: 901, messageId: 1 })), signal);
      await withinTest(
        monitor.admit(textUpdate({ updateId: 902, messageId: 2, text: "are you there?" })),
        signal,
      );
      await withinTest(firstGetFile, signal);
      expect(getFileCalls).toHaveLength(1);
      await advanceInsideWatchdog(130_000, signal);
      expect(getFileCalls).toHaveLength(3);
      await withinTest(dispatched, signal);
      await withinTest(monitor.waitForDeferredClaims(), signal);
      monitor.requestDrain();
      await withinTest(monitor.waitForIdle(), signal);
      await withinTest(monitor.waitForDeferredClaims(), signal);
      expect(await queue.listPending({ limit: "all" })).toEqual([]);
      expect(await queue.listClaims()).toEqual([]);
      expect(getFileCalls).toHaveLength(3);
      const bodies = downstreamTurns.mock.calls.map(([ctx]) => ctx.Body).join("\n");
      expect(bodies).toContain("[media unavailable: download failed]");
      expect(bodies).toContain("are you there?");
      await tombstones(901, 902);
    } finally {
      await monitor.stop();
    }
  });

  it("delivers an album whose every getFile hangs before the adoption watchdog fires", async ({
    signal,
  }) => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
    });
    const { firstGetFile, getFileCalls, telegramTransport } = createHangingGetFileTransport();
    const { monitor } = await createMonitor({
      telegramTransport,
      adoptionStallTimeoutMs: 300_000,
      pollIntervalMs: 60_000,
      onRuntimeError: vi.fn(),
    });
    const queue = openTelegramIngressQueue({ stateDir });
    const album = [911, 912, 913, 914].map((updateId, index) => {
      const update = photoUpdate({
        updateId,
        messageId: index + 1,
        ...(index === 0 ? { caption: "four photos" } : {}),
      });
      update.message.media_group_id = "album-hanging";
      return update;
    });
    try {
      monitor.start();
      const dispatched = captureNextDownstreamTurn();
      for (const update of album) {
        await withinTest(monitor.admit(update), signal);
        await withinTest(monitor.waitForIdle(), signal);
      }
      await vi.advanceTimersByTimeAsync(40);
      const startedAt = await withinTest(firstGetFile, signal);
      expect(getFileCalls).toHaveLength(1);
      await advanceInsideWatchdog(140_000, signal);
      await withinTest(dispatched, signal);
      await withinTest(monitor.waitForDeferredClaims(), signal);
      expect(Date.now() - startedAt).toBeLessThan(300_000);
      expect(await queue.listPending({ limit: "all" })).toEqual([]);
      expect(await queue.listClaims()).toEqual([]);
      expect(downstreamTurns).toHaveBeenCalledOnce();
      expect(downstreamTurns.mock.calls[0]?.[0].Body).toContain(
        "[media unavailable: 4 of 4 attachments could not be downloaded]",
      );
      await tombstones(911, 912, 913, 914);
    } finally {
      await monitor.stop();
    }
  });

  it("lets the ingress watchdog cancel a local getFile flood wait before retry", async ({
    signal,
  }) => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
    });
    const firstLookup = createDeferred<void>();
    let lookups = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (!url.pathname.endsWith("/getFile")) {
        return Response.json({ ok: true, result: true });
      }
      lookups += 1;
      firstLookup.resolve();
      return Response.json(
        {
          ok: false,
          error_code: 429,
          description: "Too Many Requests: retry after 90",
          parameters: { retry_after: 90 },
        },
        { status: 429 },
      );
    };
    const { monitor } = await createMonitor({
      localFileRoot: stateDir,
      adoptionStallTimeoutMs: 60_000,
      pollIntervalMs: 180_000,
      onRuntimeError: vi.fn(),
      telegramTransport: { fetch: fetchImpl, sourceFetch: fetchImpl, close: async () => {} },
    });
    const queue = openTelegramIngressQueue({ stateDir });
    monitor.start();
    try {
      await withinTest(monitor.admit(videoUpdate(951, "rate limited video")), signal);
      await withinTest(firstLookup.promise, signal);
      await vi.advanceTimersByTimeAsync(60_001);
      await withinTest(
        vi.waitFor(
          () =>
            expectOnlyPending(queue, [
              {
                id: telegramQueueEventId(951),
                attempts: 1,
                lastError: expect.stringContaining("handler-timeout"),
              },
            ]),
          { timeout: 5_000 },
        ),
        signal,
      );
      await monitor.pause();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(lookups).toBe(1);
      expect(downstreamTurns).not.toHaveBeenCalled();
    } finally {
      await monitor.stop();
    }
  });

  it("keeps a timed-out update retryable while its original middleware is still waiting", async ({
    signal,
  }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const enteredBlocker = createDeferred<void>();
    const finishBlocker = createDeferred<void>();
    downstreamTurns.mockImplementationOnce(async () => {
      enteredBlocker.resolve();
      await finishBlocker.promise;
      return { queuedFinal: false, counts: { block: 0, final: 0, tool: 0 } };
    });
    const { monitor, bot } = await createMonitor({
      adoptionStallTimeoutMs: 300_000,
      pollIntervalMs: 60_000,
      onRuntimeError: vi.fn(),
    });
    const blocker = bot.handleUpdate(
      textUpdate({ updateId: 801, messageId: 1, text: "busy turn" }),
    );
    try {
      await withinTest(enteredBlocker.promise, signal);
      const handleUpdate = vi.spyOn(bot, "handleUpdate");
      const queued = textUpdate({ updateId: 802, messageId: 2, text: "deliver this later" });
      const tail = textUpdate({ updateId: 803, messageId: 3, text: "deliver after the retry" });
      const eventId = telegramQueueEventId(802);
      const queue = openTelegramIngressQueue({ stateDir });
      monitor.start();

      await withinTest(monitor.admit(queued), signal);
      await withinTest(
        vi.waitFor(() => expect(handleUpdate).toHaveBeenCalledTimes(1)),
        signal,
      );
      await withinTest(vi.advanceTimersByTimeAsync(300_000), signal);
      await withinTest(
        vi.waitFor(async () => {
          expect(await queue.listPending({ limit: "all" })).toMatchObject([
            { id: eventId, attempts: 1, lastError: expect.stringContaining("handler-timeout") },
          ]);
        }),
        signal,
      );

      await withinTest(monitor.admit(tail), signal);
      await withinTest(vi.advanceTimersByTimeAsync(1_000), signal);
      monitor.requestDrain();
      await withinTest(
        vi.waitFor(() => {
          expect(
            handleUpdate.mock.calls.filter(([update]) => update.update_id === 802),
          ).toHaveLength(2);
        }),
        signal,
      );
      await withinTest(
        vi.waitFor(async () => {
          expect(await queue.listPending({ limit: "all" })).toMatchObject([
            { id: eventId, attempts: 2, payload: { update: queued } },
            { id: telegramQueueEventId(803), attempts: 0 },
          ]);
        }),
        signal,
      );
      expect(downstreamTurns).toHaveBeenCalledTimes(1);

      finishBlocker.resolve();
      await blocker;
      await monitor.waitForIdle();
      await vi.advanceTimersByTimeAsync(2_000);
      monitor.requestDrain();
      await monitor.waitForIdle();
      expect(downstreamTurns).toHaveBeenCalledTimes(3);
      expect(downstreamTurns.mock.calls.map(([ctx]) => ctx.RawBody)).toEqual([
        "busy turn",
        "deliver this later",
        "deliver after the retry",
      ]);
      await tombstones(802, 803);
      const duplicate = await processingOutcome.runWithTelegramUpdateProcessingFrame(() =>
        bot.handleUpdate(queued),
      );
      expect(duplicate.result).toEqual({ kind: "skipped" });
      expect(downstreamTurns).toHaveBeenCalledTimes(3);
    } finally {
      finishBlocker.resolve();
      await blocker;
      await monitor.stop();
    }
  });

  it.for([
    { kind: "single", edited: "Monday" },
    { kind: "topic", edited: "Monday" },
    { kind: "batch", edited: "Monday" },
    { kind: "group", edited: "Monday" },
    { kind: "forward", edited: "/reset" },
    { kind: "fragment", edited: "Shorter fix" },
    { kind: "path", edited: "/tmp and /tools are directory names" },
    { kind: "skill reference", edited: "Use $buffer-skill" },
    { kind: "older runtime", edited: "/reset", keepOriginal: true },
    { kind: "custom reset", edited: "/fresh replacement task", keepOriginal: true },
    { kind: "native skill", edited: "/buffer_skill", keepOriginal: true },
    { kind: "hidden slash skill", edited: "/hiddenbuffer run it", keepOriginal: true },
    { kind: "group command", edited: "RoboClaw /think high", keepOriginal: true },
    { kind: "album command", edited: "/reset", keepOriginal: true },
    { kind: "album soft reset", edited: "/reset soft", keepOriginal: true },
    { kind: "album directive", edited: "/think high", keepOriginal: true },
    { kind: "album disabled builtin", edited: "/config show", keepOriginal: true },
    { kind: "album code reset", edited: "/reset" },
    { kind: "group album replacement", edited: "Replacement", keepOriginal: true },
    { kind: "disabled slash skill", edited: "/hiddenbuffer run it", keepOriginal: true },
  ])(
    "uses pre-flush edits without changing command handling: $kind",
    async (testCase, { signal, onTestFinished }) => {
      const group = testCase.kind.startsWith("group");
      const topic = testCase.kind === "topic";
      const album = testCase.kind.includes("album");
      const replacement = testCase.kind === "group album replacement";
      const forward = testCase.kind === "forward";
      const codeReset = testCase.kind === "album code reset";
      const keepHistory = forward || codeReset;
      const fragment = testCase.kind === "fragment";
      const batched = album || forward || fragment || testCase.kind === "batch";
      const nativeSkill = testCase.kind === "native skill";
      const hiddenSkill = testCase.kind === "hidden slash skill";
      const disabledSkill = testCase.kind === "disabled slash skill";
      const workspaceSkill = hiddenSkill || disabledSkill;
      const textCommandsDisabled =
        testCase.kind === "album command" ||
        testCase.kind === "album soft reset" ||
        testCase.kind === "album directive";
      if (textCommandsDisabled) {
        const previous = getActivePluginRegistry();
        setActivePluginRegistry(
          createTestRegistry([{ pluginId: "telegram", source: "test", plugin: telegramPlugin }]),
        );
        onTestFinished(() => {
          if (previous) {
            setActivePluginRegistry(previous);
          } else {
            resetPluginRuntimeStateForTest();
          }
        });
      }
      const workspace = path.join(stateDir, "workspace");
      const storePath = path.join(stateDir, "agents", "main", "sessions", "sessions.json");
      const sessionKey = "agent:main:telegram:direct:111";
      if (workspaceSkill) {
        const skillDir = path.join(workspace, "skills", "hiddenbuffer");
        await fs.mkdir(skillDir, { recursive: true });
        await fs.writeFile(
          path.join(skillDir, "SKILL.md"),
          "---\nname: hiddenbuffer\ndescription: Buffered edit skill fixture.\nuser-invocable: true\n---\nRead the request.\n",
        );
      }
      if (disabledSkill) {
        await upsertSessionEntry({
          agentId: "main",
          storePath,
          sessionKey,
          entry: {
            sessionId: "buffered-skill-session",
            updatedAt: Date.now(),
            toolOverrides: { skills: { hiddenbuffer: false } },
          },
        });
      }
      if (nativeSkill) {
        const skills = await import("openclaw/plugin-sdk/skill-commands-runtime");
        const prepareSkills = vi
          .spyOn(skills, "prepareSkillCommandsForAgents")
          .mockResolvedValue(nativeSkillCommands);
        onTestFinished(() => prepareSkills.mockRestore());
      }
      const dispatchFailure = createDeferred<Error>();
      const { monitor, bot } = await createMonitor({
        onRuntimeError: (error) => {
          runtimeErrors.push(error);
          dispatchFailure.resolve(error instanceof Error ? error : new Error(String(error)));
        },
        config: {
          ...(testCase.kind === "album disabled builtin"
            ? { commands: { native: false, text: true, config: false } }
            : {}),
          ...(nativeSkill ? { commands: { native: true, nativeSkills: true } } : {}),
          ...(workspaceSkill
            ? {
                commands: { native: false, nativeSkills: false, text: true },
                skills: { allowBundled: [] },
              }
            : {}),
          ...(testCase.kind === "custom reset" ? { session: { resetTriggers: ["/fresh"] } } : {}),
          ...(disabledSkill
            ? {
                session: {
                  store: storePath,
                  dmScope: "per-channel-peer",
                },
              }
            : {}),
          ...(textCommandsDisabled ? { commands: { text: false } } : {}),
          agents: {
            ...(testCase.kind === "path"
              ? {
                  defaults: {
                    models: { "anthropic/claude-opus-4-6": { alias: "tools" } },
                  },
                }
              : {}),
            entries: {
              main: {
                groupChat: { mentionPatterns: ["RoboClaw"] },
                ...(workspaceSkill ? { workspace } : {}),
                ...(hiddenSkill ? { skills: ["allowed"] } : {}),
              },
            },
          },
          messages: { groupChat: { visibleReplies: "automatic" } },
          channels: {
            telegram: {
              ...(keepHistory ? { dmHistoryLimit: 10 } : {}),
              dmPolicy: "allowlist",
              allowFrom: ["111"],
              groupPolicy: "allowlist",
              groupAllowFrom: ["111"],
              groups: { "*": { requireMention: false } },
            },
          },
        },
      });
      if (testCase.kind === "older runtime") {
        delete getTelegramRuntime().channel.commands.hasExecutableCommand;
      }
      const requestedFiles: unknown[] = [];
      if (replacement) {
        bot.api.config.use(async (previous, method, payload, requestSignal) => {
          if (method === "getFile") {
            requestedFiles.push(payload);
          }
          return await previous(method, payload, requestSignal);
        });
      }
      useIngressTimers();
      const originalText = fragment ? "x".repeat(4096) : "Friday";
      const makeUpdate = (updateId: number, messageId: number, text: string) => {
        const update = album
          ? photoUpdate({ updateId, messageId, caption: text })
          : forward
            ? forwardedTextUpdate({ updateId, messageId, text })
            : textUpdate({ updateId, messageId, text });
        return {
          ...update,
          message: {
            ...update.message,
            ...(topic ? { message_thread_id: 77, is_topic_message: true } : {}),
            ...(group
              ? {
                  chat: {
                    id: -111,
                    type: "supergroup" as const,
                    title: "Planning",
                    is_forum: false,
                  },
                }
              : {}),
          },
        };
      };
      const original = makeUpdate(701, keepHistory ? 2 : 1, originalText);
      const second = makeUpdate(702, keepHistory ? 3 : 2, fragment ? "ture" : "Keep this");
      const editedMessage = textCommandsDisabled ? second.message : original.message;
      const edit = (update_id: number, text: string) => ({
        update_id,
        edited_message: {
          ...editedMessage,
          edit_date: editedMessage.date,
          ...(album ? { caption: text } : { text }),
          ...(codeReset
            ? { caption_entities: [{ type: "code" as const, offset: 0, length: text.length }] }
            : {}),
          ...(replacement
            ? { photo: photoUpdate({ updateId: 704, messageId: 9 }).message.photo }
            : {}),
          ...(nativeSkill && text === testCase.edited
            ? { entities: [{ type: "bot_command" as const, offset: 0, length: text.length }] }
            : fragment && text === testCase.edited
              ? { entities: [{ type: "bold" as const, offset: 8, length: 3 }] }
              : {}),
        },
      });
      monitor.start();
      try {
        if (keepHistory) {
          const prior = captureNextDownstreamTurn();
          await monitor.admit(
            textUpdate({ updateId: 700, messageId: 1, text: "Prior planning context" }),
          );
          await monitor.waitForIdle();
          await vi.advanceTimersByTimeAsync(300);
          await withinTest(prior, signal);
          await monitor.waitForDeferredClaims();
          downstreamTurns.mockClear();
        }
        await monitor.admit(original);
        await monitor.waitForIdle();
        if (batched) {
          await monitor.admit(second);
          await monitor.waitForIdle();
        }
        await monitor.admit(edit(704, testCase.edited));
        await monitor.waitForIdle();
        expect(downstreamTurns).not.toHaveBeenCalled();
        const dispatched = captureNextDownstreamTurn();
        await vi.advanceTimersByTimeAsync(forward ? 1_000 : 300);
        const turn = await withinTest(Promise.race([dispatched, dispatchFailure.promise]), signal);
        if (turn instanceof Error) {
          throw turn;
        }
        await monitor.waitForDeferredClaims();
        if (disabledSkill) {
          expect(turn.SessionKey).toBe(sessionKey);
          expect(
            getSessionEntry({ agentId: "main", storePath, sessionKey })?.toolOverrides,
          ).toEqual({
            skills: { hiddenbuffer: false },
          });
        }
        if (topic) {
          expect(telegramBotInfoForTest.has_topics_enabled).toBe(false);
          expect(getTelegramRuntime().channel.commands.hasExecutableCommand).toHaveBeenCalledWith(
            expect.any(Array),
            expect.any(Object),
            expect.objectContaining({
              skillContext: expect.objectContaining({ sessionKey: turn.SessionKey }),
            }),
          );
        }
        const expected = testCase.keepOriginal
          ? originalText
          : codeReset
            ? "`/reset`"
            : testCase.edited;
        expect(turn.RawBody).toBe(
          fragment ? "Shorter **fix**ture" : batched ? `${expected}\nKeep this` : expected,
        );
        if (album) {
          expect(turn.media).toHaveLength(2);
          expect(
            telegramPromptContextHistory(turn.ChannelStructuredContext ?? []).find(
              (message) => message.messageId === String(second.message.message_id),
            )?.body,
          ).toBe("Keep this");
        }
        if (forward) {
          expect(turn.CommandInterpretationSuppressed).toBe(true);
        }
        if (keepHistory) {
          expect(telegramPromptContextHistory(turn.ChannelStructuredContext ?? [])).toContainEqual(
            expect.objectContaining({ body: "Prior planning context" }),
          );
        }
        if (replacement) {
          expect(requestedFiles).toEqual([
            expect.objectContaining({ file_id: "photo-1" }),
            expect.objectContaining({ file_id: "photo-2" }),
          ]);
        }
        if (testCase.keepOriginal) {
          expect(turn.CommandSource).toBeUndefined();
        }
        expect(downstreamTurns).toHaveBeenCalledOnce();
        expect(runtimeErrors).toEqual([]);
      } finally {
        await monitor.stop();
      }
    },
  );

  it.for(["added", "removed"] as const)(
    "keeps the album anchor when a caption is $0",
    async (kind, { signal }) => {
      const reaction = createDeferred<unknown>();
      const { monitor, bot } = await createMonitor({
        config: {
          messages: { ackReaction: "👀", ackReactionScope: "all" },
          channels: { telegram: { dmPolicy: "open", allowFrom: ["*"] } },
        },
      });
      bot.api.config.use(async (previous, method, payload, requestSignal) => {
        if (method === "setMessageReaction") {
          reaction.resolve(payload);
        }
        return await previous(method, payload, requestSignal);
      });
      useIngressTimers();
      const updates = [kind === "added" ? undefined : "First caption", "Second caption"].map(
        (caption, index) => {
          const update = photoUpdate({ updateId: 741 + index, messageId: 1 + index, caption });
          Object.assign(update.message, {
            reply_to_message: textUpdate({
              updateId: 700 + index,
              messageId: 91 + index,
              text: `Reply target ${index + 1}`,
            }).message,
          });
          return update;
        },
      );
      const original = updates[0]!.message;
      monitor.start();
      try {
        for (const update of updates) {
          await monitor.admit(update);
          await monitor.waitForIdle();
        }
        await monitor.admit({
          update_id: 743,
          edited_message: {
            ...original,
            edit_date: original.date,
            caption: kind === "added" ? "New caption" : "",
          },
        });
        await monitor.waitForIdle();
        const dispatched = captureNextDownstreamTurn();
        await vi.advanceTimersByTimeAsync(300);
        const turn = await withinTest(dispatched, signal);
        await monitor.waitForDeferredClaims();
        const anchorId = kind === "added" ? 2 : 1;
        expect(turn).toMatchObject({
          RawBody: kind === "added" ? "New caption\nSecond caption" : "Second caption",
          MessageSid: "2",
          ProviderUpdateId: kind === "added" ? "742" : "741",
          ReplyToId: String(90 + anchorId),
          ReplyToBody: `Reply target ${anchorId}`,
        });
        expect(await withinTest(reaction.promise, signal)).toMatchObject({ message_id: anchorId });
        expect(turn.media).toHaveLength(2);
        expect(runtimeErrors).toEqual([]);
      } finally {
        await monitor.stop();
      }
    },
  );

  it("applies the latest same-second DM caption edit only to the original photo", async ({
    signal,
  }) => {
    const { monitor } = await createMonitor();
    const { headDispatched, releaseHead } = holdFirstDownstreamTurn();
    const original = photoUpdate({ updateId: 801, messageId: 1, caption: "Old" });
    const message = { ...original.message, media_group_id: undefined };
    const edit = (update_id: number, caption: string, photo = message.photo) => ({
      update_id,
      edited_message: { ...message, edit_date: message.date, caption, photo },
    });
    monitor.start();
    try {
      await monitor.admit({ update_id: original.update_id, message });
      await withinTest(headDispatched.promise, signal);
      await monitor.admit(edit(803, "Latest"));
      await monitor.waitForIdle();
      await monitor.admit(edit(802, "Earlier"));
      await monitor.waitForIdle();
      expect(downstreamTurns).toHaveBeenCalledOnce();
      const [turn, , lifecycle] = downstreamTurns.mock.calls[0]!;
      expect(turn.RawBody).toBe("Old");
      expect(await lifecycle?.readQueuedEdit?.()).toBe("Latest");
      const replacement = photoUpdate({ updateId: 804, messageId: 2 }).message.photo;
      await monitor.admit(edit(804, "Replacement", replacement));
      await monitor.waitForIdle();
      expect(await lifecycle?.readQueuedEdit?.()).toBe("Old");
      releaseHead.resolve();
      await withinTest(monitor.waitForDeferredClaims(), signal);
      await tombstones(801, 802, 803, 804);
    } finally {
      releaseHead.resolve();
      await monitor.stop();
    }
  });

  it("keeps a later album alive and ordered behind a slowly adopting album", async ({ signal }) => {
    const { monitor } = await createMonitor({ adoptionStallTimeoutMs: 1_000 });
    const { headDispatched, releaseHead } = holdFirstDownstreamTurn();
    useIngressTimers();
    monitor.start();
    try {
      await withinTest(admitAlbum(monitor, "A", 1_001), signal);
      await withinTest(headDispatched.promise, signal);
      await withinTest(admitAlbum(monitor, "B", 1_003), signal);
      await withinTest(vi.advanceTimersByTimeAsync(3_000), signal);
      expect(downstreamTurns, "Album B must wait for album A's adoption").toHaveBeenCalledOnce();
      releaseHead.resolve();
      await withinTest(monitor.waitForDeferredClaims(), signal);
      expect(downstreamTurns.mock.calls.map(([turn]) => turn.RawBody)).toEqual([
        "Album A",
        "Album B",
      ]);
      await tombstones(1_001, 1_002, 1_003, 1_004);
      expect(runtimeErrors).toEqual([]);
    } finally {
      releaseHead.resolve();
      await monitor.stop();
    }
  });

  it("keeps a later same-sender forward batch alive behind a deferred batch", async ({
    signal,
  }) => {
    const { monitor } = await createMonitor({ adoptionStallTimeoutMs: 3_000 });
    const { releaseHead, turnsDeferred } = holdDownstreamLane();
    useIngressTimers();
    monitor.start();
    try {
      await withinTest(
        monitor.admit(forwardedTextUpdate({ updateId: 1_401, messageId: 1, text: "Batch A" })),
        signal,
      );
      await withinTest(monitor.waitForIdle(), signal);
      await withinTest(vi.advanceTimersByTimeAsync(1_000), signal);
      await withinTest(turnsDeferred[0].promise, signal);
      await withinTest(
        monitor.admit(forwardedTextUpdate({ updateId: 1_402, messageId: 2, text: "Batch B" })),
        signal,
      );
      await withinTest(monitor.waitForIdle(), signal);
      await withinTest(vi.advanceTimersByTimeAsync(1_000), signal);
      await withinTest(turnsDeferred[1].promise, signal);
      await withinTest(vi.advanceTimersByTimeAsync(9_000), signal);
      const queue = openTelegramIngressQueue({ stateDir });
      expect(
        await withinTest(queue.listPending({ limit: "all" }), signal),
        "Batch B stalled behind A",
      ).toEqual([]);
      expect(
        (await withinTest(queue.listClaims(), signal)).map(({ id, attempts }) => ({
          id,
          attempts,
        })),
      ).toEqual([
        { id: telegramQueueEventId(1_401), attempts: 0 },
        { id: telegramQueueEventId(1_402), attempts: 0 },
      ]);
      releaseHead.resolve();
      await withinTest(monitor.waitForDeferredClaims(), signal);
      expect(downstreamTurns.mock.calls.map(([turn]) => turn.RawBody)).toEqual([
        "Batch A",
        "Batch B",
      ]);
      await tombstones(1_401, 1_402);
      expect(runtimeErrors).toEqual([]);
    } finally {
      releaseHead.resolve();
      await monitor.stop();
    }
  });

  it("releases later albums when the album ahead of it stops making progress", async () => {
    const fetchStarted = createDeferred<void>();
    const releaseFetch = createDeferred<void>();
    const headFinished = createDeferred<void>();
    saveRemoteMedia.mockImplementationOnce(async () => {
      fetchStarted.resolve();
      await releaseFetch.promise;
      throw new Error("released stuck album download");
    });
    const { monitor } = await createMonitor({
      adoptionStallTimeoutMs: 1_000,
      onRuntimeError: () => headFinished.resolve(),
    });
    const followerDispatched = captureNextDownstreamTurn();
    useIngressTimers();
    monitor.start();
    try {
      await admitAlbum(monitor, "A", 1_101);
      await fetchStarted.promise;
      await admitAlbum(monitor, "B", 1_103);
      expect(downstreamTurns).not.toHaveBeenCalled();
      await monitor.pause();
      await vi.advanceTimersByTimeAsync(1_000);
      await followerDispatched;
      await monitor.waitForDeferredClaims();
      expect(downstreamTurns).toHaveBeenCalledOnce();
      expect(downstreamTurns.mock.calls[0]?.[0].RawBody).toBe("Album B");
      const queue = openTelegramIngressQueue({ stateDir });
      await expectOnlyPending(queue, [
        {
          id: telegramQueueEventId(1_101),
          attempts: 1,
          lastError: expect.stringContaining("handler-timeout"),
        },
        {
          id: telegramQueueEventId(1_102),
          attempts: 1,
          lastError: expect.stringContaining("handler-timeout"),
        },
      ]);
      for (const updateId of [1_101, 1_102, 1_103, 1_104]) {
        await expect(
          queue.enqueue(telegramQueueEventId(updateId), {} as never),
        ).resolves.toMatchObject({
          kind: updateId < 1_103 ? "pending" : "completed",
        });
      }
    } finally {
      releaseFetch.resolve();
      await headFinished.promise;
      await monitor.stop();
    }
  });

  it("dispatches interleaved albums in first-member arrival order", async () => {
    const { monitor } = await createMonitor();
    useIngressTimers();
    monitor.start();
    try {
      for (const [index, name] of ["A", "B", "A"].entries()) {
        const update = photoUpdate({
          updateId: 1_301 + index,
          messageId: 1_301 + index,
          ...(index < 2 ? { caption: `Album ${name}` } : {}),
        });
        update.message.media_group_id = `album-${name}`;
        await monitor.admit(update);
        await monitor.waitForIdle();
        if (index < 2) {
          await vi.advanceTimersByTimeAsync(10);
        }
      }
      await vi.advanceTimersByTimeAsync(40);
      await monitor.waitForDeferredClaims();
      expect(downstreamTurns.mock.calls.map(([turn]) => turn.RawBody)).toEqual([
        "Album A",
        "Album B",
      ]);
      expect(downstreamTurns.mock.calls.map(([turn]) => turn.media?.length)).toEqual([2, 1]);
      await tombstones(1_301, 1_302, 1_303);
      expect(runtimeErrors).toEqual([]);
    } finally {
      await monitor.stop();
    }
  });

  it("holds a queued forward for typed text that already waits with a forward", async () => {
    const { monitor } = await createMonitor({
      textFragmentGapMs: 60_000,
      config: {
        messages: { inbound: { debounceMs: 1_000 } },
        channels: { telegram: { dmPolicy: "open", allowFrom: ["*"] } },
      },
    });
    const timers = holdTelegramMediaTimeouts(1_000);
    const dispatched = captureNextDownstreamTurn();
    const queue = openTelegramIngressQueue({ stateDir });
    try {
      monitor.start();
      await monitor.admit(textUpdate({ updateId: 1_561, messageId: 1, text: "Typed question" }));
      await monitor.waitForIdle();
      await spoolBehindPausedPump({
        monitor,
        queue,
        stateDir,
        first: forwardedTextUpdate({ updateId: 1_562, messageId: 2, text: "First note" }),
        second: forwardedTextUpdate({ updateId: 1_563, messageId: 3, text: "Second note" }),
      });
      flushHeldQuietWindow(timers, 1_000);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 300);
      });
      expect(downstreamTurns).not.toHaveBeenCalled();
      monitor.start();
      await monitor.waitForIdle();
      flushHeldQuietWindow(timers, 1_000);
      const turn = await dispatched;
      await monitor.waitForDeferredClaims();
      expect(downstreamTurns).toHaveBeenCalledOnce();
      expect(turn.Body).toContain("Second note");
    } finally {
      timers.mockRestore();
    }
  });

  it.each([
    {
      buffer: "album",
      delayMs: 40,
      first: photoUpdate({ updateId: 1_101, messageId: 1, caption: "Buffered context" }),
      second: photoUpdate({ updateId: 1_102, messageId: 2 }),
      media: [
        { path: "/tmp/photo-1.jpg", kind: "image" },
        { path: "/tmp/photo-2.jpg", kind: "image" },
      ],
    },
    {
      buffer: "forward",
      delayMs: 1_000,
      first: forwardedTextUpdate({ updateId: 1_201, messageId: 1, text: "Buffered context" }),
      second: forwardedPhotoUpdate({ updateId: 1_202, messageId: 2 }),
      media: [{ path: "/tmp/photo-1.jpg", kind: "image" }],
    },
  ])("holds the $buffer quiet flush while the next member is durably pending", async (testCase) => {
    const { monitor } = await createMonitor();
    vi.useFakeTimers({ toFake: ["performance"] });
    const quietTimers = holdTelegramMediaTimeouts(testCase.delayMs);
    const dispatched = captureNextDownstreamTurn();
    const queue = openTelegramIngressQueue({ stateDir });
    try {
      await spoolBehindPausedPump({ monitor, queue, stateDir, ...testCase });
      const held = createDeferred<void>();
      const scheduleHeldTimer = quietTimers.getMockImplementation();
      if (!scheduleHeldTimer) {
        throw new Error("Expected the held quiet-timer implementation");
      }
      quietTimers.mockImplementation((callback, delay, ...args) => {
        const timer = scheduleHeldTimer(callback, delay, ...args);
        if (delay === testCase.delayMs) {
          held.resolve();
        }
        return timer;
      });
      flushHeldQuietWindow(quietTimers, testCase.delayMs);
      expect(
        await Promise.race([held.promise.then(() => "held"), dispatched.then(() => "dispatched")]),
      ).toBe("held");
      quietTimers.mockImplementation(scheduleHeldTimer);
      expect(downstreamTurns).not.toHaveBeenCalled();

      monitor.start();
      await monitor.waitForIdle();
      flushHeldQuietWindow(quietTimers, testCase.delayMs);
      const turn = await dispatched;
      await monitor.waitForDeferredClaims();
      expect(downstreamTurns).toHaveBeenCalledOnce();
      expect(turn.Body).toContain("Buffered context");
      expect(turn).toMatchObject({ media: testCase.media });
      await tombstones(testCase.first.update_id, testCase.second.update_id);
    } finally {
      quietTimers.mockRestore();
    }
  });

  it.each([
    { readState: "pending", holdBeforeDeadline: false },
    { readState: "holding just before the deadline", holdBeforeDeadline: true },
  ])("flushes the album at its deadline with a $readState backlog read", async (testCase) => {
    const queue = openTelegramIngressQueue({ stateDir });
    const openQueue = vi.spyOn(ingressSpool, "openTelegramIngressQueue").mockReturnValue(queue);
    const { monitor } = await createMonitor();
    vi.useFakeTimers({ toFake: ["performance"] });
    const albumTimers = holdTelegramMediaTimeouts(40);
    const readStarted = createDeferred<void>();
    const releaseRead = createDeferred<void>();
    const dispatched = captureNextDownstreamTurn();
    try {
      await spoolBehindPausedPump({
        monitor,
        queue,
        stateDir,
        first: photoUpdate({ updateId: 1_401, messageId: 1, caption: "Deadline photo album" }),
        second: photoUpdate({ updateId: 1_402, messageId: 2 }),
      });
      const listUnsettled = queue.listUnsettled?.bind(queue);
      if (!listUnsettled) {
        throw new Error("Expected the ingress queue's coherent backlog reader");
      }
      vi.spyOn(queue, "listUnsettled").mockImplementationOnce(async (options) => {
        const rows = await listUnsettled(options);
        readStarted.resolve();
        await releaseRead.promise;
        return rows;
      });
      const quietFlush = resolveFlushTimerForDelay(albumTimers, 40);
      if (!quietFlush) {
        throw new Error("Expected the buffered album's quiet timer");
      }
      albumTimers.mockRestore();
      vi.useFakeTimers({
        toFake: ["performance", "setTimeout", "clearTimeout"],
        shouldClearNativeTimers: true,
      });
      vi.advanceTimersByTime(40);
      quietFlush();
      await readStarted.promise;

      await vi.advanceTimersByTimeAsync(19_959);
      if (testCase.holdBeforeDeadline) {
        releaseRead.resolve();
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(downstreamTurns).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      const turn = await dispatched;
      await monitor.waitForDeferredClaims();
      expect(turn.Body).toContain("Deadline photo album");
      expect(turn).toMatchObject({ media: [{ path: "/tmp/photo-1.jpg", kind: "image" }] });

      releaseRead.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(downstreamTurns).toHaveBeenCalledOnce();
      expect(await queue.listPending({ limit: "all" })).toMatchObject([
        { id: telegramQueueEventId(1_402) },
      ]);
    } finally {
      releaseRead.resolve();
      albumTimers.mockRestore();
      openQueue.mockRestore();
    }
  });

  it("flushes an album while unrelated plain text is durably pending on the same lane", async () => {
    const { monitor } = await createMonitor();
    vi.useFakeTimers({ toFake: ["performance"] });
    const albumTimers = holdTelegramMediaTimeouts(40);
    const dispatched = captureNextDownstreamTurn();
    const queue = openTelegramIngressQueue({ stateDir });
    try {
      await spoolBehindPausedPump({
        monitor,
        queue,
        stateDir,
        first: photoUpdate({ updateId: 1_301, messageId: 1, caption: "Single photo album" }),
        second: textUpdate({ updateId: 1_302, messageId: 2, text: "Unrelated plain text" }),
      });

      flushHeldQuietWindow(albumTimers, 40);
      const turn = await dispatched;
      await monitor.waitForDeferredClaims();
      expect(downstreamTurns).toHaveBeenCalledOnce();
      expect(turn.Body).toContain("Single photo album");
      expect(turn).toMatchObject({ media: [{ path: "/tmp/photo-1.jpg", kind: "image" }] });
      expect(await queue.listPending({ limit: "all" })).toMatchObject([
        { id: telegramQueueEventId(1_302) },
      ]);

      monitor.start();
      await monitor.waitForIdle();
      expect(downstreamTurns).toHaveBeenCalledTimes(2);
      expect(downstreamTurns.mock.calls[1]?.[0].Body).toContain("Unrelated plain text");
      await tombstones(1_301, 1_302);
    } finally {
      albumTimers.mockRestore();
    }
  });

  it.each(["commit", "rollback"] as const)(
    "joins a buffered adoption %s before monitor stop returns",
    async (phase) => {
      const operationStarted = createDeferred<void>();
      const releaseOperation = createDeferred<void>();
      const createGuard = messageDispatchDedupe.createTelegramMessageDispatchReplayGuard;
      const replay = interceptReplayGuard({
        commit: async (count, commit) => {
          if (phase === "commit" && count === 1) {
            operationStarted.resolve();
            await releaseOperation.promise;
            return await commit();
          }
          if (phase === "rollback" && count === 2) {
            await commit();
            throw new Error("synthetic second-key commit failure");
          }
          return await commit();
        },
        forget: async (forget) => {
          if (phase === "rollback") {
            operationStarted.resolve();
            await releaseOperation.promise;
          }
          return await forget();
        },
      });
      let stopping: Promise<void> | undefined;
      try {
        await spool(
          forwardedTextUpdate({ updateId: 901, messageId: 1, text: "First note" }),
          forwardedTextUpdate({ updateId: 902, messageId: 2, text: "Second note" }),
        );
        const { monitor } = await createMonitor({ onRuntimeError: vi.fn() });
        monitor.start();
        await operationStarted.promise;
        let stopped = false;
        stopping = monitor.stop().then(() => {
          stopped = true;
        });
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 50);
        });
        expect(stopped).toBe(false);
      } finally {
        releaseOperation.resolve();
        await Promise.allSettled(replay.settlements);
        await stopping;
        replay.restore();
      }
      const queue = openTelegramIngressQueue({ stateDir });
      expect(await queue.listClaims()).toEqual([]);
      if (phase === "commit") {
        await tombstones(901, 902);
      } else {
        expect(await queue.listPending({ limit: "all" })).toMatchObject([
          { id: telegramQueueEventId(901), attempts: 0 },
          { id: telegramQueueEventId(902), attempts: 0 },
        ]);
      }
      const replayGuard = createGuard();
      for (const messageId of [1, 2]) {
        expect(
          await replayGuard.hasRecent({
            accountId: "default",
            botUserId: telegramBotInfoForTest.id,
            msg: forwardedTextUpdate({ updateId: 900 + messageId, messageId, text: "note" })
              .message,
          }),
        ).toBe(phase === "commit");
      }
    },
  );

  it("coalesces a forwarded burst whose members arrive in separate getUpdates responses", async () => {
    const { monitor, telegramTransport } = await createMonitor();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    monitor.start();

    await monitor.admit(forwardedTextUpdate({ updateId: 301, messageId: 1, text: "First note" }));
    await monitor.waitForIdle();
    await vi.advanceTimersByTimeAsync(790);
    await monitor.admit(forwardedPhotoUpdate({ updateId: 302, messageId: 2 }));
    await monitor.waitForIdle();
    expect(downstreamTurns).not.toHaveBeenCalled();
    expect(saveRemoteMedia).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);

    await monitor.waitForDeferredClaims();
    expect(runtimeErrors).toEqual([]);
    expect(downstreamTurns).toHaveBeenCalledOnce();
    const turn = downstreamTurns.mock.calls[0]?.[0];
    expect(turn?.Body).toContain("First note");
    expect(turn?.media).toMatchObject([{ path: "/tmp/photo-1.jpg", kind: "image" }]);
    await tombstones(301, 302);

    await monitor.stop();
    await telegramTransport.close();
  });

  function forwardedVoiceUpdate(messageId: number, duration: number) {
    const ids = { updateId: 300 + messageId, messageId };
    const { update_id, message } = voiceUpdate(ids);
    const { forward_origin } = forwardedPhotoUpdate(ids).message;
    return {
      update_id,
      message: { ...message, forward_origin, voice: { ...message.voice, duration } },
    };
  }

  it.each([
    {
      burst: "text then voice",
      first: forwardedTextUpdate({ updateId: 301, messageId: 1, text: "First note" }),
      second: forwardedVoiceUpdate(2, 9),
      media: [{ path: "/tmp/voice-2.ogg", kind: "audio", durationMs: 9000 }],
    },
    {
      burst: "two voices",
      first: forwardedVoiceUpdate(1, 9),
      second: forwardedVoiceUpdate(2, 4),
      media: [
        { path: "/tmp/voice-1.ogg", kind: "audio", durationMs: 9000 },
        { path: "/tmp/voice-2.ogg", kind: "audio", durationMs: 4000 },
      ],
    },
  ])("keeps each voice duration when forwarding $burst", async ({ first, second, media }) => {
    const fileIds = [first, second].flatMap(({ message }) =>
      "voice" in message ? [message.voice.file_id] : [],
    );
    for (const id of fileIds) {
      saveRemoteMedia.mockResolvedValueOnce({
        id,
        path: `/tmp/${id}.ogg`,
        size: 4,
        contentType: "audio/ogg",
      });
    }
    await spool(first, second);
    const { monitor, bot } = await createMonitor();
    const requestedFiles: unknown[] = [];
    bot.api.config.use(async (previous, method, payload, signal) => {
      if (method === "getFile") {
        requestedFiles.push(payload);
      }
      return await previous(method, payload, signal);
    });
    const forwardWindow = holdForwardWindow();
    try {
      monitor.start();
      await monitor.waitForIdle();
      forwardWindow.flush();
      await monitor.waitForDeferredClaims();
      const turn = await awaitSingleDownstreamTurn();
      expect(requestedFiles).toMatchObject(fileIds.map((file_id) => ({ file_id })));
      expect(turn.media).toMatchObject(media);
    } finally {
      forwardWindow.restore();
    }
  });

  it("delivers a forwarded burst without its attachment when the deferred download fails", async () => {
    saveRemoteMedia.mockRejectedValueOnce(
      new MediaFetchError("http_error", "Telegram file download HTTP 502", { status: 502 }),
    );
    await spool(
      forwardedTextUpdate({ updateId: 601, messageId: 1, text: "Forwarded context" }),
      forwardedPhotoUpdate({ updateId: 602, messageId: 2 }),
    );
    const { monitor } = await createMonitor({ onRuntimeError: vi.fn() });
    const forwardWindow = holdForwardWindow();

    try {
      monitor.start();
      await monitor.waitForIdle();
      expect(saveRemoteMedia).not.toHaveBeenCalled();
      forwardWindow.flush();
      await monitor.waitForDeferredClaims();
    } finally {
      forwardWindow.restore();
      await monitor.stop();
    }

    expect(saveRemoteMedia).toHaveBeenCalledOnce();
    expect(downstreamTurns).toHaveBeenCalledOnce();
    expect(downstreamTurns.mock.calls[0]?.[0].Body).toContain("Forwarded context");
    await tombstones(601, 602);
  });
});
