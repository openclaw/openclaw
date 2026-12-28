import { GrammyError } from "grammy";
import { createChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import {
  closeOpenClawStateDatabaseForTest,
  createChannelIngressQueueForTests,
} from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTelegramSpooledReplayDeferredParticipant,
  recordTelegramMessageProcessingResult,
  resolveTelegramUpdateReceivedAtSeconds,
  runWithTelegramUpdateProcessingFrame,
  type TelegramMessageProcessingResult,
  type TelegramSpooledReplayDeferredParticipant,
} from "./bot-processing-outcome.js";
import { telegramBotInfoForTest } from "./bot.create-telegram-bot.test-support.js";
import { resolveTelegramForumFlag, resolveTelegramMessageThreadSpec } from "./bot/helpers.js";
import { commitTelegramMessageDispatchReplay } from "./message-dispatch-dedupe.js";
import { setTelegramRuntime } from "./runtime.js";
import { clearTelegramRuntimeForTest } from "./runtime.test-support.js";
import { createTelegramDeadLetterNotice } from "./telegram-ingress-dead-letter.js";
import { createTelegramIngressMonitor } from "./telegram-ingress-drain.js";
import {
  TelegramIngressPayloadError,
  type TelegramSpooledUpdatePayload,
} from "./telegram-ingress-spool.payload.js";
import { telegramSpooledUpdateLaneKey } from "./telegram-ingress-spool.test-support.js";

type MonitorOptions = Parameters<typeof createTelegramIngressMonitor>[0];
type Queue = MonitorOptions["queue"];
type MakeMonitor = (
  options: Omit<MonitorOptions, "queue" | "getConfig" | "accountId">,
) => ReturnType<typeof createTelegramIngressMonitor>;

function createFixture(stateDir: string) {
  const queue = createChannelIngressQueueForTests<TelegramSpooledUpdatePayload>({
    channelId: "telegram",
    accountId: "default",
    stateDir,
  });
  return {
    stateDir,
    queue,
    monitor: (options: Parameters<MakeMonitor>[0]) =>
      createTelegramIngressMonitor({ queue, ...monitorDefaults, ...options }),
    enqueue: async (updateId: number, callback = false) => {
      const payload = callback ? callbackPayload(updateId) : updatePayload(updateId);
      const eventId = String(updateId).padStart(16, "0");
      const laneKey = telegramSpooledUpdateLaneKey(payload.update);
      await queue.enqueue(eventId, payload, { laneKey });
      return { eventId, payload, laneKey };
    },
  };
}
async function withTempState<T>(fn: (fixture: ReturnType<typeof createFixture>) => Promise<T>) {
  return withOpenClawTestState(
    { layout: "state-only", prefix: "openclaw-telegram-ingress-drain-", applyEnv: false },
    ({ stateDir }) => fn(createFixture(stateDir)),
  );
}

const cfg: OpenClawConfig = {
  channels: { telegram: { allowFrom: ["111"], dmPolicy: "allowlist" } },
};
const monitorDefaults = { getConfig: () => cfg, accountId: "default" };

function updatePayload(updateId: number) {
  return {
    version: 1,
    updateId,
    receivedAt: updateId,
    update: {
      update_id: updateId,
      message: { text: "hello", from: { id: 111 }, chat: { id: 111, type: "private" } },
    },
  } satisfies TelegramSpooledUpdatePayload;
}

function callbackPayload(updateId: number) {
  const payload = updatePayload(updateId);
  return {
    ...payload,
    update: {
      update_id: updateId,
      callback_query: {
        id: `callback-${updateId}`,
        data: "choice",
        from: { id: 111 },
        message: payload.update.message,
      },
    },
  } satisfies TelegramSpooledUpdatePayload;
}

function telegramApiError(
  errorCode: number,
  description: string,
  method = "sendMessage",
): GrammyError {
  return new GrammyError(
    `Call to '${method}' failed`,
    { ok: false, error_code: errorCode, description },
    method,
    { chat_id: 111 },
  );
}

function restartRequiredError(): Error {
  return Object.assign(
    new Error("Session access facts are unavailable after an uncertain write."),
    {
      name: "GatewayClientRequestError",
      gatewayCode: "UNAVAILABLE",
      retryable: false,
      details: { code: "SESSION_RESTART_REQUIRED" },
    },
  );
}

const deadLetterApi = (sendMessage: () => Promise<unknown>) => ({
  getChat: async () => ({}),
  sendMessage,
});

function forumFlag(chatId: number, isForum: boolean) {
  return resolveTelegramForumFlag({ chatId, chatType: "supergroup", isGroup: true, isForum });
}

async function createTelegramMessageDispatchReplayForgetError(): Promise<unknown> {
  type ReplayGuard = Parameters<typeof commitTelegramMessageDispatchReplay>[0]["guard"];
  type ReplayClaim = import("openclaw/plugin-sdk/persistent-dedupe").ChannelReplayClaimHandle;
  const diskError = new Error("dedupe disk write failed");
  const guard: ReplayGuard = {
    claim: async () => ({ kind: "invalid" }),
    forget: async (event) => !("keys" in event && event.keys?.[0] === "first"),
    warmup: async () => 0,
  };
  const claims: ReplayClaim[] = ["first", "second"].map((key) => ({
    keys: [key],
    commit: async (options) => {
      if (key === "second") {
        options?.onDiskError?.(diskError);
      }
      return true;
    },
    release: () => undefined,
  }));
  try {
    await commitTelegramMessageDispatchReplay({ guard, claims, requirePersistent: true });
  } catch (error) {
    return error;
  }
  throw new Error("expected Telegram dispatch rollback failure");
}

const deferred = <T = void>() => Promise.withResolvers<T>();

async function startDeferred(makeMonitor: MakeMonitor, name: string) {
  const participant: { current?: TelegramSpooledReplayDeferredParticipant } = {};
  const dispatch = vi.fn(async () => {
    participant.current = createTelegramSpooledReplayDeferredParticipant(name) ?? undefined;
  });
  const monitor = makeMonitor({ dispatch });
  monitor.start();
  await vi.waitFor(() => expect(participant.current).toBeDefined());
  return { monitor, participant, dispatch };
}

async function expectPending(queue: Queue, rows: Array<Record<string, unknown>>) {
  expect(await queue.listPending({ limit: "all" })).toMatchObject(rows);
}

async function waitPending(queue: Queue, rows: Array<Record<string, unknown>>) {
  await vi.waitFor(() => expectPending(queue, rows));
}

describe("createTelegramIngressMonitor", () => {
  beforeEach(() => setTelegramRuntime(createPluginRuntimeMock()));
  afterEach(() => clearTelegramRuntimeForTest());

  it.each([
    { kind: "edited_message", field: "text", command: "/reset", cancelled: false },
    { kind: "edited_message", field: "caption", command: "/new", cancelled: false },
    { kind: "edited_channel_post", field: "text", command: "/new", cancelled: false },
    { kind: "edited_channel_post", field: "caption", command: "/reset", cancelled: false },
    { kind: "message", field: "text", command: "/reset", cancelled: true },
    { kind: "message", field: "text", command: "/reset", entity: "code", cancelled: false },
    { kind: "message", field: "caption", command: "/new", entity: "pre", cancelled: false },
    {
      kind: "message",
      field: "text",
      command: "/reset",
      entity: "bold",
      native: true,
      cancelled: true,
    },
    {
      kind: "message",
      field: "text",
      command: "/reset",
      entity: "bold",
      native: false,
      cancelled: false,
    },
  ])(
    "keeps deferred input replayable unless a fresh command cancels it: $kind $field $command",
    async (entry) => {
      const { kind, field, command, cancelled } = entry;
      await withTempState(async ({ stateDir, queue }) => {
        const channelPost = kind === "edited_channel_post";
        const message = {
          message_id: 10,
          date: 1,
          from: { id: 111 },
          chat: { id: channelPost ? -1001 : 111, type: channelPost ? "channel" : "private" },
        };
        const question = {
          update_id: 1,
          [channelPost ? "channel_post" : "message"]: { ...message, text: "pending question" },
        };
        const next = {
          update_id: 2,
          [kind]: {
            ...message,
            message_id: 11,
            ...(kind.startsWith("edited_") ? { edit_date: 2 } : {}),
            [field]: command,
            ...("entity" in entry
              ? {
                  [field === "text" ? "entities" : "caption_entities"]: [
                    ...("native" in entry
                      ? [{ type: "bot_command", offset: 0, length: command.length }]
                      : []),
                    { type: entry.entity, offset: 0, length: command.length },
                  ],
                }
              : {}),
          },
        };
        const config: OpenClawConfig = {
          channels: {
            telegram: {
              ...cfg.channels?.telegram,
              groupPolicy: "allowlist",
              groupAllowFrom: ["111"],
              groups: { "-1001": {} },
            },
          },
        };
        const questionStarted = deferred<AbortSignal>();
        const nextDispatched = deferred();
        const monitor = createTelegramIngressMonitor({
          queue,
          accountId: "default",
          nativeCommandNames:
            "native" in entry && entry.native ? new Map([["reset", "reset"]]) : undefined,
          getConfig: () => config,
          dispatch: async (update, lifecycle) => {
            if ((update as { update_id: number }).update_id === 1) {
              createTelegramSpooledReplayDeferredParticipant("test:edited-command");
              questionStarted.resolve(lifecycle.abortSignal);
              return undefined;
            }
            nextDispatched.resolve();
            return { kind: "completed" };
          },
        });
        monitor.start();
        try {
          await monitor.admit(question);
          const signal = await questionStarted.promise;
          await monitor.admit(next);
          await nextDispatched.promise;
          expect(signal.aborted).toBe(cancelled);
        } finally {
          await monitor.stop();
        }
        await closeOpenClawStateDatabaseAsync();
        closeOpenClawStateDatabaseForTest();

        const restarted = createFixture(stateDir);
        expect(
          (await restarted.queue.listPending({ limit: "all" })).map((row) => row.payload.update),
        ).toEqual(cancelled ? [] : [question]);
        const replay = vi.fn<MonitorOptions["dispatch"]>(async () => ({ kind: "completed" }));
        const afterRestart = restarted.monitor({ dispatch: replay });
        try {
          afterRestart.start();
          await afterRestart.waitForIdle();
          expect(replay.mock.calls.map(([update]) => update)).toEqual(cancelled ? [] : [question]);
          expect(await restarted.queue.listPending({ limit: "all" })).toEqual([]);
          expect(await restarted.queue.listFailed?.({ limit: "all" })).toEqual([]);
        } finally {
          await afterRestart.stop();
        }
      });
    },
  );

  it.each([
    ...["sendMessage", "editMessageText"].flatMap((method) =>
      ["message is too long", "MESSAGE_TOO_LONG"].map((message) => ({
        name: `oversized callback ${method}: ${message}`,
        callback: true,
        error: telegramApiError(400, `Bad Request: ${message}`, method),
        reason: "callback-message-too-long",
        message,
      })),
    ),
    {
      name: "locally rejected empty callback",
      callback: true,
      error: new PlatformMessageNotDispatchedError("Telegram callback reply has no visible text", {
        cause: undefined,
        retryable: false,
      }),
      reason: "callback-message-rejected",
      message: "has no visible text",
    },
    {
      name: "partially delivered callback: 503",
      callback: true,
      error: createChannelPartialDeliveryError(telegramApiError(503, "Service Unavailable"), {
        messageIds: ["42"],
        visibleReplySent: true,
      }),
      reason: "callback-partial-delivery",
      message: "confirmed message IDs: 42;",
      causeMessage: "503: Service Unavailable",
    },
    {
      name: "partially delivered callback: 403",
      callback: true,
      error: createChannelPartialDeliveryError(
        telegramApiError(403, "Forbidden: bot was blocked by the user"),
        { messageIds: ["42"], visibleReplySent: true },
      ),
      reason: "callback-partial-delivery",
      message: "confirmed message IDs: 42;",
      causeMessage: "403: Forbidden: bot was blocked by the user",
    },
    {
      name: "blocked callback recipient before delivery",
      callback: true,
      error: telegramApiError(403, "Forbidden: bot was blocked by the user"),
      reason: "recipient-unreachable",
      message: "bot was blocked by the user",
    },
    {
      name: "expired callback query",
      callback: true,
      error: new GrammyError(
        "Call to 'answerCallbackQuery' failed",
        {
          ok: false,
          error_code: 400,
          description:
            "Bad Request: query is too old and response timeout expired or query ID is invalid",
        },
        "answerCallbackQuery",
        { callback_query_id: "expired-callback" },
      ),
      reason: "callback-query-expired",
      message: "query is too old",
    },
    {
      name: "blocked Telegram recipient",
      error: telegramApiError(403, "Forbidden: bot was blocked by the user"),
      reason: "recipient-unreachable",
      message: "bot was blocked by the user",
    },
    {
      name: "wrapped missing harness",
      error: new Error("Agent turn failed", {
        cause: new Error('Requested agent harness "missing-harness-85470" is not registered.'),
      }),
      reason: "missing-agent-harness",
      message: 'Requested agent harness "missing-harness-85470" is not registered.',
    },
    {
      name: "wrapped archived session rejection",
      error: new Error("Command failed", {
        cause: Object.assign(new Error("Restore the archived session before starting work."), {
          name: "SessionWorkStartError",
          reason: "archived",
          retryable: false,
        }),
      }),
      reason: "session-archived",
      message: "Restore the archived session before starting work.",
    },
  ])("dead-letters a $name and releases the next same-chat update", async (testCase) => {
    const { error, reason, message } = testCase;
    const callback = "callback" in testCase && testCase.callback;
    await withTempState(async ({ stateDir, queue, monitor: makeMonitor, enqueue }) => {
      const { eventId, payload, laneKey } = await enqueue(3, callback);
      await enqueue(4);
      const dispatch = vi
        .fn<MonitorOptions["dispatch"]>()
        .mockImplementationOnce(async () => {
          return { kind: "failed-retryable", error };
        })
        .mockResolvedValue({ kind: "completed" });
      const monitor = makeMonitor({ dispatch });

      monitor.start();
      await monitor.waitForIdle();

      expect(dispatch.mock.calls.map(([update]) => update)).toEqual([
        (callback ? callbackPayload(3) : updatePayload(3)).update,
        updatePayload(4).update,
      ]);
      expect(await queue.listFailed?.({ limit: "all" })).toEqual([
        expect.objectContaining({
          id: eventId,
          reason,
          message: expect.stringContaining(message),
        }),
      ]);
      if ("causeMessage" in testCase) {
        expect((await queue.listFailed?.({ limit: "all" }))?.[0]?.message).toContain(
          testCase.causeMessage,
        );
      }
      expect(await queue.listPending({ limit: "all" })).toEqual([]);
      await monitor.stop();
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
      const restarted = createFixture(stateDir);
      expect((await restarted.queue.enqueue(eventId, payload, { laneKey })).kind).toBe("failed");
      await restarted.enqueue(5);
      const afterRestart = vi.fn(async () => ({ kind: "completed" as const }));
      const restartedMonitor = restarted.monitor({ dispatch: afterRestart });
      restartedMonitor.start();
      await restartedMonitor.waitForIdle();
      expect(afterRestart).toHaveBeenCalledExactlyOnceWith(
        updatePayload(5).update,
        expect.any(Object),
      );
      await restartedMonitor.stop();
    });
  });

  it("runs the next tap in a chat while its restart notice still waits to be sent", async () => {
    await withTempState(async ({ monitor: makeMonitor, enqueue }) => {
      const first = await enqueue(5, true);
      const second = await enqueue(6, true);
      expect(second.laneKey).toBe(first.laneKey);
      const dispatch = vi
        .fn<MonitorOptions["dispatch"]>()
        .mockResolvedValue({ kind: "failed-retryable", error: restartRequiredError() });
      const sent = deferred<unknown>();
      const sendMessage = vi.fn(() => sent.promise);
      const monitor = makeMonitor({
        dispatch,
        onDeadLetter: createTelegramDeadLetterNotice({
          api: deadLetterApi(sendMessage),
          accountId: "restart-required-lane",
          getConfig: () => cfg,
        }),
      });

      monitor.start();
      try {
        await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce(), { timeout: 5_000 });
        await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      } finally {
        sent.resolve({});
        await monitor.stop();
      }
    });
  });

  it("sends the restart notice to the forum topic that getChat resolves without holding the lane", async () => {
    await withTempState(async ({ queue, monitor: makeMonitor }) => {
      const chatId = -1004242;
      for (const updateId of [7, 8]) {
        const base = callbackPayload(updateId);
        const update = {
          update_id: updateId,
          callback_query: {
            ...base.update.callback_query,
            message: {
              text: "Choose",
              chat: { id: chatId, type: "supergroup" },
              message_thread_id: 42,
            },
          },
        };
        await queue.enqueue(
          String(updateId).padStart(16, "0"),
          { ...base, update },
          { laneKey: telegramSpooledUpdateLaneKey(update) },
        );
      }
      const topicConfig: OpenClawConfig = {
        channels: {
          telegram: {
            allowFrom: ["999"],
            groupAllowFrom: ["999"],
            groups: { [String(chatId)]: { topics: { "42": { allowFrom: ["111"] } } } },
          },
        },
      };
      const dispatch = vi
        .fn<MonitorOptions["dispatch"]>()
        .mockResolvedValue({ kind: "failed-retryable", error: restartRequiredError() });
      const chat = deferred<{ is_forum: boolean }>();
      const sendMessage = vi.fn(async (..._args: unknown[]): Promise<unknown> => ({}));
      const monitor = makeMonitor({
        dispatch,
        onDeadLetter: createTelegramDeadLetterNotice({
          api: { getChat: () => chat.promise, sendMessage },
          accountId: "restart-required-topic",
          getConfig: () => topicConfig,
        }),
      });

      monitor.start();
      try {
        await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2), { timeout: 5_000 });
        expect(sendMessage).not.toHaveBeenCalled();
        chat.resolve({ is_forum: true });
        await vi.waitFor(() => expect(sendMessage).toHaveBeenCalled());
      } finally {
        chat.resolve({ is_forum: true });
        await monitor.stop();
      }
      expect(sendMessage).toHaveBeenCalledExactlyOnceWith(
        chatId,
        expect.stringContaining("Gateway restarts"),
        { message_thread_id: 42 },
        expect.any(AbortSignal),
      );
    });
  });

  it("dead-letters a session that needs a Gateway restart instead of replaying it", async () => {
    await withTempState(async ({ queue, monitor: makeMonitor, enqueue }) => {
      await enqueue(3, true);
      await enqueue(4);
      const dispatch = vi
        .fn<MonitorOptions["dispatch"]>()
        .mockResolvedValueOnce({ kind: "failed-retryable", error: restartRequiredError() })
        .mockResolvedValue({
          kind: "failed-retryable",
          error: new Error("Session access facts are unavailable", {
            cause: Object.assign(new Error("Session sharing authority is unknown"), {
              name: "SessionSharingAuthorityUnknownError",
            }),
          }),
        });
      const sendMessage = vi.fn(async (): Promise<unknown> => ({}));
      const onDeadLetter = vi.fn<NonNullable<MonitorOptions["onDeadLetter"]>>(
        createTelegramDeadLetterNotice({
          api: deadLetterApi(sendMessage),
          accountId: "restart-required-drain",
          getConfig: () => cfg,
        }),
      );
      const monitor = makeMonitor({ dispatch, onDeadLetter });

      monitor.start();
      await monitor.waitForIdle();

      expect(dispatch).toHaveBeenCalledTimes(2);
      expect(await queue.listPending({ limit: "all" })).toEqual([]);
      expect(
        (await queue.listFailed?.({ limit: "all" }))?.map((row) => [row.id, row.reason]),
      ).toEqual([
        ["0000000000000003", "session-restart-required"],
        ["0000000000000004", "session-restart-required"],
      ]);
      expect(onDeadLetter.mock.calls.map(([update, failure]) => [update, failure.reason])).toEqual([
        [callbackPayload(3).update, "session-restart-required"],
        [updatePayload(4).update, "session-restart-required"],
      ]);
      await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
      await monitor.stop();
    });
  });

  it.each([
    {
      code: 503,
      description: "Local terminal rejection outside a callback",
      callback: false,
      localRetryable: false,
    },
    { code: 503, description: "Local retryable rejection", callback: true, localRetryable: true },
    { code: 503, description: "Service Unavailable", callback: false, partial: true },
    { code: 400, description: "Bad Request: temporary callback failure", callback: true },
    { code: 429, description: "Too Many Requests: retry after 1", callback: true },
    { code: 503, description: "Service Unavailable", callback: true },
    { code: 400, description: "Bad Request: message is too long", callback: false },
    { code: 400, description: "Bad Request: MESSAGE_TOO_LONG", callback: false },
    { code: 429, description: "Bad Request: MESSAGE_TOO_LONG", callback: true },
    { code: 503, description: "Bad Request: MESSAGE_TOO_LONG", callback: true },
    {
      code: 400,
      description: "Bad Request: MESSAGE_TOO_LONG",
      callback: true,
      method: "answerCallbackQuery",
    },
  ])(
    "keeps $description retryable and ordered (callback=$callback)",
    async ({ code, description, callback, method, partial, localRetryable }) => {
      await withTempState(async ({ queue, monitor: makeMonitor, enqueue }) => {
        const { eventId } = await enqueue(3, callback);
        await enqueue(4);
        const error =
          localRetryable === undefined
            ? telegramApiError(code, description, method)
            : new PlatformMessageNotDispatchedError(description, {
                cause: undefined,
                retryable: localRetryable,
              });
        const dispatch = vi.fn(async () => ({
          kind: "failed-retryable" as const,
          error: partial
            ? createChannelPartialDeliveryError(error, {
                messageIds: ["42"],
                visibleReplySent: true,
              })
            : error,
        }));
        const monitor = makeMonitor({ dispatch });
        try {
          monitor.start();
          await waitPending(queue, [{ id: eventId, attempts: 1 }, { attempts: 0 }]);
          expect(dispatch).toHaveBeenCalledOnce();
          expect(await queue.listFailed?.({ limit: "all" })).toEqual([]);
        } finally {
          await monitor.stop();
        }
      });
    },
  );

  it("keeps a fresh admission lane when the forum cache changes during ACK", async () => {
    await withTempState(async ({ queue, monitor: makeMonitor }) => {
      const update = {
        update_id: 17,
        message: {
          text: "hello",
          from: { id: 111 },
          chat: { id: -9017, type: "supergroup" },
        },
      };
      await forumFlag(-9017, false);
      const ackEntered = deferred();
      const ackRelease = deferred();
      const receivedAt = 1_700_000_000_000;
      const delivered: Array<{ laneKey: string | undefined; receivedAt: number }> = [];
      const monitor = makeMonitor({
        botInfo: telegramBotInfoForTest,
        onDurableAdmission: async () => {
          ackEntered.resolve();
          await ackRelease.promise;
        },
        dispatch: async (raw, lifecycle) => {
          const [claim] = await queue.listClaims();
          delivered.push({
            laneKey: claim?.laneKey,
            receivedAt: resolveTelegramUpdateReceivedAtSeconds(raw),
          });
          await lifecycle.onAdopted();
          return { kind: "completed" };
        },
      });
      monitor.start();
      await monitor.waitForIdle();
      const admission = monitor.admit(update, { receivedAt });
      try {
        await ackEntered.promise;
        expect(await queue.listClaims()).toEqual([
          expect.objectContaining({ laneKey: "telegram:-9017", attempts: 0 }),
        ]);
        expect(delivered).toEqual([]);
        await forumFlag(-9017, true);
        ackRelease.resolve();
        await admission;
        await monitor.waitForIdle();
        expect(delivered).toEqual([{ laneKey: "telegram:-9017", receivedAt: 1_700_000_000 }]);
        expect(await monitor.admit(update)).toMatchObject({
          kind: "durable",
          queueResult: { kind: "completed" },
        });
        expect(delivered).toHaveLength(1);
      } finally {
        ackRelease.resolve();
        await admission;
        await monitor.stop();
      }
    });
  });

  it("reconciles a cached General topic when private bot topics are disabled", async () => {
    await withTempState(async ({ queue, monitor: makeMonitor }) => {
      const eventId = "9".padStart(16, "0");
      const payload = updatePayload(9);
      payload.update.message.chat = { id: -9003, type: "supergroup" };
      await forumFlag(-9003, true);
      await queue.enqueue(eventId, payload, { laneKey: "telegram:-9003" });

      const dispatch = vi.fn(async (_update, lifecycle) => {
        expect(await queue.listClaims()).toEqual([
          expect.objectContaining({ laneKey: "telegram:-9003:topic:1" }),
        ]);
        await lifecycle.onAdopted();
        return { kind: "completed" as const };
      });
      const monitor = makeMonitor({
        botInfo: { id: 999, has_topics_enabled: false } as never,
        dispatch,
      });

      monitor.start();
      await monitor.waitForIdle();

      expect(dispatch).toHaveBeenCalledOnce();
      expect(await queue.listPending({ limit: "all" })).toEqual([]);
      await monitor.stop();
    });
  });

  it.each([
    {
      name: "private topic",
      updateKind: "edited_message",
      chat: { id: 1234, type: "private" },
      topic: { message_thread_id: 42 },
      laneKey: "telegram:1234:topic:42",
    },
    {
      name: "edited_channel_post",
      updateKind: "edited_channel_post",
      chat: { id: -1234, type: "channel" },
      topic: {},
      laneKey: "telegram:-1234",
    },
    {
      name: "mismatched Direct Messages lane telegram:-1234:approval",
      updateKind: "message",
      chat: { id: -1234, type: "supergroup", is_direct_messages: true },
      topic: { direct_messages_topic: { topic_id: 42 }, message_thread_id: 99 },
      laneKey: "telegram:-1234:approval",
      reject: true,
    },
  ])("replays promoted controls after restart: $name", async (testCase) => {
    await withTempState(async ({ stateDir }) => {
      const queueOptions = { channelId: "telegram", accountId: "default", stateDir };
      const update = {
        update_id: 136,
        [testCase.updateKind]: {
          message_id: 1,
          date: 1_736_380_800,
          from: { id: 111, is_bot: false, first_name: "Ada" },
          chat: testCase.chat,
          ...testCase.topic,
          text: "/models@openclaw_bot",
        },
      };
      const eventId = String(update.update_id).padStart(16, "0");
      const payload = { ...updatePayload(136), receivedAt: 1_736_382_000_123, update };
      await createChannelIngressQueueForTests<TelegramSpooledUpdatePayload>(queueOptions).enqueue(
        eventId,
        payload,
        { laneKey: testCase.laneKey },
      );
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();

      const queue = createChannelIngressQueueForTests<TelegramSpooledUpdatePayload>(queueOptions);
      const controlLaneKey = `telegram:${testCase.chat.id}:control`;
      const dispatch = vi.fn(async (dispatchedUpdate: unknown) => {
        expect(resolveTelegramUpdateReceivedAtSeconds(dispatchedUpdate)).toBe(1_736_382_000);
        expect(await queue.listClaims()).toMatchObject([{ laneKey: controlLaneKey }]);
        return { kind: "completed" as const };
      });
      const monitor = createTelegramIngressMonitor({
        queue,
        ...monitorDefaults,
        botInfo: {
          ...telegramBotInfoForTest,
          has_topics_enabled: true,
        },
        dispatch,
      });
      try {
        monitor.start();
        await monitor.waitForIdle();
        if ("reject" in testCase && testCase.reject) {
          expect(await queue.listFailed?.({ limit: "all" })).toMatchObject([
            { reason: "invalid-event", laneKey: testCase.laneKey },
          ]);
          expect(dispatch).not.toHaveBeenCalled();
        } else {
          expect(dispatch).toHaveBeenCalledExactlyOnceWith(update, expect.any(Object));
          expect(await queue.listFailed?.({ limit: "all" })).toEqual([]);
          const replay = await queue.enqueue(eventId, payload, { laneKey: controlLaneKey });
          expect(replay.kind).toBe("completed");
        }
        expect(await queue.listPending()).toEqual([]);
      } finally {
        await monitor.stop();
      }
    });
  });

  it.each([
    { name: "private chat", chat: { id: 1234, type: "private" }, topic: {}, lane: "telegram:1234" },
    {
      name: "group with normalized legacy text",
      chat: { id: -1234, type: "group" },
      topic: {},
      lane: "telegram:-1234",
      legacyText: "  PlEaSe \n STOP!!!  ",
    },
    {
      name: "forum topic",
      chat: { id: -1234, type: "supergroup", is_forum: true },
      topic: { message_thread_id: 42, is_topic_message: true },
      lane: "telegram:-1234:topic:42",
      legacyText: "停止。",
    },
    {
      name: "private topic",
      chat: { id: 1234, type: "private" },
      topic: { message_thread_id: 42 },
      lane: "telegram:1234:topic:42",
    },
    {
      name: "private topic with bot topics disabled",
      chat: { id: 1234, type: "private" },
      topic: { message_thread_id: 42 },
      lane: "telegram:1234",
      topicsDisabled: true,
    },
  ])("replays demoted controls after restart in FIFO order: $name", async (testCase) => {
    await withTempState(async ({ stateDir, queue }) => {
      const updates = [130, 131, 132].map((updateId) => ({
        update_id: updateId,
        message: {
          message_id: updateId,
          date: 1,
          from: { id: 111, is_bot: false, first_name: "User" },
          chat: testCase.chat,
          ...testCase.topic,
          text: updateId === 131 ? (testCase.legacyText ?? "stop") : "hello",
        },
      }));
      for (const update of updates) {
        await queue.enqueue(
          String(update.update_id).padStart(16, "0"),
          {
            ...updatePayload(update.update_id),
            update,
          },
          {
            laneKey:
              update.update_id === 131 ? `telegram:${testCase.chat.id}:control` : testCase.lane,
          },
        );
      }
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
      const restarted = createFixture(stateDir);
      const dispatch = vi.fn<MonitorOptions["dispatch"]>(async (raw, lifecycle) => {
        expect(await restarted.queue.listClaims()).toMatchObject([{ laneKey: testCase.lane }]);
        if ((raw as { update_id: number }).update_id === 130) {
          expect((await lifecycle.readLaneBacklog?.())?.map((row) => row.id)).toEqual([
            String(131).padStart(16, "0"),
            String(132).padStart(16, "0"),
          ]);
        }
        return { kind: "completed" };
      });
      const monitor = restarted.monitor({
        botInfo: { ...telegramBotInfoForTest, has_topics_enabled: !testCase.topicsDisabled },
        dispatch,
      });
      try {
        monitor.start();
        await monitor.waitForIdle();
        expect(dispatch.mock.calls.map(([update]) => update)).toEqual(updates);
        expect(await restarted.queue.listFailed?.({ limit: "all" })).toEqual([]);
        expect(await restarted.queue.listPending()).toEqual([]);
        expect(
          (
            await restarted.queue.enqueue(String(131).padStart(16, "0"), {
              ...updatePayload(131),
              update: updates[1],
            })
          ).kind,
        ).toBe("completed");
      } finally {
        await monitor.stop();
      }
    });
  });

  it("replays a demoted control only after an operator resubmits its retained failure", async () => {
    await withTempState(async ({ queue, monitor: makeMonitor }) => {
      const id = String(131).padStart(16, "0");
      const payload = updatePayload(131);
      payload.update.message.text = "stop";
      await queue.enqueue(id, payload, { laneKey: "telegram:111:control" });
      await queue.fail(id, { reason: "invalid-event", message: "changed update identity" });
      const dispatch = vi.fn(async () => ({ kind: "completed" as const }));
      const monitor = makeMonitor({ botInfo: telegramBotInfoForTest, dispatch });
      try {
        monitor.start();
        await monitor.waitForIdle();
        expect(dispatch).not.toHaveBeenCalled();
        expect(await queue.resubmit?.(id)).toMatchObject({ kind: "resubmitted" });
        monitor.requestDrain();
        await monitor.waitForIdle();
        expect(dispatch).toHaveBeenCalledExactlyOnceWith(payload.update, expect.any(Object));
        expect(await queue.listFailed?.()).toEqual([]);
        expect((await queue.enqueue(id, payload)).kind).toBe("completed");
      } finally {
        await monitor.stop();
      }
    });
  });

  it.each([
    { name: "explicit stop", text: "/stop", lane: "telegram:111:control", reject: false },
    { name: "fresh plain text", text: "stop", lane: "telegram:111", reject: false },
    {
      name: "pre-identity addressed control",
      text: "/stop@some_other_bot",
      lane: "telegram:111:control",
      reject: false,
    },
    {
      name: "arbitrary forged control text",
      text: "hello",
      lane: "telegram:111:control",
      reject: true,
    },
    { name: "foreign chat control lane", text: "stop", lane: "telegram:222:control", reject: true },
    { name: "approval lane", text: "stop", lane: "telegram:111:approval", reject: true },
    {
      name: "changed event ID",
      text: "stop",
      lane: "telegram:111:control",
      reject: true,
      changedId: true,
    },
  ])("preserves identity checks when replaying controls: $name", async (testCase) => {
    await withTempState(async ({ queue, monitor: makeMonitor }) => {
      const payload = updatePayload(131);
      payload.update.message.text = testCase.text;
      const id = String("changedId" in testCase ? 132 : 131).padStart(16, "0");
      await queue.enqueue(id, payload, { laneKey: testCase.lane });
      const observedClaimLanes: Array<string | undefined> = [];
      const dispatch = vi.fn(async () => {
        observedClaimLanes.push(...(await queue.listClaims()).map((claim) => claim.laneKey));
        return { kind: "completed" as const };
      });
      const monitor = makeMonitor({ botInfo: telegramBotInfoForTest, dispatch });
      try {
        monitor.start();
        await monitor.waitForIdle();
        expect(dispatch).toHaveBeenCalledTimes(testCase.reject ? 0 : 1);
        expect(observedClaimLanes).toEqual(testCase.reject ? [] : [testCase.lane]);
        expect(await queue.listPending()).toEqual([]);
        expect(await queue.listFailed?.()).toMatchObject(
          testCase.reject ? [{ reason: "invalid-event" }] : [],
        );
        if (!testCase.reject) {
          expect((await queue.enqueue(id, payload)).kind).toBe("completed");
        }
      } finally {
        await monitor.stop();
      }
    });
  });

  const dmTopicChat = { id: 1001, type: "private" };
  const dmTopicUser = { id: 1001, is_bot: false, first_name: "User" };
  const dmTopicCreatedUpdate = () => ({
    update_id: 500,
    message: {
      message_id: 500,
      date: 1_760_000_000,
      chat: dmTopicChat,
      from: dmTopicUser,
      message_thread_id: 500,
      is_topic_message: true,
      forum_topic_created: { name: "hello", icon_color: 0, is_name_implicit: true },
    },
  });
  const dmRootMessageUpdate = () => ({
    update_id: 501,
    message: {
      message_id: 501,
      date: 1_760_000_000,
      chat: dmTopicChat,
      from: dmTopicUser,
      text: "hello",
    },
  });
  const dmTopicsBotInfo = { ...telegramBotInfoForTest, has_topics_enabled: true };

  it("adopts a client-created DM topic at admission and keeps it through restart replay", async () => {
    await withTempState(async ({ stateDir }) => {
      const queueOptions = { channelId: "telegram", accountId: "default", stateDir };
      const eventId = String(501).padStart(16, "0");
      const queue = createChannelIngressQueueForTests<TelegramSpooledUpdatePayload>(queueOptions);
      const dispatchGate = deferred();
      const dispatchEntered = deferred<AbortSignal>();
      const beforeRestart = createTelegramIngressMonitor({
        queue,
        getConfig: () => cfg,
        accountId: "default",
        botInfo: dmTopicsBotInfo,
        dispatch: async (update, lifecycle) => {
          if ((update as { update_id: number }).update_id === 501) {
            dispatchEntered.resolve(lifecycle.abortSignal);
            const participant = createTelegramSpooledReplayDeferredParticipant(
              "test:dm-topic-adopt-restart",
            );
            await dispatchGate.promise;
            participant?.settle({ kind: "completed" });
          }
          return { kind: "completed" as const };
        },
      });
      beforeRestart.start();
      let stopped: Promise<void> | undefined;
      try {
        await beforeRestart.admit(dmTopicCreatedUpdate());
        await beforeRestart.admit(dmRootMessageUpdate());
        const ownerSignal = await dispatchEntered.promise;
        expect(await queue.listClaims()).toMatchObject([
          { id: eventId, laneKey: "telegram:1001:topic:500", payload: { adoptedDmThreadId: 500 } },
        ]);
        const aborted = new Promise<void>((resolve) => {
          ownerSignal.addEventListener("abort", () => resolve(), { once: true });
        });
        stopped = beforeRestart.stop();
        await aborted;
      } finally {
        dispatchGate.resolve();
        await (stopped ?? beforeRestart.stop());
      }
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();

      const replayQueue =
        createChannelIngressQueueForTests<TelegramSpooledUpdatePayload>(queueOptions);
      const dispatch = vi.fn(async (update: unknown) => {
        expect(await replayQueue.listClaims()).toMatchObject([
          { id: eventId, laneKey: "telegram:1001:topic:500" },
        ]);
        const message = (
          update as { message: Parameters<typeof resolveTelegramMessageThreadSpec>[0] }
        ).message;
        expect(resolveTelegramMessageThreadSpec(message)).toEqual({ id: 500, scope: "dm" });
        return { kind: "completed" as const };
      });
      const afterRestart = createTelegramIngressMonitor({
        queue: replayQueue,
        getConfig: () => cfg,
        accountId: "default",
        botInfo: dmTopicsBotInfo,
        dispatch,
      });
      try {
        afterRestart.start();
        await afterRestart.waitForIdle();
        expect(dispatch).toHaveBeenCalledOnce();
        expect(await replayQueue.listFailed?.({ limit: "all" })).toEqual([]);
        expect(await replayQueue.listPending({ limit: "all" })).toEqual([]);
      } finally {
        await afterRestart.stop();
      }
    });
  });

  it("does not rearm adoption when the service message is redelivered after a native topic message", async () => {
    await withTempState(async ({ stateDir }) => {
      const queue = createChannelIngressQueueForTests<TelegramSpooledUpdatePayload>({
        channelId: "telegram",
        accountId: "default",
        stateDir,
      });
      const root = dmRootMessageUpdate();
      const nativeTopicUpdate = {
        update_id: 501,
        message: { ...root.message, message_thread_id: 500, is_topic_message: true },
      };
      const laterRootUpdate = {
        update_id: 502,
        message: { ...root.message, message_id: 502 },
      };
      const resolved = new Map<number, ReturnType<typeof resolveTelegramMessageThreadSpec>>();
      const monitor = createTelegramIngressMonitor({
        queue,
        getConfig: () => cfg,
        accountId: "default",
        botInfo: dmTopicsBotInfo,
        dispatch: async (update) => {
          const { update_id: updateId, message } = update as {
            update_id: number;
            message: Parameters<typeof resolveTelegramMessageThreadSpec>[0];
          };
          resolved.set(updateId, resolveTelegramMessageThreadSpec(message));
          return { kind: "completed" as const };
        },
      });
      try {
        monitor.start();
        await monitor.admit(dmTopicCreatedUpdate());
        await monitor.admit(nativeTopicUpdate);
        await monitor.admit(dmTopicCreatedUpdate()).catch(() => undefined);
        await monitor.admit(laterRootUpdate);
        await monitor.waitForIdle();
        expect(resolved.get(501)).toEqual({ id: 500, scope: "dm" });
        expect(resolved.get(502)).toEqual({ scope: "dm" });
        expect(await queue.listFailed?.({ limit: "all" })).toEqual([]);
      } finally {
        await monitor.stop();
      }
    });
  });

  it("replays legacy spool rows without adoptedDmThreadId unchanged and restores it from new rows", async () => {
    await withTempState(async ({ stateDir }) => {
      const queue = createChannelIngressQueueForTests<TelegramSpooledUpdatePayload>({
        channelId: "telegram",
        accountId: "default",
        stateDir,
      });
      const eventId = (updateId: number) => String(updateId).padStart(16, "0");
      const legacy: TelegramSpooledUpdatePayload = {
        version: 1,
        updateId: 501,
        receivedAt: 501,
        update: dmRootMessageUpdate(),
      };
      const root = dmRootMessageUpdate();
      const adopted: TelegramSpooledUpdatePayload = {
        version: 1,
        updateId: 502,
        receivedAt: 502,
        update: { ...root, update_id: 502, message: { ...root.message, message_id: 502 } },
        adoptedDmThreadId: 500,
      };
      await queue.enqueue(eventId(501), legacy, { laneKey: "telegram:1001" });
      await queue.enqueue(eventId(502), adopted, { laneKey: "telegram:1001:topic:500" });
      const lanes = new Map<number, string | undefined>();
      const resolved = new Map<number, ReturnType<typeof resolveTelegramMessageThreadSpec>>();
      const monitor = createTelegramIngressMonitor({
        queue,
        getConfig: () => cfg,
        accountId: "default",
        botInfo: dmTopicsBotInfo,
        dispatch: async (update) => {
          const { update_id: updateId, message } = update as {
            update_id: number;
            message: Parameters<typeof resolveTelegramMessageThreadSpec>[0];
          };
          const claims = await queue.listClaims();
          lanes.set(updateId, claims.find((claim) => claim.id === eventId(updateId))?.laneKey);
          resolved.set(updateId, resolveTelegramMessageThreadSpec(message));
          return { kind: "completed" as const };
        },
      });
      try {
        monitor.start();
        await monitor.waitForIdle();
        expect(lanes).toEqual(
          new Map([
            [501, "telegram:1001"],
            [502, "telegram:1001:topic:500"],
          ]),
        );
        expect(resolved).toEqual(
          new Map([
            [501, { scope: "dm" }],
            [502, { id: 500, scope: "dm" }],
          ]),
        );
        expect(await queue.listFailed?.({ limit: "all" })).toEqual([]);
        expect(await queue.listPending({ limit: "all" })).toEqual([]);
      } finally {
        await monitor.stop();
      }
    });
  });

  it("keeps the adopted topic for a redelivery after every durable append attempt failed", async () => {
    await withTempState(async ({ stateDir }) => {
      const eventId = String(501).padStart(16, "0");
      const queue = createChannelIngressQueueForTests<TelegramSpooledUpdatePayload>({
        channelId: "telegram",
        accountId: "default",
        stateDir,
      });
      const appends = [
        vi.spyOn(queue, "enqueue"),
        // SAFETY: The SQLite test queue implements enqueueAndClaim; the spy only widens typing.
        vi.spyOn(queue as Required<typeof queue>, "enqueueAndClaim"),
      ];
      const dispatch = vi.fn(async (update: unknown) => {
        const { update_id: updateId, message } = update as {
          update_id: number;
          message: Parameters<typeof resolveTelegramMessageThreadSpec>[0];
        };
        if (updateId === 501) {
          expect(await queue.listClaims()).toMatchObject([
            {
              id: eventId,
              laneKey: "telegram:1001:topic:500",
              payload: { adoptedDmThreadId: 500 },
            },
          ]);
          expect(resolveTelegramMessageThreadSpec(message)).toEqual({ id: 500, scope: "dm" });
        }
        return { kind: "completed" as const };
      });
      const monitor = createTelegramIngressMonitor({
        queue,
        getConfig: () => cfg,
        accountId: "default",
        botInfo: dmTopicsBotInfo,
        dispatch,
      });
      try {
        monitor.start();
        await monitor.admit(dmTopicCreatedUpdate());
        await monitor.waitForIdle();
        for (const append of appends) {
          append.mockRejectedValue(new Error("append failed"));
        }
        await expect(monitor.admit(dmRootMessageUpdate())).rejects.toThrow("append failed");
        for (const append of appends) {
          append.mockRestore();
        }
        await monitor.admit(dmRootMessageUpdate());
        await monitor.waitForIdle();
        expect(
          dispatch.mock.calls.map(([update]) => (update as { update_id: number }).update_id),
        ).toEqual([500, 501]);
        expect(await queue.listFailed?.({ limit: "all" })).toEqual([]);
        expect(await queue.listPending({ limit: "all" })).toEqual([]);
      } finally {
        await monitor.stop();
      }
    });
  });

  it("scopes client-created DM topic adoption to the receiving bot account", async () => {
    await withTempState(async ({ stateDir }) => {
      const resolved: Record<
        "a" | "b",
        Array<ReturnType<typeof resolveTelegramMessageThreadSpec>>
      > = {
        a: [],
        b: [],
      };
      const lanes: Record<"a" | "b", string[]> = { a: [], b: [] };
      const createAccountMonitor = (accountId: "a" | "b") => {
        const queue = createChannelIngressQueueForTests<TelegramSpooledUpdatePayload>({
          channelId: "telegram",
          accountId,
          stateDir,
        });
        return createTelegramIngressMonitor({
          queue,
          getConfig: () => cfg,
          accountId,
          botInfo: dmTopicsBotInfo,
          dispatch: async (update) => {
            lanes[accountId].push(
              ...(await queue.listClaims()).map((claim) => claim.laneKey ?? ""),
            );
            const message = (
              update as { message: Parameters<typeof resolveTelegramMessageThreadSpec>[0] }
            ).message;
            resolved[accountId].push(resolveTelegramMessageThreadSpec(message));
            return { kind: "completed" as const };
          },
        });
      };
      const botA = createAccountMonitor("a");
      const botB = createAccountMonitor("b");
      try {
        botA.start();
        botB.start();
        await botA.admit(dmTopicCreatedUpdate());
        await botB.admit(dmRootMessageUpdate());
        await botA.admit(dmRootMessageUpdate());
        await botA.waitForIdle();
        await botB.waitForIdle();
        expect(lanes.b).toEqual(["telegram:1001"]);
        expect(resolved.b).toEqual([{ scope: "dm" }]);
        expect(lanes.a).toEqual(["telegram:1001:topic:500", "telegram:1001:topic:500"]);
        expect(resolved.a).toEqual([
          { id: 500, scope: "dm" },
          { id: 500, scope: "dm" },
        ]);
      } finally {
        await botA.stop();
        await botB.stop();
      }
    });
  });

  it.each([
    new Error("late provider blip"),
    Object.assign(new Error("workspace is not ready"), {
      name: "SessionWorkStartError",
      reason: "workspace_pending",
      retryable: true,
    }),
    new Error("Session is archived"),
  ])("preserves retry for a late deferred failure: %s", async (error) => {
    await withTempState(async ({ queue, monitor: makeMonitor, enqueue }) => {
      const { eventId } = await enqueue(4);
      const { monitor, participant } = await startDeferred(makeMonitor, "test:late-retry");
      expect(await queue.listClaims()).toHaveLength(1);
      participant.current?.settle({ kind: "failed-retryable", error });

      await waitPending(queue, [{ id: eventId, attempts: 1, lastError: error.message }]);
      await monitor.stop();
    });
  });

  it.each([
    ...(["queue-cap-old", "queue-cap-new"] as const).flatMap((reason) =>
      [false, true].map((isDeferred) => ({ reason, deferred: isDeferred })),
    ),
    { reason: "dispatch-dedupe-rollback-failed" as const, deferred: true },
  ])(
    "retains $reason across restart (deferred=$deferred)",
    async ({ reason, deferred: isDeferred }) => {
      await withTempState(async ({ stateDir, queue, monitor: makeMonitor, enqueue }) => {
        const { eventId, payload, laneKey } = await enqueue(5);
        const outcome: TelegramMessageProcessingResult =
          reason === "dispatch-dedupe-rollback-failed"
            ? {
                kind: "failed-retryable",
                error: await createTelegramMessageDispatchReplayForgetError(),
              }
            : { kind: "dropped", reason };
        const held = isDeferred ? await startDeferred(makeMonitor, "test:terminal") : undefined;
        const dispatch = held?.dispatch ?? vi.fn(async () => outcome);
        const monitor = held?.monitor ?? makeMonitor({ dispatch });
        if (held) {
          held.participant.current?.settle(outcome);
        } else {
          monitor.start();
        }
        await vi.waitFor(async () =>
          expect(await queue.listFailed?.({ limit: "all" })).toMatchObject([
            { id: eventId, reason },
          ]),
        );
        await monitor.waitForIdle();
        expect(await queue.listPending({ limit: "all" })).toEqual([]);
        expect(await queue.listClaims()).toEqual([]);
        expect(dispatch).toHaveBeenCalledOnce();
        await monitor.stop();
        await closeOpenClawStateDatabaseAsync();
        closeOpenClawStateDatabaseForTest();
        const restarted = createFixture(stateDir);
        expect((await restarted.queue.enqueue(eventId, payload, { laneKey })).kind).toBe("failed");
        expect(await restarted.queue.listFailed?.({ limit: "all" })).toMatchObject([
          { id: eventId, reason },
        ]);
        const replay = vi.fn(async () => ({ kind: "completed" as const }));
        const restartedMonitor = restarted.monitor({ dispatch: replay });
        restartedMonitor.start();
        await restartedMonitor.waitForIdle();
        expect(replay).not.toHaveBeenCalled();
        await restartedMonitor.stop();
      });
    },
  );

  it.each([
    { kind: "completed" },
    { kind: "dropped", reason: "queue-cap-old" },
    { kind: "dropped", reason: "queue-cap-new" },
  ] as const)("releases an aborted deferred claim after late $kind settlement", async (outcome) => {
    await withTempState(async ({ queue, monitor: makeMonitor, enqueue }) => {
      const { eventId, payload, laneKey } = await enqueue(6);
      const { monitor, participant } = await startDeferred(makeMonitor, "test:late-completed");
      await monitor.stop();
      expect(await queue.listClaims()).toEqual([]);
      await expectPending(queue, [{ id: eventId, attempts: 0 }]);

      participant.current?.settle(outcome);
      await waitPending(queue, [{ id: eventId, attempts: 0 }]);
      expect((await queue.listPending({ limit: "all" }))[0]?.lastError).toBeUndefined();
      expect((await queue.enqueue(eventId, payload, { laneKey })).kind).not.toBe("completed");
    });
  });

  it("uses participant settlement to own the row despite frame completion after abort", async () => {
    await withTempState(async ({ queue, monitor: makeMonitor, enqueue }) => {
      const { eventId, payload, laneKey } = await enqueue(8);
      const started = deferred();
      const monitor = makeMonitor({
        dispatch: async (_update, lifecycle) => {
          const { result } = await runWithTelegramUpdateProcessingFrame(async () => {
            const participant = createTelegramSpooledReplayDeferredParticipant("test:inline-abort");
            expect(participant).not.toBeNull();
            const aborted = new Promise<void>((resolve) => {
              lifecycle.abortSignal.addEventListener("abort", () => resolve(), { once: true });
            });
            started.resolve();
            await aborted;
            recordTelegramMessageProcessingResult({ kind: "completed" });
            participant?.settle({ kind: "skipped" });
            await participant?.task;
          });
          return result;
        },
      });

      monitor.start();
      await started.promise;
      await monitor.stop();

      await expectPending(queue, [{ id: eventId, attempts: 0 }]);
      expect((await queue.listPending({ limit: "all" }))[0]?.lastError).toBeUndefined();
      expect((await queue.enqueue(eventId, payload, { laneKey })).kind).not.toBe("completed");
    });
  });

  it("uses participant adoption to own the row despite a failed frame outcome", async () => {
    await withTempState(async ({ queue, monitor: makeMonitor, enqueue }) => {
      const { eventId, payload, laneKey } = await enqueue(8);
      const release = vi.spyOn(queue, "release");
      const monitor = makeMonitor({
        dispatch: async () => {
          const { result } = await runWithTelegramUpdateProcessingFrame(async () => {
            const participant = createTelegramSpooledReplayDeferredParticipant("test:adopted");
            expect(participant).not.toBeNull();
            recordTelegramMessageProcessingResult({
              kind: "failed-retryable",
              error: new Error("late frame failure"),
            });
            participant?.settle({ kind: "completed" });
            await participant?.task;
          });
          return result;
        },
      });

      monitor.start();
      await monitor.waitForIdle();
      await monitor.stop();

      expect((await queue.enqueue(eventId, payload, { laneKey })).kind).toBe("completed");
      expect(await queue.listPending({ limit: "all" })).toEqual([]);
      expect(release).not.toHaveBeenCalled();
    });
  });

  it("preserves an adopted tombstone when inline completion returns after shutdown", async () => {
    await withTempState(async ({ queue, monitor: makeMonitor, enqueue }) => {
      const { eventId, payload, laneKey } = await enqueue(8);
      const adopted = deferred();
      const finishDispatch = deferred();
      const monitor = makeMonitor({
        dispatch: async (_update, lifecycle) => {
          await lifecycle.onAdopted();
          adopted.resolve();
          await finishDispatch.promise;
          return { kind: "completed" };
        },
      });

      monitor.start();
      await adopted.promise;
      const stopped = monitor.stop();
      finishDispatch.resolve();
      await stopped;

      expect(await queue.listPending({ limit: "all" })).toEqual([]);
      expect((await queue.enqueue(eventId, payload, { laneKey })).kind).toBe("completed");
    });
  });

  it("requeues an aborted deferred participant even when its late result is non-retryable", async () => {
    await withTempState(async ({ queue, monitor: makeMonitor, enqueue }) => {
      const { eventId } = await enqueue(9);
      const { monitor, participant } = await startDeferred(
        makeMonitor,
        "test:aborted-non-retryable",
      );
      await monitor.stop();
      participant.current?.settle({
        kind: "failed-retryable",
        error: new TelegramIngressPayloadError("late invalid payload"),
      });

      await waitPending(queue, [{ id: eventId, attempts: 0 }]);
      expect((await queue.listPending({ limit: "all" }))[0]?.lastError).toBeUndefined();
      expect(await queue.listFailed?.({ limit: "all" })).toEqual([]);
    });
  });

  it("releases when dispatch settles only after its owner was aborted", async () => {
    await withTempState(async ({ queue, monitor: makeMonitor, enqueue }) => {
      const { eventId, payload, laneKey } = await enqueue(8);
      const priorClaim = await queue.claim(eventId, { ownerId: "prior-owner" });
      if (!priorClaim) {
        throw new Error("Expected the prior Telegram ingress claim.");
      }
      const priorAttemptAt = Date.now() - 10_000;
      await queue.release(priorClaim, {
        releasedAt: priorAttemptAt,
        lastError: "previous delivery failed",
      });
      const dispatchGate = deferred();
      let ownerSignal: AbortSignal | undefined;
      const monitor = makeMonitor({
        dispatch: async (_update, lifecycle) => {
          ownerSignal = lifecycle.abortSignal;
          const participant = createTelegramSpooledReplayDeferredParticipant(
            "test:abort-before-settlement",
          );
          await dispatchGate.promise;
          participant?.settle({ kind: "completed" });
        },
      });

      monitor.start();
      await vi.waitFor(() => expect(ownerSignal).toBeDefined());
      const stopped = monitor.stop();
      await vi.waitFor(() => expect(ownerSignal?.aborted).toBe(true));
      dispatchGate.resolve();
      await stopped;

      await waitPending(queue, [
        {
          id: eventId,
          attempts: 1,
          lastAttemptAt: priorAttemptAt,
          lastError: "previous delivery failed",
        },
      ]);
      expect((await queue.enqueue(eventId, payload, { laneKey })).kind).not.toBe("completed");
    });
  });
});
