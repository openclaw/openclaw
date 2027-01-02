import { setTimeout } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  createMainThreadStallMonitor,
  getMainThreadTaskName,
  runWithMainThreadTask,
} from "../infra/main-thread-stall.js";
import { waitUntilAbort } from "../plugin-sdk/channel-lifecycle.core.js";
import { createDeferredCore } from "../shared/deferred.js";
import { getCurrentPluginMetadataSnapshot } from "./current-plugin-metadata-snapshot.js";
import {
  bindPluginMetadataSnapshotCache,
  createPluginCache,
  getScopedPluginCache,
} from "./plugin-cache.js";
import { PluginInstanceUnavailableError } from "./plugin-instance-error.js";
import { pluginInstanceInvocation, runCliPluginInspection } from "./plugin-instance-invocation.js";
import {
  createOwnedInstance,
  createOwnedTestInstance,
  createTestInstance,
} from "./plugin-instance.test-support.js";
import { createPluginMetadataSnapshotFixture } from "./plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import { capturePluginLifecycleAuthority, markPluginRegistryActive } from "./registry-lifecycle.js";
import {
  getPluginRuntimeGatewayRequestScope as getScope,
  withPluginRuntimeGatewayRequestScope,
} from "./runtime/gateway-request-scope.js";
import { withPluginRuntimeGenerationScope } from "./runtime/generation-scope.js";
import { getPluginRuntimeGenerationRegistry } from "./runtime/generation-state.js";

it.each(["ordinary", "consumer"] as const)(
  "admits a %s callback in one independent frame and retains its closure fence",
  async (kind) => {
    const instance = createOwnedTestInstance("paired-scope");
    const consumer = kind === "consumer" ? instance.retainConsumer() : undefined;
    onTestFinished(() => consumer?.release());
    let retained: (() => void) | undefined;
    let outer: ReturnType<typeof getScope>;
    let calls = 0;
    const hook = (consumer ?? instance).wrap((callback: () => void) => {
      outer = getScope();
      retained = callback;
      callback();
      expect(getScope()).toBe(outer);
    });
    hook(() => {
      calls++;
      const scope = getScope();
      expect(scope?.pluginId).toBe(instance.pluginId);
      expect(scope).not.toBe(outer);
    });
    expect(getScope()).toBeUndefined();
    if (consumer) {
      consumer.release();
      expect(instance.run(() => "still open")).toBe("still open");
    } else {
      await instance.dispose();
    }
    expect(() => retained!()).toThrow(consumer ? "consumer is closed" : "reloaded or disabled");
    expect(calls).toBe(1);
  },
);

it("names the plugin instead of the Gateway task that loaded it", async () => {
  let now = 0;
  const monitor = createMainThreadStallMonitor(() => now);
  onTestFinished(() => monitor.stop());
  const instance = createOwnedTestInstance("synthetic-poller");
  await runWithMainThreadTask("scheduler:config", () =>
    instance.run(async () => {
      now += 300;
      await setTimeout(1);
      expect(getMainThreadTaskName()).toBe("plugin:synthetic-poller");
    }),
  );
  expect(monitor.drain().stalls).toMatchObject([
    { task: "plugin:synthetic-poller", elapsedMs: 300 },
  ]);
});

it("keeps abort cleanup in its admitted call while the instance is quiesced", async () => {
  const { instance, record, registry } = createOwnedInstance("abort-cleanup");
  markPluginRegistryActive(registry);
  const abort = new AbortController();
  const finishCleanup = createDeferredCore();
  const events: string[] = [];
  let authority: ReturnType<typeof capturePluginLifecycleAuthority>;
  let settled = false;
  let pending: Promise<void> | undefined;
  try {
    pending = instance
      .run(() => {
        const call = pluginInstanceInvocation.getStore();
        expect(call?.instance).toBe(instance);
        authority = capturePluginLifecycleAuthority(registry, record, { admittedRuntime: true });
        expect(authority?.()).toBe(true);
        return waitUntilAbort(abort.signal, async () => {
          expect(pluginInstanceInvocation.getStore()).toBe(call);
          expect(authority?.()).toBe(true);
          events.push("cleanup-start");
          await finishCleanup.promise;
          expect(pluginInstanceInvocation.getStore()).toBe(call);
          expect(authority?.()).toBe(true);
          events.push("cleanup-end");
        });
      })
      .finally(() => {
        settled = true;
      });
    void pending.catch(() => {});
    instance.quiesce();
    expect(authority?.()).toBe(false);
    expect(() => instance.run(() => "fresh call")).toThrow(PluginInstanceUnavailableError);
    expect(pluginInstanceInvocation.getStore()).toBeUndefined();
    abort.abort();
    expect(events).toEqual(["cleanup-start"]);
    expect(settled).toBe(false);
    finishCleanup.resolve();
    await pending;
    expect(events).toEqual(["cleanup-start", "cleanup-end"]);
    await instance.dispose();
    expect(authority?.()).toBe(false);
    expect(() => instance.run(() => "late call")).toThrow(PluginInstanceUnavailableError);
  } finally {
    abort.abort();
    finishCleanup.resolve();
    await Promise.allSettled(pending ? [pending] : []);
    await instance.dispose();
  }
});

it("expires only the CLI inspection and still joins and reports actual cleanup", async () => {
  const instance = createOwnedTestInstance("cli-inspection");
  const resume = createDeferredCore();
  const cleanupStarted = createDeferredCore();
  const finishCleanup = createDeferredCore();
  const failure = new Error("real cleanup failure");
  const otherCall = createDeferredCore();
  const cleanup = vi.fn(async () => {
    cleanupStarted.resolve();
    await finishCleanup.promise;
    throw failure;
  });
  instance.lifecycle.onDispose(cleanup);
  const moduleCleanup = vi.fn();
  instance.onModuleDispose(moduleCleanup);
  const suppressed = vi.fn();
  const callback = instance.wrap(async () => {
    await resume.promise;
    expect(instance.hasActiveCall).toBe(false);
    expect(() => instance.run(suppressed)).toThrow("reloaded or disabled");
    expect(() => instance.lifecycle.runInBackgroundContext(suppressed)).toThrow(
      "reloaded or disabled",
    );
    throw new Error("late plugin rejection");
  });
  let raw: Promise<unknown> | undefined;
  const other = instance.run(() => otherCall.promise);
  try {
    const report = await runCliPluginInspection(instance, async (expire) => {
      raw = callback();
      await Promise.resolve();
      expire();
      return "timed out";
    });
    expect(report).toBe("timed out");
    expect(instance.ordinaryCallCount).toBe(1);
    expect(instance.run(() => "still open")).toBe("still open");
    const late = expect(raw).rejects.toThrow("late plugin rejection");
    resume.resolve();
    await late;
    expect(suppressed).not.toHaveBeenCalled();
    const closed = instance.dispose(undefined, { waitForSettlement: true });
    expect(cleanup).not.toHaveBeenCalled();
    otherCall.resolve();
    await cleanupStarted.promise;
    expect(moduleCleanup).not.toHaveBeenCalled();
    finishCleanup.resolve();
    await expect(closed).resolves.toEqual({ errors: [failure] });
    expect(moduleCleanup).toHaveBeenCalledOnce();
  } finally {
    resume.resolve();
    finishCleanup.resolve();
    otherCall.resolve();
    await other;
  }
});

it("preserves Gateway and generation context through invocation exit and rejection", async () => {
  const instance = createOwnedTestInstance("paired-scope");
  const unowned = createTestInstance("unowned-scope");
  const parent = { isWebchatConnect: () => false, revalidate: async () => {} };
  const generation = {
    metadataSnapshot: createPluginMetadataSnapshotFixture(),
    pluginRegistry: createEmptyPluginRegistry(),
  };
  const cache = createPluginCache();
  bindPluginMetadataSnapshotCache(generation.metadataSnapshot, cache);
  const expectGeneration = () => {
    expect(getCurrentPluginMetadataSnapshot()).toBe(generation.metadataSnapshot);
    expect(getScopedPluginCache()).toBe(cache);
    expect(getPluginRuntimeGenerationRegistry()).toBe(generation.pluginRegistry);
  };
  const expectContext = (
    call: ReturnType<typeof pluginInstanceInvocation.getStore>,
    gateway: ReturnType<typeof getScope>,
  ) => {
    expect(pluginInstanceInvocation.getStore()).toBe(call);
    expect(getScope()).toBe(gateway);
    expectGeneration();
  };
  await withPluginRuntimeGenerationScope(generation, () =>
    withPluginRuntimeGatewayRequestScope(parent, () =>
      instance.run(async () => {
        const call = pluginInstanceInvocation.getStore();
        const gateway = getScope()!;
        expect(call?.instance).toBe(instance);
        expect(gateway.revalidate).toBe(parent.revalidate);
        expectGeneration();
        const explicit = { ...gateway, pluginSource: "explicit-child" };
        await withPluginRuntimeGatewayRequestScope(explicit, async () => {
          await Promise.resolve();
          expectContext(call, explicit);
        });
        expect(getScope()).toBe(gateway);
        const failure = new Error("cleanup fixture");
        await expect(
          pluginInstanceInvocation.exit(async () => {
            expectContext(undefined, gateway);
            await unowned.run(async () => {
              await Promise.resolve();
              expect(pluginInstanceInvocation.getStore()?.instance).toBe(unowned);
              expect(getScope()).toBe(gateway);
              expectGeneration();
            });
            expectContext(undefined, gateway);
            throw failure;
          }),
        ).rejects.toBe(failure);
        expectContext(call, gateway);
      }),
    ),
  );
  expect(pluginInstanceInvocation.getStore()).toBeUndefined();
  expect(getScope()).toBeUndefined();
  expect(getScopedPluginCache()).toBeUndefined();
  expect(getPluginRuntimeGenerationRegistry()).toBeUndefined();
});

it("isolates mutable sibling Gateway views when the admitted instance token is unchanged", async () => {
  const instance = createOwnedTestInstance("paired-scope");
  const other = createOwnedTestInstance("other-scope");
  await instance.run(async () => {
    const call = pluginInstanceInvocation.getStore();
    const parent = getScope()!;
    const originalSource = parent.pluginSource;
    const children = await Promise.all(
      ["left", "right"].map((source) =>
        instance.run(async () => {
          const child = getScope()!;
          expect(child).not.toBe(parent);
          expect(pluginInstanceInvocation.getStore()).toBe(call);
          child.pluginSource = source;
          await Promise.resolve();
          expect(getScope()).toBe(child);
          expect(child.pluginSource).toBe(source);
          expect(parent.pluginSource).toBe(originalSource);
          await other.run(async () => {
            await Promise.resolve();
            expect(pluginInstanceInvocation.getStore()?.instance).toBe(other);
            expect(getScope()?.pluginId).toBe(other.pluginId);
            expect(getScope()?.pluginRegistry).not.toBe(child.pluginRegistry);
          });
          expect(pluginInstanceInvocation.getStore()).toBe(call);
          expect(getScope()).toBe(child);
          return child;
        }),
      ),
    );
    expect(children[0]).not.toBe(children[1]);
    expect(pluginInstanceInvocation.getStore()).toBe(call);
    expect(getScope()).toBe(parent);
  });
});

it("shares one invocation facade and Gateway view across same-version module reloads", async () => {
  const instance = createOwnedTestInstance("paired-scope");
  try {
    await instance.run(async () => {
      const call = pluginInstanceInvocation.getStore();
      const gateway = getScope();
      vi.resetModules();
      const duplicateInvocation = await import("./plugin-instance-invocation.js");
      const duplicateGateway = await import("./runtime/gateway-request-scope.js");
      expect(duplicateInvocation.pluginInstanceInvocation).toBe(pluginInstanceInvocation);
      expect(duplicateInvocation.pluginInstanceInvocation.getStore()).toBe(call);
      expect(duplicateGateway.getPluginRuntimeGatewayRequestScope()).toBe(gateway);
    });
  } finally {
    await instance.dispose();
    vi.resetModules();
  }
});
