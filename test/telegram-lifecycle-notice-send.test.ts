import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it } from "vitest";
import { telegramOutbound, telegramPlugin } from "../extensions/telegram/api.js";
import { getOrCreateAccountThrottler } from "../extensions/telegram/test-api.js";
import type { ChannelHeartbeatAdapter } from "../src/channels/plugins/types.adapters.js";
import {
  loadSessionEntryReadOnly,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../src/config/sessions/session-accessor.js";
import { readTranscriptEventMessage } from "../src/config/sessions/session-accessor.sqlite-read.js";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";
import { createGatewayInstanceRuntime } from "../src/gateway/server-instance-runtime.js";
import type { GatewayLifecycleRuntime } from "../src/gateway/server-instance-runtime.types.js";
import { registerGatewayLifecycleRuntime } from "../src/gateway/server-lifecycle-runtime-context.js";
import { createContext } from "../src/gateway/server-plugin-in-process-dispatch.test-support.js";
import {
  deliverRestartSentinelNotice,
  enqueueRestartSentinelNotice,
  sendGatewayLifecycleNotice,
} from "../src/gateway/server-restart-sentinel-notice.js";
import { deliverOutboundPayloads } from "../src/infra/outbound/deliver.js";
import { drainPendingDeliveriesCore } from "../src/infra/outbound/delivery-queue-recovery.js";
import { loadUnfinishedDeliveries } from "../src/infra/outbound/delivery-queue-storage.js";
import { createPendingFinalFixture } from "../src/infra/outbound/delivery-queue.test-helpers.js";
import { captureLifecycleNoticeThread } from "../src/infra/outbound/lifecycle-notice-route.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  stageActivePluginRegistry,
} from "../src/plugins/runtime.js";
import { createDeferredCore } from "../src/shared/deferred.js";
import { createTestRegistry } from "../src/test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../src/test-utils/openclaw-test-state.js";
import { replyJson, startJsonLoopback } from "./telegram-http.test-support.js";

type TelegramApiTransformer = ReturnType<typeof getOrCreateAccountThrottler>["transformer"];

function createImmediateSerialThrottler(): TelegramApiTransformer {
  let tail = Promise.resolve();
  return (prev, method, payload, signal) => {
    const result = tail.then(() => prev(method, payload, signal));
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
}

type TelegramPayload = {
  text?: string;
  action?: string;
  chat_id?: string | number;
  message_thread_id?: number;
  direct_messages_topic_id?: number;
};

async function startApi(stateDir: string, kind: "notice" | "typing") {
  const blocked = createDeferredCore<ServerResponse>();
  const requests: TelegramPayload[] = [];
  const visible: string[] = [];
  const blockerText = "Independent throttle predecessor";
  const release = (response: ServerResponse, text = blockerText) => {
    if (kind === "notice") {
      visible.push(text);
    }
    const result =
      kind === "typing"
        ? true
        : {
            message_id: visible.length,
            date: 1,
            chat: { id: 123, type: "private", first_name: "Fixture" },
            text,
          };
    replyJson(response, { ok: true, result });
  };
  const { url: apiRoot, close } = await startJsonLoopback((body, response) => {
    const payload: TelegramPayload = JSON.parse(body);
    requests.push(payload);
    const text = payload.text ?? "";
    if (kind === "notice" ? text === blockerText : requests.length === 1) {
      blocked.resolve(response);
    } else {
      release(response, text);
    }
  });
  const botToken = `123:${kind}-${stateDir.split("/").at(-1)}`;
  getOrCreateAccountThrottler(botToken, createImmediateSerialThrottler);
  const cfg: OpenClawConfig = { channels: { telegram: { botToken, apiRoot } } };
  const texts = () => requests.map((payload) => payload.text ?? "");
  return { cfg, close, blocked, requests, visible, blockerText, release, texts };
}

function createLifecycle(kind: "notice" | "typing", cfg: OpenClawConfig, plugin = telegramPlugin) {
  const deliveryContext = {
    channel: "telegram",
    to: kind === "notice" ? "123" : "-100123",
    accountId: "default",
    ...(kind === "typing" ? { threadId: 99 } : {}),
  };
  const snapshot = captureActivePluginRegistrySnapshot();
  stageActivePluginRegistry(
    createTestRegistry([{ pluginId: "telegram", source: "test", plugin }]),
    null,
    "default",
  );
  const settings = { currentCfg: cfg };
  const context = createContext([], () => settings.currentCfg);
  context.deps = {};
  const runtime = createGatewayInstanceRuntime({
    getContext: () => context,
    getMethodRegistry: () => {
      throw new Error(`${kind} must not use RPC`);
    },
    isDispatchAvailable: () => true,
  });
  const releaseLifecycleRuntime = registerGatewayLifecycleRuntime(runtime.lifecycle);
  const restore = () => {
    releaseLifecycleRuntime();
    restoreActivePluginRegistrySnapshot(snapshot);
  };
  return { deliveryContext, runtime, settings, restore };
}

function beforeCompletion<T>(signal: Promise<T>, operation: Promise<unknown>, message: string) {
  return Promise.race([
    signal,
    operation.then(() => {
      throw new Error(message);
    }),
  ]);
}

it.each([
  ["forum", "immediate"],
  ["forum", "recovered"],
  ["forum", "moved"],
  ["forum", "unverified"],
  ["forum", "changed namespace"],
  ["inbox", "immediate"],
  ["inbox", "recovered"],
  ["inbox", "moved"],
  ["inbox", "unverified"],
  ["inbox", "changed namespace"],
  ["inbox", "parent channel"],
  ["inbox", "missing"],
  ["forum", "missing"],
  ["forum", "rate limited"],
  ["forum", "capture flood"],
  ["inbox", "capture timeout"],
  ["forum", "capture exhausted"],
  ["inbox", "capture missing"],
  ["forum", "verify unavailable"],
] as const)("binds a named Telegram notice to its numeric %s (%s)", async (scope, mode) => {
  await withOpenClawTestState({ prefix: "notice-topic-" }, async ({ stateDir, sessionsDir }) => {
    const inbox = scope === "inbox";
    let isInbox = inbox;
    let chatId = mode === "unverified" ? 123 : -100123;
    const chat = () =>
      mode === "parent channel"
        ? { id: chatId, type: "channel" }
        : {
            id: chatId,
            type: "supergroup",
            ...(isInbox ? { is_direct_messages: true } : { is_forum: true }),
          };
    const calls: string[] = [];
    const sends: TelegramPayload[] = [];
    let floodedUntil = 0;
    let retryAt = 0;
    const api = await startJsonLoopback((body, response) => {
      const { method, url } = response.req;
      calls.push(method + " " + url);
      if (method === "GET") {
        if (mode === "capture exhausted" || (mode === "verify unavailable" && calls.length === 2)) {
          replyJson(response, { ok: false, error_code: 503 }, 503);
          return;
        }
        if (mode === "capture flood") {
          if (calls.length === 1) {
            floodedUntil = Date.now() + 1_000;
            replyJson(
              response,
              { ok: false, error_code: 429, parameters: { retry_after: 1 } },
              429,
            );
            return;
          }
          if (calls.length === 2) {
            retryAt = Date.now();
          }
        }
        if (mode === "capture timeout" && calls.length === 1) {
          // A stalled body must leave time for the second lookup.
          response.writeHead(200, { "content-type": "application/json" });
          response.write('{"ok":true,');
          return;
        }
        if (
          mode === "capture missing" ||
          (calls.length === 2 && (mode === "missing" || mode === "rate limited"))
        ) {
          const missing = mode !== "rate limited";
          const code = missing ? 400 : 429;
          replyJson(
            response,
            {
              ok: false,
              error_code: code,
              description: missing ? "Bad Request: chat not found" : "Too Many Requests",
            },
            code,
          );
          return;
        }
        replyJson(response, { ok: true, result: chat() });
        return;
      }
      const message: TelegramPayload = JSON.parse(body);
      sends.push(message);
      replyJson(response, {
        ok: true,
        result: {
          message_id: 42,
          date: 1,
          chat: { ...chat(), id: Number(message.chat_id) },
          ...(inbox
            ? { direct_messages_topic: { topic_id: 77 } }
            : { message_thread_id: 77, is_topic_message: true }),
          text: message.text,
        },
      });
    });
    const cfg: OpenClawConfig = {
      channels: {
        telegram: {
          apiRoot: api.url,
          botToken: "123456:unused",
          accounts: { work: { botToken: "654321:notice" } },
        },
      },
    };
    const { runtime, restore } = createLifecycle("notice", cfg);
    const suffix = inbox ? ":direct-topic:77" : mode === "immediate" ? ":topic:77" : "";
    const target = {
      channel: "telegram",
      accountId: "work",
      to: "@notice_forum" + suffix,
      threadId: suffix ? undefined : "77",
    };
    const lookup = "GET /bot654321:notice/getChat?chat_id=%40notice_forum";
    const resolvedTo = "-100123" + suffix;
    const unverified =
      mode === "unverified" ||
      mode === "parent channel" ||
      mode === "capture exhausted" ||
      mode === "capture missing";
    const captureCalls = ["capture flood", "capture timeout", "capture exhausted"].includes(mode)
      ? [lookup, lookup]
      : [lookup];
    try {
      const noticeThread = await captureLifecycleNoticeThread(cfg, target);
      const notice = {
        ...target,
        cfg,
        message: "Restart complete",
        noticeThread,
        sessionKey: "agent:main:background-job",
        revision: 123,
      };
      expect(calls).toEqual(captureCalls);
      if (mode === "capture flood") {
        expect(floodedUntil).toBeGreaterThan(0);
        expect(retryAt).toBeGreaterThanOrEqual(floodedUntil);
      }
      if (unverified) {
        expect(noticeThread).toEqual(target);
      } else {
        expect(noticeThread).toMatchObject({
          ...target,
          resolvedTo,
          ownerId: expect.any(String),
        });
      }
      if (mode === "moved") {
        chatId = -100456;
      } else if (mode === "changed namespace") {
        isInbox = !isInbox;
      }
      if (mode === "verify unavailable") {
        let unverifiedOwner = false;
        const deliveryIntentId = "update-run-ack:unavailable";
        const result = await sendGatewayLifecycleNotice({
          ...notice,
          deps: {},
          deliveryIntentId,
          onThreadOwnerUnavailable: () => {
            unverifiedOwner = true;
          },
        });
        expect(result).toEqual({ delivered: false });
        expect(unverifiedOwner).toBe(true);
        expect(calls).toEqual([lookup, lookup]);
        expect(sends).toEqual([]);
        expect(await loadUnfinishedDeliveries(stateDir)).toEqual([]);
        return;
      }
      if (mode === "rate limited") {
        await expect(enqueueRestartSentinelNotice(notice)).rejects.toThrow(
          "Cannot verify the Telegram topic recipient",
        );
        expect(await loadUnfinishedDeliveries(stateDir)).toEqual([]);
      }
      const queued = await enqueueRestartSentinelNotice(notice);
      if (mode === "moved" || mode === "changed namespace" || mode === "missing" || unverified) {
        expect(queued).toMatchObject({
          created: false,
          rejectionReason: expect.stringContaining("destination"),
        });
        expect(calls).toEqual(unverified ? captureCalls : [...captureCalls, lookup]);
        expect(await loadUnfinishedDeliveries(stateDir)).toEqual([]);
        return;
      }
      expect(queued.created).toBe(true);
      expect(await loadUnfinishedDeliveries(stateDir)).toMatchObject([
        { to: resolvedTo, accountId: "work" },
      ]);
      chatId = -100456;
      if (mode === "immediate") {
        expect(
          await deliverRestartSentinelNotice({
            ...notice,
            queueId: queued.id,
            deps: {},
            summary: "restart",
          }),
        ).toBe(true);
      }
      const recover = () =>
        drainPendingDeliveriesCore({
          cfg,
          stateDir,
          log: { info() {}, warn() {}, error() {} },
          deliver: deliverOutboundPayloads,
          drainKey: "named-notice",
          logLabel: "recovery",
          selectEntry: () => ({ match: true, bypassBackoff: true }),
        });
      await recover();
      expect(await loadUnfinishedDeliveries(stateDir)).toEqual([]);
      await recover();
      const lookups = [...captureCalls, ...(mode === "rate limited" ? [lookup] : []), lookup];
      expect(calls).toEqual([...lookups, "POST /bot654321:notice/sendMessage"]);
      expect(sends).toMatchObject([
        {
          chat_id: "-100123",
          text: notice.message,
          ...(inbox ? { direct_messages_topic_id: 77 } : { message_thread_id: 77 }),
        },
      ]);
      expect(sends[0]).not.toHaveProperty(inbox ? "message_thread_id" : "direct_messages_topic_id");
      // A different producer exercises the actual destination append, including
      // the endpoint match. The producer's own session needs no second copy.
      const destination = {
        storePath: path.join(sessionsDir(), "sessions.json"),
        sessionKey: "agent:main:telegram:group:-100123:" + (inbox ? "direct-topic:77" : "topic:77"),
      };
      const entry = loadSessionEntryReadOnly(destination);
      assert(entry);
      const events = await loadTranscriptEvents({ ...destination, sessionId: entry.sessionId });
      expect(events.map(readTranscriptEventMessage).filter(Boolean)).toEqual([
        expect.objectContaining({
          role: "assistant",
          content: [{ type: "text", text: notice.message }],
        }),
      ]);
    } finally {
      runtime.close();
      restore();
      await api.close();
    }
  });
});

it.each(["allowed", "gateway closed", "policy revoked"] as const)(
  "checks %s after a real serialized account queue wait",
  async (mode) => {
    await withOpenClawTestState({ prefix: "notice-http-" }, async ({ stateDir }) => {
      const preDispatch = createDeferredCore();
      const noticeText = "Lifecycle notice";
      const api = await startApi(stateDir, "notice");
      const { cfg, blocked, blockerText } = api;
      const { runtime, restore } = createLifecycle("notice", cfg);
      const sendText = telegramOutbound.sendText;
      assert(sendText, "Missing Telegram sender");
      let policyCurrent = true;
      let checks = 0;
      let held: ServerResponse | undefined;
      const blocker = sendText({ cfg, to: "123", accountId: "default", text: blockerText });
      let notice: Promise<{ result?: { suppressed: boolean }; error?: unknown }> | undefined;
      try {
        held = await beforeCompletion(blocked.promise, blocker, "Predecessor did not reach HTTP");
        const observedSend: GatewayLifecycleRuntime["sendNotice"] = (payload) =>
          runtime.lifecycle.sendNotice({
            ...payload,
            isCurrent: (...args) => {
              checks++;
              if (checks >= 2) {
                preDispatch.resolve();
              }
              return payload.isCurrent?.(...args) ?? true;
            },
          });
        const operation = observedSend({
          channel: "telegram",
          to: "123",
          accountId: "default",
          text: noticeText,
          idempotencyKey: "notice-" + mode,
          isCurrent: () => policyCurrent,
        });
        notice = operation.then(
          (result) => ({ result: result ?? undefined }),
          (error: unknown) => ({ error }),
        );
        await beforeCompletion(
          preDispatch.promise,
          notice,
          "Notice did not reach its pre-dispatch check",
        );
        await nextTurn();
        expect(api.texts()).toEqual([blockerText]);
        if (mode === "gateway closed") {
          runtime.close();
        }
        if (mode === "policy revoked") {
          policyCurrent = false;
        }
        api.release(held);
        await blocker;
        const outcome = await notice;
        if (mode === "allowed") {
          expect(outcome).toEqual({ result: { suppressed: false } });
        } else {
          expect(outcome.error).toBeDefined();
        }
        const expected = mode === "allowed" ? [blockerText, noticeText] : [blockerText];
        expect([api.visible, api.texts()]).toEqual([expected, expected]);
      } finally {
        if (held && !held.writableEnded) {
          api.release(held);
        }
        await Promise.allSettled([blocker, ...(notice ? [notice] : [])]);
        runtime.close();
        restore();
        await api.close();
      }
    });
  },
);
it.each([
  "allowed",
  "completed",
  "source retired",
  "runtime policy revoked",
  "gateway closed",
  "typing disabled",
] as const)("checks %s after a real group action queue wait", async (mode) => {
  await withOpenClawTestState({ prefix: "typing-http-" }, async ({ stateDir }) => {
    const started = createDeferredCore();
    const finished = createDeferredCore();
    const api = await startApi(stateDir, "typing");
    const { blocked, requests } = api;
    const typingAt = (index: number) => {
      const request = requests.at(index);
      return [request?.action, request?.chat_id, request?.message_thread_id];
    };
    const cfg: OpenClawConfig = { ...api.cfg, agents: { defaults: { timeoutSeconds: 30 } } };
    const originalTyping = telegramPlugin.heartbeat?.sendTyping;
    assert(originalTyping, "Missing original Telegram typing hook");
    const guardedTyping = telegramPlugin.heartbeat?.sendTypingGuarded;
    assert(guardedTyping, "Missing guarded Telegram typing hook");
    const trackedTyping: NonNullable<ChannelHeartbeatAdapter["sendTypingGuarded"]> = async (
      params,
    ) => {
      started.resolve();
      try {
        await guardedTyping(params);
      } finally {
        finished.resolve();
      }
    };
    const plugin = {
      ...telegramPlugin,
      heartbeat: { ...telegramPlugin.heartbeat, sendTypingGuarded: trackedTyping },
    };
    const { deliveryContext, runtime, settings, restore } = createLifecycle("typing", cfg, plugin);
    const predecessor = Promise.resolve(
      originalTyping({ cfg, to: "-100123", accountId: "default", threadId: 1 }),
    );
    let held: ServerResponse | undefined;
    let stop: (() => void) | undefined;
    let sourceCurrent = true;
    try {
      held = await beforeCompletion(blocked.promise, predecessor, "Predecessor did not enter HTTP");
      stop = runtime.lifecycle.startTyping?.({
        ...deliveryContext,
        runId: "typing-run",
        isCurrent: (currentCfg) =>
          sourceCurrent && currentCfg.session?.sendPolicy?.default !== "deny",
      });
      await started.promise;
      await nextTurn();
      expect(requests).toHaveLength(1);
      if (mode === "completed") {
        stop?.();
      }
      if (mode === "gateway closed") {
        runtime.close();
      }
      if (mode === "source retired") {
        sourceCurrent = false;
      }
      if (mode === "runtime policy revoked") {
        settings.currentCfg = { ...cfg, session: { sendPolicy: { default: "deny" } } };
      }
      if (mode === "typing disabled") {
        settings.currentCfg = {
          ...cfg,
          agents: { defaults: { timeoutSeconds: 30, typingMode: "never" } },
        };
      }
      api.release(held);
      await predecessor;
      await finished.promise;
      stop?.();
      await originalTyping({ cfg, to: "-100123", accountId: "default", threadId: 177 });
      expect(typingAt(-1)).toEqual(["typing", "-100123", 177]);
      expect(requests).toHaveLength(mode === "allowed" ? 3 : 2);
      if (mode === "allowed") {
        expect(typingAt(1)).toEqual(["typing", "-100123", 99]);
      }
    } finally {
      if (held && !held.writableEnded) {
        api.release(held);
      }
      await predecessor.catch(() => {});
      stop?.();
      runtime.close();
      restore();
      await api.close();
    }
  });
});

it.each([false, true])(
  "sends nothing more when recovery stops a final (proven unsent: %s)",
  async (provenUnsent) => {
    await withOpenClawTestState({ prefix: "telegram-recovery-notice-" }, async (state) => {
      const answer = "Completed answer whose delivery cannot be confirmed";
      const visible: string[] = [];
      let answerAttempts = 0;
      const api = await startJsonLoopback((body, response) => {
        const payload: TelegramPayload = JSON.parse(body);
        if (payload.text === answer) {
          answerAttempts++;
          if (provenUnsent) {
            replyJson(
              response,
              { ok: false, error_code: 400, description: "Bad Request: message thread not found" },
              400,
            );
          } else {
            response.destroy();
          }
          return;
        }
        visible.push(payload.text ?? "");
        replyJson(response, {
          ok: true,
          result: {
            message_id: 100 + visible.length,
            date: 1,
            chat: { id: 123, type: "private" },
            text: payload.text,
          },
        });
      });
      const cfg: OpenClawConfig = {
        channels: {
          telegram: {
            botToken: "123456:restart-notice-fixture",
            apiRoot: api.url,
          },
        },
      };
      const { runtime, restore, deliveryContext } = createLifecycle("notice", cfg);
      const sessionKey = "agent:main:telegram:direct:123";
      const storePath = path.join(state.stateDir, "sessions.json");
      const { completion, entry } = createPendingFinalFixture(
        storePath,
        "restart-final",
        sessionKey,
        {
          text: answer,
          context: deliveryContext,
          now: Date.now(),
        },
      );
      try {
        await replaceSessionEntry(
          { sessionKey, storePath },
          {
            ...entry,
            delivery: {
              kind: "external",
              route: { channel: "telegram", accountId: "default" },
              context: deliveryContext,
              origin: {},
            },
          },
        );
        await expect(
          deliverOutboundPayloads({
            cfg,
            channel: "telegram",
            to: "123",
            accountId: "default",
            payloads: [{ text: answer }],
            queuePolicy: "required",
            deliveryIntentId: completion.deliveryId,
            deliveryCompletion: completion,
            maxRetries: 1,
          }),
        ).rejects.toThrow();
        expect(answerAttempts).toBe(1);
        expect(visible).toEqual([]);
        expect((await loadUnfinishedDeliveries(state.stateDir))[0]?.recoveryState).toBe(
          provenUnsent ? undefined : "unknown_after_send",
        );
        const log = { info() {}, warn() {}, error() {} };
        const recover = () =>
          drainPendingDeliveriesCore({
            cfg,
            stateDir: state.stateDir,
            log,
            deliver: deliverOutboundPayloads,
            drainKey: "telegram-restart-notice",
            logLabel: "recovery",
            selectEntry: () => ({ match: true, bypassBackoff: true }),
          });
        await recover();
        expect(answerAttempts).toBe(1);
        expect(await loadUnfinishedDeliveries(state.stateDir)).toEqual([]);
        expect(visible).toEqual([]);
        await recover();
        expect(visible).toEqual([]);
        expect(answerAttempts).toBe(1);
      } finally {
        runtime.close();
        restore();
        await api.close();
      }
    });
  },
);
