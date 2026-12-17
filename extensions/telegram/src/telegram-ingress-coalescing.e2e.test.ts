import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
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
import { prepareSkillCommandsForWorkspace } from "openclaw/plugin-sdk/skill-commands-runtime";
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
await import("./runtime.js");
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
const {
  captureNextDownstreamTurn,
  awaitSingleDownstreamTurn,
  holdFirstDownstreamTurn,
  holdDownstreamLane,
} = createDownstreamTurnFixture(downstreamTurns);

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

  function createHangingGetFileTransport() {
    const firstGetFile = createDeferred<void>();
    const getFileCalls: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
      if (!url.includes("/getFile")) {
        return Response.json({ ok: true, result: true });
      }
      getFileCalls.push(url);
      firstGetFile.resolve();
      return await new Promise<Response>((_resolve, reject) => {
        const requestSignal = init?.signal;
        if (requestSignal?.aborted) {
          reject(new Error("getFile aborted"));
        }
        requestSignal?.addEventListener("abort", () => reject(new Error("getFile aborted")), {
          once: true,
        });
      });
    }) as unknown as typeof fetch;
    return {
      firstGetFile: firstGetFile.promise,
      getFileCalls,
      telegramTransport: { fetch: fetchImpl, sourceFetch: fetchImpl, close: async () => {} },
    };
  }

  async function advanceInsideWatchdog(totalMs: number, signal: AbortSignal) {
    for (let elapsedMs = 0; elapsedMs < totalMs; elapsedMs += 5_000) {
      await withinTest(vi.advanceTimersByTimeAsync(5_000), signal);
    }
  }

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
      await withinTest(
        vi.waitFor(
          async () => {
            monitor.requestDrain();
            await vi.advanceTimersByTimeAsync(1_000);
            expect(await queue.listPending({ limit: "all" })).toEqual([]);
            expect(await queue.listClaims()).toEqual([]);
          },
          { timeout: 10_000 },
        ),
        signal,
      );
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
    const { getFileCalls, telegramTransport } = createHangingGetFileTransport();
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
      for (const update of album) {
        await withinTest(monitor.admit(update), signal);
      }
      await withinTest(
        vi.waitFor(async () => {
          await vi.advanceTimersByTimeAsync(40);
          expect(getFileCalls).toHaveLength(1);
        }),
        signal,
      );
      await advanceInsideWatchdog(140_000, signal);
      await withinTest(
        vi.waitFor(
          async () => {
            monitor.requestDrain();
            await vi.advanceTimersByTimeAsync(1_000);
            expect(await queue.listPending({ limit: "all" })).toEqual([]);
            expect(await queue.listClaims()).toEqual([]);
          },
          { timeout: 10_000 },
        ),
        signal,
      );
      expect(downstreamTurns).toHaveBeenCalledOnce();
      expect(downstreamTurns.mock.calls[0]?.[0].Body).toContain(
        "[media unavailable: 4 of 4 attachments could not be downloaded]",
      );
      await tombstones(911, 912, 913, 914);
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
    "single DM",
    "combined text",
    "group",
    "forward",
    "forwarded command",
    "album",
    "native skill caption",
    "text directives disabled",
    "group text directives disabled",
    "slash path",
    "leading slash path",
    "shortened fragment",
  ] as const)(
    "refreshes pre-flush edits for $0 without dispatching late edits",
    async (kind, { signal, onTestFinished }) => {
      const textCommandsDisabled =
        kind === "text directives disabled" || kind === "group text directives disabled";
      const group = kind === "group" || kind === "group text directives disabled";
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
      const { monitor } = await createMonitor({
        ...(kind === "native skill caption" ? { skillCommands: nativeSkillCommands } : {}),
        config: {
          ...(kind === "native skill caption"
            ? { commands: { native: true, nativeSkills: true } }
            : textCommandsDisabled
              ? { commands: { text: false } }
              : {}),
          ...(kind === "group text directives disabled"
            ? { agents: { entries: { main: { groupChat: { mentionPatterns: ["RoboClaw"] } } } } }
            : {}),
          messages: { groupChat: { visibleReplies: "automatic" } },
          channels: {
            telegram: {
              dmPolicy: "allowlist",
              allowFrom: ["111"],
              groupPolicy: "allowlist",
              groupAllowFrom: ["111"],
              groups: { "*": { requireMention: false } },
            },
          },
        },
      });
      useIngressTimers();
      const photo = kind === "album" || kind === "native skill caption";
      const forwarded = kind === "forward" || kind === "forwarded command";
      const fragment = kind === "shortened fragment";
      const originalText = fragment ? `${"x".repeat(4093)}fix` : "Friday";
      const editedText = fragment
        ? `${"x".repeat(3993)}fix`
        : kind === "slash path"
          ? "Check the config in /etc/openclaw"
          : kind === "leading slash path"
            ? "/tmp is the working directory"
            : kind === "group text directives disabled"
              ? "RoboClaw /think high"
              : kind === "text directives disabled"
                ? "/etc/openclaw /think high"
                : kind === "forwarded command"
                  ? "/think high"
                  : kind === "native skill caption"
                    ? "/buffer_skill"
                    : "Monday";
      const original = photo
        ? photoUpdate({ updateId: 701, messageId: 1, caption: "Friday" })
        : forwarded
          ? forwardedTextUpdate({ updateId: 701, messageId: 1, text: "Friday" })
          : textUpdate({ updateId: 701, messageId: 1, text: originalText });
      const message = {
        ...original.message,
        ...(group
          ? { chat: { id: -111, type: "supergroup" as const, title: "Planning", is_forum: false } }
          : {}),
      };
      const edit = (update_id: number, text: string) => ({
        update_id,
        edited_message: {
          ...message,
          edit_date: message.date,
          ...(photo
            ? {
                caption: text,
                ...(kind === "native skill caption" && text === editedText
                  ? { caption_entities: [{ type: "bot_command" as const, offset: 0, length: 13 }] }
                  : {}),
              }
            : {
                text,
                ...(fragment && text === editedText
                  ? { entities: [{ type: "bold" as const, offset: 3993, length: 3 }] }
                  : kind === "leading slash path"
                    ? { entities: [{ type: "bot_command" as const, offset: 0, length: 4 }] }
                    : kind === "forwarded command"
                      ? { entities: [{ type: "bot_command" as const, offset: 0, length: 6 }] }
                      : {}),
              }),
        },
      });
      monitor.start();
      try {
        await monitor.admit({ ...original, message });
        await monitor.waitForIdle();
        if (kind !== "single DM" && !group && kind !== "leading slash path") {
          const second = photo
            ? photoUpdate({ updateId: 702, messageId: 2, caption: "Keep this" })
            : forwarded
              ? forwardedTextUpdate({ updateId: 702, messageId: 2, text: "Keep this" })
              : textUpdate({ updateId: 702, messageId: 2, text: fragment ? "ture" : "Keep this" });
          await monitor.admit(second);
          await monitor.waitForIdle();
        }
        await monitor.admit(edit(704, editedText));
        await monitor.waitForIdle();
        await monitor.admit(edit(703, "Sunday"));
        await monitor.waitForIdle();
        expect(downstreamTurns).not.toHaveBeenCalled();
        const dispatched = captureNextDownstreamTurn();
        await vi.advanceTimersByTimeAsync(forwarded ? 1_000 : 300);
        const turn = await withinTest(dispatched, signal);
        await monitor.waitForDeferredClaims();
        expect(turn.RawBody).toBe(
          kind === "single DM" || group || kind === "leading slash path"
            ? editedText
            : fragment
              ? `${"x".repeat(3993)}**fix**ture`
              : `${editedText}\nKeep this`,
        );
        if (photo) {
          expect(turn.media).toHaveLength(2);
        }
        if (kind === "native skill caption") {
          expect(turn.CommandSource).toBeUndefined();
        }
        if (kind === "forwarded command") {
          expect(turn.CommandInterpretationSuppressed).toBe(true);
        }
        await monitor.admit(edit(705, "Tuesday"));
        await monitor.waitForIdle();
        expect(downstreamTurns).toHaveBeenCalledOnce();
        expect(turn.RawBody).not.toContain("Tuesday");
        expect(runtimeErrors).toEqual([]);
      } finally {
        await monitor.stop();
      }
    },
  );

  it.for([
    "command",
    "native skill",
    "other bot",
    "inline directive",
    "multiline directive",
    "routed model alias",
    "addressed model alias",
    "addressed default",
    "group prefix",
    "unauthorized sender",
  ] as const)("keeps the buffered original for a pre-flush $0 edit", async (kind, { signal }) => {
    const addressed = kind === "addressed model alias" || kind === "addressed default";
    const routed = addressed || kind === "routed model alias" || kind === "group prefix";
    const addressedCommand = `/${kind === "addressed default" ? "default" : "route-model"}@${telegramBotInfoForTest.username}`;
    const { monitor } = await createMonitor({
      ...(kind === "native skill" ? { skillCommands: nativeSkillCommands } : {}),
      config: {
        ...(addressed
          ? { commands: { native: false, text: true } }
          : kind === "native skill"
            ? { commands: { native: true, nativeSkills: true } }
            : {}),
        agents: {
          entries: {
            main: {},
            routed: {
              models: { "openai/gpt-test": { alias: "route-model" } },
              groupChat: { mentionPatterns: ["RoboClaw"] },
            },
          },
        },
        bindings: [
          {
            agentId: "routed",
            match: { channel: "telegram", peer: { kind: "group", id: "-111" } },
          },
          { agentId: "main", match: { channel: "telegram", accountId: "default" } },
        ],
        messages: { groupChat: { visibleReplies: "automatic" } },
        channels: {
          telegram: {
            dmPolicy: "allowlist",
            allowFrom: ["111"],
            groupPolicy: "allowlist",
            groupAllowFrom: ["111"],
            groups: { "*": { requireMention: false } },
          },
        },
      },
    });
    useIngressTimers();
    const original = textUpdate({ updateId: 711, messageId: 1, text: "Friday" });
    const message = {
      ...original.message,
      ...(routed
        ? { chat: { id: -111, type: "supergroup" as const, title: "Planning", is_forum: false } }
        : {}),
    };
    const mention = `@${telegramBotInfoForTest.username}`;
    monitor.start();
    try {
      await monitor.admit({ ...original, message });
      await monitor.waitForIdle();
      await monitor.admit({
        update_id: 712,
        edited_message: {
          ...message,
          edit_date: message.date,
          text:
            kind === "command"
              ? "/reset"
              : kind === "native skill"
                ? "/buffer_skill"
                : addressed
                  ? addressedCommand
                  : kind === "other bot"
                    ? "/start@OtherBot"
                    : kind === "inline directive"
                      ? "/etc/openclaw /think high"
                      : kind === "multiline directive"
                        ? "/debug show\n/think high"
                        : kind === "group prefix"
                          ? "RoboClaw /think high"
                          : kind === "routed model alias"
                            ? `${mention} /route-model`
                            : "Monday",
          ...(kind === "command"
            ? { entities: [{ type: "bot_command" as const, offset: 0, length: 6 }] }
            : kind === "native skill"
              ? { entities: [{ type: "bot_command" as const, offset: 0, length: 13 }] }
              : addressed
                ? {
                    entities: [
                      { type: "bot_command" as const, offset: 0, length: addressedCommand.length },
                    ],
                  }
                : kind === "other bot"
                  ? { entities: [{ type: "bot_command" as const, offset: 0, length: 15 }] }
                  : kind === "unauthorized sender"
                    ? { from: { id: 222, is_bot: false, first_name: "Other" } }
                    : kind === "routed model alias"
                      ? {
                          entities: [
                            { type: "mention" as const, offset: 0, length: mention.length },
                          ],
                        }
                      : {}),
        },
      });
      await monitor.waitForIdle();
      const dispatched = captureNextDownstreamTurn();
      await vi.advanceTimersByTimeAsync(300);
      await monitor.waitForDeferredClaims();
      expect(downstreamTurns).toHaveBeenCalledOnce();
      const turn = await withinTest(dispatched, signal);
      expect(turn.RawBody).toBe("Friday");
      if (routed) {
        expect(turn.SessionKey).toMatch(/^agent:routed:/);
      }
      expect(turn.CommandSource).toBeUndefined();
      expect(runtimeErrors).toEqual([]);
    } finally {
      await monitor.stop();
    }
  });

  it.for([
    {
      kind: "album argument",
      captions: ["/think", "high"],
      edited: "low",
      expected: "/think\nhigh",
    },
    {
      kind: "reordered album argument",
      captions: ["high", "/think"],
      edited: "low",
      expected: "/think\nhigh",
      editFirst: true,
    },
    {
      kind: "multiline control album",
      captions: ["/restart", "Keep this"],
      edited: "Monday",
      expected: "/restart\nKeep this",
      editFirst: true,
    },
    {
      kind: "group mention control album",
      captions: ["Friday", "Keep this"],
      edited: "/restart",
      expected: "Friday\nKeep this",
      editFirst: true,
    },
    {
      kind: "workspace skill album",
      captions: ["Friday", "Keep this"],
      edited: "/buffer_skill",
      expected: "Friday\nKeep this",
      editFirst: true,
    },
    {
      kind: "formatted command album",
      captions: ["Friday", "Keep this"],
      edited: "/restart",
      expected: "`/restart`\nKeep this",
      editFirst: true,
    },
    {
      kind: "forwarded command album",
      captions: ["First caption", "Second caption"],
      edited: "/think high",
      expected: "First caption\n/think high",
    },
    {
      kind: "forwarded reset album",
      captions: ["First caption", "Second caption"],
      edited: "/reset",
      expected: "/reset\nSecond caption",
      contextBody: "Second caption",
      editFirst: true,
    },
    {
      kind: "formatted reset album",
      captions: ["Friday", "Keep this"],
      edited: "/reset",
      expected: "`/reset`\nKeep this",
      contextBody: "Keep this",
      editFirst: true,
    },
    {
      kind: "album directive",
      captions: ["/etc/openclaw", "Please review"],
      edited: "Please review /think high",
      expected: "/etc/openclaw\nPlease review",
      contextBody: "Please review",
    },
    {
      kind: "text directive",
      captions: ["/etc/openclaw", "Please review"],
      edited: "Please review /think high",
      expected: "/etc/openclaw\nPlease review",
      contextBody: "Please review",
    },
  ])("preserves assembled commands for a pre-flush $kind edit", async (testCase, { signal }) => {
    const forwarded =
      testCase.kind === "forwarded command album" || testCase.kind === "forwarded reset album";
    const formatted =
      testCase.kind === "formatted command album" || testCase.kind === "formatted reset album";
    const workspaceDir = path.join(stateDir, "routed-workspace");
    if (testCase.kind === "workspace skill album") {
      const skillDir = path.join(workspaceDir, "skills", "buffer-skill");
      await fs.mkdir(skillDir, { recursive: true });
      await fs.writeFile(
        path.join(skillDir, "SKILL.md"),
        "---\nname: buffer-skill\ndescription: Verify buffered skill commands.\nuser-invocable: true\ncommand-dispatch: tool\ncommand-tool: session_status\n---\nInspect session status for this request.\n",
      );
    }
    const config: OpenClawConfig = {
      ...(testCase.kind === "group mention control album" || formatted
        ? {
            commands: { allowFrom: { telegram: ["222"] } },
            ...(testCase.kind === "group mention control album"
              ? { agents: { entries: { main: { groupChat: { mentionPatterns: ["restart"] } } } } }
              : {}),
            messages: { groupChat: { visibleReplies: "automatic" as const } },
          }
        : {}),
      ...(testCase.kind === "workspace skill album"
        ? {
            commands: { nativeSkills: false },
            agents: {
              entries: {
                main: { workspace: path.join(stateDir, "main-workspace") },
                routed: { workspace: workspaceDir },
              },
            },
            bindings: [
              {
                agentId: "routed",
                match: { channel: "telegram", peer: { kind: "group" as const, id: "-111" } },
              },
              { agentId: "main", match: { channel: "telegram", accountId: "default" } },
            ],
            messages: { groupChat: { visibleReplies: "automatic" as const } },
          }
        : {}),
      channels: {
        telegram: {
          dmPolicy: "open",
          allowFrom: ["*"],
          groupPolicy: "allowlist",
          groupAllowFrom: ["111"],
          groups: { "*": { requireMention: false } },
        },
      },
    };
    const { monitor } = await createMonitor({ config });
    let editedText = testCase.edited;
    if (testCase.kind === "workspace skill album") {
      const commands = await prepareSkillCommandsForWorkspace({
        cfg: config,
        agentId: "routed",
        workspaceDir,
      });
      const skill = commands.find((command) => command.skillName === "buffer-skill");
      if (!skill) {
        throw new Error("Workspace skill fixture was not discovered");
      }
      expect(skill.dispatch).toEqual({ kind: "tool", toolName: "session_status", argMode: "raw" });
      editedText = `/${skill.name}`;
    }
    useIngressTimers();
    const updates = testCase.captions.map((caption, index) =>
      testCase.kind === "text directive"
        ? textUpdate({ updateId: 731 + index, messageId: 101 + index, text: caption })
        : photoUpdate({ updateId: 731 + index, messageId: 1 + index, caption }),
    );
    if (testCase.kind === "text directive") {
      Object.assign(updates[0]!.message, {
        reply_to_message: textUpdate({
          updateId: 730,
          messageId: 100,
          text: "Earlier request",
        }).message,
      });
    }
    if (
      testCase.kind === "group mention control album" ||
      testCase.kind === "workspace skill album" ||
      formatted
    ) {
      for (const update of updates) {
        Object.assign(update.message, {
          chat: { id: -111, type: "supergroup", title: "Planning", is_forum: false },
        });
      }
    }
    if (forwarded) {
      for (const update of updates) {
        Object.assign(update.message, {
          forward_origin: forwardedPhotoUpdate({ updateId: 731, messageId: 1 }).message
            .forward_origin,
        });
      }
    }
    const edited = updates[testCase.editFirst ? 0 : 1]!.message;
    monitor.start();
    try {
      for (const update of updates) {
        await monitor.admit(update);
        await monitor.waitForIdle();
      }
      await monitor.admit({
        update_id: 733,
        edited_message: {
          ...edited,
          edit_date: edited.date,
          ...(testCase.kind === "text directive" ? { text: editedText } : { caption: editedText }),
          ...(formatted
            ? {
                caption_entities: [{ type: "code" as const, offset: 0, length: editedText.length }],
              }
            : {}),
        },
      });
      await monitor.waitForIdle();
      expect(downstreamTurns).not.toHaveBeenCalled();
      const dispatched = captureNextDownstreamTurn();
      await vi.advanceTimersByTimeAsync(300);
      await monitor.waitForDeferredClaims();
      expect(downstreamTurns).toHaveBeenCalledOnce();
      const turn = await withinTest(dispatched, signal);
      if (forwarded) {
        expect(turn.CommandInterpretationSuppressed).toBe(true);
        expect(turn.media).toHaveLength(2);
      } else if (!formatted) {
        expect(turn.CommandBody).toBe(testCase.expected);
      }
      if (testCase.kind === "workspace skill album") {
        expect(turn.SessionKey).toMatch(/^agent:routed:/);
      }
      if (testCase.kind === "workspace skill album" || formatted) {
        expect(turn.media).toHaveLength(2);
      }
      expect(turn.RawBody).toBe(testCase.expected);
      if (testCase.contextBody !== undefined) {
        const selectedId = testCase.kind === "text directive" ? "102" : "2";
        expect(
          telegramPromptContextHistory(turn.ChannelStructuredContext ?? []).find(
            (message) => message.messageId === selectedId,
          )?.body,
        ).toBe(testCase.contextBody);
      }
      expect(runtimeErrors).toEqual([]);
    } finally {
      await monitor.stop();
    }
  });

  it.for(["hard", "soft"] as const)(
    "preserves native $0 reset context for a formatted channel post",
    async (kind, { signal }) => {
      const { monitor } = await createMonitor({
        config: {
          commands: { native: true, allowFrom: { telegram: ["*"] } },
          messages: {
            inbound: { debounceMs: 0 },
            groupChat: { visibleReplies: "automatic" },
          },
          channels: {
            telegram: {
              groupPolicy: "open",
              groupAllowFrom: ["*"],
              historyLimit: 5,
              groups: { "-111": { requireMention: false } },
            },
          },
        },
      });
      const chat = { id: -111, type: "channel" as const, title: "Planning" };
      const previous = {
        ...textUpdate({ updateId: 751, messageId: 1, text: "Earlier channel context" }).message,
        chat,
        sender_chat: chat,
        from: undefined,
      };
      const text = kind === "soft" ? "/reset soft" : "/reset";
      monitor.start();
      try {
        const first = captureNextDownstreamTurn();
        await monitor.admit({ update_id: 751, channel_post: previous });
        await withinTest(first, signal);
        await monitor.waitForIdle();
        await monitor.waitForDeferredClaims();
        const dispatched = captureNextDownstreamTurn();
        await monitor.admit({
          update_id: 752,
          channel_post: {
            ...previous,
            message_id: 2,
            date: previous.date + 1,
            text,
            entities: [
              { type: "bot_command", offset: 0, length: 6 },
              {
                type: "bold",
                offset: kind === "soft" ? 7 : 0,
                length: kind === "soft" ? 4 : 6,
              },
            ],
          },
        });
        const turn = await withinTest(dispatched, signal);
        await monitor.waitForDeferredClaims();
        expect(turn.CommandSource).toBe("native");
        expect(turn.CommandBody).toBe(text);
        expect(
          telegramPromptContextHistory(turn.ChannelStructuredContext ?? []).find(
            (message) => message.messageId === "1",
          )?.body,
        ).toBe(kind === "soft" ? "Earlier channel context" : undefined);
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

  it("keeps an album retryable when its media is replaced before hydration", async ({ signal }) => {
    const failed = createDeferred<unknown>();
    const { monitor } = await createMonitor({
      onRuntimeError: (error) => failed.resolve(error),
    });
    const timers = holdTelegramMediaTimeouts(40);
    const original = photoUpdate({ updateId: 721, messageId: 1, caption: "Friday" });
    const queue = openTelegramIngressQueue({ stateDir });
    monitor.start();
    try {
      await monitor.admit(original);
      await monitor.waitForIdle();
      await monitor.admit({
        update_id: 722,
        edited_message: {
          ...original.message,
          edit_date: original.message.date,
          caption: "Monday",
          photo: photoUpdate({ updateId: 722, messageId: 2 }).message.photo,
        },
      });
      await monitor.waitForIdle();
      flushHeldQuietWindow(timers, 40);
      expect(String(await withinTest(failed.promise, signal))).toContain(
        "media changed during resolution",
      );
      await monitor.waitForDeferredClaims();
      await monitor.pause();
      expect(downstreamTurns).not.toHaveBeenCalled();
      expect(await queue.listPending({ limit: "all" })).toMatchObject([
        { id: telegramQueueEventId(721) },
      ]);
    } finally {
      timers.mockRestore();
      await monitor.stop();
    }
  });

  it.for(["immediate", "buffered"] as const)(
    "applies the latest same-second $0 DM caption edit only to its captured photo",
    async (kind, { signal }) => {
      const buffered = kind === "buffered";
      const { monitor } = await createMonitor();
      const { headDispatched, releaseHead } = holdFirstDownstreamTurn();
      if (buffered) {
        useIngressTimers();
      }
      const original = photoUpdate({ updateId: 801, messageId: 1, caption: "Old" });
      const message = {
        ...original.message,
        media_group_id: undefined,
        ...(buffered
          ? {
              forward_origin: forwardedPhotoUpdate({ updateId: 801, messageId: 1 }).message
                .forward_origin,
            }
          : {}),
      };
      const latestUpdateId = buffered ? 804 : 803;
      const capturedCaption = buffered ? "Buffered" : "Old";
      const edit = (update_id: number, caption: string, photo = message.photo) => ({
        update_id,
        edited_message: { ...message, edit_date: message.date, caption, photo },
      });
      monitor.start();
      try {
        await monitor.admit({ update_id: original.update_id, message });
        if (buffered) {
          await monitor.waitForIdle();
          await monitor.admit(edit(802, "Buffered"));
          await monitor.waitForIdle();
          await vi.advanceTimersByTimeAsync(1_000);
        }
        await withinTest(headDispatched.promise, signal);
        await monitor.admit(edit(latestUpdateId, "Latest"));
        await monitor.waitForIdle();
        await monitor.admit(edit(latestUpdateId - 1, "Earlier"));
        await monitor.waitForIdle();
        expect(downstreamTurns).toHaveBeenCalledOnce();
        const [turn, , lifecycle] = downstreamTurns.mock.calls[0]!;
        expect(turn.RawBody).toBe(capturedCaption);
        expect(await lifecycle?.readQueuedEdit?.()).toBe("Latest");
        const replacement = photoUpdate({ updateId: latestUpdateId + 1, messageId: 2 }).message
          .photo;
        await monitor.admit(edit(latestUpdateId + 1, "Replacement", replacement));
        await monitor.waitForIdle();
        expect(await lifecycle?.readQueuedEdit?.()).toBe(capturedCaption);
        releaseHead.resolve();
        await withinTest(monitor.waitForDeferredClaims(), signal);
        await tombstones(
          801,
          ...(buffered ? [802] : []),
          latestUpdateId - 1,
          latestUpdateId,
          latestUpdateId + 1,
        );
      } finally {
        releaseHead.resolve();
        await monitor.stop();
      }
    },
  );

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

    const turn = await awaitSingleDownstreamTurn();
    expect(turn.Body).toContain("First note");
    expect(turn.media).toMatchObject([{ path: "/tmp/photo-1.jpg", kind: "image" }]);
    await monitor.waitForDeferredClaims();
    expect(downstreamTurns).toHaveBeenCalledOnce();
    await tombstones(301, 302);

    await monitor.stop();
    await telegramTransport.close();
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
