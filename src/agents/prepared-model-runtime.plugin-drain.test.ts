// oxfmt-ignore
import { usePreparedModelRuntimeHarness } from "./prepared-model-runtime.test-harness.js";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { PluginInstance } from "../plugins/plugin-instance.js";
import { PluginInvocationScope } from "../plugins/plugin-invocation-scope.js";
import { createTestPluginRegistry } from "../plugins/registry-runtime.test-helpers.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import {
  captureAgentPluginRuntimeRefresh,
  createAgentPluginRuntimeRefresh,
} from "./plugin-runtime-refresh.js";
import {
  runOutsidePreparedModelRuntimePluginGenerationScope,
  scopePreparedModelRuntimeLease as scopeLease,
} from "./prepared-model-runtime-generation-scope.js";
import {
  acquireAgentRunPreparedModelRuntime as acquire,
  acquirePublishedPreparedModelRuntime as acquirePublished,
  beginPreparedModelRuntimePluginDrain as beginDrain,
  loadPublishedGatewayReplyDispatchRuntime as loadDispatch,
  markPreparedModelRuntimeSnapshotsStale as invalidate,
  prepareModelRuntimeSnapshot as prepare,
  refreshPreparedModelRuntimeSnapshots as refresh,
  type PreparedModelRuntimeInput as RuntimeInput,
} from "./prepared-model-runtime.js";
import { acquirePreparedModelRuntimeSnapshotInvocation } from "./prepared-model-runtime.resources.js";
import type { PreparedModelRuntimeLease } from "./prepared-model-runtime.types.js";

const fixture = usePreparedModelRuntimeHarness({ label: "prepared-runtime-plugin-drain" });

async function publishConfigured(config: RuntimeInput["config"] = {}) {
  fixture.mocks.authStorage.getAll.mockReturnValue({});
  fixture.mocks.configuredAgentIds = ["default"];
  await refresh(config, { gatewayLifecycle: true });
  return fixture.agentInput("default", config);
}

it.each(["draining", "replacing"] as const)(
  "keeps an admitted turn on its own generation while plugins are %s",
  async (phase) => {
    const { registry } = createTestPluginRegistry();
    const record = createPluginRecord({
      id: "retained-model",
      status: "loaded",
      generationOverlap: true,
    });
    registry.plugins.push(record);
    const instance = new PluginInstance(record.id, { record, registry });
    fixture.mocks.loadAgentRuntimePluginRegistryHandle.mockReturnValue(registry);
    const configured = await publishConfigured();
    const published = (await loadDispatch({ agentId: "default" }))!;
    const input = {
      ...configured,
      workspaceDir: published.workspaceDir,
    };
    await using parent = scopeLease(await acquire(input));
    const tool = instance.wrap(() => "reply completed");
    const start = createDeferred();
    const pending = parent.run(async () => {
      await start.promise;
      await using nested = scopeLease(
        await acquire(input, {
          ...(phase === "replacing" ? { pluginGeneration: parent.pluginGeneration } : {}),
          deriveRuntimePluginSelections: () => [],
        }),
      );
      expect(nested.snapshot).toBe(parent.snapshot);
      expect(nested.pluginGeneration).toBe(parent.pluginGeneration);
      expect(nested.run(tool)).toBe("reply completed");
      if (phase === "replacing") {
        expect(() => runOutsidePreparedModelRuntimePluginGenerationScope(tool)).toThrow(
          "reloaded or disabled",
        );
        instance.run(() => {
          expect(() => runOutsidePreparedModelRuntimePluginGenerationScope(tool)).toThrow(
            "reloaded or disabled",
          );
        });
      }
      await instance.run(() =>
        expect(
          acquire(
            { ...input, config: { agents: { defaults: { model: "other/model" } } } },
            { pluginGeneration: parent.pluginGeneration },
          ),
        ).rejects.toMatchObject({ admissionBlocked: true }),
      );
      const supplied = acquirePreparedModelRuntimeSnapshotInvocation(parent.snapshot);
      try {
        await parent[Symbol.asyncDispose]();
        expect(() => parent.run(tool)).toThrow("Captured reply runtime lease is closed");
        expect(nested.run(tool)).toBe("reply completed");
        expect(supplied.run(tool)).toBe("reply completed");
      } finally {
        await supplied.release();
      }
      expect(() => supplied.run(tool)).toThrow("Prepared snapshot invocation has been released");
    });
    const release = instance.reserveReplacement();
    const drain = beginDrain();
    try {
      if (phase === "replacing") {
        invalidate(undefined, { waitForReplacement: true });
        instance.quiesce();
      }
      start.resolve();
      await pending;
    } finally {
      drain.release();
      release();
      await parent[Symbol.asyncDispose]();
      await instance.dispose();
    }
  },
);

it("retains callable authority only for the opted-in plugin in a mixed generation", async () => {
  const { registry } = createTestPluginRegistry();
  const createInstance = (generationOverlap: boolean) => {
    const record = createPluginRecord({
      id: generationOverlap ? "overlapping-model" : "ordinary-model",
      status: "loaded",
      generationOverlap,
    });
    registry.plugins.push(record);
    return new PluginInstance(record.id, { record, registry });
  };
  const ordinary = createInstance(false);
  const overlapping = createInstance(true);
  const instances = [ordinary, overlapping];
  fixture.mocks.loadAgentRuntimePluginRegistryHandle.mockReturnValue(registry);
  const input = await publishConfigured();
  const lease = await acquire(input);
  try {
    expect(ordinary.hasRetainedConsumers).toBe(false);
    expect(ordinary.retainedWorkCount).toBe(0);
    expect(overlapping.hasRetainedConsumers).toBe(true);
    for (const instance of instances) {
      const call = instance.wrap(() => instance.pluginId);
      expect(lease.run(call)).toBe(instance.pluginId);
      expect(instance.retainedWorkCount).toBe(1);
      instance.quiesce();
      if (instance === ordinary) {
        expect(() => lease.run(call)).toThrow("reloaded or disabled");
      } else {
        expect(lease.run(call)).toBe(instance.pluginId);
      }
    }
  } finally {
    await lease[Symbol.asyncDispose]();
    for (const instance of instances) {
      expect(instance.hasRetainedConsumers).toBe(false);
      await instance.dispose();
    }
  }
});

function publishHandoverPlugin() {
  const { registry } = createTestPluginRegistry();
  const record = createPluginRecord({ id: "handover-plugin", status: "loaded" });
  registry.plugins.push(record);
  fixture.mocks.loadAgentRuntimePluginRegistryHandle.mockReturnValue(registry);
  return new PluginInstance(record.id, { record, registry });
}

async function startChat(agentId: string, instance: PluginInstance) {
  let lease: PreparedModelRuntimeLease | undefined;
  await loadDispatch({ agentId, onRuntimeLease: (acquired) => (lease = acquired) });
  const turn = createAgentPluginRuntimeRefresh();
  const finish = createDeferred();
  let streaming = false;
  lease!.run(() => instance.run(() => {}));
  return {
    run: <T>(run: () => T) => lease!.run(run),
    reachModelLoop: () =>
      lease!.run(() =>
        turn.run(() => {
          captureAgentPluginRuntimeRefresh().bindConsumer(() => streaming);
          expect(instance.pinnedWorkCount).toBeGreaterThan(0);
          streaming = true;
          return instance.run(() => finish.promise);
        }),
      ),
    async [Symbol.asyncDispose]() {
      streaming = false;
      finish.resolve();
      turn.close();
      await lease![Symbol.asyncDispose]();
    },
  };
}

it("drains prepared hooks while overlapping turns await their own reload", async () => {
  const instance = publishHandoverPlugin();
  const { record, registry } = instance.owner!;
  record.turnHandover = true;
  if (!registry) {
    throw new Error("Missing prepared registry");
  }
  registry.typedHooks.push({
    pluginId: record.id,
    hookName: "agent_end",
    source: "test",
    handler: () => {},
  });
  const input = await publishConfigured();
  await using turns = new AsyncDisposableStack();
  turns.use(await acquire(input));
  const controls = [];
  for (let i = 0; i < 25; i++) {
    const turn = createAgentPluginRuntimeRefresh();
    turns.defer(turn.close);
    controls.push(
      await turn.run(async () => {
        const control = captureAgentPluginRuntimeRefresh();
        control.bindConsumer(() => true);
        turns.use(await acquire(input));
        return control;
      }),
    );
  }
  expect(instance.retainedWorkCount).toBe(26);
  expect(instance.pinnedWorkCount).toBe(0);
  await instance.waitForCurrentWork(AbortSignal.timeout(5_000), { beforeReservation: true });
  const finish = createDeferred();
  const call = instance.run(() => finish.promise);
  const cancel = instance.reserveReplacement();
  try {
    await nextTurn();
    expect(controls.every((control) => control.isPending())).toBe(true);
    expect(instance.ordinaryCallCount).toBe(1);
    expect(instance.retainedWorkCount).toBe(0);
  } finally {
    finish.resolve();
    await call;
    cancel();
  }
  expect(controls.some((control) => control.stopAtStep())).toBe(false);
  expect(instance.retainedWorkCount).toBe(26);
  const retry = instance.reserveReplacement(longRetry);
  try {
    await nextTurn();
    expect(instance.retainedWorkCount).toBe(0);
    expect(controls.every((control) => control.stopAtStep())).toBe(true);
  } finally {
    retry();
  }
});

const longRetry = {
  operationId: "long-retry",
  waitForUsedTurns: true,
  settled: Promise.resolve({ kind: "applied" as const, committed: true, unavailablePluginIds: [] }),
};

it("keeps an admitted tool callable until its turn reaches the handover step", async () => {
  const instance = publishHandoverPlugin();
  instance.owner!.record.turnHandover = true;
  const input = await publishConfigured();
  const turn = createAgentPluginRuntimeRefresh();
  try {
    await turn.run(async () => {
      const control = captureAgentPluginRuntimeRefresh();
      control.bindConsumer(() => true);
      await using lease = await acquire(input);
      lease.run(() => instance.run(() => {}));
      let retryReady = false;
      const waiting = instance
        .waitForCurrentWork(AbortSignal.timeout(5000), { beforeReservation: true })
        .then(() => {
          retryReady = true;
        });
      await nextTurn();
      expect(retryReady).toBe(false);
      const releaseRetry = instance.reserveReplacement(longRetry);
      await nextTurn();
      expect(control.stopAtStep(false)).toBe(false);
      expect(control.stopAtStep(true)).toBe(true);
      releaseRetry();
      const cancel = instance.reserveReplacement();
      try {
        await nextTurn();
        instance.quiesce();
        expect(
          lease.run(() =>
            instance.runToolCallback(instance.owner!.registry!, (admitted) => admitted),
          ),
        ).toBe(true);
        expect(control.stopAtStep()).toBe(true);
      } finally {
        cancel();
        instance.resume();
      }
      await lease[Symbol.asyncDispose]();
      await waiting;
      expect(retryReady).toBe(true);
    });
  } finally {
    turn.close();
  }
});

it("lets overlapping chat turns hand over once the turn that delayed the reload ends", async () => {
  const instance = publishHandoverPlugin();
  const { agentId } = await publishConfigured();
  const first = await startChat(agentId!, instance);
  const firstCall = first.reachModelLoop();
  const waited = instance.waitForCurrentWork(AbortSignal.timeout(5_000));
  await using second = await startChat(agentId!, instance);
  expect(instance.pinnedWorkCount).toBeGreaterThan(0);

  const secondCall = second.reachModelLoop();
  expect(instance.pinnedWorkCount).toBe(0);

  await first[Symbol.asyncDispose]();
  await Promise.all([firstCall, waited]);
  expect(instance.retainedWorkCount).toBeGreaterThan(0);
  expect(instance.pinnedWorkCount).toBe(0);
  await second[Symbol.asyncDispose]();
  await secondCall;
});

it.each([
  { work: "Side chat question", acquireLease: acquirePublished },
  { work: "compaction", acquireLease: acquire },
])("makes an automatic reload wait for a running $work", async ({ acquireLease }) => {
  const instance = publishHandoverPlugin();
  const lease = await acquireLease(await publishConfigured());
  const finish = createDeferred();
  const call = lease.run(() => instance.run(() => finish.promise));
  try {
    expect(instance.pinnedWorkCount).toBeGreaterThan(0);
  } finally {
    finish.resolve();
    await call;
    await lease[Symbol.asyncDispose]();
  }
  expect(instance.pinnedWorkCount).toBe(0);
});

it("forgets finished turns that ran under one long-lived plugin scope", async () => {
  const instance = publishHandoverPlugin();
  const scope = new PluginInvocationScope(instance.owner!.registry!, [instance], {
    retained: true,
  });
  try {
    for (let index = 0; index < 25; index += 1) {
      const turn = createAgentPluginRuntimeRefresh();
      scope.run(() => turn.run(() => captureAgentPluginRuntimeRefresh().bindConsumer(() => true)));
      turn.close();
    }
    expect(Reflect.get(scope, "turns").size).toBe(0);
    expect(scope.canHandOver()).toBe(false);
  } finally {
    scope.release();
    await instance.dispose();
  }
});

it.each([
  { work: "Side chat question", acquireLease: acquirePublished },
  { work: "compaction", acquireLease: acquire },
])(
  "waits for a $work that shares a lease with a turn that can hand over",
  async ({ acquireLease }) => {
    const instance = publishHandoverPlugin();
    const input = await publishConfigured();
    await using chat = await startChat(input.agentId!, instance);
    const chatCall = chat.reachModelLoop();
    expect(instance.pinnedWorkCount).toBe(0);
    const finish = createDeferred();
    const other = createAgentPluginRuntimeRefresh();
    const lease = await chat.run(() => other.run(() => acquireLease(input)));
    const call = chat.run(() =>
      other.run(() => lease.run(() => instance.run(() => finish.promise))),
    );
    try {
      expect(instance.pinnedWorkCount).toBeGreaterThan(0);
    } finally {
      finish.resolve();
      await call;
      await lease[Symbol.asyncDispose]();
      other.close();
    }
    expect(instance.pinnedWorkCount).toBe(0);
    await chat[Symbol.asyncDispose]();
    await chatCall;
  },
);

it.each(["under a live turn's lease", "beside another chat in a common parent scope"])(
  "keeps a Side chat %s pinned between its plugin calls",
  async (place) => {
    const instance = publishHandoverPlugin();
    const input = await publishConfigured();
    const common = new PluginInvocationScope(instance.owner!.registry!, [instance]);
    await using chat = await common.run(() => startChat(input.agentId!, instance));
    const chatCall = chat.reachModelLoop();
    expect(instance.pinnedWorkCount).toBe(0);
    const acquireSideChat = () => acquirePublished(input);
    const sideChat = await (place.startsWith("under")
      ? chat.run(acquireSideChat)
      : common.run(acquireSideChat));
    try {
      sideChat.run(() => instance.run(() => {}));
      expect(instance.pinnedWorkCount).toBeGreaterThan(0);
    } finally {
      await sideChat[Symbol.asyncDispose]();
    }
    expect(instance.pinnedWorkCount).toBe(0);
    await chat[Symbol.asyncDispose]();
    await chatCall;
    common.release();
  },
);

it("keeps held runs in order and lets Stop cancel one while a plugin drains", async () => {
  const input = await publishConfigured();
  const stop = new AbortController();
  const admitted: string[] = [];
  const start = async (name: string, abortSignal?: AbortSignal) => {
    const lease = await acquire(input, { abortSignal });
    admitted.push(name);
    await lease[Symbol.asyncDispose]();
  };
  const drain = beginDrain();
  const first = start("first");
  const stopped = start("stopped", stop.signal);
  const last = start("last");
  try {
    stop.abort();
    await expect(stopped).rejects.toThrow("Operation aborted");
    expect(admitted).toEqual([]);
  } finally {
    drain.release();
    await Promise.allSettled([first, stopped, last]);
  }
  expect(admitted).toEqual(["first", "last"]);
});

it.each(["call", "consumer"] as const)(
  "refuses a model wait from the %s an external reload is draining",
  async (kind) => {
    const input = await publishConfigured();
    const instance = new PluginInstance("reloading-plugin");
    const scope = new PluginInvocationScope(createTestPluginRegistry().registry, [instance], {
      retained: true,
    });
    const start = createDeferred();
    const abort = new AbortController();
    const acquireAfterStart = async () => {
      await start.promise;
      const pending = acquire(input, { abortSignal: abort.signal });
      abort.abort(new Error("Model acquisition waited on its own reload"));
      await using lease = await pending;
      return lease.snapshot;
    };
    const pending = (
      kind === "call" ? instance.run(acquireAfterStart) : scope.run(acquireAfterStart)
    ).catch((error: unknown) => error);
    const release = instance.reserveReplacement();
    const drain = beginDrain();
    try {
      start.resolve();
      expect(await pending).toMatchObject({ admissionBlocked: true });
    } finally {
      drain.release();
      release();
      start.resolve();
      await pending;
      scope.release();
      await instance.dispose();
    }
  },
);

it.each(["model acquisition", "channel reply dispatch"])(
  "lets unrelated admitted %s wait for a plugin drain",
  async (kind) => {
    const input = await publishConfigured();
    const { config } = input;
    const runAcquisition = async () => {
      if (kind === "channel reply dispatch") {
        return (await loadDispatch({ agentId: "default" }))?.config;
      }
      await using lease = await acquire(input);
      return lease.snapshot.config;
    };
    const unrelated = new PluginInstance("unrelated-channel");
    const drain = beginDrain();
    let settled = false;
    const acquisition = unrelated
      .run(runAcquisition)
      .then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      )
      .finally(() => {
        settled = true;
      });
    try {
      const metadata = await prepare(input, { readPublished: true });
      expect(metadata.config).toBe(config);
      expect(settled).toBe(false);
      drain.release();
      expect(await acquisition).toEqual({ value: config });
    } finally {
      drain.release();
      await acquisition;
      await unrelated.dispose();
    }
  },
);

it("lets admitted plugin work join initial model-owner construction", async () => {
  fixture.mocks.authStorage.getAll.mockReturnValue({});
  const input = fixture.agentInput("default", {});
  const started = createDeferred();
  const finish = createDeferred();
  fixture.mocks.prepareStaticCatalog.mockImplementationOnce(async () => {
    started.resolve();
    await finish.promise;
    return { entries: [] };
  });
  const instance = new PluginInstance("fixture");
  const first = acquire(input);
  await started.promise;
  const admitted = instance.run(() => acquire(input));
  try {
    finish.resolve();
    await using firstLease = await first;
    await using admittedLease = await admitted;
    expect(admittedLease.snapshot.pluginRegistry).toBe(firstLease.snapshot.pluginRegistry);
  } finally {
    finish.resolve();
    await instance.dispose();
  }
});
