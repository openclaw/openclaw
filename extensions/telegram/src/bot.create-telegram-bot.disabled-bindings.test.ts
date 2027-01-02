import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  createChannelIngressQueueForTests,
  createPluginStateSyncKeyedStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { dispatchInboundMessage, resetInboundDedupe } from "openclaw/plugin-sdk/reply-runtime";
import {
  getSessionBindingService,
  testing as sessionBindingTesting,
} from "openclaw/plugin-sdk/session-binding-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTelegramBotCore } from "./bot-core.js";
import {
  apiCalls,
  chat,
  from,
  createBot as createNativeBot,
  harness,
  publishTelegramTestConfig,
} from "./bot.create-telegram-bot.native-pipeline.test-support.js";
import { telegramBotInfoForTest } from "./bot.create-telegram-bot.test-support.js";
import { TelegramPollingSession } from "./polling-session.js";
import { getTelegramRuntime, setTelegramRuntime } from "./runtime.js";
import {
  resetTelegramMessageCacheForTest,
  resetTelegramSentMessageCacheForTest,
} from "./runtime.test-support.js";
import type { TelegramIngressWorkerMessage } from "./telegram-ingress-worker.js";
import {
  TELEGRAM_THREAD_BINDINGS_MAX_ENTRIES,
  TELEGRAM_THREAD_BINDINGS_NAMESPACE,
  type TelegramThreadBindingRecord,
} from "./thread-bindings-store.js";
import { getTelegramThreadBindingManager } from "./thread-bindings.js";

const accountId = "work";
const conversation = { channel: "telegram", accountId, conversationId: String(chat.id) };
const token = "123456:synthetic_disabled_binding_test";
const service = getSessionBindingService();

beforeEach(() => {
  sessionBindingTesting.resetSessionBindingAdaptersForTests();
  harness.replySpy.mockResolvedValue({ text: "ordinary reply" });
});

afterEach(async () => {
  try {
    await getTelegramThreadBindingManager(accountId)?.stop();
  } finally {
    resetInboundDedupe();
    resetTelegramMessageCacheForTest();
    resetTelegramSentMessageCacheForTest();
    sessionBindingTesting.resetSessionBindingAdaptersForTests();
  }
});

async function prepareConfig(scope: "channel" | "account" | "enabled", idleHours = 24) {
  const state = harness.state;
  const cfg: OpenClawConfig = {
    agents: {
      ownership: "explicit",
      entries: { main: { workspace: state.workspaceDir } },
      defaults: { workspace: state.workspaceDir, skipBootstrap: true },
    },
    bindings: [{ agentId: "main", match: { channel: "telegram", accountId } }],
    commands: { native: false, nativeSkills: false },
    messages: { inbound: { debounceMs: 0 } },
    plugins: { enabled: false },
    session: { dmScope: "per-channel-peer", threadBindings: { enabled: true } },
    channels: {
      telegram: {
        botToken: token,
        dmPolicy: "open",
        allowFrom: ["*"],
        streaming: { mode: "off" },
        threadBindings: { enabled: scope !== "channel", idleHours },
        accounts: {
          [accountId]: scope === "account" ? { threadBindings: { enabled: false } } : {},
        },
      },
    },
  };
  publishTelegramTestConfig(cfg);
  await state.writeConfig(cfg);
  return cfg;
}

async function createBot(
  scope: "channel" | "account" | "enabled",
  botToken = token,
  idleHours = 24,
) {
  const cfg = await prepareConfig(scope, idleHours);
  if (botToken) {
    return createNativeBot(false, true, cfg, false, accountId);
  }
  return createTelegramBotCore({
    buildContext: buildChannelInboundEventContext,
    token: botToken,
    accountId,
    config: cfg,
    botInfo: telegramBotInfoForTest,
    telegramTransport: { fetch, sourceFetch: fetch, close: async () => {} },
  });
}

function storedBindings() {
  return createPluginStateSyncKeyedStoreForTests<TelegramThreadBindingRecord>("telegram", {
    namespace: TELEGRAM_THREAD_BINDINGS_NAMESPACE,
    maxEntries: TELEGRAM_THREAD_BINDINGS_MAX_ENTRIES,
  }).entries();
}

async function expectAvailableEmptyOwner() {
  expect(service.getCapabilities(conversation)).toEqual({
    adapterAvailable: true,
    bindSupported: false,
    unbindSupported: false,
    placements: [],
  });
  expect(await service.inspectByConversationAsync(conversation)).toMatchObject({
    status: "available",
    binding: null,
  });
  await expect(service.resolveByConversationAsync(conversation)).resolves.toBeNull();
}

async function expectUnavailableOwner() {
  expect(await service.inspectByConversationAsync(conversation)).toMatchObject({
    status: "unavailable",
  });
  await expect(service.resolveByConversationAsync(conversation)).rejects.toMatchObject({
    code: "BINDING_ADAPTER_UNAVAILABLE",
  });
}

it("answers an ordinary inbound message with account bindings disabled without persisting bindings", async () => {
  const bot = await createBot("account");
  await bot.handleUpdate({
    update_id: 1001,
    message: { message_id: 101, date: 1736380800, chat, from, text: "hello" },
  });
  const sent = apiCalls.mock.calls.filter(([method]) => method === "sendMessage");
  expect(sent).toEqual([["sendMessage", expect.objectContaining({ text: "ordinary reply" })]]);
  const payload = sent[0]?.[1];
  expect(isRecord(payload) ? String(payload.chat_id) : undefined).toBe(String(chat.id));
  await expectAvailableEmptyOwner();
  const targetSessionKey = "agent:main:subagent:synthetic-child";
  await expect(
    service.bind({
      conversation,
      targetSessionKey,
      targetKind: "subagent",
      placement: "current",
    }),
  ).rejects.toMatchObject({ code: "BINDING_CAPABILITY_UNSUPPORTED" });
  await expect(
    service.unbind({ scope: conversation, targetSessionKey, reason: "test" }),
  ).resolves.toEqual([]);
  expect(storedBindings()).toEqual([]);
  await bot.stop();
  await expectUnavailableOwner();
  expect(storedBindings()).toEqual([]);
});

it.each([
  ["channel", "channel"],
  ["enabled", "channel"],
  ["channel", "enabled"],
  ["enabled", "enabled"],
] as const)("keeps replacement owner: %s → %s", async (previous, next) => {
  const predecessor = await createBot(previous);
  const current = await createBot(next);
  await predecessor.stop();
  await predecessor.stop();
  if (next === "enabled") {
    expect(service.getCapabilities(conversation).bindSupported).toBe(true);
    await expect(service.resolveByConversationAsync(conversation)).resolves.toBeNull();
    if (previous === "enabled") {
      await current.handleUpdate({
        update_id: 1002,
        message: { message_id: 102, date: 1736380800, chat, from, text: "hello after restart" },
      });
      const sent = apiCalls.mock.calls.filter(([method]) => method === "sendMessage");
      expect(sent).toEqual([["sendMessage", expect.objectContaining({ text: "ordinary reply" })]]);
    }
  } else {
    await expectAvailableEmptyOwner();
  }
  await current.stop();
  await current.stop();
  expect(getTelegramThreadBindingManager(accountId)).toBeNull();
  await expectUnavailableOwner();
  expect(storedBindings()).toEqual([]);
});

it("promotes a newer enabled bot above an intervening disabled bot and cleans up on final stop", async () => {
  const first = await createBot("enabled", token, 1);
  const middle = await createBot("channel");
  const newest = await createBot("enabled", token, 24);
  expect(service.getCapabilities(conversation).bindSupported).toBe(true);
  expect(getTelegramThreadBindingManager(accountId)?.getIdleTimeoutMs()).toBe(86_400_000);
  await first.stop();
  await first.stop();
  await middle.stop();
  await middle.stop();
  expect(service.getCapabilities(conversation).bindSupported).toBe(true);
  await expect(service.resolveByConversationAsync(conversation)).resolves.toBeNull();
  await newest.stop();
  await newest.stop();
  expect(getTelegramThreadBindingManager(accountId)).toBeNull();
  await expectUnavailableOwner();
});

it("does not retain an owner when the real bot constructor fails with enabled bindings", async () => {
  await expect(createBot("enabled", "")).rejects.toThrow("Empty token!");
  await expectUnavailableOwner();
  expect(storedBindings()).toEqual([]);
  expect(harness.replySpy).not.toHaveBeenCalled();
  expect(apiCalls).not.toHaveBeenCalled();
});

it.each(["getMe", "deleteWebhook"])(
  "retires polling bindings when startup is canceled at %s",
  async (method) => {
    const cfg = await prepareConfig("enabled", 1);
    const abort = new AbortController();
    const requested = createDeferred<void>();
    const transportFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith(`/${method}`)) {
        const signal = init?.signal;
        if (!signal) {
          throw new Error("Expected account-owned Telegram transport cancellation");
        }
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => reject(new DOMException("canceled", "AbortError")),
            { once: true },
          );
          requested.resolve();
        });
      }
      return Response.json({ ok: true, result: true });
    };
    const session = new TelegramPollingSession({
      buildContext: buildChannelInboundEventContext,
      token,
      config: cfg,
      accountId,
      runtime: undefined,
      proxyFetch: undefined,
      abortSignal: abort.signal,
      telegramTransport: {
        fetch: transportFetch,
        sourceFetch: transportFetch,
        close: async () => {},
      },
      getCommittedUpdateId: () => null,
      persistUpdateId: async () => {},
      log: () => {},
      ingress: {
        createWorker: () => {
          throw new Error("Startup must not admit ingress");
        },
      },
    });
    const run = session.runUntilAbort();
    try {
      await requested.promise;
      expect(getTelegramThreadBindingManager(accountId)?.getIdleTimeoutMs()).toBe(3_600_000);
    } finally {
      abort.abort();
      await run;
    }
    expect(getTelegramThreadBindingManager(accountId)).toBeNull();
    await expectUnavailableOwner();
    await createBot("enabled");
    expect(getTelegramThreadBindingManager(accountId)?.getIdleTimeoutMs()).toBe(86_400_000);
  },
);

it("keeps replacement polling session bindings and DM replies working when predecessor shutdown finishes late", async () => {
  const runtime = getTelegramRuntime();
  setTelegramRuntime({
    ...runtime,
    state: {
      ...runtime.state,
      openChannelIngressQueue: (options) =>
        createChannelIngressQueueForTests({ ...options, channelId: "telegram" }),
    },
  });

  const createPollingWorker = (holdStop?: {
    entered: ReturnType<typeof createDeferred<void>>;
    release: ReturnType<typeof createDeferred<void>>;
  }) => {
    const taskDone = createDeferred<void>();
    const acks = new Map<string, ReturnType<typeof createDeferred<void>>>();
    let stopped = false;
    const worker = {
      onMessage: undefined as ((message: TelegramIngressWorkerMessage) => void) | undefined,
      ackSpooledUpdate(requestId: string) {
        acks.get(requestId)?.resolve();
      },
      async stop() {
        if (stopped) {
          return;
        }
        stopped = true;
        if (holdStop) {
          holdStop.entered.resolve();
          await holdStop.release.promise;
        }
        taskDone.resolve();
      },
      task: () => taskDone.promise,
      async deliverUpdate(updateId: number, messageId: number, text: string) {
        const requestId = `req-${updateId}`;
        const acked = createDeferred<void>();
        acks.set(requestId, acked);
        worker.onMessage?.({
          type: "updates",
          requestId,
          updates: [
            {
              update_id: updateId,
              message: { message_id: messageId, date: 1736380800, chat, from, text },
            },
          ],
          queued: 1,
        });
        await acked.promise;
        worker.onMessage?.({ type: "spooled", updateId, queued: 0 });
      },
    };
    return worker;
  };

  const holdStop = { entered: createDeferred<void>(), release: createDeferred<void>() };
  const worker1Started = createDeferred<ReturnType<typeof createPollingWorker>>();
  const worker2Started = createDeferred<ReturnType<typeof createPollingWorker>>();
  const abort1 = new AbortController();
  const abort2 = new AbortController();

  const createSession = (
    cfg: OpenClawConfig,
    abortSignal: AbortSignal,
    workerPromise: ReturnType<typeof createDeferred<ReturnType<typeof createPollingWorker>>>,
    stopGate?: typeof holdStop,
  ) =>
    new TelegramPollingSession({
      buildContext: buildChannelInboundEventContext,
      dispatchReplyFromConfig: (params) =>
        dispatchInboundMessage({ ...params, replyResolver: harness.replySpy }),
      token,
      config: cfg,
      accountId,
      botInfo: telegramBotInfoForTest,
      runtime: undefined,
      proxyFetch: undefined,
      abortSignal,
      telegramTransport: { fetch, sourceFetch: fetch, close: async () => {} },
      getCommittedUpdateId: () => null,
      persistUpdateId: async () => {},
      log: () => {},
      ingress: {
        drainIntervalMs: 100,
        createWorker: () => {
          const worker = createPollingWorker(stopGate);
          queueMicrotask(() => workerPromise.resolve(worker));
          return worker;
        },
      },
    });

  const cfg1 = await prepareConfig("enabled", 1);
  const run1 = createSession(cfg1, abort1.signal, worker1Started, holdStop).runUntilAbort();
  let run2: Promise<void> | undefined;
  try {
    const worker1 = await worker1Started.promise;
    expect(getTelegramThreadBindingManager(accountId)?.getIdleTimeoutMs()).toBe(3_600_000);
    await worker1.deliverUpdate(2001, 201, "before overlapping restart");
    await vi.waitFor(() => {
      const sent = apiCalls.mock.calls.filter(([method]) => method === "sendMessage");
      expect(sent).toHaveLength(1);
    });

    abort1.abort();
    await holdStop.entered.promise;

    const cfg2 = await prepareConfig("enabled", 24);
    run2 = createSession(cfg2, abort2.signal, worker2Started).runUntilAbort();
    const worker2 = await worker2Started.promise;
    expect(getTelegramThreadBindingManager(accountId)?.getIdleTimeoutMs()).toBe(86_400_000);

    holdStop.release.resolve();
    await run1;

    expect(service.getCapabilities(conversation).bindSupported).toBe(true);
    await expect(service.resolveByConversationAsync(conversation)).resolves.toBeNull();
    await worker2.deliverUpdate(2002, 202, "after overlapping restart");
    await vi.waitFor(() => {
      const sent = apiCalls.mock.calls.filter(([method]) => method === "sendMessage");
      expect(sent).toEqual([
        ["sendMessage", expect.objectContaining({ text: "ordinary reply" })],
        ["sendMessage", expect.objectContaining({ text: "ordinary reply" })],
      ]);
    });

    abort2.abort();
    await run2;
    run2 = undefined;
    expect(getTelegramThreadBindingManager(accountId)).toBeNull();
    await expectUnavailableOwner();
  } finally {
    holdStop.release.resolve();
    abort1.abort();
    abort2.abort();
    await Promise.allSettled([run1, ...(run2 ? [run2] : [])]);
    setTelegramRuntime(runtime);
  }
});
