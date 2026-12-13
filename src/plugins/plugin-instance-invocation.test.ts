import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferredCore } from "../shared/deferred.js";
import { getCurrentPluginMetadataSnapshot } from "./current-plugin-metadata-snapshot.js";
import {
  bindPluginMetadataSnapshotCache,
  createPluginCache,
  getScopedPluginCache,
} from "./plugin-cache.js";
import { pluginInstanceInvocation, runCliPluginInspection } from "./plugin-instance-invocation.js";
import { createOwnedTestInstance, createTestInstance } from "./plugin-instance.test-support.js";
import { createPluginMetadataSnapshotFixture } from "./plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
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
      // The command reports its timeout without the returned promise settling.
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
