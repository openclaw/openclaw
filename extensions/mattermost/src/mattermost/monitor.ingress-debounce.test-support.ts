import { createHash } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  createInboundDebouncer,
  resolveInboundDebounceMs,
} from "openclaw/plugin-sdk/channel-inbound-debounce";
import {
  createChannelIngressQueueForTests,
  observeChannelIngressQueueWrite,
} from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { dispatchInboundMessage } from "openclaw/plugin-sdk/reply-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import * as sqliteRuntimeTesting from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type Mock } from "vitest";
import { mattermostPostEvent } from "./monitor-websocket.test-support.js";
import type { OpenClawConfig } from "./runtime-api.js";

type Post = {
  id: string;
  message: string;
  senderId?: string;
  senderName?: string;
  rootId?: string;
  fileIds?: string[];
};
type Transport = {
  monitor: Promise<void>;
  open: () => void;
  close: () => void;
  connectionCount: () => number;
  post: (post: Post) => Promise<void>;
};
type InboundDispatchParams = Parameters<typeof dispatchInboundMessage>[0];

export function registerMattermostIngressDebounceTests(harness: {
  testConfig: OpenClawConfig;
  createRuntimeCore: (
    config: OpenClawConfig,
    route: undefined,
    overrides: {
      inboundDebounceMs?: number;
      resolveInboundDebounceMs?: typeof resolveInboundDebounceMs;
      createInboundDebouncer: typeof createInboundDebouncer;
      isControlCommandMessage?: (text?: string) => boolean;
      shouldHandleTextCommands?: () => boolean;
    },
  ) => unknown;
  mockState: {
    runtimeCore: unknown;
    ingressQueue: unknown;
    dispatchInboundMessage: Mock;
    sendMessageMattermost: Mock;
    resolveChannelInfo: Mock;
    receiveMattermostEvent: (raw: string) => Promise<void>;
    waitForIngressIdle: () => Promise<void>;
  };
  startTransport: (config: OpenClawConfig, abort: AbortController, ready: () => void) => Transport;
}) {
  const { testConfig, mockState } = harness;
  const dirs = useAutoCleanupTempDirTracker((cleanup) =>
    afterEach(async () => {
      // Disposed collectors can leave asynchronous database resources behind.
      const closed = await Promise.allSettled(
        [...dirs.dirs].map((directory) =>
          sqliteRuntimeTesting.closeOpenClawStateDatabaseByPathAsync(
            path.join(directory, "state", "openclaw.sqlite"),
          ),
        ),
      );
      const errors = closed.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, "Mattermost debounce fixture database cleanup failed.");
      }
      cleanup();
    }),
  );
  const contexts = () => mockState.dispatchInboundMessage.mock.calls.map(([p]) => p.ctx);
  function fixture(signal: AbortSignal, debounceMs = 1_000, liveConfig = false, fullClock = false) {
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        ...(fullClock ? ["Date" as const, "performance" as const] : []),
      ],
    });
    const stateDir = dirs.make("openclaw-mm-batch-", process.env.RUNNER_TEMP);
    const queue = createChannelIngressQueueForTests<{
      version: 1;
      receivedAt: number;
      rawEvent: string;
    }>({
      channelId: "mattermost",
      accountId: "default",
      stateDir,
    });
    mockState.ingressQueue = queue;
    const config: OpenClawConfig = {
      ...testConfig,
      ...(liveConfig ? { messages: { inbound: { debounceMs: 0 } } } : {}),
      channels: {
        ...testConfig.channels,
        mattermost: {
          ...testConfig.channels?.mattermost,
          allowFrom: ["user-1"],
          groupAllowFrom: ["user-1", "user-2"],
        },
      },
    };
    const collectors: Array<{
      keys: Set<string>;
      collector: Pick<ReturnType<typeof createInboundDebouncer>, "cancelKey" | "drain">;
    }> = [];
    let enqueued = 0;
    const arrivals = new Map<number, ReturnType<typeof createDeferred<void>>>();
    mockState.runtimeCore = harness.createRuntimeCore(config, undefined, {
      ...(liveConfig ? { resolveInboundDebounceMs } : { inboundDebounceMs: debounceMs }),
      isControlCommandMessage: (text) => text?.trim().startsWith("/") ?? false,
      shouldHandleTextCommands: () => true,
      createInboundDebouncer: (params) => {
        const collector = createInboundDebouncer(params);
        const keys = new Set<string>();
        collectors.push({ keys, collector });
        return {
          ...collector,
          enqueue: async (entry) => {
            const key = params.buildKey(entry);
            if (key) {
              keys.add(key);
            }
            const queued = collector.enqueue(entry);
            arrivals.get(++enqueued)?.resolve();
            await queued;
          },
        };
      },
    });
    mockState.dispatchInboundMessage.mockResolvedValue(undefined);
    const interrupted = createDeferred<never>();
    const onAbort = () =>
      interrupted.reject(new Error("Mattermost owned completion did not settle"));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
    }
    void interrupted.promise.catch(() => {});
    const join = <T>(work: Promise<T>) => Promise.race([work, interrupted.promise]);
    const providers: Array<Transport & { abort: AbortController; stop: () => Promise<void> }> = [];
    const start = async () => {
      const abort = new AbortController();
      const ready = createDeferred<void>();
      const transport = harness.startTransport(config, abort, ready.resolve);
      void transport.monitor.catch(() => {});
      const provider = {
        ...transport,
        abort,
        stop: async () => {
          abort.abort();
          transport.close();
          await join(transport.monitor);
        },
      };
      providers.push(provider);
      await join(ready.promise);
      transport.open();
      return provider;
    };
    const arrived = (count: number) => {
      if (enqueued >= count) {
        return Promise.resolve();
      }
      const gate = arrivals.get(count) ?? createDeferred<void>();
      arrivals.set(count, gate);
      return join(gate.promise);
    };
    const post = async (provider: Transport, value: Post) => {
      const expected = enqueued + 1;
      await provider.post(value);
      await arrived(expected);
    };
    const bodies = () => contexts().map((ctx) => ctx.BodyForAgent);
    const drain = () => join(Promise.all(collectors.map(({ collector }) => collector.drain())));
    const close = async () => {
      const errors: unknown[] = [];
      for (const provider of providers) {
        try {
          provider.abort.abort();
        } catch (error) {
          errors.push(error);
        }
        try {
          provider.close();
        } catch (error) {
          errors.push(error);
        }
      }
      try {
        for (const { keys, collector } of collectors) {
          for (const key of keys) {
            try {
              collector.cancelKey(key);
            } catch (error) {
              errors.push(error);
            }
          }
        }
        const stopped = await Promise.allSettled([
          ...providers.map(async (p) => await p.monitor),
          ...collectors.map(async ({ collector }) => await collector.drain()),
        ]);
        errors.push(
          ...stopped.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
        );
      } finally {
        mockState.ingressQueue = undefined;
        signal.removeEventListener("abort", onAbort);
        vi.useRealTimers();
      }
      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, "Mattermost debounce fixture shutdown failed.");
      }
    };
    const flush = async (id: string) => {
      const done = observeChannelIngressQueueWrite(queue, "complete", id);
      await vi.advanceTimersByTimeAsync(debounceMs);
      expect(await join(done)).toBe(true);
      await drain();
    };
    const expectQueue = async (pending: string[] = []) => {
      expect(await queue.listClaims()).toEqual([]);
      expect(await queue.listPending({ limit: "all" })).toEqual(
        pending.map((id) => expect.objectContaining({ id, attempts: 0 })),
      );
    };
    const edit = async (value: Post) => {
      const rawEvent = JSON.stringify({ ...mattermostPostEvent(value), event: "post_edited" });
      const id = `post_edited:${createHash("sha256").update(rawEvent).digest("hex")}`;
      await mockState.receiveMattermostEvent(rawEvent);
      await join(mockState.waitForIngressIdle());
      return id;
    };
    const f = {
      config,
      queue,
      stateDir,
      start,
      post,
      edit,
      arrived,
      join,
      bodies,
      drain,
      flush,
      expectQueue,
    };
    return Object.assign(f, { [Symbol.asyncDispose]: close });
  }

  it.for(["normal", "stop", "failure"] as const)(
    "durable deferred edit retains quiet history across %s",
    async (scenario, { signal }) => {
      await using f = fixture(signal, 1000, false, true);
      Object.assign(f.config.channels!.mattermost!, { chatmode: "oncall", requireMention: true });
      const completed = vi.spyOn(f.queue, "complete");
      let provider = await f.start();
      await f.post(provider, { id: "note", message: "Sunday" });
      await vi.advanceTimersByTimeAsync(200);
      const editId = await f.edit({ id: "note", message: "Monday" });
      expect((await f.queue.listClaims()).map((row) => row.id).toSorted()).toEqual(
        ["note", editId].toSorted(),
      );
      expect(await f.queue.listPending({ limit: "all" })).toEqual([]);
      expect(completed).not.toHaveBeenCalled();
      expect(f.bodies()).toEqual([]);
      if (scenario === "stop") {
        await provider.stop();
        await f.expectQueue(["note", editId]);
        expect(completed).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1000);
        expect(f.bodies()).toEqual([]);
        provider = await f.start();
        await f.arrived(2);
        await f.join(mockState.waitForIngressIdle());
      } else if (scenario === "failure") {
        mockState.resolveChannelInfo.mockRejectedValueOnce(new Error("temporary channel lookup"));
        const released = observeChannelIngressQueueWrite(f.queue, "release", editId);
        await vi.advanceTimersByTimeAsync(800);
        expect(await f.join(released)).toBe(true);
        await f.drain();
        expect(completed).not.toHaveBeenCalled();
        expect(
          (await f.queue.listPending({ limit: "all" })).map((row) => [row.id, row.attempts]),
        ).toEqual([
          ["note", 1],
          [editId, 1],
        ]);
        expect(await f.queue.listClaims()).toEqual([]);
        await vi.advanceTimersByTimeAsync(1000);
        await f.arrived(2);
        await f.join(mockState.waitForIngressIdle());
      }
      const done = observeChannelIngressQueueWrite(f.queue, "complete", editId);
      await vi.advanceTimersByTimeAsync(scenario === "normal" ? 799 : 999);
      expect(completed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await f.join(done)).toBe(true);
      await f.drain();
      expect(
        completed.mock.calls
          .map(([claim]) => (typeof claim === "string" ? claim : claim.id))
          .toSorted(),
      ).toEqual(["note", editId].toSorted());
      await f.expectQueue();
      expect(f.bodies()).toEqual([]);
      await f.post(provider, { id: "question", message: "@openclaw Which day?" });
      await f.flush("question");
      expect(f.bodies()).toEqual(["Which day?"]);
      expect(contexts()[0].InboundHistory).toEqual([expect.objectContaining({ body: "Monday" })]);
      console.log("LIFECYCLE_MM", scenario, "quiet correction settled; one addressed turn");
    },
  );

  it("durable deferred edit preserves one addressed Mattermost batch", async ({ signal }) => {
    await using f = fixture(signal);
    const provider = await f.start();
    await f.post(provider, { id: "first", message: "first" });
    const editId = await f.edit({ id: "first", message: "/reset" });
    await f.post(provider, { id: "second", message: "second" });
    expect((await f.queue.listClaims()).map((row) => row.id).toSorted()).toEqual(
      ["first", editId, "second"].toSorted(),
    );
    expect(f.bodies()).toEqual([]);
    await f.flush("second");
    expect(f.bodies()).toEqual(["/reset\nsecond"]);
    expect(contexts()[0].CommandBody).toBe("first\nsecond");
    await f.expectQueue();
  });

  it.for([
    { kind: "channel", mode: "all", override: undefined, merged: false },
    { kind: "channel", mode: "off", override: "all", merged: false },
    { kind: "channel", mode: "all", override: "off", merged: true },
    { kind: "direct", mode: "all", override: "off", merged: true },
  ] as const)(
    "batches only one resolved session: $kind/$mode/$override",
    async (test, { signal }) => {
      await using f = fixture(signal);
      Object.assign(f.config.channels!.mattermost!, {
        replyToMode: test.mode,
        replyToModeByChatType: { [test.kind]: test.override },
      });
      mockState.resolveChannelInfo.mockResolvedValue({
        id: "chan-1",
        type: test.kind === "direct" ? "D" : "O",
      });
      const provider = await f.start();
      await f.post(provider, { id: "first-root", message: "first" });
      await f.post(provider, { id: "second-root", message: "second" });
      await f.flush("second-root");
      expect(f.bodies()).toEqual(test.merged ? ["first\nsecond"] : ["first", "second"]);
      expect(new Set(contexts().map((ctx) => ctx.SessionKey)).size).toBe(test.merged ? 1 : 2);
      await f.expectQueue();
    },
  );

  it("changes Mattermost delay at collector admission without replacing the socket", async ({
    signal,
  }) => {
    const f = fixture(signal, 0, true);
    setRuntimeConfigSnapshot(f.config, f.config);
    const delivered = new Map(
      ["immediate", "buffered", "after disable"].map((body) => [body, createDeferred<void>()]),
    );
    mockState.dispatchInboundMessage.mockImplementation(async (params) =>
      delivered.get(params.ctx.BodyForAgent)?.resolve(),
    );
    const dispatched = (body: string) => f.join(delivered.get(body)!.promise);
    const publish = (debounceMs: number) => {
      const current = {
        ...f.config,
        messages: { inbound: { byChannel: { mattermost: debounceMs } } },
      };
      setRuntimeConfigSnapshot(current, current);
    };
    try {
      const transport = await f.start();
      await f.post(transport, { id: "debounce-1", message: "immediate" });
      await dispatched("immediate");
      expect(f.bodies()).toEqual(["immediate"]);
      publish(500);
      await f.post(transport, { id: "debounce-2", message: "buffered" });
      await vi.advanceTimersByTimeAsync(50);
      expect(f.bodies()).toEqual(["immediate"]);
      publish(0);
      await vi.advanceTimersByTimeAsync(450);
      await dispatched("buffered");
      expect(f.bodies()).toEqual(["immediate", "buffered"]);
      await f.post(transport, { id: "debounce-3", message: "after disable" });
      await dispatched("after disable");
      expect(f.bodies()).toEqual(["immediate", "buffered", "after disable"]);
      expect(transport.connectionCount()).toBe(1);
    } finally {
      try {
        await f[Symbol.asyncDispose]();
      } finally {
        clearRuntimeConfigSnapshot();
      }
    }
  });

  it("keeps channel admission ordered across thread changes", async ({ signal }) => {
    await using f = fixture(signal);
    const provider = await f.start();
    await f.post(provider, { id: "a1", message: "A1" });
    await f.post(provider, { id: "b1", message: "B1", rootId: "thread-root" });
    await f.post(provider, { id: "a2", message: "A2" });
    await f.flush("a2");
    expect(f.bodies()).toEqual(["A1", "B1", "A2"]);
    expect(contexts().map((ctx) => ctx.MessageThreadId)).toEqual([
      undefined,
      "thread-root",
      undefined,
    ]);
    expect(await f.queue.listClaims()).toEqual([]);
  });

  it.for([
    { name: "command", special: { message: "@openclaw /new" }, expected: "/new" },
    {
      name: "attachment",
      special: { message: "document", fileIds: ["owned-file"] },
      expected: "document\n\n[mattermost attachment unavailable]",
    },
  ])(
    "flushes text before an immediate $name post",
    async ({ name, special, expected }, { signal }) => {
      await using f = fixture(signal);
      const provider = await f.start();
      await f.post(provider, { id: "before", message: "before" });
      await f.post(provider, { id: "special", ...special });
      await f.drain();
      expect(f.bodies()).toEqual(["before", expected]);
      if (name === "command") {
        expect(contexts()[1]).toMatchObject({
          CommandBody: "/new",
        });
      }
      await f.post(provider, { id: "after", message: "after" });
      await f.flush("after");
      expect(f.bodies()).toEqual(["before", expected, "after"]);
      expect(await f.queue.listClaims()).toEqual([]);
    },
  );

  it("releases channel admission before reply completion", async ({ signal }) => {
    await using f = fixture(signal);
    const firstEntered = createDeferred<void>();
    const secondEntered = createDeferred<void>();
    const admit = createDeferred<void>();
    const finish = createDeferred<void>();
    mockState.dispatchInboundMessage.mockImplementation(async (params) => {
      const lifecycle = params.replyOptions.turnAdoptionLifecycle;
      if (params.ctx.BodyForAgent === "A1") {
        firstEntered.resolve();
        await admit.promise;
        await lifecycle.onAdopted();
        await finish.promise;
      } else {
        await lifecycle.onAdopted();
        secondEntered.resolve();
      }
    });
    try {
      const provider = await f.start();
      await f.post(provider, { id: "held-a1", message: "A1" });
      await f.post(provider, { id: "held-b1", message: "B1", senderId: "user-2" });
      await f.join(firstEntered.promise);
      await f.post(provider, { id: "held-a2", message: "A2" });
      expect(f.bodies()).toEqual(["A1"]);
      admit.resolve();
      await f.join(secondEntered.promise);
      expect(f.bodies()).toEqual(["A1", "B1"]);
      const done = observeChannelIngressQueueWrite(f.queue, "complete", "held-a2");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await f.join(done)).toBe(true);
      expect(f.bodies()).toEqual(["A1", "B1", "A2"]);
      expect(contexts().map((ctx) => ctx.SenderId)).toEqual(["user-1", "user-2", "user-1"]);
      finish.resolve();
      await f.drain();
    } finally {
      admit.resolve();
      finish.resolve();
    }
  });

  it("dispatches later DM input while an older followup remains deferred", async ({ signal }) => {
    await using f = fixture(signal, 0);
    mockState.resolveChannelInfo.mockResolvedValue({
      id: "chan-1",
      type: "D",
      name: "",
      display_name: "",
    });
    const adopted = new Map(
      ["active", "normal", "steer"].map((body) => [body, createDeferred<void>()]),
    );
    const followupAdoption = createDeferred<() => void | Promise<void>>();
    const finishActive = createDeferred<void>();
    let activeFinished = false;
    mockState.dispatchInboundMessage.mockImplementation(async (params: InboundDispatchParams) => {
      const lifecycle = params.replyOptions?.turnAdoptionLifecycle;
      if (!lifecycle?.onDeferred) {
        throw new Error("Missing Mattermost turn adoption lifecycle");
      }
      if (params.ctx.BodyForAgent === "followup") {
        lifecycle.onDeferred();
        followupAdoption.resolve(lifecycle.onAdopted);
        return;
      }
      await lifecycle.onAdopted();
      const arrival = params.ctx.BodyForAgent ? adopted.get(params.ctx.BodyForAgent) : undefined;
      if (!arrival) {
        throw new Error("Unexpected Mattermost regression input");
      }
      arrival.resolve();
      if (params.ctx.BodyForAgent === "active") {
        await finishActive.promise;
        activeFinished = true;
      }
    });
    let adoptFollowup: (() => void | Promise<void>) | undefined;
    try {
      const provider = await f.start();
      await f.post(provider, { id: "dm-active", message: "active" });
      await f.join(adopted.get("active")!.promise);
      await f.post(provider, { id: "dm-normal", message: "normal" });
      await f.join(adopted.get("normal")!.promise);
      expect(activeFinished).toBe(false);

      await f.post(provider, { id: "dm-followup", message: "followup" });
      adoptFollowup = await f.join(followupAdoption.promise);
      expect(await f.queue.listClaims()).toEqual([expect.objectContaining({ id: "dm-followup" })]);
      await f.post(provider, { id: "dm-steer", message: "steer" });
      await f.join(adopted.get("steer")!.promise);
      expect(activeFinished).toBe(false);
      expect(contexts().map((ctx) => ctx.ChatType)).toEqual([
        "direct",
        "direct",
        "direct",
        "direct",
      ]);
      expect(await f.queue.listClaims()).toEqual([expect.objectContaining({ id: "dm-followup" })]);
      expect(await f.queue.listPending({ limit: "all" })).toEqual([]);

      await adoptFollowup();
      finishActive.resolve();
      await f.drain();
      expect(activeFinished).toBe(true);
      expect(f.bodies()).toEqual(["active", "normal", "followup", "steer"]);
      await f.expectQueue();
    } finally {
      await adoptFollowup?.();
      finishActive.resolve();
    }
  });

  it.for([
    { name: "authentication", error: "Mattermost API 401 Unauthorized", terminal: true },
    { name: "retryable", error: "synthetic local admission failure", terminal: false },
  ])(
    "settles every merged source once after $name failure",
    async ({ error, terminal }, { signal }) => {
      await using f = fixture(signal);
      mockState.dispatchInboundMessage.mockRejectedValue(new Error(error));
      const provider = await f.start();
      await f.post(provider, { id: "failed-1", message: "first" });
      await f.post(provider, { id: "failed-2", message: "second" });
      const disposed = Promise.race([
        observeChannelIngressQueueWrite(f.queue, "release", "failed-2"),
        observeChannelIngressQueueWrite(f.queue, "fail", "failed-2"),
      ]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await f.join(disposed)).toBe(true);
      await f.drain();
      expect(f.bodies()).toEqual(["first\nsecond"]);
      if (terminal) {
        if (!f.queue.listFailed) {
          throw new Error("Missing canonical dead-letter inspection");
        }
        const failed = await f.queue.listFailed({ limit: "all" });
        expect(failed).toHaveLength(2);
        expect(failed).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: "failed-1", reason: "mattermost-auth", attempts: 0 }),
            expect.objectContaining({ id: "failed-2", reason: "mattermost-auth", attempts: 0 }),
          ]),
        );
        expect(await f.queue.listPending({ limit: "all" })).toEqual([]);
      } else {
        expect(await f.queue.listPending({ limit: "all" })).toEqual([
          expect.objectContaining({ id: "failed-1", attempts: 1, lastError: error }),
          expect.objectContaining({ id: "failed-2", attempts: 1, lastError: error }),
        ]);
      }
      expect(await f.queue.listClaims()).toEqual([]);
    },
  );

  it("joins cancellation of immediate work behind an unadopted turn", async ({ signal }) => {
    await using f = fixture(signal);
    const entered = createDeferred<void>();
    mockState.dispatchInboundMessage.mockImplementation(async (params) => {
      const abort = params.replyOptions.turnAdoptionLifecycle.abortSignal;
      entered.resolve();
      if (!abort.aborted) {
        await new Promise<void>((resolve) => {
          abort.addEventListener("abort", () => resolve(), { once: true });
        });
      }
    });
    const provider = await f.start();
    await f.post(provider, { id: "cancel-active", message: "active" });
    await f.post(provider, { id: "cancel-immediate", message: "@openclaw /new" });
    await f.join(entered.promise);
    expect(f.bodies()).toEqual(["active"]);
    await provider.stop();
    expect(f.bodies()).toEqual(["active"]);
    expect(mockState.sendMessageMattermost).not.toHaveBeenCalled();
    await f.expectQueue(["cancel-active", "cancel-immediate"]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.bodies()).toEqual(["active"]);
  });

  it("cancels buffered posts without late effects and replays their raw input", async ({
    signal,
  }) => {
    await using f = fixture(signal);
    const provider = await f.start();
    await f.post(provider, { id: "replay-1", message: "first" });
    await f.post(provider, { id: "replay-2", message: "second" });
    await provider.stop();
    expect(f.bodies()).toEqual([]);
    expect(mockState.sendMessageMattermost).not.toHaveBeenCalled();
    await f.expectQueue(["replay-1", "replay-2"]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.bodies()).toEqual([]);
    const done = observeChannelIngressQueueWrite(f.queue, "complete", "replay-2");
    const replayed = f.arrived(4);
    await f.start();
    await replayed;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await f.join(done)).toBe(true);
    await f.drain();
    expect(f.bodies()).toEqual(["first\nsecond"]);
    await f.expectQueue();
  });

  describe("Mattermost debounce fixture cleanup", () => {
    type Observation = {
      root: string;
      databasePath: string;
      databaseCreated: boolean;
      monitorStopped: boolean;
      deliberateFailure: boolean;
      closedDatabasePaths: string[];
      removalsAfterClose: boolean[];
    };
    const observations: Observation[] = [];
    const closeDatabase = sqliteRuntimeTesting.closeOpenClawStateDatabaseByPathAsync;
    const remove = fsSync.rmSync;

    beforeAll(() => {
      vi.spyOn(sqliteRuntimeTesting, "closeOpenClawStateDatabaseByPathAsync").mockImplementation(
        async (...args) => {
          const result = await closeDatabase(...args);
          observations
            .find((entry) => entry.databasePath === args[0])
            ?.closedDatabasePaths.push(args[0]);
          return result;
        },
      );
      vi.spyOn(fsSync, "rmSync").mockImplementation((...args) => {
        const entry = observations.find(({ root }) => root === args[0]);
        const closed = entry ? entry.closedDatabasePaths.includes(entry.databasePath) : false;
        const result = remove(...args);
        entry?.removalsAfterClose.push(closed);
        return result;
      });
    });

    async function receiveBeforeCleanup(signal: AbortSignal, fail: boolean) {
      await using f = fixture(signal, 0);
      const observation: Observation = {
        root: f.stateDir,
        databasePath: path.join(f.stateDir, "state", "openclaw.sqlite"),
        databaseCreated: false,
        monitorStopped: false,
        deliberateFailure: false,
        closedDatabasePaths: [],
        removalsAfterClose: [],
      };
      observations.push(observation);
      mockState.dispatchInboundMessage.mockImplementation(async (params) => {
        await params.replyOptions.turnAdoptionLifecycle.onAdopted();
      });
      const provider = await f.start();
      void provider.monitor
        .then(() => {
          observation.monitorStopped = true;
        })
        .catch(() => {});
      await f.post(provider, { id: "owned-cleanup", message: "cleanup" });
      await f.drain();
      await f.expectQueue();
      observation.databaseCreated = (await fs.stat(observation.databasePath)).isFile();
      if (fail) {
        observation.deliberateFailure = true;
        throw new Error("deliberate debounce fixture test failure");
      }
    }

    it("closes its database before removing a successful fixture", ({ signal }) =>
      receiveBeforeCleanup(signal, false));
    it.fails("closes its database before removing a failed fixture", ({ signal }) =>
      receiveBeforeCleanup(signal, true));

    afterAll(async () => {
      try {
        expect(observations).toHaveLength(2);
        expect(new Set(observations.map(({ root }) => root)).size).toBe(2);
        expect(observations.map(({ deliberateFailure }) => deliberateFailure)).toEqual([
          false,
          true,
        ]);
        for (const entry of observations) {
          expect(entry.databaseCreated).toBe(true);
          expect(entry.monitorStopped).toBe(true);
          expect(entry.removalsAfterClose).toEqual([true]);
          expect(entry.closedDatabasePaths).toEqual([entry.databasePath]);
          await expect(fs.stat(entry.root)).rejects.toMatchObject({ code: "ENOENT" });
        }
      } finally {
        vi.restoreAllMocks();
        for (const entry of observations) {
          await closeDatabase(entry.databasePath);
          remove(entry.root, { recursive: true, force: true });
        }
      }
    });
  });
}
