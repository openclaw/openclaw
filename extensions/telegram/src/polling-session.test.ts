import fs from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { expectDefined } from "@openclaw/normalization-core";
import { Bot } from "grammy";
import type { ChannelAccountSnapshot } from "openclaw/plugin-sdk/channel-contract";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  closeOpenClawStateDatabaseForTest,
  executeSqliteQuerySync,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { resolveRuntimeWorkerUrl } from "openclaw/plugin-sdk/process-runtime";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { resolveRuntimeWorkerThreadExecArgv } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { listenOnLoopback } from "../../test-support/hanging-loopback-server.js";
import type * as TelegramProcessingOutcome from "./bot-processing-outcome.js";
import type { TelegramBotOptions } from "./bot.types.js";
import { asTelegramClientFetch, createTelegramClientFetch } from "./client-fetch.js";
import {
  directUpdate,
  failedUpdateIds,
  forumUpdate,
  openTelegramSpoolTestKysely,
  topicUpdate,
  type TestTelegramUpdate,
} from "./polling-session-spool.test-support.js";
import {
  installPollingStallWatchdogHarness,
  registerPollingStallRestartTests,
} from "./polling-session-watchdog.test-support.js";
import { installTelegramIngressQueueRuntime } from "./runtime-state.test-support.js";
import { getTelegramRuntime } from "./runtime.js";
import { clearTelegramRuntimeForTest as clearTelegramRuntime } from "./runtime.test-support.js";
import type {
  TelegramIngressWorkerCommand,
  TelegramIngressWorkerMessage,
  TelegramIngressWorkerOptions,
} from "./telegram-ingress-worker.js";
import { TELEGRAM_INGRESS_WORKER_RUNTIME_MARKER } from "./telegram-ingress-worker.protocol.js";
import { createTestLifetime } from "./test-lifetime.test-support.js";
import { createTelegramUpdateOffsetPersistence } from "./update-offset-persistence.js";

async function waitForTelegramTestState<T>(assertion: () => T | Promise<T>): Promise<T> {
  return await vi.waitFor(assertion, { interval: 1 });
}

const createTelegramBotMock = vi.hoisted(() => vi.fn());
const isRecoverableTelegramNetworkErrorMock = vi.hoisted(() => vi.fn(() => true));
const computeBackoffMock = vi.hoisted(() =>
  vi.fn((_policy: { initialMs: number }, _attempt: number) => 0),
);
const sleepWithAbortMock = vi.hoisted(() => vi.fn(async (): Promise<void> => undefined));
const drainPendingDeliveriesMock = vi.hoisted(() => vi.fn(async (_opts: unknown) => undefined));

vi.mock("./bot.js", () => ({
  createTelegramBot: createTelegramBotMock,
}));

vi.mock("./network-errors.js", () => ({
  isRecoverableTelegramNetworkError: isRecoverableTelegramNetworkErrorMock,
}));

vi.mock("openclaw/plugin-sdk/delivery-queue-runtime", () => ({
  drainPendingDeliveries: drainPendingDeliveriesMock,
}));

vi.mock("./api-logging.js", () => ({
  withTelegramApiErrorLogging: async ({ fn }: { fn: () => Promise<unknown> }) => await fn(),
}));

vi.mock("openclaw/plugin-sdk/runtime-env", () => ({
  computeBackoff: computeBackoffMock,
  createSubsystemLogger: vi.fn(() => {
    const logger = {
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
      isEnabled: vi.fn(() => false),
      child: vi.fn(() => logger),
    };
    return logger;
  }),
  formatDurationPrecise: vi.fn((ms: number) => `${ms}ms`),
  sleepWithAbort: sleepWithAbortMock,
}));

let TelegramPollingSession: typeof import("./polling-session.js").TelegramPollingSession;
let createHeldTelegramReplay: typeof import("./telegram-ingress-spool.test-support.js").createHeldTelegramReplay;
let listTelegramSpooledUpdateClaims: typeof import("./telegram-ingress-spool.test-support.js").listTelegramSpooledUpdateClaims;
let listTelegramSpooledUpdates: typeof import("./telegram-ingress-spool.test-support.js").listTelegramSpooledUpdates;
let writeTelegramSpooledUpdate: typeof import("./telegram-ingress-spool.test-support.js").writeTelegramSpooledUpdate;
let createTelegramSpooledReplayDeferredParticipant: typeof TelegramProcessingOutcome.createTelegramSpooledReplayDeferredParticipant;
let getTelegramSpooledReplayLifecycle: typeof TelegramProcessingOutcome.getTelegramSpooledReplayLifecycle;
type TelegramSpooledReplayDeferredParticipant =
  TelegramProcessingOutcome.TelegramSpooledReplayDeferredParticipant;
function collectDeferredParticipant(
  participants: TelegramSpooledReplayDeferredParticipant[],
  key: string,
): TelegramSpooledReplayDeferredParticipant {
  const participant = expectDefined(
    createTelegramSpooledReplayDeferredParticipant(key),
    "spooled replay participant",
  );
  participants.push(participant);
  return participant;
}

type DrainPendingDeliveriesCall = {
  drainKey: string;
  logLabel: string;
  selectEntry: (
    entry: {
      channel: string;
      accountId?: string;
      lastError?: string;
    },
    now: number,
  ) => { match: boolean; bypassBackoff: boolean };
};
type WorkerMessageListener = (message: TelegramIngressWorkerMessage) => void;
type TestWorkerMessage =
  | TelegramIngressWorkerMessage
  | { type: "poll-success"; finishedAt: number; count: number }
  | { type: "poll-error"; finishedAt: number; message: string };
type AsyncVoidFn = () => Promise<void>;
type MockCallSource = { mock: { calls: Array<Array<unknown>> } };
type IsolatedIngressOptions = NonNullable<
  ConstructorParameters<typeof TelegramPollingSession>[0]["ingress"]
>;
type SessionOptions = ConstructorParameters<typeof TelegramPollingSession>[0];
const noop: AsyncVoidFn = async () => undefined;
const mockNoop = () => vi.fn(noop);
function makeWorker(
  task: AsyncVoidFn = noop,
  stop: AsyncVoidFn = noop,
): {
  task: Mock<AsyncVoidFn>;
  stop: Mock<AsyncVoidFn>;
  onMessage?: WorkerMessageListener;
} {
  return {
    task: vi.fn(task),
    stop: vi.fn(stop),
  };
}
function makeReportingWorker(run: (emit: WorkerMessageListener) => Promise<void>, stop = noop) {
  const worker = makeWorker(noop, stop);
  worker.task.mockImplementation(() => run((message) => worker.onMessage?.(message)));
  return worker;
}

function logContains(source: MockCallSource, text: string): boolean {
  return source.mock.calls.some((call) => String(call[0]).includes(text));
}

function expectLogIncludes(source: MockCallSource, text: string): void {
  expect(logContains(source, text), `Expected log to include ${text}`).toBe(true);
}

function expectLogExcludes(source: MockCallSource, text: string): void {
  expect(logContains(source, text), `Expected log not to include ${text}`).toBe(false);
}

function statusPatches(source: MockCallSource): Record<string, unknown>[] {
  return source.mock.calls.map((call, index) => {
    const patch = call[0];
    if (!patch || typeof patch !== "object") {
      throw new Error(`Expected status patch call ${index} to be an object`);
    }
    return patch as Record<string, unknown>;
  });
}

function makeIsolatedBot(params?: {
  deleteWebhook?: () => Promise<boolean>;
  handleUpdate?: (update: { update_id?: number }) => Promise<unknown>;
  init?: AsyncVoidFn;
  stop?: AsyncVoidFn;
}) {
  return {
    api: {
      deleteWebhook: vi.fn(params?.deleteWebhook ?? (async () => true)),
      config: { use: vi.fn() },
    },
    init: vi.fn(params?.init ?? noop),
    botInfo: {
      id: 123,
      is_bot: true,
      first_name: "OpenClaw",
      username: "openclaw_bot",
      has_topics_enabled: false,
    } as NonNullable<ConstructorParameters<typeof TelegramPollingSession>[0]["botInfo"]>,
    handleUpdate: vi.fn(params?.handleUpdate ?? noop),
    stop: vi.fn(params?.stop ?? noop),
  };
}

function expectDrainPendingDeliveriesCall(index = 0): DrainPendingDeliveriesCall {
  const call = drainPendingDeliveriesMock.mock.calls[index]?.[0];
  if (!call || typeof call !== "object") {
    throw new Error(`Expected drainPendingDeliveries call ${index}`);
  }
  return call as DrainPendingDeliveriesCall;
}

function makeTelegramTransport() {
  return {
    fetch: globalThis.fetch,
    sourceFetch: globalThis.fetch,
    close: mockNoop(),
  };
}

function createPollingSession(
  params: Pick<SessionOptions, "abortSignal" | "ingress"> & Partial<SessionOptions>,
) {
  return new TelegramPollingSession({
    buildContext: buildChannelInboundEventContext,
    token: "tok",
    config: {},
    accountId: "default",
    runtime: undefined,
    proxyFetch: undefined,
    ...params,
    getCommittedUpdateId: params.getCommittedUpdateId ?? (() => null),
    persistUpdateId: params.persistUpdateId ?? (async () => undefined),
    log: params.log ?? (() => undefined),
  });
}

async function waitForAbortSignal(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

async function writeSpooledTestUpdates(
  stateDir: string,
  updates: readonly TestTelegramUpdate[],
): Promise<void> {
  for (const update of updates) {
    await writeTelegramSpooledUpdate({ stateDir, update });
  }
}

async function pendingUpdateIds(stateDir: string, limit: number | "all" = 100): Promise<number[]> {
  return (await listTelegramSpooledUpdates({ stateDir, limit })).map((update) => update.updateId);
}

function storedUpdateIds(stateDir: string): number[] {
  const { database, kysely } = openTelegramSpoolTestKysely(stateDir);
  return executeSqliteQuerySync(
    database.db,
    kysely.selectFrom("channel_ingress_events").select("event_id").orderBy("event_id"),
  ).rows.map((row) => Number(row.event_id));
}

async function withTempSpool<T>(fn: (stateDir: string) => Promise<T>): Promise<T> {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-telegram-spool-"));
  try {
    return await fn(stateDir);
  } finally {
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
    await fs.rm(stateDir, { recursive: true, force: true });
  }
}

async function listen(server: Server) {
  const port = await listenOnLoopback(server);
  return `http://127.0.0.1:${port}`;
}

async function closeServer(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function startRuntimeWorker(
  workerData: TelegramIngressWorkerOptions,
  failure: { reject: (error: Error) => void },
) {
  const workerUrl = resolveRuntimeWorkerUrl({
    currentModuleUrl: import.meta.url,
    sourceWorkerName: "telegram-ingress-worker.runtime",
    distWorkerPath: "telegram-ingress-worker.runtime.js",
  });
  const worker = new Worker(workerUrl, {
    execArgv: resolveRuntimeWorkerThreadExecArgv(workerUrl),
    workerData: { ...workerData, runtime: TELEGRAM_INGRESS_WORKER_RUNTIME_MARKER },
  });
  const task = new Promise<void>((resolve, reject) => {
    const fail = (error: Error) => {
      failure.reject(error);
      reject(error);
    };
    worker.once("error", (cause) => fail(toErrorObject(cause, "Telegram test worker failed")));
    worker.once("exit", (code) => {
      if (code === 0) {
        resolve();
      } else {
        fail(new Error(`Telegram test worker exited with code ${code}`));
      }
    });
  });
  return { worker, task };
}

function createIdleIngressWorker() {
  const workerDone = createDeferred<void>();
  const workerStop = vi.fn(async () => {
    workerDone.resolve();
  });
  const createWorker = vi.fn(() =>
    makeWorker(async () => {
      await workerDone.promise;
    }, workerStop),
  );
  return {
    createWorker,
    stop: () => workerDone.resolve(),
    workerStop,
  };
}

function createListeningIngressWorker() {
  let listener: WorkerMessageListener | undefined;
  const listening = createDeferred<void>();
  const firstAck = createDeferred<void>();
  const idle = createIdleIngressWorker();
  const ackSpooledUpdate = vi.fn(() => firstAck.resolve());
  const createWorker = vi.fn(() => {
    const worker = idle.createWorker();
    return {
      ...worker,
      ackSpooledUpdate,
      set onMessage(nextListener: WorkerMessageListener | undefined) {
        listener = nextListener;
        listening.resolve();
      },
    };
  });
  return {
    ackSpooledUpdate,
    firstAck: firstAck.promise,
    createWorker,
    emit: (message: TestWorkerMessage) => listener?.(message as TelegramIngressWorkerMessage),
    hasListener: () => listener !== undefined,
    listening: listening.promise,
    stop: idle.stop,
    workerStop: idle.workerStop,
  };
}

async function expectIntakeAck(
  lifetime: ReturnType<typeof createTestLifetime>,
  worker: ReturnType<typeof createListeningIngressWorker>,
  requestId: string,
  update: unknown,
  expected: Extract<TelegramIngressWorkerCommand, { type: "spool-ack" }>["result"],
) {
  await lifetime.wait(worker.listening);
  worker.emit({ type: "updates", requestId, updates: [update], queued: 1 });
  await lifetime.wait(worker.firstAck);
  expect(worker.ackSpooledUpdate).toHaveBeenCalledWith(requestId, expected);
}

function startIsolatedIngressSession(params: {
  abort: AbortController;
  config?: SessionOptions["config"];
  stateDir?: string;
  handleUpdate: (update: { update_id?: number }) => Promise<void>;
  createWorker?: IsolatedIngressOptions["createWorker"];
  drainIntervalMs?: number;
  getCommittedUpdateId?: () => number | null;
  init?: AsyncVoidFn;
  log?: (message: string) => void;
  persistUpdateId?: ConstructorParameters<typeof TelegramPollingSession>[0]["persistUpdateId"];
  stop?: () => Promise<void>;
  spooledUpdateHandlerTimeoutMs?: number;
  stallThresholdMs?: number;
  setStatus?: (patch: Omit<ChannelAccountSnapshot, "accountId">) => void;
}) {
  const idleWorker = createIdleIngressWorker();
  const createWorker = params.createWorker ?? idleWorker.createWorker;
  const bot = makeIsolatedBot({
    handleUpdate: params.handleUpdate,
    init: params.init,
    stop: params.stop,
  });
  createTelegramBotMock.mockReturnValueOnce(bot);
  const session = createPollingSession({
    abortSignal: params.abort.signal,
    config: params.config ?? {},
    getCommittedUpdateId: params.getCommittedUpdateId,
    log: params.log,
    persistUpdateId: params.persistUpdateId,
    stallThresholdMs: params.stallThresholdMs,
    setStatus: params.setStatus,
    ingress: {
      createWorker,
      drainIntervalMs: params.drainIntervalMs ?? 10,
      ...(params.stateDir ? { stateDir: params.stateDir } : {}),
      ...(params.spooledUpdateHandlerTimeoutMs !== undefined
        ? { spooledUpdateHandlerTimeoutMs: params.spooledUpdateHandlerTimeoutMs }
        : {}),
    },
  });
  return {
    createWorker,
    runPromise: session.runUntilAbort(),
    stopWorker: idleWorker.stop,
  };
}

function startIntake(
  context: Parameters<typeof createTestLifetime>[0],
  params: Omit<
    Parameters<typeof startIsolatedIngressSession>[0],
    "abort" | "createWorker" | "handleUpdate"
  > & {
    handleUpdate?: Parameters<typeof startIsolatedIngressSession>[0]["handleUpdate"];
  },
  beforeClose: AsyncVoidFn = noop,
  afterClose: AsyncVoidFn = noop,
) {
  const abort = new AbortController();
  const worker = createListeningIngressWorker();
  const { runPromise } = startIsolatedIngressSession({
    handleUpdate: noop,
    ...params,
    abort,
    createWorker: worker.createWorker,
  });
  const lifetime = createTestLifetime(context, async () => {
    await beforeClose();
    abort.abort();
    await runPromise;
    await afterClose();
  });
  return { worker, lifetime };
}

async function withListeningWatchdog(
  run: (fixture: {
    worker: ReturnType<typeof createListeningIngressWorker>;
    harness: ReturnType<typeof installPollingStallWatchdogHarness>;
    watchdog: Awaited<
      ReturnType<ReturnType<typeof installPollingStallWatchdogHarness>["waitForWatchdog"]>
    >;
    log: ReturnType<typeof vi.fn>;
  }) => Promise<void>,
  options: Pick<
    Parameters<typeof startIsolatedIngressSession>[0],
    "config" | "stallThresholdMs" | "drainIntervalMs"
  > = {},
) {
  const abort = new AbortController();
  const worker = createListeningIngressWorker();
  const harness = installPollingStallWatchdogHarness();
  const log = vi.fn();
  const { runPromise } = startIsolatedIngressSession({
    abort,
    handleUpdate: noop,
    createWorker: worker.createWorker,
    log,
    ...options,
  });
  try {
    await run({ worker, harness, watchdog: await harness.waitForWatchdog(), log });
  } finally {
    harness.restore();
    abort.abort();
    await runPromise;
  }
}

describe("TelegramPollingSession", () => {
  beforeAll(async () => {
    ({ TelegramPollingSession } = await import("./polling-session.js"));
    ({
      createHeldTelegramReplay,
      listTelegramSpooledUpdateClaims,
      listTelegramSpooledUpdates,
      writeTelegramSpooledUpdate,
    } = await import("./telegram-ingress-spool.test-support.js"));
    ({ createTelegramSpooledReplayDeferredParticipant, getTelegramSpooledReplayLifecycle } =
      await import("./bot-processing-outcome.js"));
  });

  beforeEach(() => {
    createTelegramBotMock.mockReset();
    isRecoverableTelegramNetworkErrorMock.mockReset().mockReturnValue(true);
    computeBackoffMock.mockReset().mockReturnValue(0);
    sleepWithAbortMock.mockReset().mockResolvedValue(undefined);
    drainPendingDeliveriesMock.mockReset().mockResolvedValue(undefined);
    installTelegramIngressQueueRuntime(() =>
      path.join(os.tmpdir(), "openclaw-telegram-test-state"),
    );
  });

  afterEach(async () => {
    clearTelegramRuntime();
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
  });

  it.each(["worker exit", "bot creation", "bot initialization"] as const)(
    "publishes disconnected before retry backoff after %s",
    async (phase) => {
      await withTempSpool(async (stateDir) => {
        const abort = new AbortController();
        const backoff = createDeferred<void>();
        const setStatus = vi.fn();
        using now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
        sleepWithAbortMock.mockImplementationOnce(() => backoff.promise);
        createTelegramBotMock.mockImplementation(() => {
          if (phase === "bot creation") {
            throw new TypeError("fetch failed");
          }
          return makeIsolatedBot({
            init: async () => {
              if (phase === "bot initialization") {
                throw new TypeError("fetch failed");
              }
            },
          });
        });
        const createWorker = vi.fn(() =>
          makeReportingWorker(async (emit) => {
            emit({ type: "poll-success", offset: null, count: 0, finishedAt: Date.now() });
          }),
        );
        const session = createPollingSession({
          abortSignal: abort.signal,
          setStatus,
          ingress: { stateDir, createWorker },
        });
        const runPromise = session.runUntilAbort();
        try {
          await waitForTelegramTestState(() => expect(sleepWithAbortMock).toHaveBeenCalledOnce());
          expect(statusPatches(setStatus).at(-1)).toEqual({
            mode: "polling",
            connected: false,
            lifecycle: "recovering",
            lastDisconnect: { at: now() },
          });
          expect(createWorker).toHaveBeenCalledTimes(phase === "worker exit" ? 1 : 0);
        } finally {
          abort.abort();
          backoff.resolve();
          await runPromise;
        }
      });
    },
  );

  it("does not start an isolated ingress worker when durable queue acquisition fails", async () => {
    await withTempSpool(async (stateDir) => {
      const abort = new AbortController();
      const queueOpenError = new Error("Telegram ingress queue could not be opened");
      const transport = makeTelegramTransport();
      const bot = makeIsolatedBot();
      createTelegramBotMock.mockReturnValueOnce(bot);
      installTelegramIngressQueueRuntime(() => stateDir, queueOpenError);

      const { createWorker } = createIdleIngressWorker();
      const session = createPollingSession({
        abortSignal: abort.signal,
        telegramTransport: transport,
        ingress: {
          stateDir,
          createWorker,
        },
      });

      try {
        await expect(session.runUntilAbort()).rejects.toBe(queueOpenError);
        expect(bot.api.deleteWebhook).toHaveBeenCalledTimes(1);
        expect(transport.close).toHaveBeenCalledTimes(1);
        expect(createWorker).not.toHaveBeenCalled();
      } finally {
        abort.abort();
      }
    });
  });

  it("shares the installed grammY bot capability snapshot: initializes an uncached bot with exactly one getMe request", async (context) => {
    await withTempSpool(async (tempDir) => {
      const abort = new AbortController();
      const worker = createListeningIngressWorker();
      const botInfo = {
        id: 123,
        is_bot: true,
        first_name: "OpenClaw",
        username: "openclaw_bot",
        has_topics_enabled: true,
      } as NonNullable<ConstructorParameters<typeof TelegramPollingSession>[0]["botInfo"]>;
      const bot = new Bot("tok");
      const getMe = vi.spyOn(bot.api, "getMe").mockResolvedValue(botInfo);
      vi.spyOn(bot.api, "deleteWebhook").mockResolvedValue(true);
      vi.spyOn(bot, "stop").mockResolvedValue(undefined);
      const handlerStarted = createDeferred<void>();
      const handlerCompleted = createDeferred<void>();
      const handleUpdate = vi.spyOn(bot, "handleUpdate").mockImplementation(async () => {
        handlerStarted.resolve();
        await handlerCompleted.promise;
      });
      createTelegramBotMock.mockReturnValueOnce(bot);
      const session = createPollingSession({
        abortSignal: abort.signal,
        ingress: {
          stateDir: tempDir,
          createWorker: worker.createWorker,
          drainIntervalMs: 10,
        },
      });
      const runPromise = session.runUntilAbort();
      const lifetime = createTestLifetime(context, async () => {
        handlerCompleted.resolve();
        abort.abort();
        await runPromise;
      });
      try {
        await expectIntakeAck(
          lifetime,
          worker,
          "topic-capability-1",
          {
            update_id: 143,
            message: {
              chat: { id: 1234, type: "private" },
              message_thread_id: 42,
              text: "installed bot capability snapshot",
            },
          },
          {
            ok: true,
            updateId: 143,
          },
        );
        await lifetime.wait(handlerStarted.promise);
        expect(handleUpdate).toHaveBeenCalledOnce();
        const { database, kysely } = openTelegramSpoolTestKysely(tempDir);
        const rows = executeSqliteQuerySync(
          database.db,
          kysely
            .selectFrom("channel_ingress_events")
            .select(["lane_key", "status"])
            .where("event_id", "=", String(143).padStart(16, "0")),
        ).rows;
        expect(rows).toMatchObject([{ lane_key: "telegram:1234:topic:42", status: "claimed" }]);
        expect(getMe).toHaveBeenCalledTimes(1);
        expect(bot.botInfo).toBe(botInfo);
      } finally {
        await lifetime.close();
      }
    });
  });

  it("settles aborted grammY initialization during network retry backoff without starting ingress", async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const transport = makeTelegramTransport();
    const fetch = vi.fn(async () => {
      throw new TypeError("offline Telegram fixture");
    });
    const bot = new Bot("tok", {
      client: {
        fetch: asTelegramClientFetch(
          createTelegramClientFetch({
            fetchImpl: asTelegramClientFetch(fetch),
            shutdownSignal: abort.signal,
          }),
        ),
      },
    });
    vi.spyOn(bot.api, "deleteWebhook").mockResolvedValue(true);
    createTelegramBotMock.mockReturnValueOnce(bot);
    const createWorker = vi.fn(() => makeWorker());
    const setStatus = vi.fn();
    const session = createPollingSession({
      abortSignal: abort.signal,
      telegramTransport: transport,
      setStatus,
      ingress: { createWorker },
    });
    let settled = false;
    const runPromise = session.runUntilAbort().then(() => {
      settled = true;
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(1);
      expect(settled).toBe(false);
      expect(bot.isInited()).toBe(false);
      expect(transport.close).not.toHaveBeenCalled();

      abort.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(true);
      expect(createWorker).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(transport.close).toHaveBeenCalledOnce();
      expect(statusPatches(setStatus).at(-1)).toEqual({ mode: "polling", connected: false });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      abort.abort();
      vi.spyOn(bot.api, "getMe").mockRejectedValue(new Error("test cleanup"));
      await vi.advanceTimersByTimeAsync(100);
      await runPromise;
      vi.useRealTimers();
    }
  });

  it("durably admits a getUpdates response before advancing its offset", async (context) => {
    await withTempSpool(async (stateDir) => {
      const updates = [
        directUpdate(42, 123, "hello"),
        directUpdate(42, 123, "hello"),
        directUpdate(44, 123, "again"),
      ];
      const advancedOffset = createDeferred<number>();
      const pollOffsets: Array<number | undefined> = [];
      let durableIdsAtAdvance: number[] = [];
      const server = createServer((request, response) => {
        let body = "";
        request.setEncoding("utf8");
        request.on("data", (chunk: string) => {
          body += chunk;
        });
        request.on("end", () => {
          const { offset } = JSON.parse(body) as { offset?: number };
          pollOffsets.push(offset);
          if (pollOffsets.length === 1) {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ ok: true, result: updates }));
            return;
          }
          durableIdsAtAdvance = storedUpdateIds(stateDir);
          advancedOffset.resolve(offset ?? -1);
        });
      });
      const apiRoot = await listen(server);
      const createWorker: NonNullable<IsolatedIngressOptions["createWorker"]> = (options) => {
        const { worker, task } = startRuntimeWorker({ ...options, apiRoot }, advancedOffset);
        const handle: ReturnType<NonNullable<IsolatedIngressOptions["createWorker"]>> = {
          ackSpooledUpdate(requestId, result) {
            worker.postMessage({ type: "spool-ack", requestId, result }, []);
          },
          async stop() {
            worker.postMessage({ type: "stop" }, []);
            await task;
          },
          task: () => task,
        };
        worker.on("message", (message) => handle.onMessage?.(message));
        return handle;
      };
      const abort = new AbortController();
      const persistUpdateId = vi.fn(async () => undefined);
      const handleUpdate = vi.fn(async (_update: { update_id?: number }) => undefined);
      const { runPromise } = startIsolatedIngressSession({
        abort,
        stateDir,
        createWorker,
        handleUpdate,
        persistUpdateId,
        getCommittedUpdateId: () => 40,
      });
      const lifetime = createTestLifetime(context, async () => {
        abort.abort();
        try {
          await runPromise;
        } finally {
          await closeServer(server);
        }
      });
      try {
        expect(await lifetime.wait(advancedOffset.promise)).toBe(45);
        expect(pollOffsets).toEqual([41, 45]);
        expect(durableIdsAtAdvance).toEqual([42, 44]);
        expect(persistUpdateId).toHaveBeenLastCalledWith(44);
        await waitForTelegramTestState(() => expect(handleUpdate).toHaveBeenCalledTimes(2));
        expect(handleUpdate.mock.calls.map(([update]) => update.update_id)).toEqual([42, 44]);
      } finally {
        await lifetime.close();
      }
    });
  });

  it("acknowledges a durable update when offset persistence fails", async (context) => {
    await withTempSpool(async (tempDir) => {
      const log = vi.fn();
      const { worker, lifetime } = startIntake(context, {
        stateDir: tempDir,
        log,
        persistUpdateId: vi.fn(async () => {
          throw new Error("offset store unavailable");
        }),
      });
      try {
        const update = directUpdate(43, 123, "hello");
        await expectIntakeAck(lifetime, worker, "offset-failure", update, {
          ok: true,
          updateId: 43,
        });
        expectLogIncludes(log, "isolated polling offset persist failed updateId=43");
      } finally {
        await lifetime.close();
      }
    });
  });

  it("keeps isolated intake moving while the durable offset catches up", async (context) => {
    await withTempSpool(async (tempDir) => {
      const offsetWrite = createDeferred<void>();
      let offsetPersisted = false;
      const persistUpdateId = vi.fn(async () => {
        await offsetWrite.promise;
        offsetPersisted = true;
      });
      const handled = createDeferred<void>();
      const handleUpdate = vi.fn(async () => handled.resolve());
      const { worker, lifetime } = startIntake(
        context,
        {
          stateDir: tempDir,
          handleUpdate,
          persistUpdateId,
        },
        async () => offsetWrite.resolve(),
      );
      try {
        const update = directUpdate(44, 123, "hello");
        await expectIntakeAck(lifetime, worker, "offset-catching-up", update, {
          ok: true,
          updateId: 44,
        });
        expect(persistUpdateId).toHaveBeenCalledWith(44);
        expect(offsetPersisted).toBe(false);
        await lifetime.wait(handled.promise);
        expect(handleUpdate).toHaveBeenCalledOnce();
        expect(offsetPersisted).toBe(false);
      } finally {
        await lifetime.close();
      }
    });
  });

  it("suppresses restart replay after checkpoint persistence fails", async (context) => {
    await withTempSpool(async (tempDir) => {
      let durableUpdateId = 40;
      const writeUpdateId = vi
        .fn(async (updateId: number) => {
          durableUpdateId = updateId;
        })
        .mockRejectedValueOnce(new Error("offset store unavailable"));
      const firstOffsetPersistence = createTelegramUpdateOffsetPersistence({
        initialUpdateId: durableUpdateId,
        writeUpdateId,
        onInvalidUpdateId: vi.fn(),
        onError: vi.fn(),
      });
      const handleUpdate = vi.fn(async () => undefined);
      const { worker: firstWorker, lifetime: firstLifetime } = startIntake(
        context,
        {
          stateDir: tempDir,
          handleUpdate,
          getCommittedUpdateId: firstOffsetPersistence.getCommittedUpdateId,
          persistUpdateId: firstOffsetPersistence.persistUpdateId,
        },
        noop,
        () => firstOffsetPersistence.stop(),
      );
      const update = directUpdate(42, 123, "hello");
      try {
        await expectIntakeAck(firstLifetime, firstWorker, "first-delivery", update, {
          ok: true,
          updateId: 42,
        });
        await waitForTelegramTestState(() => expect(handleUpdate).toHaveBeenCalledOnce());
        await waitForTelegramTestState(async () =>
          expect(await pendingUpdateIds(tempDir, "all")).toEqual([]),
        );
        expect(firstOffsetPersistence.getCommittedUpdateId()).toBe(40);
      } finally {
        await firstLifetime.close();
      }

      expect(writeUpdateId).toHaveBeenCalledTimes(1);
      expect(durableUpdateId).toBe(40);

      const restartWriteUpdateId = vi.fn(async () => undefined);
      const restartedOffsetPersistence = createTelegramUpdateOffsetPersistence({
        initialUpdateId: durableUpdateId,
        writeUpdateId: restartWriteUpdateId,
        onInvalidUpdateId: vi.fn(),
        onError: vi.fn(),
      });
      const { worker: restartWorker, lifetime: restartedLifetime } = startIntake(
        context,
        {
          stateDir: tempDir,
          handleUpdate,
          getCommittedUpdateId: restartedOffsetPersistence.getCommittedUpdateId,
          persistUpdateId: restartedOffsetPersistence.persistUpdateId,
        },
        noop,
        () => restartedOffsetPersistence.stop(),
      );
      try {
        await expectIntakeAck(restartedLifetime, restartWorker, "restart-replay", update, {
          ok: true,
          updateId: 42,
        });
        expect(handleUpdate).toHaveBeenCalledOnce();
        await waitForTelegramTestState(() =>
          expect(restartWriteUpdateId).toHaveBeenCalledExactlyOnceWith(42),
        );
      } finally {
        await restartedLifetime.close();
      }
    });
  });

  it("rejects a malformed response before admitting any updates or advancing the offset", async (context) => {
    await withTempSpool(async (tempDir) => {
      const persistUpdateId = vi.fn(async () => undefined);
      const { worker, lifetime } = startIntake(context, {
        stateDir: tempDir,
        persistUpdateId,
      });
      try {
        await lifetime.wait(worker.listening);
        worker.emit({
          type: "updates",
          requestId: "spool-failure",
          updates: [directUpdate(42, 123, "hello"), { message: { text: "missing update id" } }],
          queued: 2,
        });
        await lifetime.wait(worker.firstAck);
        expect(worker.ackSpooledUpdate).toHaveBeenCalledWith("spool-failure", {
          ok: false,
          message: "Telegram update missing numeric update_id.",
        });
        expect(persistUpdateId).not.toHaveBeenCalled();
        expect(storedUpdateIds(tempDir)).toEqual([]);
      } finally {
        await lifetime.close();
      }
    });
  });

  it("drains Telegram delivery queue after isolated ingress reports poll success", async () => {
    const abort = new AbortController();
    const init = vi.fn(async () => undefined);
    const status: Partial<ChannelAccountSnapshot> = {
      connected: true,
      lastConnectedAt: 1,
      lastEventAt: 2,
      lastTransportActivityAt: 3,
      terminalDisconnect: true,
      lastError: "stale failure",
    };
    const setStatus = vi.fn((patch: Partial<ChannelAccountSnapshot>) =>
      Object.assign(status, patch),
    );
    const worker = createListeningIngressWorker();
    const { runPromise } = startIsolatedIngressSession({
      abort,
      handleUpdate: async () => undefined,
      init,
      setStatus,
      createWorker: worker.createWorker,
    });

    await waitForTelegramTestState(() => expect(init).toHaveBeenCalledTimes(1));
    expect(status).toMatchObject({
      connected: false,
      lastConnectedAt: null,
      lastEventAt: null,
      lastTransportActivityAt: null,
    });
    worker.emit({ type: "poll-success", finishedAt: 10_000, count: 0 });
    worker.emit({ type: "poll-success", finishedAt: 10_001, count: 0 });

    await waitForTelegramTestState(() =>
      expect(drainPendingDeliveriesMock).toHaveBeenCalledTimes(1),
    );
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    worker.emit({ type: "poll-success", finishedAt: 15_000, count: 0 });
    await waitForTelegramTestState(() =>
      expect(drainPendingDeliveriesMock).toHaveBeenCalledTimes(2),
    );
    worker.emit({ type: "poll-error", finishedAt: 15_001, message: "offline" });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    worker.emit({ type: "poll-success", finishedAt: 15_002, count: 0 });
    await waitForTelegramTestState(() =>
      expect(drainPendingDeliveriesMock).toHaveBeenCalledTimes(3),
    );

    const connected = statusPatches(setStatus).find((patch) => patch.connected === true);
    expect(connected).toMatchObject({
      connected: true,
      mode: "polling",
      lastConnectedAt: 10_000,
      lastEventAt: 10_000,
      lastTransportActivityAt: 10_000,
      lifecycle: "ready",
      running: true,
    });
    expect(status).toMatchObject({
      running: true,
      connected: true,
      terminalDisconnect: undefined,
      lastError: null,
      lastEventAt: 15_002,
    });
    const drain = expectDrainPendingDeliveriesCall();
    expect(drain.drainKey).toBe("telegram:default");
    expect(drain.selectEntry({ channel: "telegram", accountId: "default" }, Date.now())).toEqual({
      match: true,
      bypassBackoff: false,
    });
    expect(drain.selectEntry({ channel: "telegram", accountId: "alerts" }, Date.now()).match).toBe(
      false,
    );
    expect(drain.selectEntry({ channel: "whatsapp" }, Date.now()).match).toBe(false);
    abort.abort();
    await runPromise;
    expect(statusPatches(setStatus).at(-1)).toEqual({ mode: "polling", connected: false });
  });

  it("resets restart backoff after isolated ingress reports poll success", async () => {
    const abort = new AbortController();
    const init = vi.fn(async () => undefined);
    createTelegramBotMock.mockReturnValue(makeIsolatedBot({ init }));
    sleepWithAbortMock.mockImplementation(async () => {
      if (sleepWithAbortMock.mock.calls.length >= 2) {
        abort.abort();
      }
    });

    let cycle = 0;
    const createWorker = vi.fn(() => {
      cycle += 1;
      return makeReportingWorker(async (emit) => {
        if (cycle === 2) {
          emit({
            type: "poll-success",
            offset: null,
            finishedAt: Date.now(),
            count: 0,
          });
        }
      });
    });

    const session = createPollingSession({
      abortSignal: abort.signal,
      ingress: {
        createWorker,
        drainIntervalMs: 10,
      },
    });

    await session.runUntilAbort();

    expect(createWorker).toHaveBeenCalledTimes(2);
    expect(computeBackoffMock.mock.calls.map((call) => call[1])).toEqual([1, 1]);
  });

  it.each(["a server-directed flood wait", "a slow getUpdates response"] as const)(
    "keeps a real polling worker alive during %s",
    async (scenario) => {
      const slowResponse = scenario === "a slow getUpdates response";
      await withTempSpool(async (stateDir) => {
        const pendingResponse = createDeferred<ServerResponse>();
        let requestCount = 0;
        const server = createServer((_request, response) => {
          requestCount += 1;
          if (slowResponse) {
            pendingResponse.resolve(response);
            return;
          }
          response.writeHead(429, { connection: "close", "content-type": "application/json" });
          response.end(
            JSON.stringify({
              ok: false,
              error_code: 429,
              description: "Too Many Requests: retry after 180",
              parameters: { retry_after: 180 },
            }),
          );
        });
        const apiRoot = await listen(server);

        const abort = new AbortController();
        const log = vi.fn();
        const watchdogHarness = installPollingStallWatchdogHarness();
        createTelegramBotMock.mockReturnValue(makeIsolatedBot());
        let actualWorker: Worker | undefined;
        const pollOutcome = createDeferred<TelegramIngressWorkerMessage>();
        const started = createDeferred<void>();
        const workerStop = vi.fn(async () => {
          if (actualWorker) {
            Reflect.apply(
              Reflect.get(actualWorker, "postMessage") as (message: unknown) => void,
              actualWorker,
              [{ type: "stop" }],
            );
            await actualWorker.terminate();
          }
        });
        const createWorker = vi.fn((options: TelegramIngressWorkerOptions) => {
          const { worker, task } = startRuntimeWorker(
            { ...options, apiRoot, timeoutSeconds: 1 },
            pollOutcome,
          );
          actualWorker = worker;
          const handle: ReturnType<NonNullable<IsolatedIngressOptions["createWorker"]>> = {
            stop: workerStop,
            task: () => task,
          };
          worker.on("message", (message: TelegramIngressWorkerMessage) => {
            handle.onMessage?.(message);
            if (message.type === "poll-start") {
              started.resolve();
            } else if (message.type === "poll-error" || message.type === "poll-success") {
              pollOutcome.resolve(message);
            }
          });
          return handle;
        });
        const session = createPollingSession({
          abortSignal: abort.signal,
          log,
          config: slowResponse
            ? { timeouts: { "plugin.telegram.get-updates-request": 180_000 } }
            : {},
          ingress: {
            createWorker,
            stateDir,
          },
        });
        const runPromise = session.runUntilAbort();

        try {
          const watchdog = await watchdogHarness.waitForWatchdog();
          if (slowResponse) {
            await Promise.race([
              Promise.all([started.promise, pendingResponse.promise]),
              pollOutcome.promise,
            ]);
          } else {
            expect(await pollOutcome.promise).toMatchObject({
              type: "poll-error",
              errorCode: 429,
              retryAfterMs: 180_000,
            });
          }
          expect(requestCount).toBe(1);

          for (const elapsedMs of [30_000, 60_000, 90_000, 120_000, 150_000]) {
            watchdogHarness.setNow(elapsedMs);
            watchdog();
          }

          expect(workerStop).not.toHaveBeenCalled();
          expect(createWorker).toHaveBeenCalledTimes(1);
          if (slowResponse) {
            watchdogHarness.setNow(160_000);
            const response = await pendingResponse.promise;
            response.writeHead(200, { connection: "close", "content-type": "application/json" });
            response.end(JSON.stringify({ ok: true, result: [] }));
            expect(await pollOutcome.promise).toMatchObject({ type: "poll-success", count: 0 });
            expect(workerStop).not.toHaveBeenCalled();
          }
          expectLogExcludes(log, "Polling stall detected");
        } finally {
          watchdogHarness.restore();
          abort.abort();
          await runPromise.catch(() => undefined);
          await actualWorker?.terminate();
          await closeServer(server);
        }
      });
    },
  );

  it.each([
    { request: 180_000, configured: undefined, explicit: undefined, stopsAt: 180_000 },
    { request: 180_000, configured: 120_000, explicit: undefined, stopsAt: 120_000 },
    { request: 180_000, configured: 240_000, explicit: 30_000, stopsAt: 30_000 },
    { request: 900_000, configured: 900_000, explicit: undefined, stopsAt: 600_000 },
  ])(
    "stops a stuck $request-ms request at the $stopsAt-ms watchdog tick",
    async ({ request, configured, explicit, stopsAt }) => {
      await withListeningWatchdog(
        async ({ worker, harness, watchdog }) => {
          worker.emit({
            type: "poll-start",
            offset: null,
            startedAt: 0,
            requestTimeoutMs: request,
          });
          for (let now = 30_000; now < stopsAt; now += 30_000) {
            harness.setNow(now);
            watchdog();
            expect(worker.workerStop).not.toHaveBeenCalled();
          }
          harness.setNow(stopsAt - 1);
          watchdog();
          expect(worker.workerStop).not.toHaveBeenCalled();
          harness.setNow(stopsAt);
          watchdog();
          expect(worker.workerStop).toHaveBeenCalledOnce();
          harness.setNow(stopsAt + 1);
          watchdog();
          expect(worker.workerStop).toHaveBeenCalledOnce();
        },
        {
          config:
            configured === undefined
              ? {}
              : { timeouts: { "plugin.telegram.polling-stall": configured } },
          stallThresholdMs: explicit,
        },
      );
    },
  );

  it.each(["empty response", "batch awaiting acknowledgment"] as const)(
    "returns to the idle watchdog after a long request yields an %s",
    async (outcome) => {
      await withListeningWatchdog(async ({ worker, harness, watchdog }) => {
        worker.emit({ type: "poll-start", offset: null, startedAt: 0, requestTimeoutMs: 900_000 });
        for (let now = 30_000; now <= 660_000; now += 30_000) {
          harness.setNow(now);
          watchdog();
        }
        expect(worker.workerStop).not.toHaveBeenCalled();
        if (outcome === "empty response") {
          worker.emit({ type: "poll-success", count: 0, finishedAt: 660_000 });
        } else {
          worker.emit({
            type: "updates",
            requestId: "slow-batch",
            updates: [directUpdate(42, 123, "hello")],
            queued: 1,
          });
        }
        harness.setNow(779_999);
        watchdog();
        expect(worker.workerStop).not.toHaveBeenCalled();
        harness.setNow(780_000);
        watchdog();
        expect(worker.workerStop).toHaveBeenCalledOnce();
      });
    },
  );

  it.each(["poll-success", "poll-error", "updates", "abort"] as const)(
    "ends the active transport window on %s without crediting an unfinished poll",
    async (outcome) => {
      const abort = new AbortController();
      const worker = createListeningIngressWorker();
      const status: Omit<ChannelAccountSnapshot, "accountId"> = {};
      const { runPromise } = startIsolatedIngressSession({
        abort,
        handleUpdate: noop,
        createWorker: worker.createWorker,
        setStatus: (patch) => Object.assign(status, patch),
      });
      try {
        await worker.listening;
        const startedAt = Date.now();
        const minute = 60_000;
        const finishedAt = startedAt + 40 * minute;
        const poll = {
          type: "poll-start",
          offset: null,
          startedAt,
          requestTimeoutMs: 45 * minute,
        } as const;
        worker.emit({ type: "poll-success", count: 0, finishedAt: startedAt });
        worker.emit(poll);
        expect(status.activeTransportRequest).toEqual({
          startedAt,
          deadlineAt: startedAt + 45 * minute,
        });
        expect(status.lastTransportActivityAt).toBe(startedAt);
        if (outcome === "abort") {
          abort.abort();
          worker.emit(poll);
        } else if (outcome === "updates") {
          worker.emit({ type: outcome, requestId: "one", updates: [], queued: 0 });
        } else if (outcome === "poll-error") {
          worker.emit({ type: outcome, message: "offline", finishedAt });
        } else {
          worker.emit({ type: outcome, count: 0, finishedAt });
        }
        expect(status.activeTransportRequest).toBeUndefined();
        expect(status.lastTransportActivityAt).toBe(
          outcome === "poll-success" ? finishedAt : startedAt,
        );
      } finally {
        abort.abort();
        await runPromise;
      }
    },
  );

  it("anchors worker retries to the first failed poll until a successful response", async () => {
    const abort = new AbortController();
    const worker = createListeningIngressWorker();
    const status: Omit<ChannelAccountSnapshot, "accountId"> = {};
    const { runPromise } = startIsolatedIngressSession({
      abort,
      handleUpdate: noop,
      createWorker: worker.createWorker,
      setStatus: (patch) => Object.assign(status, patch),
    });
    try {
      await worker.listening;
      const start = (startedAt: number) =>
        worker.emit({ type: "poll-start", offset: null, startedAt, requestTimeoutMs: 45_000 });
      const fail = (finishedAt: number) =>
        worker.emit({ type: "poll-error", message: "Bad Gateway", errorCode: 502, finishedAt });
      worker.emit({ type: "poll-success", count: 0, finishedAt: 1_000 });
      start(2_000);
      worker.emit({
        type: "poll-error",
        message: "Too Many Requests",
        errorCode: 429,
        retryAfterMs: 180_000,
        finishedAt: 3_000,
      });
      expect(status).toMatchObject({
        connected: true,
        lastDisconnect: null,
        activeTransportRequest: undefined,
      });
      start(183_000);
      fail(184_000);
      expect(status).toMatchObject({
        lifecycle: "recovering",
        connected: false,
        lastDisconnect: { at: 184_000 },
        activeTransportRequest: undefined,
        lastTransportActivityAt: 1_000,
      });
      start(185_000);
      fail(186_000);
      start(187_000);
      worker.emit({
        type: "poll-error",
        message: "Too Many Requests",
        errorCode: 429,
        retryAfterMs: 90_000,
        finishedAt: 188_000,
      });
      expect(status).toMatchObject({
        connected: false,
        lastDisconnect: { at: 184_000 },
        activeTransportRequest: { startedAt: 187_000, deadlineAt: 278_000 },
      });
      start(305_000);
      expect(status).toMatchObject({
        lastDisconnect: { at: 184_000 },
        activeTransportRequest: { startedAt: 305_000, deadlineAt: 350_000 },
      });
      worker.emit({ type: "poll-success", count: 0, finishedAt: 306_000 });
      expect(status).toMatchObject({
        lifecycle: "ready",
        connected: true,
        lastDisconnect: null,
        lastTransportActivityAt: 306_000,
      });
      start(306_500);
      abort.abort();
      fail(307_000);
      expect(status.lastDisconnect).toBeNull();
      expect(status.activeTransportRequest).toBeUndefined();
    } finally {
      abort.abort();
      await runPromise;
    }
  });

  it("still gives the worker time to resume after watchdog ticks were suspended", async () => {
    await withListeningWatchdog(async ({ worker, harness, watchdog }) => {
      worker.emit({ type: "poll-start", offset: null, startedAt: 0, requestTimeoutMs: 180_000 });
      harness.setNow(250_000);
      watchdog();
      expect(worker.workerStop).not.toHaveBeenCalled();
      for (let now = 280_000; now < 430_000; now += 30_000) {
        harness.setNow(now);
        watchdog();
      }
      expect(worker.workerStop).not.toHaveBeenCalled();
      harness.setNow(429_999);
      watchdog();
      expect(worker.workerStop).not.toHaveBeenCalled();
      harness.setNow(430_000);
      watchdog();
      expect(worker.workerStop).toHaveBeenCalledOnce();
    });
  });

  it("caps an untrusted Telegram flood wait at the existing maximum polling threshold", async () => {
    await withListeningWatchdog(async ({ worker, harness, watchdog }) => {
      worker.emit({
        type: "poll-error",
        errorCode: 429,
        message: "Too Many Requests",
        finishedAt: 0,
        retryAfterMs: Number.MAX_VALUE,
      });

      for (let elapsedMs = 30_000; elapsedMs <= 600_000; elapsedMs += 30_000) {
        harness.setNow(elapsedMs);
        watchdog();
        expect(worker.workerStop).not.toHaveBeenCalled();
      }

      harness.setNow(630_000);
      watchdog();
      expect(worker.workerStop).toHaveBeenCalledTimes(1);
    });
  });

  it("restores hung-poll detection when a new request ends a Telegram flood wait", async () => {
    await withListeningWatchdog(async ({ worker, harness, watchdog }) => {
      worker.emit({
        type: "poll-error",
        errorCode: 429,
        message: "Too Many Requests",
        finishedAt: 0,
        retryAfterMs: 180_000,
      });

      harness.setNow(150_000);
      watchdog();
      expect(worker.workerStop).not.toHaveBeenCalled();

      worker.emit({
        type: "poll-start",
        offset: null,
        startedAt: 150_000,
        requestTimeoutMs: 45_000,
      });
      harness.setNow(300_001);
      watchdog();
      expect(worker.workerStop).toHaveBeenCalledTimes(1);
    });
  });

  registerPollingStallRestartTests({
    createPollingSession,
    createTelegramBotMock,
    makeIsolatedBot,
    sleepWithAbortMock,
  });

  it("applies stop-timeout cooldown to isolated ingress forced restarts", async () => {
    const abort = new AbortController();
    const log = vi.fn();
    createTelegramBotMock.mockReturnValue(makeIsolatedBot());
    computeBackoffMock.mockImplementation((policy: { initialMs: number }, attempt: number) => {
      if (policy.initialMs === 120_000) {
        return attempt * 100_000;
      }
      return attempt * 1_000;
    });

    const finishStoppedWorkers: Array<() => void> = [];
    let workerCycle = 0;
    const createWorker = vi.fn(() => {
      workerCycle += 1;
      if (workerCycle <= 2) {
        const task = createDeferred<void>();
        const stop = createDeferred<void>();
        finishStoppedWorkers.push(() => {
          stop.resolve();
          task.resolve();
        });
        return makeWorker(
          async () => {
            await task.promise;
          },
          () => stop.promise,
        );
      }
      return makeWorker(async () => abort.abort());
    });
    const watchdogHarness = installPollingStallWatchdogHarness();
    const session = createPollingSession({
      abortSignal: abort.signal,
      log,
      stallThresholdMs: 30_000,
      ingress: {
        createWorker,
        drainIntervalMs: 500,
      },
    });

    try {
      const runPromise = session.runUntilAbort();
      const firstWatchdog = await watchdogHarness.waitForWatchdog();
      watchdogHarness.setNow(31_000);
      firstWatchdog?.();
      await waitForTelegramTestState(() =>
        expectLogIncludes(log, "Isolated polling ingress stop timed out"),
      );
      finishStoppedWorkers.shift()?.();
      await waitForTelegramTestState(() => expect(createWorker).toHaveBeenCalledTimes(2));

      const secondWatchdog = await watchdogHarness.waitForWatchdogRegistration(2);
      watchdogHarness.setNow(62_000);
      secondWatchdog?.();
      await waitForTelegramTestState(() =>
        expectLogIncludes(log, "Stop timeout burst=2; applying cooldown."),
      );
      finishStoppedWorkers.shift()?.();
      await runPromise;

      const stopCooldownCalls = computeBackoffMock.mock.calls.filter(
        ([policy]) => (policy as { initialMs: number }).initialMs === 120_000,
      );
      expect(stopCooldownCalls.map((call) => call[1])).toEqual([1]);
    } finally {
      watchdogHarness.restore();
      abort.abort();
    }
  });

  it("keeps isolated ingress alive when spooled messages show worker activity", async () => {
    await withListeningWatchdog(
      async ({ worker, harness, watchdog, log }) => {
        worker.emit({ type: "poll-start", offset: null, startedAt: 0, requestTimeoutMs: 45_000 });
        harness.setNow(31_000);
        worker.emit({ type: "spooled", updateId: 42, queued: 1 });
        harness.setNow(45_000);
        watchdog?.();

        expect(worker.workerStop).not.toHaveBeenCalled();
        expectLogExcludes(log, "Polling stall detected");
        expectLogExcludes(log, "isolated polling worker poll-start");
      },
      { stallThresholdMs: 30_000, drainIntervalMs: 500 },
    );
  });

  it("lets isolated ingress control updates bypass an active spooled turn", async (context) => {
    await withTempSpool(async (tempDir) => {
      const abort = new AbortController();
      const events: string[] = [];
      const regularTurnStarted = createDeferred<void>();
      const regularTurnDone = createDeferred<void>();
      const regularTurnFinished = createDeferred<void>();
      const controlsHandled = createDeferred<void>();
      const worker = createListeningIngressWorker();
      await writeSpooledTestUpdates(tempDir, [forumUpdate(42, "summarize this")]);
      const { runPromise } = startIsolatedIngressSession({
        abort,
        stateDir: tempDir,
        createWorker: worker.createWorker,
        handleUpdate: async (update) => {
          if (update.update_id === 42) {
            events.push("regular:start");
            regularTurnStarted.resolve();
            await regularTurnDone.promise;
            events.push("regular:end");
            regularTurnFinished.resolve();
          } else if (update.update_id === 43) {
            events.push("status");
          } else if (update.update_id === 44) {
            events.push("stop");
            controlsHandled.resolve();
          }
        },
      });
      const lifetime = createTestLifetime(context, async () => {
        regularTurnDone.resolve();
        abort.abort();
        await runPromise;
      });

      try {
        await lifetime.wait(Promise.all([regularTurnStarted.promise, worker.listening]));
        worker.emit({
          type: "updates",
          requestId: "controls",
          updates: [forumUpdate(43, "/status"), forumUpdate(44, "/stop@openclaw_bot")],
          queued: 2,
        });
        await lifetime.wait(worker.firstAck);
        expect(worker.ackSpooledUpdate).toHaveBeenCalledExactlyOnceWith("controls", {
          ok: true,
          updateId: 44,
        });
        await lifetime.wait(controlsHandled.promise);
        expect(events).toEqual(["regular:start", "status", "stop"]);
        expect(await pendingUpdateIds(tempDir, "all")).toEqual([]);
        regularTurnDone.resolve();
        await lifetime.wait(regularTurnFinished.promise);
        expect(events).toEqual(["regular:start", "status", "stop", "regular:end"]);
        expect(await pendingUpdateIds(tempDir, "all")).toEqual([]);
      } finally {
        await lifetime.close();
      }
    });
  });

  it.each([
    { admission: "buffered", operation: "commit" },
    { admission: "inline", operation: "rollback" },
  ] as const)(
    "joins a held $admission replay $operation beyond polling stop grace",
    async ({ admission, operation }) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        await withTempSpool(async (stateDir) => {
          const abort = new AbortController();
          const replay = createHeldTelegramReplay(operation);
          const { operationStarted, releaseOperation, recorded } = replay;
          const stopBot = vi.fn(async () => undefined);
          const participants: TelegramSpooledReplayDeferredParticipant[] = [];
          let settlement: Promise<void> | undefined;
          await writeSpooledTestUpdates(stateDir, [directUpdate(42, 111, "held replay write")]);
          const { runPromise, stopWorker } = startIsolatedIngressSession({
            abort,
            stateDir,
            stop: stopBot,
            ...(admission === "buffered" && operation === "commit"
              ? { spooledUpdateHandlerTimeoutMs: 100 }
              : {}),
            handleUpdate: async () => {
              const participant = collectDeferredParticipant(participants, "held-replay-write");
              settlement = replay.settle(participant);
              if (admission === "inline") {
                await settlement;
              }
            },
          });
          let accountStopped = false;
          const accountRun = runPromise.then(() => {
            accountStopped = true;
          });
          try {
            await operationStarted.promise;
            if (admission === "buffered" && operation === "commit") {
              await vi.advanceTimersByTimeAsync(200);
              expect(participants[0]?.abortSignal.aborted).toBe(false);
              expect(
                (await listTelegramSpooledUpdateClaims({ stateDir })).map(
                  (claim) => claim.updateId,
                ),
              ).toEqual([42]);
            }
            abort.abort();
            stopWorker();
            await vi.advanceTimersByTimeAsync(16_000);
            expect(accountStopped).toBe(false);
            expect(stopBot).not.toHaveBeenCalled();
          } finally {
            releaseOperation.resolve();
            await settlement;
            abort.abort();
            stopWorker();
            await accountRun;
            await waitForTelegramTestState(async () =>
              expect(await listTelegramSpooledUpdateClaims({ stateDir })).toEqual([]),
            );
          }
          expect(stopBot).toHaveBeenCalledOnce();
          expect([...recorded]).toEqual(operation === "commit" ? ["first", "second"] : []);
          expect(await pendingUpdateIds(stateDir, "all")).toEqual(
            operation === "commit" ? [] : [42],
          );
          expect(await failedUpdateIds(stateDir)).toEqual([]);
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("keeps an adopted reply usable across an isolated worker crash until account shutdown", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await withTempSpool(async (stateDir) => {
        const requests: Array<{ chat_id: number; text: string }> = [];
        const server = createServer((request, response) => {
          let body = "";
          request.setEncoding("utf8");
          request.on("data", (chunk: string) => {
            body += chunk;
          });
          request.on("end", () => {
            const isReply = request.url?.endsWith("/sendMessage");
            if (isReply) {
              requests.push(JSON.parse(body));
            }
            response.writeHead(200, { connection: "close", "content-type": "application/json" });
            response.end(
              JSON.stringify({
                ok: true,
                result: isReply
                  ? {
                      message_id: 900,
                      date: 0,
                      chat: { id: -100, type: "supergroup", title: "Test group" },
                      text: "reply after worker crash",
                    }
                  : true,
              }),
            );
          });
        });
        const apiRoot = await listen(server);

        const abort = new AbortController();
        const adopted = createDeferred<void>();
        const releaseReply = createDeferred<void>();
        const delivery = createDeferred<{ messageId: number } | { error: unknown }>();
        const transport = makeTelegramTransport();
        const replacementBot = makeIsolatedBot();
        let firstFetchSignal: AbortSignal | undefined;
        let firstMediaSignal: AbortSignal | undefined;
        createTelegramBotMock
          .mockImplementationOnce((opts: TelegramBotOptions) => {
            firstFetchSignal = opts.fetchAbortSignal;
            firstMediaSignal = opts.mediaAbortSignal;
            const botTransport = expectDefined(opts.telegramTransport, "polling transport");
            const clientFetch = expectDefined(
              createTelegramClientFetch({
                fetchImpl: asTelegramClientFetch(botTransport.fetch),
                shutdownSignal: opts.fetchAbortSignal,
                transport: botTransport,
              }),
              "Bot API fetch",
            );
            const bot = new Bot("tok", {
              botInfo: replacementBot.botInfo,
              client: {
                apiRoot,
                fetch: asTelegramClientFetch(clientFetch),
              },
            });
            vi.spyOn(bot, "stop").mockResolvedValue(undefined);
            bot.on("message", async (ctx) => {
              const lifecycle = expectDefined(
                getTelegramSpooledReplayLifecycle(),
                "replay lifecycle",
              );
              await lifecycle.onAdopted();
              adopted.resolve();
              await releaseReply.promise;
              try {
                const message = await ctx.reply("reply after worker crash");
                delivery.resolve({ messageId: message.message_id });
              } catch (error) {
                delivery.resolve({ error });
              }
            });
            return bot;
          })
          .mockReturnValue(replacementBot);
        const idleWorker = createIdleIngressWorker();
        const firstWorkerStop = vi.fn(async () => undefined);
        const createWorker = vi.fn(idleWorker.createWorker).mockImplementationOnce(() =>
          makeWorker(async () => {
            await adopted.promise;
            throw new Error("worker crashed after adoption");
          }, firstWorkerStop),
        );
        let runPromise: Promise<void> | undefined;
        try {
          const update = topicUpdate(42, 10, "finish after worker crash");
          await writeSpooledTestUpdates(stateDir, [update]);
          const session = createPollingSession({
            abortSignal: abort.signal,
            telegramTransport: transport,
            ingress: { stateDir, createWorker, drainIntervalMs: 100 },
          });
          runPromise = session.runUntilAbort();
          await adopted.promise;
          await waitForTelegramTestState(() => expect(firstWorkerStop).toHaveBeenCalledTimes(1));
          expect(firstMediaSignal?.aborted).toBe(true);
          expect(firstFetchSignal?.aborted).toBe(false);
          expect(await listTelegramSpooledUpdateClaims({ stateDir })).toEqual([]);
          await writeSpooledTestUpdates(stateDir, [update]);
          expect(await pendingUpdateIds(stateDir, "all")).toEqual([]);

          await vi.advanceTimersByTimeAsync(20_000);
          await waitForTelegramTestState(() => expect(createWorker).toHaveBeenCalledTimes(2));
          expect(transport.close).not.toHaveBeenCalled();
          expect(requests).toEqual([]);
          releaseReply.resolve();
          await expect(delivery.promise).resolves.toEqual({ messageId: 900 });
          expect(requests).toEqual([
            expect.objectContaining({ chat_id: -100, text: "reply after worker crash" }),
          ]);
          expect(replacementBot.handleUpdate).not.toHaveBeenCalled();
          expect(transport.close).not.toHaveBeenCalled();
        } finally {
          releaseReply.resolve();
          adopted.resolve();
          abort.abort();
          idleWorker.stop();
          await vi.advanceTimersByTimeAsync(20_000);
          await runPromise;
          await closeServer(server);
        }
        expect(firstFetchSignal?.aborted).toBe(true);
        expect(transport.close).toHaveBeenCalledTimes(1);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for a fresh bot before draining updates after an isolated worker crash", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const abort = new AbortController();
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-telegram-spool-"));
    const completed = createDeferred<void>();
    const pendingCompletions = new Set([42, 43]);
    const state = getTelegramRuntime().state;
    const openQueue = state.openChannelIngressQueue;
    const queueFactory = vi
      .spyOn(state, "openChannelIngressQueue")
      .mockImplementation(
        <TPayload, TMetadata = unknown, TCompletedMetadata = unknown>(
          options?: Parameters<typeof openQueue>[0],
        ) => {
          const queue = openQueue<TPayload, TMetadata, TCompletedMetadata>(options);
          return {
            ...queue,
            complete: async (...args: Parameters<typeof queue.complete>) => {
              const committed = await queue.complete(...args);
              if (committed) {
                const id = typeof args[0] === "string" ? args[0] : args[0].id;
                pendingCompletions.delete(Number(id));
                if (pendingCompletions.size === 0) {
                  completed.resolve();
                }
              }
              return committed;
            },
          };
        },
      );
    const backoff = createDeferred<void>();
    sleepWithAbortMock.mockImplementationOnce(async () => {
      await backoff.promise;
      return undefined;
    });

    let firstMediaSignal: AbortSignal | undefined;
    const firstWorkerDone = createDeferred<void>();
    const firstHandleUpdate = vi.fn(async () => {
      firstWorkerDone.reject(new Error("worker crashed"));
      if (!firstMediaSignal) {
        throw new Error("Expected the first polling cycle signal");
      }
      await waitForAbortSignal(firstMediaSignal);
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    });
    const secondHandleUpdate = vi.fn(async () => undefined);
    const createBot = (handleUpdate: (update: { update_id?: number }) => Promise<unknown>) => ({
      api: { deleteWebhook: vi.fn(async () => true), config: { use: vi.fn() } },
      init: vi.fn(async () => undefined),
      handleUpdate,
      stop: vi.fn(async () => undefined),
    });
    createTelegramBotMock
      .mockImplementationOnce((opts: { mediaAbortSignal?: AbortSignal }) => {
        firstMediaSignal = opts.mediaAbortSignal;
        return createBot(firstHandleUpdate);
      })
      .mockReturnValueOnce(createBot(secondHandleUpdate));

    let workerIndex = 0;
    const secondWorkerDone = createDeferred<void>();
    const createWorker = vi.fn(() => {
      workerIndex += 1;
      if (workerIndex === 1) {
        return makeWorker(() => firstWorkerDone.promise);
      }
      return makeWorker(
        () => secondWorkerDone.promise,
        async () => secondWorkerDone.resolve(),
      );
    });

    try {
      const session = createPollingSession({
        abortSignal: abort.signal,
        ingress: {
          stateDir: tempDir,
          createWorker,
          drainIntervalMs: 10,
        },
      });
      const runPromise = session.runUntilAbort();
      await waitForTelegramTestState(() => expect(createWorker).toHaveBeenCalledTimes(1));

      await writeSpooledTestUpdates(tempDir, [
        topicUpdate(42, 10, "crash the old bot"),
        topicUpdate(43, 11, "wait for the fresh bot"),
      ]);
      await vi.advanceTimersByTimeAsync(50);
      await waitForTelegramTestState(() =>
        expect(firstHandleUpdate.mock.calls.length).toBeGreaterThanOrEqual(1),
      );
      await waitForTelegramTestState(() => expect(sleepWithAbortMock).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(secondHandleUpdate).toHaveBeenCalledTimes(0);

      backoff.resolve();
      await vi.advanceTimersByTimeAsync(2_000);
      await waitForTelegramTestState(() =>
        expect(secondHandleUpdate.mock.calls.length).toBeGreaterThanOrEqual(1),
      );
      await completed.promise;
      abort.abort();
      await vi.advanceTimersByTimeAsync(20_000);
      await runPromise;

      expect(createWorker).toHaveBeenCalledTimes(2);
      expect(await pendingUpdateIds(tempDir, "all")).toEqual([]);
    } finally {
      backoff.resolve();
      abort.abort();
      secondWorkerDone.resolve();
      queueFactory.mockRestore();
      vi.useRealTimers();
      await closeOpenClawStateDatabaseAsync();
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("treats isolated ingress worker rejection after abort as clean shutdown", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const abort = new AbortController();
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-telegram-spool-"));
    const log = vi.fn();
    createTelegramBotMock.mockImplementation(() => makeIsolatedBot());

    const workerDone = createDeferred<void>();
    const createWorker = vi.fn(() =>
      makeWorker(
        () => workerDone.promise,
        async () => workerDone.reject(new Error("worker exited with code 1")),
      ),
    );

    try {
      const session = createPollingSession({
        abortSignal: abort.signal,
        log,
        ingress: {
          stateDir: tempDir,
          createWorker,
          drainIntervalMs: 100,
        },
      });

      const runPromise = session.runUntilAbort();
      await waitForTelegramTestState(() => expect(createWorker).toHaveBeenCalledTimes(1));
      abort.abort();
      await vi.advanceTimersByTimeAsync(20_000);
      await runPromise;

      expect(createWorker).toHaveBeenCalledTimes(1);
      expectLogExcludes(log, "isolated polling ingress failed");
    } finally {
      vi.useRealTimers();
      await closeOpenClawStateDatabaseAsync();
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it.each([401, 404])("propagates fatal isolated ingress polling error %s", async (errorCode) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const abort = new AbortController();
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-telegram-spool-"));
    const log = vi.fn();
    const setStatus = vi.fn();
    const transport = makeTelegramTransport();
    transport.close.mockRejectedValueOnce(new Error("transport close failed"));
    const workerStop = vi.fn(async () => undefined);
    isRecoverableTelegramNetworkErrorMock.mockReturnValue(false);
    createTelegramBotMock.mockImplementation(() => makeIsolatedBot());

    const createWorker = vi.fn(() =>
      makeReportingWorker(async (emit) => {
        emit({
          type: "poll-error",
          message: "Unauthorized",
          errorCode,
          finishedAt: Date.now(),
        });
        throw new Error("Telegram ingress worker exited with code 1");
      }, workerStop),
    );

    try {
      const session = createPollingSession({
        abortSignal: abort.signal,
        log,
        setStatus,
        telegramTransport: transport,
        ingress: {
          stateDir: tempDir,
          createWorker,
          drainIntervalMs: 100,
        },
      });

      await expect(session.runUntilAbort()).rejects.toThrow("Unauthorized");

      expect(createWorker).toHaveBeenCalledTimes(1);
      expect(workerStop).toHaveBeenCalledOnce();
      expect(transport.close).toHaveBeenCalledOnce();
      expect(statusPatches(setStatus).at(-1)).toMatchObject({ connected: false });
      expectLogExcludes(log, "isolated polling ingress failed");
      expect(
        statusPatches(setStatus).some(
          (patch) =>
            patch.connected === false &&
            patch.lifecycle === "blocked" &&
            patch.terminalDisconnect === true &&
            patch.lastError === "Unauthorized",
        ),
      ).toBe(true);
    } finally {
      abort.abort();
      vi.useRealTimers();
      await closeOpenClawStateDatabaseAsync();
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("restarts isolated ingress on a getUpdates conflict instead of crashing the account", async () => {
    const abort = new AbortController();
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-telegram-spool-"));
    const log = vi.fn();
    const setStatus = vi.fn();
    isRecoverableTelegramNetworkErrorMock.mockReturnValue(false);
    const deleteWebhook = vi.fn(async () => true);
    createTelegramBotMock.mockImplementation(() => makeIsolatedBot({ deleteWebhook }));
    const transport1 = makeTelegramTransport();
    const transport2 = makeTelegramTransport();
    const createTelegramTransport = vi
      .fn<() => ReturnType<typeof makeTelegramTransport>>()
      .mockReturnValueOnce(transport2);

    let workerCycle = 0;
    const createWorker = vi.fn(() =>
      makeReportingWorker(async (emit) => {
        workerCycle += 1;
        if (workerCycle === 1) {
          emit({
            type: "poll-error",
            message: "Conflict: terminated by other getUpdates request",
            errorCode: 409,
            finishedAt: Date.now(),
          });
          throw new Error("Telegram ingress worker exited with code 1");
        }
        abort.abort();
      }),
    );

    try {
      const session = createPollingSession({
        abortSignal: abort.signal,
        log,
        setStatus,
        telegramTransport: transport1,
        createTelegramTransport,
        ingress: {
          stateDir: tempDir,
          createWorker,
          drainIntervalMs: 100,
        },
      });

      await session.runUntilAbort();

      expect(createWorker).toHaveBeenCalledTimes(2);
      expect(deleteWebhook).toHaveBeenCalledTimes(2);
      expect(createTelegramTransport).toHaveBeenCalledTimes(1);
      expect(transport1.close).toHaveBeenCalledOnce();
      expect(transport2.close).toHaveBeenCalledOnce();
      expectLogIncludes(log, "Another OpenClaw gateway, script, or Telegram poller");
      expect(
        statusPatches(setStatus).some(
          (patch) =>
            patch.connected === false &&
            String(patch.lastError).includes("Another OpenClaw gateway"),
        ),
      ).toBe(true);
    } finally {
      abort.abort();
      await closeOpenClawStateDatabaseAsync();
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("retries a timed-out spooled handler before later same-lane updates without restart", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const abort = new AbortController();
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-telegram-spool-"));
    const log = vi.fn();
    const events: string[] = [];
    const bot = {
      api: {
        deleteWebhook: vi.fn(async () => true),
        config: { use: vi.fn() },
      },
      init: vi.fn(async () => undefined),
      handleUpdate: vi.fn(async (update: { update_id?: number }) => {
        events.push(`bot:${update.update_id}`);
        if (update.update_id === 42 && events.filter((event) => event === "bot:42").length === 1) {
          await new Promise<void>(() => {});
        }
        if (update.update_id === 43) {
          abort.abort();
        }
      }),
      stop: vi.fn(async () => undefined),
    };
    createTelegramBotMock.mockReturnValue(bot);
    await writeSpooledTestUpdates(tempDir, [
      topicUpdate(42, 10, "wedged topic 10 turn"),
      topicUpdate(43, 10, "later topic 10 turn"),
    ]);

    const worker = createIdleIngressWorker();
    const session = createPollingSession({
      abortSignal: abort.signal,
      log,
      config: { timeouts: { "plugin.telegram.ingress-adoption-stall": 100 } },
      ingress: {
        stateDir: tempDir,
        createWorker: worker.createWorker,
        drainIntervalMs: 10,
      },
    });

    try {
      const runPromise = session.runUntilAbort();
      await waitForTelegramTestState(() => expect(events).toEqual(["bot:42"]));

      await vi.advanceTimersByTimeAsync(2_000);
      await waitForTelegramTestState(() => expect(events).toEqual(["bot:42", "bot:42", "bot:43"]));
      await vi.advanceTimersByTimeAsync(15_000);
      await runPromise;

      expect(worker.createWorker).toHaveBeenCalledTimes(1);
      expect(createTelegramBotMock).toHaveBeenCalledTimes(1);
      expect(await pendingUpdateIds(tempDir, "all")).toEqual([]);
      expect(await failedUpdateIds(tempDir)).toEqual([]);
      expectLogIncludes(log, "handler-timeout");
    } finally {
      abort.abort();
      worker.stop();
      vi.useRealTimers();
      await closeOpenClawStateDatabaseAsync();
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("starts the worker after recoverable webhook cleanup failure", async () => {
    const abort = new AbortController();
    const cleanup = vi.fn(async () => {
      throw new Error("deleteWebhook timed out");
    });
    const bot = makeIsolatedBot({ deleteWebhook: cleanup });
    createTelegramBotMock.mockReturnValueOnce(bot);
    const createWorker = vi.fn(() => ({
      task: async () => {
        abort.abort();
      },
      stop: async () => {},
    }));
    const session = createPollingSession({
      abortSignal: abort.signal,
      ingress: { createWorker },
    });
    await session.runUntilAbort();
    expect(cleanup).toHaveBeenCalledOnce();
    expect(createWorker).toHaveBeenCalledOnce();
    expect(cleanup).toHaveBeenCalledBefore(createWorker);
    expect(bot.stop).toHaveBeenCalledOnce();
  });
});
