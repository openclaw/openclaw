import { AsyncLocalStorage } from "node:async_hooks";
import type { ApiError } from "grammy/types";
import {
  formatErrorMessage,
  PlatformMessageNotDispatchedError,
} from "openclaw/plugin-sdk/error-runtime";
import { resolveGlobalMap } from "openclaw/plugin-sdk/global-singleton";
import { parseStrictInteger } from "openclaw/plugin-sdk/number-runtime";
import {
  createSubsystemLogger,
  logVerbose,
  sleepWithAbort,
  waitForAbortSignal,
} from "openclaw/plugin-sdk/runtime-env";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import { TELEGRAM_SKIPPED_UPDATE_SUFFIX } from "./api-logging.js";
import { apiThrottler } from "./bot.runtime.js";
import {
  createOwnedGrammyApiThrottler,
  type OwnedGrammyApiThrottler,
} from "./grammy-api-throttler.js";
import { isTelegramRateLimitError, readTelegramRetryAfterMs } from "./network-errors.js";
import { createTelegramSendChatActionHandler } from "./sendchataction-401-backoff.js";

type ApiThrottlerTransformer = ReturnType<typeof apiThrottler>;
type TelegramApiCall = Parameters<ApiThrottlerTransformer>[0];
type TelegramApiSignal = Parameters<ApiThrottlerTransformer>[3];

const TELEGRAM_OUTBOUND_FLOOD_BUDGET_MS = 5 * 60_000;
const FLOOD_PAUSE_WITHOUT_RETRY_AFTER_MS = 1_000;
const floodLog = createSubsystemLogger("telegram/flood");
const telegramThrottlerReleasedError = new PlatformMessageNotDispatchedError(
  "Telegram throttler for this token has been released",
  { cause: undefined, retryable: false },
);
export class TelegramPreviewTurn {
  readonly #holds = new Set<() => void>();

  hold(release: () => void): () => void {
    this.#holds.add(release);
    return () => {
      this.#holds.delete(release);
    };
  }

  release(): void {
    const holds = [...this.#holds];
    this.#holds.clear();
    for (const release of holds) {
      release();
    }
  }
}

type TelegramPreviewScope = {
  lane: string | undefined;
  turn: TelegramPreviewTurn | undefined;
  dispatched: boolean;
};
type TelegramRequestScope = {
  directoryRead?: { signal: AbortSignal; stopWaiting: () => void };
  replaceable?: true;
  preview?: TelegramPreviewScope;
  assertCurrent?: () => void;
};
type GroupPreviewRequest = {
  lane: string;
  turn: TelegramPreviewTurn | undefined;
  followUp: boolean;
};
type GroupPreviewWaiter = {
  expiresAtMs: number;
  turns: Map<TelegramPreviewTurn, () => void>;
  untracked: boolean;
};
const requestScopes = new AsyncLocalStorage<TelegramRequestScope>();

function directoryTimeoutError() {
  return new Error("Telegram topic lookup is busy. Retry after pending replies finish.");
}

// Leave half the default 10s Gateway request for Telegram and local work.
// A lookup can wait in either our group queue or the per-chat API limiter.
export async function runTelegramDirectoryRead<T>(run: () => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(directoryTimeoutError()), 5_000);
  const directoryRead = { signal: controller.signal, stopWaiting: () => clearTimeout(timeout) };
  try {
    return await requestScopes.run({ ...requestScopes.getStore(), directoryRead }, () =>
      racePromiseWithAbortSignal(run, controller.signal, (signal) => signal.reason),
    );
  } finally {
    directoryRead.stopWaiting();
  }
}

function directoryWaitError(waitMs: number) {
  const seconds = Math.ceil(waitMs / 1000);
  return new Error(
    `Telegram topic lookup is busy. Retry in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`,
  );
}

export function runReplaceableTelegramRequest<T>(
  run: () => Promise<T>,
  thread?: Pick<TelegramApiPayload, "direct_messages_topic_id" | "message_thread_id">,
  turn?: TelegramPreviewTurn,
): Promise<T> {
  return requestScopes.run(
    {
      ...requestScopes.getStore(),
      replaceable: true,
      preview: { lane: thread ? resolveForumLaneKey(thread) : undefined, turn, dispatched: false },
    },
    run,
  );
}

export function runAuthorizedTelegramRequest<T>(
  assertCurrent: (() => void) | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (!assertCurrent) {
    return run();
  }
  const outer = requestScopes.getStore();
  const outerAssert = outer?.assertCurrent;
  return requestScopes.run(
    {
      ...outer,
      assertCurrent: outerAssert
        ? () => {
            outerAssert();
            assertCurrent();
          }
        : assertCurrent,
    },
    run,
  );
}

const unsentFloodResponses = new WeakSet<object>();

function skippedFloodResponse(waitMs: number, reason: string, replaceable: boolean): ApiError {
  const retryAfter = Math.max(1, Math.ceil(waitMs / 1000));
  const response: ApiError = {
    ok: false,
    error_code: 429,
    description: `Too Many Requests: retry after ${retryAfter} (${reason}${replaceable ? TELEGRAM_SKIPPED_UPDATE_SUFFIX : "; request not sent)"}`,
    parameters: { retry_after: retryAfter },
  };
  unsentFloodResponses.add(response);
  return response;
}

function refuseBeforeDispatch(error: unknown): never {
  if (error instanceof PlatformMessageNotDispatchedError) {
    throw error;
  }
  throw new PlatformMessageNotDispatchedError(formatErrorMessage(error), {
    cause: error,
    retryable: false,
  });
}

function admitAtNetwork(
  gate: TelegramFloodGate,
  scope: TelegramRequestScope | undefined,
  prev: TelegramApiCall,
): TelegramApiCall {
  const runInContext = AsyncLocalStorage.snapshot();
  return (method, payload, signal) =>
    runInContext(async () => {
      const waitMs = method === "getUpdates" ? 0 : gate.remainingMs();
      if (waitMs > 0) {
        return skippedFloodResponse(waitMs, "flood wait active", scope?.replaceable === true);
      }
      try {
        scope?.assertCurrent?.();
      } catch (error) {
        if (method === "createForumTopic" || method === "deleteForumTopic") {
          refuseBeforeDispatch(error);
        }
        throw error;
      }
      scope?.directoryRead?.signal.throwIfAborted();
      scope?.directoryRead?.stopWaiting();
      return prev(method, payload, signal);
    });
}

class TelegramFloodGate {
  #untilMs = 0;

  remainingMs(): number {
    return Math.max(0, this.#untilMs - Date.now());
  }

  close(retryAfterSeconds: number | undefined): number {
    const waitMs =
      retryAfterSeconds !== undefined && retryAfterSeconds > 0
        ? retryAfterSeconds * 1000
        : FLOOD_PAUSE_WITHOUT_RETRY_AFTER_MS;
    this.#untilMs = Math.max(this.#untilMs, Date.now() + waitMs);
    return this.remainingMs();
  }
}

function bridgeTelegramAbortSignal(signal: TelegramApiSignal) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) {
    abort();
  } else {
    signal?.addEventListener("abort", abort, { once: true });
  }
  return { controller, detach: () => signal?.removeEventListener("abort", abort) };
}

async function sleepForFloodGate(waitMs: number, signal: TelegramApiSignal): Promise<void> {
  const { controller, detach } = bridgeTelegramAbortSignal(signal);
  try {
    await sleepWithAbort(waitMs, controller.signal);
  } finally {
    detach();
  }
}

function callThroughFloodGate(
  gate: TelegramFloodGate,
  replaceable: boolean,
  prev: TelegramApiCall,
): TelegramApiCall {
  return async (method, payload, signal) => {
    if (method === "getUpdates") {
      return prev(method, payload, signal);
    }
    const startedAtMs = Date.now();
    let flooded: ApiError | undefined;
    for (;;) {
      const waitMs = gate.remainingMs();
      if (waitMs > 0) {
        if (requestScopes.getStore()?.directoryRead) {
          throw directoryWaitError(waitMs);
        }
        if (replaceable) {
          return flooded ?? skippedFloodResponse(waitMs, "flood wait active", true);
        }
        if (Date.now() - startedAtMs + waitMs > TELEGRAM_OUTBOUND_FLOOD_BUDGET_MS) {
          return (
            flooded ?? skippedFloodResponse(waitMs, "flood wait exceeds delivery budget", false)
          );
        }
        await sleepForFloodGate(waitMs, signal);
        continue;
      }
      const closeGate = (retryAfterSeconds: number | undefined) => {
        const closedMs = gate.close(retryAfterSeconds);
        floodLog.warn(
          `Telegram flood control on ${method}: all calls for this bot wait ${Math.ceil(closedMs / 1000)}s` +
            (replaceable ? "; replaceable update skipped" : ""),
        );
      };
      let result: Awaited<ReturnType<TelegramApiCall>>;
      try {
        result = await prev(method, payload, signal);
      } catch (error) {
        if (isTelegramRateLimitError(error)) {
          const retryAfterMs = readTelegramRetryAfterMs(error);
          closeGate(retryAfterMs === undefined ? undefined : retryAfterMs / 1000);
        }
        throw error;
      }
      if (result.ok || result.error_code !== 429) {
        return result;
      }
      flooded = result;
      if (!unsentFloodResponses.has(result)) {
        closeGate(result.parameters?.retry_after);
      }
      if (replaceable) {
        return result;
      }
    }
  };
}
type TelegramAccountThrottler = {
  transformer: ApiThrottlerTransformer;
  chatActions: ReturnType<typeof createTelegramSendChatActionHandler>;
  floodGate: TelegramFloodGate;
  retirementSignal: AbortSignal;
  dispose: () => Promise<void>;
};
type TelegramApiPayload = {
  chat_id?: unknown;
  direct_messages_topic_id?: unknown;
  message_id?: unknown;
  message_thread_id?: unknown;
};
type QueuedApiRequest<T> = {
  directoryRead: boolean;
  run: () => Promise<T>;
  skip: ((waitMs: number) => void) | undefined;
  preview: GroupPreviewRequest | undefined;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
};

const TELEGRAM_GROUP_CALLS_PER_WINDOW = 20;
const TELEGRAM_GROUP_PREVIEW_CALLS_PER_WINDOW = 15;
const TELEGRAM_GROUP_WINDOW_MS = 60_000;
const TELEGRAM_GROUP_PREVIEW_INTERVAL_MS =
  TELEGRAM_GROUP_WINDOW_MS / TELEGRAM_GROUP_PREVIEW_CALLS_PER_WINDOW;

export function resolveTelegramGroupPreviewIntervalMs(chatId: unknown): number | undefined {
  return resolveGroupChatKey({ chat_id: chatId }) ? TELEGRAM_GROUP_PREVIEW_INTERVAL_MS : undefined;
}

class RollingCallWindow {
  #calls: Array<{ settledAtMs?: number }> = [];

  waitMs(nowMs: number, limit: number): number {
    this.#calls = this.#calls.filter(
      ({ settledAtMs }) =>
        settledAtMs === undefined || settledAtMs + TELEGRAM_GROUP_WINDOW_MS > nowMs,
    );
    if (this.#calls.length < limit) {
      return 0;
    }
    const countedAtMs = this.#calls
      .map(({ settledAtMs }) => settledAtMs ?? nowMs)
      .toSorted((a, b) => a - b);
    const freedAtMs = countedAtMs[this.#calls.length - limit]! + TELEGRAM_GROUP_WINDOW_MS;
    return Math.max(1, freedAtMs - nowMs);
  }

  record(): () => void {
    const call: { settledAtMs?: number } = {};
    this.#calls.push(call);
    return () => {
      call.settledAtMs ??= Date.now();
    };
  }
}

class GroupRequestScheduler {
  private readonly lanes = new Map<string, Array<QueuedApiRequest<unknown>>>();
  private laneCursor = this.lanes.entries();
  private readonly window = new RollingCallWindow();
  private readonly previewWaiters = new Map<string, GroupPreviewWaiter>();
  private lastPreviewAtMs = Number.NEGATIVE_INFINITY;
  private readonly retirement = new AbortController();
  private wakeBlockedDrain: (() => void) | undefined;
  private pendingPriority = 0;
  private running = false;
  private actionTail = Promise.resolve();
  private nextActionAtMs = 0;
  private retiredReason: Error | null = null;
  private readonly pendingActions = new Set<{ reject: (err: unknown) => void }>();

  enqueueAction<T>(
    run: (markDispatched: () => void) => Promise<T>,
    signal: Parameters<ApiThrottlerTransformer>[3],
  ): Promise<T> {
    const { controller, detach } = bridgeTelegramAbortSignal(signal);
    if (this.retiredReason) {
      detach();
      return Promise.reject(this.retiredReason);
    }
    let rejectPending!: (err: unknown) => void;
    const pending = new Promise<never>((_, reject) => {
      rejectPending = reject;
    });
    const entry = { reject: rejectPending };
    this.pendingActions.add(entry);
    const result = this.actionTail.then(async () => {
      controller.signal.throwIfAborted();
      this.assertNotRetired();
      const waitMs = this.nextActionAtMs - Date.now();
      if (waitMs > 0) {
        await sleepWithAbort(waitMs, controller.signal);
      }
      this.assertNotRetired();
      try {
        return await run(() => this.pendingActions.delete(entry));
      } finally {
        this.nextActionAtMs = Date.now() + 1_000;
      }
    });
    this.actionTail = result.then(
      () => undefined,
      () => undefined,
    );
    return Promise.race([
      result,
      pending,
      waitForAbortSignal(controller.signal).then(() => {
        throw new DOMException("Chat action canceled", "AbortError");
      }),
    ]).finally(() => {
      this.pendingActions.delete(entry);
      detach();
      controller.abort();
    });
  }

  settleForRetirement(reason: Error): void {
    if (this.retiredReason) {
      return;
    }
    this.retiredReason = reason;
    this.retirement.abort();
    for (const request of this.pendingActions) {
      request.reject(reason);
    }
    this.pendingActions.clear();
    for (const queue of this.lanes.values()) {
      for (const request of queue) {
        request.reject(reason);
      }
    }
    this.lanes.clear();
  }

  private assertNotRetired(): void {
    if (this.retiredReason) {
      throw this.retiredReason;
    }
  }

  async withPriority<T>(run: () => Promise<T>): Promise<T> {
    this.pendingPriority += 1;
    try {
      return await run();
    } finally {
      this.pendingPriority -= 1;
    }
  }

  noteDispatched(preview: GroupPreviewRequest | undefined): () => void {
    if (preview) {
      this.dropPreviewWaiter(preview.lane);
      this.lastPreviewAtMs = Date.now();
    }
    const settle = this.window.record();
    const waitMs = this.window.waitMs(Date.now(), TELEGRAM_GROUP_CALLS_PER_WINDOW);
    if (waitMs > 0) {
      this.rejectBlockedDirectoryReads(waitMs);
    }
    return settle;
  }

  private rejectBlockedDirectoryReads(waitMs: number) {
    // A reply can consume the last slot while reads wait behind a second reply.
    // Remove just the reads before waiting for the first reply to settle.
    for (const [key, queue] of this.lanes) {
      const reads = queue.filter((request) => request.directoryRead);
      if (reads.length === 0) {
        continue;
      }
      this.lanes.set(
        key,
        queue.filter((request) => !request.directoryRead),
      );
      for (const request of reads) {
        request.reject(directoryWaitError(waitMs));
      }
    }
  }

  enqueue<T>(
    laneKey: string,
    run: () => Promise<T>,
    replaceable:
      | { preview: GroupPreviewRequest; skip: (waitMs: number, reason: string) => T }
      | undefined,
  ): Promise<T> {
    if (this.retiredReason) {
      return Promise.reject(this.retiredReason);
    }
    const directoryRead = requestScopes.getStore()?.directoryRead;
    if (directoryRead) {
      directoryRead.signal.throwIfAborted();
      const waitMs = this.window.waitMs(Date.now(), TELEGRAM_GROUP_CALLS_PER_WINDOW);
      if (waitMs > 0) {
        return Promise.reject(directoryWaitError(waitMs));
      }
    }
    const yieldToReply = (
      preview: GroupPreviewRequest,
      skip: (waitMs: number, reason: string) => T,
    ) => {
      this.holdPreviewTurn(preview, 1_000, Date.now());
      return skip(1_000, "yielded to a pending reply");
    };
    if (replaceable && this.pendingPriority > 0) {
      return Promise.resolve(yieldToReply(replaceable.preview, replaceable.skip));
    }
    return new Promise<T>((resolve, reject) => {
      const request: QueuedApiRequest<unknown> = {
        directoryRead: Boolean(directoryRead),
        run: replaceable
          ? async () =>
              this.pendingPriority > 0
                ? yieldToReply(replaceable.preview, replaceable.skip)
                : await run()
          : run,
        skip: replaceable
          ? (waitMs) => resolve(replaceable.skip(waitMs, "group budget wait"))
          : undefined,
        preview: replaceable?.preview,
        resolve: resolve as (value: unknown) => void,
        reject,
      };
      const existing = this.lanes.get(laneKey);
      if (existing) {
        existing.push(request);
      } else {
        this.lanes.set(laneKey, [request]);
      }
      if (directoryRead) {
        const { signal } = directoryRead;
        signal.addEventListener(
          "abort",
          () => {
            const queue = this.lanes.get(laneKey);
            const index = queue?.indexOf(request) ?? -1;
            if (queue && index !== -1) {
              queue.splice(index, 1);
              reject(directoryTimeoutError());
            }
          },
          { once: true },
        );
      }
      this.wakeBlockedDrain?.();
      this.start();
    });
  }

  private start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    void this.drain();
  }

  private async drain(): Promise<void> {
    try {
      while (true) {
        const next = this.takeNext(Date.now());
        if (!next) {
          return;
        }
        if (!next.request) {
          await this.sleepUntilBudgetOrEnqueue(next.waitMs);
          continue;
        }
        const { request, waitMs } = next;
        if (waitMs > 0 && request.skip) {
          request.skip(waitMs);
          continue;
        }
        try {
          request.resolve(await request.run());
        } catch (err) {
          request.reject(err);
        }
      }
    } finally {
      this.running = false;
    }
  }

  private async sleepUntilBudgetOrEnqueue(waitMs: number): Promise<void> {
    const wake = new AbortController();
    this.wakeBlockedDrain = () => wake.abort();
    try {
      await sleepWithAbort(waitMs, AbortSignal.any([this.retirement.signal, wake.signal]));
    } catch {
    } finally {
      this.wakeBlockedDrain = undefined;
    }
  }

  private previewWaitMs(preview: GroupPreviewRequest, nowMs: number): number {
    const budgetWaitMs = this.window.waitMs(nowMs, TELEGRAM_GROUP_PREVIEW_CALLS_PER_WINDOW);
    if (preview.followUp) {
      return budgetWaitMs;
    }
    for (const [lane, waiter] of this.previewWaiters) {
      if (waiter.expiresAtMs <= nowMs) {
        this.dropPreviewWaiter(lane);
      }
    }
    const [nextLane] = this.previewWaiters.keys();
    const waitMs = Math.max(
      budgetWaitMs,
      this.lastPreviewAtMs + TELEGRAM_GROUP_PREVIEW_INTERVAL_MS - nowMs,
      nextLane === undefined || nextLane === preview.lane ? 0 : TELEGRAM_GROUP_PREVIEW_INTERVAL_MS,
    );
    if (waitMs > 0) {
      this.holdPreviewTurn(preview, waitMs, nowMs);
    }
    return waitMs;
  }

  private holdPreviewTurn({ lane, turn }: GroupPreviewRequest, waitMs: number, nowMs: number) {
    let waiter = this.previewWaiters.get(lane);
    if (!waiter) {
      waiter = { expiresAtMs: 0, turns: new Map(), untracked: false };
      this.previewWaiters.set(lane, waiter);
    }
    waiter.expiresAtMs = Math.max(
      waiter.expiresAtMs,
      nowMs + waitMs + TELEGRAM_GROUP_PREVIEW_INTERVAL_MS,
    );
    if (!turn) {
      waiter.untracked = true;
      return;
    }
    if (waiter.turns.has(turn)) {
      return;
    }
    const held = waiter;
    held.turns.set(
      turn,
      turn.hold(() => {
        held.turns.delete(turn);
        if (this.previewWaiters.get(lane) === held && held.turns.size === 0 && !held.untracked) {
          this.previewWaiters.delete(lane);
        }
      }),
    );
  }

  private dropPreviewWaiter(lane: string): void {
    const waiter = this.previewWaiters.get(lane);
    if (!waiter) {
      return;
    }
    this.previewWaiters.delete(lane);
    for (const unhold of waiter.turns.values()) {
      unhold();
    }
  }

  private takeNext(
    nowMs: number,
  ):
    | { request: QueuedApiRequest<unknown>; waitMs: number }
    | { request?: undefined; waitMs: number }
    | undefined {
    let blockedWaitMs = Number.POSITIVE_INFINITY;
    let blockedLanes = 0;
    while (this.lanes.size > blockedLanes) {
      const next = this.laneCursor.next();
      if (next.done) {
        this.laneCursor = this.lanes.entries();
        continue;
      }
      const [laneKey, queue] = next.value;
      const request = queue[0];
      if (!request) {
        this.lanes.delete(laneKey);
        continue;
      }
      const waitMs =
        request.preview === undefined
          ? this.window.waitMs(nowMs, TELEGRAM_GROUP_CALLS_PER_WINDOW)
          : this.previewWaitMs(request.preview, nowMs);
      if (waitMs <= 0 || request.skip) {
        queue.shift();
        return { request, waitMs };
      }
      blockedLanes += 1;
      blockedWaitMs = Math.min(blockedWaitMs, waitMs);
    }
    return this.lanes.size > 0 ? { waitMs: blockedWaitMs } : undefined;
  }
}

const TELEGRAM_ACCOUNT_THROTTLERS_KEY = Symbol.for("openclaw.telegram.accountThrottlers");

function readPayload(payload: unknown): TelegramApiPayload | undefined {
  return payload && typeof payload === "object" ? (payload as TelegramApiPayload) : undefined;
}

function isMessageDeliveryMethod(method: string): boolean {
  return method.startsWith("send") || method.startsWith("copy") || method.startsWith("forward");
}

function readMessageDeliveryResult(
  method: string,
  result: unknown,
): { messageThreadId: number | undefined } | undefined {
  if (!isMessageDeliveryMethod(method)) {
    return undefined;
  }
  const values = Array.isArray(result) ? result : [result];
  for (const value of values) {
    if (
      value !== null &&
      typeof value === "object" &&
      parseStrictInteger(Reflect.get(value, "message_id")) !== undefined
    ) {
      return { messageThreadId: parseStrictInteger(Reflect.get(value, "message_thread_id")) };
    }
  }
  return undefined;
}

function resolveGroupChatKey(payload: TelegramApiPayload): string | undefined {
  const chatId = parseStrictInteger(payload.chat_id);
  return chatId !== undefined && chatId < 0 ? String(chatId) : undefined;
}

function resolveForumLaneKey(payload: TelegramApiPayload): string {
  for (const [field, prefix] of [
    ["message_thread_id", "topic"],
    ["direct_messages_topic_id", "direct-topic"],
    ["message_id", "message"],
  ] as const) {
    const id = parseStrictInteger(payload[field]);
    if (id !== undefined) {
      return `${prefix}:${id}`;
    }
  }
  return "main";
}

type CreatedAccountThrottler = ApiThrottlerTransformer | OwnedGrammyApiThrottler;

function createTelegramAccountThrottler(
  createThrottler: () => CreatedAccountThrottler = createOwnedGrammyApiThrottler,
): TelegramAccountThrottler {
  const created = createThrottler();
  const baseThrottler = typeof created === "function" ? created : created.transformer;
  const retireController = new AbortController();
  const chatActions = createTelegramSendChatActionHandler({
    logger: (message) => logVerbose(`telegram: ${message}`),
    retirementSignal: retireController.signal,
    retiredError: telegramThrottlerReleasedError,
  });
  const schedulersByChat = new Map<string, GroupRequestScheduler>();
  let retired = false;
  const dispose = async () => {
    if (retired) {
      return;
    }
    retired = true;
    for (const scheduler of schedulersByChat.values()) {
      scheduler.settleForRetirement(telegramThrottlerReleasedError);
    }
    retireController.abort();
    if (typeof created !== "function") {
      await created.dispose();
    }
  };
  const floodGate = new TelegramFloodGate();
  const finalDispatch =
    (networkPrev: TelegramApiCall, onDispatch?: () => void): TelegramApiCall =>
    (queuedMethod, queuedPayload, queuedSignal) => {
      if (retired) {
        throw telegramThrottlerReleasedError;
      }
      onDispatch?.();
      return networkPrev(queuedMethod, queuedPayload, queuedSignal);
    };
  const getScheduler = (groupChatKey: string) => {
    let scheduler = schedulersByChat.get(groupChatKey);
    if (!scheduler) {
      scheduler = new GroupRequestScheduler();
      schedulersByChat.set(groupChatKey, scheduler);
    }
    return scheduler;
  };

  const scheduleRequest: (preview: GroupPreviewRequest | undefined) => ApiThrottlerTransformer =
    (preview) => (prev, method, payload, signal) => {
      const apiPayload = readPayload(payload);
      const groupChatKey = apiPayload ? resolveGroupChatKey(apiPayload) : undefined;
      if (!apiPayload || !groupChatKey) {
        return baseThrottler(
          (queuedMethod, queuedPayload, queuedSignal) =>
            chatActions.apiTransformer(
              finalDispatch(prev),
              queuedMethod,
              queuedPayload,
              queuedSignal,
            ),
          method,
          payload,
          signal,
        );
      }

      const scheduler = getScheduler(groupChatKey);
      if (method === "sendChatAction") {
        return scheduler.enqueueAction(
          (markDispatched) =>
            chatActions.apiTransformer(
              finalDispatch(prev, markDispatched),
              method,
              payload,
              signal,
            ),
          signal,
        );
      }

      const laneKey = resolveForumLaneKey(apiPayload);
      return scheduler.enqueue(
        laneKey,
        () => baseThrottler(prev, method, payload, signal),
        preview && {
          preview,
          skip: (waitMs, reason) => skippedFloodResponse(waitMs, reason, true),
        },
      );
    };

  const transformer: ApiThrottlerTransformer = (prev, method, payload, signal) => {
    if (retired) {
      return Promise.reject(telegramThrottlerReleasedError);
    }
    const callerScope = requestScopes.getStore();
    const replaceable = method === "sendChatAction" || callerScope?.replaceable === true;
    const scope = replaceable ? { ...callerScope, replaceable: true as const } : callerScope;
    const apiPayload = readPayload(payload);
    const groupChatKey = apiPayload ? resolveGroupChatKey(apiPayload) : undefined;
    const budgetedScheduler =
      groupChatKey && method !== "sendChatAction" ? getScheduler(groupChatKey) : undefined;
    const preview =
      replaceable && apiPayload
        ? {
            lane: scope?.preview?.lane ?? resolveForumLaneKey(apiPayload),
            turn: scope?.preview?.turn,
            followUp: scope?.preview?.dispatched === true,
          }
        : undefined;
    const network: TelegramApiCall = budgetedScheduler
      ? async (networkMethod, networkPayload, networkSignal) => {
          if (scope?.preview) {
            scope.preview.dispatched = true;
          }
          const settle = budgetedScheduler.noteDispatched(preview);
          try {
            return await prev(networkMethod, networkPayload, networkSignal);
          } finally {
            settle();
          }
        }
      : prev;
    let networkEntered = false;
    const admitted = admitAtNetwork(floodGate, scope, (...args) => {
      networkEntered = true;
      return network(...args);
    });
    const send = callThroughFloodGate(
      floodGate,
      replaceable,
      (queuedMethod, queuedPayload, queuedSignal) =>
        scheduleRequest(preview)(admitted, queuedMethod, queuedPayload, queuedSignal),
    );
    const request =
      replaceable || !groupChatKey
        ? send(method, payload, signal)
        : getScheduler(groupChatKey).withPriority(() => send(method, payload, signal));
    return request.then(
      (result) => {
        const chatId = apiPayload?.chat_id;
        const delivered = result.ok ? readMessageDeliveryResult(method, result.result) : undefined;
        if (delivered && (typeof chatId === "number" || typeof chatId === "string")) {
          chatActions.noteMessageDelivered(
            chatId,
            delivered.messageThreadId ?? parseStrictInteger(apiPayload?.message_thread_id),
          );
        }
        return result;
      },
      (error: unknown) => {
        if (retired && !networkEntered) {
          refuseBeforeDispatch(error);
        }
        throw error;
      },
    );
  };
  return {
    transformer,
    chatActions,
    floodGate,
    retirementSignal: retireController.signal,
    dispose,
  };
}

export function getOrCreateAccountThrottler(
  token: string,
  createThrottler: () => CreatedAccountThrottler = createOwnedGrammyApiThrottler,
): TelegramAccountThrottler {
  const throttlerByToken = resolveGlobalMap<string, TelegramAccountThrottler>(
    TELEGRAM_ACCOUNT_THROTTLERS_KEY,
  );
  let throttler = throttlerByToken.get(token);
  if (!throttler) {
    throttler = createTelegramAccountThrottler(createThrottler);
    throttlerByToken.set(token, throttler);
  }
  return throttler;
}

export async function releaseAccountThrottler(token: string): Promise<boolean> {
  const throttlerByToken = resolveGlobalMap<string, TelegramAccountThrottler>(
    TELEGRAM_ACCOUNT_THROTTLERS_KEY,
  );
  const throttler = throttlerByToken.get(token);
  if (!throttler) {
    return false;
  }
  throttlerByToken.delete(token);
  try {
    await throttler.dispose();
  } catch (error) {
    floodLog.warn(`failed to dispose Telegram account throttler: ${formatErrorMessage(error)}`);
  }
  return true;
}
