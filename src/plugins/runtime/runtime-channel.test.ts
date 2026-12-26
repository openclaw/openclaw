import { getEventListeners } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  registerReplyDispatcherSettledTask,
  waitForReplyDispatcherSettlement,
} from "../../auto-reply/dispatch-dispatcher.js";
import type { GetReplyOptions } from "../../auto-reply/get-reply-options.types.js";
import type { InternalGetReplyOptions } from "../../auto-reply/reply/get-reply.types.js";
import { replyCallbackCustody } from "../../auto-reply/reply/reply-callback-custody.js";
import { createReplyDispatcher } from "../../auto-reply/reply/reply-dispatcher.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { LegacyPluginSdkResourceHost } from "../legacy-sdk-resource-host.js";
import { createBorrowedGatewayRuntimeOptions } from "../loader-module-runtime.js";
import { PluginInstance } from "../plugin-instance.js";
import { createEmptyPluginRegistry } from "../registry-empty.js";
import {
  bindPluginRegistryGatewayOwner,
  markPluginRegistryRetired,
} from "../registry-lifecycle.js";
import { bindPluginRegistryRuntime } from "../registry-runtime-binding.js";
import { createPluginRecord } from "../status.test-helpers.js";
import { withPluginRuntimePluginScope } from "./gateway-request-scope.js";
import { createRuntimeChannel } from "./runtime-channel.js";
import type { PluginRuntime } from "./types.js";

const dispatchRoutedChannelTurn = vi.hoisted(() =>
  vi.fn(
    async (
      _turn: Parameters<
        typeof import("../../channels/turn/lifecycle.js").dispatchRoutedChannelTurn
      >[0],
    ) => ({ status: "handled" }),
  ),
);

vi.mock("../../channels/turn/lifecycle.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../channels/turn/lifecycle.js")>()),
  dispatchRoutedChannelTurn,
}));

function expectWatcherEvents(mock: ReturnType<typeof vi.fn>, ...types: string[]) {
  expect(mock.mock.calls.map(([event]) => event.type)).toEqual(types);
}

it("warns about synchronous runtime timestamps while preserving the shipped result", async () => {
  await withOpenClawTestState({ label: "runtime-channel-legacy-timestamp" }, async (state) => {
    const scope = {
      storePath: state.statePath("timestamp", "openclaw-agent.sqlite"),
      sessionKey: "agent:main:legacy-timestamp",
    };
    replaceSessionEntrySync(scope, { sessionId: "legacy-timestamp", updatedAt: 60_000 });
    using warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const channel = createRuntimeChannel();
    withPluginRuntimePluginScope({ pluginId: "legacy-runtime-timestamp-test" }, () => {
      expect(channel.session.readSessionUpdatedAt(scope)).toBe(60_000);
    });
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("readSessionUpdatedAtAsync"),
      { code: "DEP_PLUGIN_SDK", type: "DeprecationWarning" },
    );
  });
});

describe("inbound dispatch", () => {
  it("keeps buffered SDK dispatch on its host and projects only public reply options", async () => {
    const result = { queuedFinal: false, counts: { tool: 0, block: 0, final: 1 } };
    const dispatch = vi.fn(async () => result);
    const host = new LegacyPluginSdkResourceHost({
      tryDispatchAcpReplyHook: async () => undefined,
      dispatchReplyWithBufferedBlockDispatcher: dispatch,
      dispatchReplyWithDispatcher: dispatch,
    });
    const channel = createRuntimeChannel();
    const ordinary = vi.fn();
    const forbidden = vi.fn();
    const replyOptions = { onModelSelected: ordinary, onReplyOperationOwned: forbidden };
    const params = {
      ctx: { Body: "hello", CommandAuthorized: false },
      cfg: {},
      dispatcherOptions: { deliver: async () => {} },
      replyOptions,
    };
    try {
      await expect(
        host.run(() => channel.reply.dispatchReplyWithBufferedBlockDispatcher(params)),
      ).resolves.toBe(result);
      expect(dispatch).toHaveBeenCalledExactlyOnceWith({
        ...params,
        replyOptions: { onModelSelected: ordinary },
      });
      expect(replyOptions.onReplyOperationOwned).toBe(forbidden);
      await host.close();
      await expect(
        host.run(() => channel.reply.dispatchReplyWithBufferedBlockDispatcher(params)),
      ).rejects.toThrow("closed");
      expect(dispatch).toHaveBeenCalledOnce();
    } finally {
      await host.close();
    }
  });

  function createOwnedInboundFixture(observerOnly = false) {
    const registry = createEmptyPluginRegistry();
    const record = createPluginRecord({ id: "owned-channel" });
    registry.plugins.push(record);
    const owner = new PluginInstance("owned-channel", { record, registry });
    const channel = createRuntimeChannel();
    const delivered = vi.fn();
    const resolveTurn = (replyOptions?: GetReplyOptions) => ({
      cfg: {},
      channel: "owned-channel",
      route: { agentId: "main", sessionKey: "agent:main:owned-channel:direct:test" },
      ctxPayload: { Body: "test", CommandAuthorized: false },
      delivery: { deliver: delivered },
      replyOptions:
        replyOptions ??
        (observerOnly ? { onModelSelected: delivered } : { onQueuedFollowupReplyBatch: delivered }),
    });
    return {
      owner,
      channel,
      delivered,
      resolveTurn,
      dispatch: (replyOptions?: GetReplyOptions) =>
        owner.run(() =>
          observerOnly
            ? channel.inbound.run({
                channel: "owned-channel",
                raw: "test",
                turnAdoptionLifecycle: { onAdopted() {} },
                adapter: {
                  ingest: (raw) => ({ id: "fixture", rawText: raw }),
                  resolveTurn: () => resolveTurn(replyOptions),
                },
              })
            : channel.inbound.dispatch(resolveTurn(replyOptions)),
        ),
    };
  }

  it("removes event custody before invoking the host-bound reply dispatcher", async () => {
    const callback = vi.fn();
    const dispatch = vi.fn(async () => ({
      queuedFinal: false,
      counts: { tool: 0, block: 0, final: 0 },
    }));
    const channel = createRuntimeChannel({ dispatchReplyFromConfig: dispatch });
    const replyOptions = {
      disableTools: true,
      internalEventExecution: { assertCurrent: callback, onStarted: callback },
      onReplyOperationOwned: callback,
    };
    await channel.reply.dispatchReplyFromConfig({
      ctx: { Body: "test", CommandAuthorized: false },
      cfg: {},
      dispatcher: createReplyDispatcher({ deliver: async () => {} }),
      replyOptions,
    });
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ replyOptions: { disableTools: true } }),
    );
    expect(replyOptions.onReplyOperationOwned).toBe(callback);
  });

  it.each(["none", "withReplyDispatcher", "settleReplyDispatcher"] as const)(
    "runs reply cleanup once after delivery when the plugin settles with %s",
    async (settlement) => {
      const order: string[] = [];
      const dispatcher = createReplyDispatcher({
        deliver: async () => {
          await Promise.resolve();
          order.push("delivered");
        },
      });
      const { reply } = createRuntimeChannel({
        dispatchReplyFromConfig: async () => {
          registerReplyDispatcherSettledTask(dispatcher, () => {
            order.push("cleanup");
          });
          dispatcher.sendFinalReply({ text: "answer" });
          return { queuedFinal: true, counts: { tool: 0, block: 0, final: 1 } };
        },
      });
      const run = () =>
        reply.dispatchReplyFromConfig({
          ctx: { Body: "test", CommandAuthorized: false },
          cfg: {},
          dispatcher,
        });
      if (settlement === "withReplyDispatcher") {
        await reply.withReplyDispatcher({ dispatcher, run });
      } else {
        await run();
        if (settlement === "settleReplyDispatcher") {
          await reply.settleReplyDispatcher({ dispatcher });
        }
      }
      await waitForReplyDispatcherSettlement(dispatcher);
      expect(order).toEqual(["delivered", "cleanup"]);
    },
  );

  it("reports a cleanup failure to a plugin that settles its own dispatcher", async () => {
    const failure = new Error("recording failed");
    const dispatcher = createReplyDispatcher({ deliver: async () => {} });
    const { reply } = createRuntimeChannel({
      dispatchReplyFromConfig: async () => {
        registerReplyDispatcherSettledTask(dispatcher, () => {
          throw failure;
        });
        return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
      },
    });
    await expect(
      reply.withReplyDispatcher({
        dispatcher,
        run: () =>
          reply.dispatchReplyFromConfig({
            ctx: { Body: "test", CommandAuthorized: false },
            cfg: {},
            dispatcher,
          }),
      }),
    ).rejects.toBe(failure);
  });

  it("keeps immediate delivery live after source settlement until dispatch returns", async () => {
    const { owner, delivered, dispatch } = createOwnedInboundFixture();
    dispatchRoutedChannelTurn.mockImplementationOnce(async (turn) => {
      await turn.replyOptions?.turnAdoptionLifecycle?.onSettled?.();
      await turn.delivery.deliver?.({ text: "immediate answer" }, { kind: "final" });
      return { status: "handled" };
    });
    try {
      await dispatch();
      expect(delivered).toHaveBeenCalledWith({ text: "immediate answer" }, { kind: "final" });
      expect(owner.hasRetainedConsumers).toBe(false);
    } finally {
      await owner.dispose();
    }
  });

  it.each([false, true])(
    "preserves source options without adoption ownership (prewrapped=%s)",
    async (prewrapped) => {
      const { owner, dispatch } = createOwnedInboundFixture();
      const source = new AbortController();
      try {
        const options = { abortSignal: source.signal };
        await dispatch(prewrapped ? owner.wrap(options) : options);
        const turn = dispatchRoutedChannelTurn.mock.calls.at(-1)?.[0];
        expect(turn?.replyOptions?.abortSignal).toBe(source.signal);
        expect(
          turn?.turnAdoptionLifecycle ?? turn?.replyOptions?.turnAdoptionLifecycle,
        ).toBeUndefined();
        expect(owner.hasRetainedConsumers).toBe(false);
      } finally {
        await owner.dispose();
      }
    },
  );

  it("keeps a callback-only queued turn alive until settlement", async () => {
    const { owner, delivered, dispatch } = createOwnedInboundFixture();
    let release: (() => void) | undefined;
    dispatchRoutedChannelTurn.mockImplementationOnce(async (turn) => {
      const options: InternalGetReplyOptions | undefined = turn.replyOptions;
      release = options?.[replyCallbackCustody]?.retain();
      return { status: "handled" };
    });
    try {
      await dispatch({ onPreparedAgentRunStart: delivered });
      const queued = dispatchRoutedChannelTurn.mock.calls.at(-1)?.[0];
      const start = { runId: "queued-observer-run", transcriptStart: null };
      queued?.replyOptions?.onPreparedAgentRunStart?.(start);
      expect(delivered).toHaveBeenCalledExactlyOnceWith(start);
      release?.();
      release = undefined;
      expect(owner.hasRetainedConsumers).toBe(false);
    } finally {
      release?.();
      await owner.dispose();
    }
  });

  it.each([false, true])("owns queued callback lifetime (observer=%s)", async (observerOnly) => {
    const { owner, delivered, dispatch } = createOwnedInboundFixture(observerOnly);
    let settle: (() => void | Promise<void>) | undefined;
    dispatchRoutedChannelTurn.mockImplementationOnce(async (turn) => {
      const options: InternalGetReplyOptions | undefined = turn.replyOptions;
      settle = options?.[replyCallbackCustody]?.retain();
      const lifecycle = turn.turnAdoptionLifecycle ?? turn.replyOptions?.turnAdoptionLifecycle;
      lifecycle?.onDeferred?.();
      return { status: "handled" };
    });
    try {
      const onYielded = vi.fn();
      const source = Object.assign(delivered, { onYielded, ownsCompletion: () => true });
      const replyOptions = observerOnly
        ? { onModelSelected: delivered }
        : { onQueuedFollowupReplyBatch: source };
      await dispatch(replyOptions);
      const queued = dispatchRoutedChannelTurn.mock.calls.at(-1)?.[0];
      if (!queued) {
        throw new Error("Dispatch did not retain the queued source");
      }
      const batch = {
        kind: "queued-followup" as const,
        runId: "queued-run",
        originatingChannel: "owned-channel",
        payloads: [{ text: "answer" }],
        completion: { kind: "completed" as const },
      };
      const model = { provider: "openai", model: "qa", thinkLevel: undefined };
      const callback = observerOnly
        ? () => queued.replyOptions?.onModelSelected?.(model)
        : () => queued.replyOptions?.onQueuedFollowupReplyBatch?.(batch);
      if (!observerOnly) {
        const boundCallback = queued.replyOptions?.onQueuedFollowupReplyBatch;
        expect(boundCallback?.ownsCompletion?.("owned-channel")).toBe(true);
        boundCallback?.onYielded?.(batch.runId);
        expect(onYielded).toHaveBeenCalledExactlyOnceWith(batch.runId);
      }
      await callback();
      expect(owner.hasRetainedConsumers).toBe(true);
      expect(delivered).toHaveBeenCalledExactlyOnceWith(observerOnly ? model : batch);
      expect(delivered.mock.contexts).toEqual([replyOptions]);
      await settle?.();
      expect(owner.hasRetainedConsumers).toBe(false);
      expect(callback).toThrow("consumer is closed");
      settle = undefined;
    } finally {
      await settle?.();
      await owner.dispose();
    }
  });

  it.each([false, true])(
    "preserves prepared lifecycle identity (mismatch=%s)",
    async (mismatch) => {
      const { owner, channel, resolveTurn } = createOwnedInboundFixture();
      const lifecycle = { onAdopted: vi.fn() };
      const runDispatch = vi.fn(async () => {
        lifecycle.onAdopted();
        return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
      });
      const onDispatchSkipped = vi.fn();
      const turn = resolveTurn();
      const run = () =>
        owner.run(() =>
          channel.inbound.run({
            channel: turn.channel,
            raw: "prepared",
            turnAdoptionLifecycle: lifecycle,
            adapter: {
              ingest: (raw) => ({ id: "prepared", rawText: raw }),
              resolveTurn: () => ({
                cfg: turn.cfg,
                channel: turn.channel,
                route: turn.route,
                ctxPayload: turn.ctxPayload,
                runDispatch,
                runDispatchLifecycle: {
                  turnAdoptionLifecycle: mismatch ? { onAdopted() {} } : lifecycle,
                  onDispatchSkipped,
                },
              }),
            },
          }),
        );
      try {
        if (mismatch) {
          await expect(run()).rejects.toThrow(
            "runDispatchLifecycle must own the top-level turnAdoptionLifecycle",
          );
          expect(runDispatch).not.toHaveBeenCalled();
        } else {
          await expect(run()).resolves.toBeDefined();
          expect(runDispatch).toHaveBeenCalledOnce();
        }
      } finally {
        await owner.dispose();
      }
    },
  );

  it.each([true, false])("inbound preserves dispatch precedence (bound=%s)", async (bound) => {
    const boundReplyDispatch = bound ? vi.fn() : undefined;
    const callerDispatch = vi.fn();
    const channel = createRuntimeChannel({ dispatchReplyFromConfig: boundReplyDispatch });
    expect(channel.turn).toBe(channel.inbound);
    const replyOptions = {
      disableTools: true,
      internalEventExecution: { onStarted: vi.fn() },
      onReplyOperationOwned: vi.fn(),
    };
    const turn = {
      cfg: {},
      channel: "qa-channel",
      route: { agentId: "main", sessionKey: "agent:main:qa-channel:direct:test" },
      ctxPayload: { Body: "test", CommandAuthorized: false },
      delivery: { deliver: async () => undefined },
      dispatchReplyFromConfig: callerDispatch,
      replyOptions,
    } satisfies Parameters<typeof channel.inbound.dispatch>[0];

    await channel.inbound.dispatch(turn);

    expect(dispatchRoutedChannelTurn).toHaveBeenCalledWith({
      ...turn,
      dispatchReplyFromConfig: boundReplyDispatch ?? callerDispatch,
      replyOptions: { disableTools: true },
    });
  });
});

describe("runtimeContexts", () => {
  const scope = { channelId: "matrix", accountId: "default", capability: "approval.native" };
  function fixture() {
    const contexts = createRuntimeChannel().runtimeContexts;
    const controller = new AbortController();
    return {
      controller,
      register: (context: object) =>
        contexts.register({ ...scope, context, abortSignal: controller.signal }),
      watch: (onEvent: Parameters<typeof contexts.watch>[0]["onEvent"]) =>
        contexts.watch({ ...scope, onEvent }),
      read: () => contexts.get(scope),
    };
  }

  it("removes the stale lease abort listener after a replacement registration", () => {
    const { controller, register, read } = fixture();
    const initialListenerCount = getEventListeners(controller.signal, "abort").length;
    const staleLease = register({ token: "stale" });
    register({ token: "replacement" });

    expect(getEventListeners(controller.signal, "abort")).toHaveLength(initialListenerCount + 2);

    staleLease.dispose();

    expect(getEventListeners(controller.signal, "abort")).toHaveLength(initialListenerCount + 1);
    expect(read()).toEqual({ token: "replacement" });
  });

  it.each(["before registration", "during notification"] as const)(
    "disposes on abort %s",
    (timing) => {
      const { controller, register, watch, read } = fixture();
      const onEvent = vi.fn((event) => {
        if (timing === "during notification" && event.type === "registered") {
          controller.abort();
        }
      });
      watch(onEvent);
      if (timing === "before registration") {
        controller.abort();
      }
      const lease = register({ client: "stale" });
      expect(read()).toBeUndefined();
      expectWatcherEvents(
        onEvent,
        ...(timing === "before registration" ? [] : ["registered", "unregistered"]),
      );
      lease.dispose();
    },
  );

  it("isolates watcher exceptions so registration and disposal still complete", () => {
    const { register, watch, read } = fixture();
    const badWatcher = vi.fn((event) => {
      throw new Error(`boom:${event.type}`);
    });
    const goodWatcher = vi.fn();

    watch(badWatcher);
    const unsubscribe = watch(goodWatcher);

    const lease = register({ client: "ok" });

    expect(read()).toEqual({ client: "ok" });
    lease.dispose();

    expect(read()).toBeUndefined();
    expectWatcherEvents(badWatcher, "registered", "unregistered");
    expectWatcherEvents(goodWatcher, "registered", "unregistered");
    unsubscribe();
  });

  it("resolves local before prioritized donors without cycles or mutating donors on dispose", () => {
    const retainedOwner = createRuntimeChannel().runtimeContexts;
    const publishedRoot = createRuntimeChannel().runtimeContexts;
    let scoped!: ReturnType<typeof createRuntimeChannel>["runtimeContexts"];
    scoped = createRuntimeChannel({
      runtimeContextsDonor: () => [scoped, retainedOwner, publishedRoot],
    }).runtimeContexts;
    const sharedKey = { channelId: "matrix", capability: "controller" };
    const retainedOnlyKey = { channelId: "matrix", capability: "retained-only" };
    const publishedOnlyKey = { channelId: "matrix", capability: "published-only" };
    const scopedOnlyKey = { channelId: "matrix", capability: "scoped-only" };

    const scopedWatcher = vi.fn();
    const stopWatchingScoped = scoped.watch({ onEvent: scopedWatcher });

    const retainedLease = retainedOwner.register({
      ...sharedKey,
      context: { source: "retained-channel" },
    });
    const retainedOnlyLease = retainedOwner.register({
      ...retainedOnlyKey,
      context: { source: "retained-transport" },
    });
    const publishedLease = publishedRoot.register({
      ...sharedKey,
      context: { source: "published-gateway" },
    });
    const publishedOnlyLease = publishedRoot.register({
      ...publishedOnlyKey,
      context: { source: "published-service" },
    });
    expect(scopedWatcher).not.toHaveBeenCalled();

    const scopedLease = scoped.register({ ...sharedKey, context: { source: "scoped-local" } });
    const scopedOnlyLease = scoped.register({
      ...scopedOnlyKey,
      context: { source: "scoped-only" },
    });
    expect(scopedWatcher).toHaveBeenCalledTimes(2);

    expect(retainedOwner.get(scopedOnlyKey)).toBeUndefined();
    expect(publishedRoot.get(scopedOnlyKey)).toBeUndefined();
    expect(scoped.get(sharedKey)).toEqual({ source: "scoped-local" });
    expect(scoped.get(retainedOnlyKey)).toEqual({ source: "retained-transport" });
    expect(scoped.get(publishedOnlyKey)).toEqual({ source: "published-service" });

    scopedLease.dispose();
    expect(scoped.get(sharedKey)).toEqual({ source: "retained-channel" });
    expect(scopedWatcher).toHaveBeenCalledTimes(3);

    retainedLease.dispose();
    expect(scoped.get(sharedKey)).toEqual({ source: "published-gateway" });
    expect(scopedWatcher).toHaveBeenCalledTimes(3);

    scopedOnlyLease.dispose();
    publishedLease.dispose();
    publishedOnlyLease.dispose();
    retainedOnlyLease.dispose();
    expect(scopedWatcher).toHaveBeenCalledTimes(4);
    stopWatchingScoped();
    expect(scoped.get(sharedKey)).toBeUndefined();
    expect(scoped.get(retainedOnlyKey)).toBeUndefined();
    expect(scoped.get(publishedOnlyKey)).toBeUndefined();
  });

  it("shadows donor contexts when a local registration stores undefined until disposal", () => {
    const donor = createRuntimeChannel().runtimeContexts;
    const scoped = createRuntimeChannel({
      runtimeContextsDonor: () => donor,
    }).runtimeContexts;
    const key = { channelId: "matrix", accountId: "default", capability: "controller" };

    const donorLease = donor.register({ ...key, context: { source: "gateway-owner" } });
    expect(scoped.get(key)).toEqual({ source: "gateway-owner" });

    const localUndefinedLease = scoped.register({ ...key, context: undefined });
    expect(scoped.get(key)).toBeUndefined();

    localUndefinedLease.dispose();
    expect(scoped.get(key)).toEqual({ source: "gateway-owner" });

    donorLease.dispose();
    expect(scoped.get(key)).toBeUndefined();
  });

  it("reads retained channel owners across reload while leaving root and default-mode reads local", () => {
    const initialRegistry = createEmptyPluginRegistry();
    const reloadedRegistry = createEmptyPluginRegistry();
    let currentRegistry: typeof initialRegistry | undefined = initialRegistry;
    const ownerA = { current: () => currentRegistry };
    bindPluginRegistryGatewayOwner(initialRegistry, ownerA);

    let initialRuntime!: PluginRuntime;
    let reloadedRuntime!: PluginRuntime;
    let scopedRuntime!: PluginRuntime;

    const rootOpts = createBorrowedGatewayRuntimeOptions({
      getSelfRuntime: () => initialRuntime,
      defaultModelAuth: {} as PluginRuntime["modelAuth"],
      defaultModelConfig: {} as PluginRuntime["modelConfig"],
    });
    expect(rootOpts.channelRuntimeContextsDonor).toBeUndefined();
    initialRuntime = {
      channel: createRuntimeChannel({
        runtimeContextsDonor: rootOpts.channelRuntimeContextsDonor,
      }),
    } as PluginRuntime;
    bindPluginRegistryRuntime(initialRegistry, initialRuntime);

    reloadedRuntime = {
      channel: createRuntimeChannel(),
    } as PluginRuntime;
    bindPluginRegistryRuntime(reloadedRegistry, reloadedRuntime);
    reloadedRegistry.channels.push({
      pluginId: "retained-channel",
      source: "/virtual/retained-channel.js",
      plugin: { id: "matrix" } as (typeof reloadedRegistry.channels)[number]["plugin"],
      resolveChannelRuntime: () => initialRuntime.channel,
    });
    currentRegistry = reloadedRegistry;
    bindPluginRegistryGatewayOwner(reloadedRegistry, ownerA);
    markPluginRegistryRetired(initialRegistry);

    const scopedOpts = createBorrowedGatewayRuntimeOptions({
      borrowedChannelRuntimeContextsRegistry: reloadedRegistry,
      getSelfRuntime: () => scopedRuntime,
      defaultModelAuth: {} as PluginRuntime["modelAuth"],
      defaultModelConfig: {} as PluginRuntime["modelConfig"],
    });
    scopedRuntime = {
      channel: createRuntimeChannel({
        runtimeContextsDonor: scopedOpts.channelRuntimeContextsDonor,
      }),
    } as PluginRuntime;

    const explicitDonor = () => undefined;
    const overriddenOpts = createBorrowedGatewayRuntimeOptions({
      borrowedChannelRuntimeContextsRegistry: reloadedRegistry,
      getSelfRuntime: () => undefined,
      runtimeOptions: { channelRuntimeContextsDonor: explicitDonor },
      defaultModelAuth: {} as PluginRuntime["modelAuth"],
      defaultModelConfig: {} as PluginRuntime["modelConfig"],
    });
    expect(overriddenOpts.channelRuntimeContextsDonor).toBe(explicitDonor);

    const retainedKey = { channelId: "matrix", accountId: "default", capability: "controller" };
    const reloadedKey = { channelId: "matrix", accountId: "default", capability: "post-reload" };
    const scopedOnlyKey = { channelId: "matrix", accountId: "default", capability: "scoped-only" };

    const retainedLease = initialRuntime.channel.runtimeContexts.register({
      ...retainedKey,
      context: { source: "retained-account" },
    });
    const reloadedLease = reloadedRuntime.channel.runtimeContexts.register({
      ...reloadedKey,
      context: { source: "reloaded-gateway" },
    });
    const scopedOnlyLease = scopedRuntime.channel.runtimeContexts.register({
      ...scopedOnlyKey,
      context: { source: "prepared-only" },
    });

    expect(scopedRuntime.channel.runtimeContexts.get(retainedKey)).toEqual({
      source: "retained-account",
    });
    expect(scopedRuntime.channel.runtimeContexts.get(reloadedKey)).toEqual({
      source: "reloaded-gateway",
    });
    expect(reloadedRuntime.channel.runtimeContexts.get(scopedOnlyKey)).toBeUndefined();
    expect(initialRuntime.channel.runtimeContexts.get(scopedOnlyKey)).toBeUndefined();

    currentRegistry = undefined;
    expect(scopedRuntime.channel.runtimeContexts.get(retainedKey)).toBeUndefined();
    expect(scopedRuntime.channel.runtimeContexts.get(reloadedKey)).toBeUndefined();

    scopedOnlyLease.dispose();
    reloadedLease.dispose();
    retainedLease.dispose();
  });
});
