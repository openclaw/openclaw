import { createHash } from "node:crypto";
import { resetPluginRuntimeStateForTest } from "openclaw/plugin-sdk/channel-test-helpers";
import {
  AsyncWorkScope,
  createDeferred,
  getAsyncWorkSignal,
} from "openclaw/plugin-sdk/concurrency-runtime";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { loadPluginInstanceForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import * as runtimeEnv from "openclaw/plugin-sdk/runtime-env";
import { afterEach, expect, it, vi } from "vitest";
import {
  createBot,
  createContext,
  describeTelegramDispatch,
  dispatchWithContext,
  dispatchReplyWithBufferedBlockDispatcher,
  generateTopicLabel,
  mockDefaultSessionEntry,
} from "./bot-message-dispatch.test-harness.js";
import { getTelegramBackgroundContext, getTelegramRuntime } from "./runtime.js";
import {
  clearTelegramRuntimeForTest,
  resetTelegramTopicNameCacheForTest,
} from "./runtime.test-support.js";
import { useTelegramHttpFixture } from "./send.telegram-http.test-support.js";
import {
  getTopicName,
  resolveTelegramDirectTopicNameCacheScope,
  updateTopicName,
} from "./topic-name-cache.js";

const topicContext = (RawBody: string, ThreadLabel: string, accountId = "default", extra = {}) =>
  createContext({
    accountId,
    ctxPayload: { ...createContext().ctxPayload, RawBody, ThreadLabel, ...extra },
  });
const replyWith = (text: string) =>
  dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
    await dispatcherOptions.deliver({ text }, { kind: "final" });
    return { queuedFinal: true };
  });

async function withManagedTelegram(run: () => Promise<void>): Promise<void> {
  const instance = await loadPluginInstanceForTest({
    pluginId: "telegram",
    config: { plugins: { allow: ["telegram"], entries: { telegram: { enabled: true } } } },
  });
  try {
    await instance.run(run);
  } finally {
    await instance.dispose();
    resetPluginRuntimeStateForTest();
  }
}

describeTelegramDispatch("DM topic label recovery", () => {
  afterEach(() => vi.restoreAllMocks());
  const http = useTelegramHttpFixture();
  it("keeps detached auto-label writes with the managed Telegram instance across reload", async () => {
    replyWith("Done");
    clearTelegramRuntimeForTest();
    resetTelegramTopicNameCacheForTest();
    const instances: Awaited<ReturnType<typeof loadPluginInstanceForTest>>[] = [];
    const load = async () => {
      const instance = await loadPluginInstanceForTest({
        pluginId: "telegram",
        config: { plugins: { allow: ["telegram"], entries: { telegram: { enabled: true } } } },
      });
      instances.push(instance);
      return instance;
    };
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "default",
    );
    const options = {
      namespace: `telegram.topic-name-cache.${createHash("sha256").update(scope).digest("hex").slice(0, 16)}`,
      maxEntries: 2_048,
    };
    const label = createDeferred<string>();
    const log = vi.spyOn(runtimeEnv, "logVerbose");
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    generateTopicLabel.mockImplementation(async () => {
      const value = await label.promise;
      getAsyncWorkSignal()?.throwIfAborted();
      return value;
    });
    try {
      const previous = await load();
      await previous.run(() => updateTopicName(123, 777, { name: "New Thread" }, scope));
      const previousBackground = previous.run(getTelegramBackgroundContext);
      const oldStore = previous.run(() =>
        getTelegramRuntime().state.openKeyedStore<{ name: string; updatedAt: number }>(options),
      );
      const turn = new AsyncWorkScope();
      await turn.track(() =>
        previous.run(() =>
          dispatchWithContext({
            context: topicContext("Review an invoice", "New Thread"),
            bot,
            streamMode: "off",
          }),
        ),
      );
      await turn.drain();
      expect(generateTopicLabel).toHaveBeenCalledTimes(1);
      label.resolve("Invoice review");
      await vi.waitFor(() =>
        expect(log).toHaveBeenCalledWith("auto-topic-label: renamed topic 123/777"),
      );
      expect(edit).toHaveBeenCalledExactlyOnceWith(123, 777, { name: "Invoice review" });
      expect(await oldStore.lookup("123:777")).toMatchObject({ name: "Invoice review" });
      await previous.dispose();
      resetPluginStateStoreForTests();
      const successor = await load();
      await expect(successor.run(() => getTopicName(123, 777, scope))).resolves.toBe(
        "Invoice review",
      );
      expect(() =>
        previousBackground(() => updateTopicName(123, 777, { name: "Stale background" }, scope)),
      ).toThrow(/reloaded or disabled/u);
      await expect(
        oldStore.register("123:777", { name: "Stale owner", updatedAt: Date.now() }),
      ).rejects.toThrow(/runtime is no longer active/u);
      await expect(successor.run(() => getTopicName(123, 777, scope))).resolves.toBe(
        "Invoice review",
      );
    } finally {
      label.resolve("Invoice review");
      for (const instance of instances.toReversed()) {
        await instance.dispose();
      }
      resetPluginRuntimeStateForTest();
      resetTelegramTopicNameCacheForTest();
    }
  });
  it("names from the first real message after a command, outside the closed turn scope", async () =>
    withManagedTelegram(async () => {
      replyWith("Done");
      generateTopicLabel.mockImplementation(async () => {
        await new Promise(setImmediate);
        getAsyncWorkSignal()?.throwIfAborted();
        return "Invoice review";
      });
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic");
      const command = topicContext("/model", "New Thread", "default", { CommandSource: "text" });
      await dispatchWithContext({ context: command, bot, streamMode: "off" });
      expect(generateTopicLabel).not.toHaveBeenCalled();
      const turn = new AsyncWorkScope();
      const real = topicContext("/tmp/report.csv summarize", "New Thread");
      await turn.track(() => dispatchWithContext({ context: real, bot, streamMode: "off" }));
      await turn.drain();
      await vi.waitFor(() =>
        expect(edit).toHaveBeenCalledWith(123, 777, { name: "Invoice review" }),
      );
    }));
  it("preserves an explicit topic-edit after failed labeling without a service-message echo", async () =>
    withManagedTelegram(async () => {
      const cfg = {
        ...http.cfg,
        channels: {
          telegram: {
            ...http.cfg.channels.telegram,
            accounts: { alerts: { botToken: "654321:topic-recovery-fixture" } },
            actions: { editForumTopic: true },
          },
        },
      };
      const scope = resolveTelegramDirectTopicNameCacheScope(
        createContext().turn.storePath,
        "alerts",
      );
      await updateTopicName(123, 777, { name: "New Thread" }, scope);
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic");
      const context = () => topicContext("Review an invoice", "New Thread", "alerts");
      replyWith("Invoice details");
      generateTopicLabel.mockResolvedValueOnce(null).mockResolvedValue("Invoice review");
      await dispatchWithContext({ context: context(), cfg, bot, streamMode: "off" });
      await vi.waitFor(() => expect(generateTopicLabel).toHaveBeenCalledTimes(1));
      mockDefaultSessionEntry({ sessionId: "s1", systemSent: true });
      const skipLog = vi.spyOn(runtimeEnv, "logVerbose");
      dispatchReplyWithBufferedBlockDispatcher.mockImplementationOnce(
        async ({ dispatcherOptions }) => {
          const { handleTelegramAction } = await import("./action-runtime.js");
          await handleTelegramAction(
            {
              action: "topic-edit",
              chatId: "123",
              threadId: 777,
              name: "Manual invoice title",
              accountId: "alerts",
            },
            cfg,
          );
          await dispatcherOptions.deliver({ text: "Renamed the topic" }, { kind: "final" });
          return { queuedFinal: true };
        },
      );
      await dispatchWithContext({ context: context(), cfg, bot, streamMode: "off" });
      await vi.waitFor(() => expect(generateTopicLabel).toHaveBeenCalledTimes(2));
      await vi.waitFor(() =>
        expect(skipLog).toHaveBeenCalledWith(
          "auto-topic-label: topic name changed, skipping rename",
        ),
      );
      expect(http.requests).toEqual([
        {
          method: "editForumTopic",
          fields: { chat_id: "123", message_thread_id: 777, name: "Manual invoice title" },
        },
      ]);
      expect(await getTopicName(123, 777, scope)).toBe("Manual invoice title");
      expect(edit).not.toHaveBeenCalled();
    }));

  it.each(["empty", "model error", "Telegram error"])(
    "retries after %s even when the reply has already completed",
    async (failure) =>
      withManagedTelegram(async () => {
        replyWith("Invoice details");
        generateTopicLabel.mockImplementationOnce(async () => {
          if (failure === "model error") {
            throw new Error("model unavailable");
          }
          return failure === "empty" ? null : "Invoice review";
        });
        generateTopicLabel.mockResolvedValue("Invoice review");
        const bot = createBot();
        const edit = vi.spyOn(bot.api, "editForumTopic");
        if (failure === "Telegram error") {
          edit.mockRejectedValueOnce(new Error("edit unavailable"));
        }
        const scope = resolveTelegramDirectTopicNameCacheScope(
          createContext().turn.storePath,
          "default",
        );
        await updateTopicName(123, 777, { name: "New Thread" }, scope);
        const context = () => topicContext("Review an invoice", "New Thread");
        await dispatchWithContext({ context: context(), bot, streamMode: "off" });
        await vi.waitFor(() => expect(generateTopicLabel).toHaveBeenCalledTimes(1));
        if (failure === "Telegram error") {
          await vi.waitFor(() => expect(edit).toHaveBeenCalledTimes(1));
        }
        mockDefaultSessionEntry({ sessionId: "s1", systemSent: true });
        await dispatchWithContext({ context: context(), bot, streamMode: "off" });
        await vi.waitFor(() => expect(generateTopicLabel).toHaveBeenCalledTimes(2));
        await vi.waitFor(async () =>
          expect(await getTopicName(123, 777, scope)).toBe("Invoice review"),
        );
        const context2 = topicContext("Check the total", "Invoice review");
        await dispatchWithContext({ context: context2, bot, streamMode: "off" });
        expect(generateTopicLabel).toHaveBeenCalledTimes(2);
        expect(edit).toHaveBeenLastCalledWith(123, 777, { name: "Invoice review" });
      }),
  );
});
