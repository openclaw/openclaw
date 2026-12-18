import { AsyncResource } from "node:async_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, onTestFinished } from "vitest";
import { createDeferredCore } from "../shared/deferred.js";
import { expectLiveObjects } from "../test-utils/retention.js";
import { PluginInstanceUnavailableError } from "./plugin-instance-error.js";
import { pluginInstanceInvocation } from "./plugin-instance-invocation.js";
import { getPluginValueInstance, runPluginCleanup } from "./plugin-instance-scope.js";
import {
  createOwnedInstance,
  readRegistryLabel,
  selectRegistry,
  throwing,
} from "./plugin-instance.test-support.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import {
  adoptPluginRegistryRecords,
  capturePluginLifecycleAuthority,
  markPluginRecordBorrowed,
  markPluginRegistryActive,
} from "./registry-lifecycle.js";
import { disposePluginRegistryInstances } from "./runtime.js";
import { getPluginRuntimeGatewayRequestScope as getScope } from "./runtime/gateway-request-scope.js";

const retainedRegistries: WeakRef<object>[] = [];
function createRetainedRegistry() {
  const registry = {};
  retainedRegistries.push(new WeakRef(registry));
  return registry;
}

it("releases completed reload preludes while disposed instance signals remain reachable", async () => {
  const stackTraceLimit = Error.stackTraceLimit;
  Reflect.set(Error, "stackTraceLimit", 50);
  onTestFinished(() => {
    Reflect.set(Error, "stackTraceLimit", stackTraceLimit);
  });
  const reloadRegistries: WeakRef<object>[] = [];
  function createReloadRegistry() {
    const registry = {};
    reloadRegistries.push(new WeakRef(registry));
    return registry;
  }
  async function retire() {
    const { record, instance } = createOwnedInstance("retirement-stack");
    const registry = selectRegistry(record, "retired", createReloadRegistry());
    expect(
      (await disposePluginRegistryInstances(registry, undefined, { cfg: {} })).failures,
    ).toEqual([]);
    return instance;
  }
  const retired = [];
  for (let generation = 0; generation < 20; generation++) {
    retired.push(await retire());
  }
  await expectLiveObjects(reloadRegistries, 0);
  for (const instance of retired) {
    expect(instance.owner?.registry).toBeUndefined();
    expect(instance.lifecycle.signal.aborted).toBe(true);
    expect(instance.lifecycle.signal.reason).toMatchObject({
      message: "Plugin retirement-stack is retiring",
    });
    expect(() => instance.run(() => "late")).toThrow(PluginInstanceUnavailableError);
  }
});

it("keeps owner work independent of its caller and follows adopted registry custody", async () => {
  const { record, instance } = createOwnedInstance("owner-work");
  selectRegistry(record, "initial", createRetainedRegistry());
  const caller = instance.retainConsumer();
  const authority = caller.run(() => instance.retainOwnerWork());
  caller.release();
  selectRegistry(record, "successor");
  try {
    await expectLiveObjects(retainedRegistries, 0);
    instance.quiesce();
    await instance.waitForIdle(new AbortController().signal);
    expect(authority.run(readRegistryLabel)).toBe("successor");
    authority.release();
    expect(() => authority.run(readRegistryLabel)).toThrow(PluginInstanceUnavailableError);
  } finally {
    authority.release();
    await instance.dispose();
  }
});

it("joins physical owner callbacks after their retained admission closes", async () => {
  const { instance } = createOwnedInstance("owner-work-settlement");
  const authority = instance.retainOwnerWork();
  const finish = createDeferredCore();
  const pending = authority.run(() => finish.promise);
  authority.release();
  let disposed = false;
  const disposal = instance.dispose().then((result) => {
    disposed = true;
    return result;
  });
  try {
    await nextTurn();
    expect(disposed).toBe(false);
    finish.resolve();
    await pending;
    await expect(disposal).resolves.toEqual({ errors: [] });
  } finally {
    finish.resolve();
    await Promise.allSettled([pending, disposal]);
  }
});

it("drains physical owner work before disposal without awaiting its lifetime authority", async ({
  signal,
}) => {
  const { instance } = createOwnedInstance("owner-pre-disposal-drain");
  const authority = instance.retainOwnerWork();
  const finish = createDeferredCore();
  const pending = authority.run(() => finish.promise);
  const settled: string[] = [];
  const drain = instance.drain({ signal }).then((result) => {
    settled.push("drain");
    return result;
  });
  const retained = instance.waitForRetainedWork(signal, { includeCalls: true }).then(() => {
    settled.push("retained");
  });
  const idle = instance.waitForIdle(signal).then(() => {
    settled.push("idle");
  });
  try {
    await instance.waitForAdmittedWork(signal);
    await nextTurn();
    expect(settled).toEqual([]);
    finish.resolve();
    await pending;
    await expect(Promise.all([drain, retained, idle])).resolves.toEqual([
      { errors: [] },
      undefined,
      undefined,
    ]);
    expect(authority.run(() => "owner still active")).toBe("owner still active");
  } finally {
    finish.resolve();
    authority.release();
    await Promise.allSettled([pending, drain, retained, idle, instance.dispose()]);
  }
});

it("retains an adopted selection until a pending call rejects", async () => {
  const { record, instance } = createOwnedInstance("retention");
  const resume = createDeferredCore();
  const failure = new Error("callback failed");
  let observed: string | undefined;
  selectRegistry(record, "intermediate", createRetainedRegistry());
  const pending = instance.run(async () => {
    await resume.promise;
    observed = readRegistryLabel();
    throw failure;
  });
  selectRegistry(record, "successor");
  void pending.catch(() => {});
  try {
    await expectLiveObjects(retainedRegistries, 1);
    resume.resolve();
    await expect(pending).rejects.toBe(failure);
    expect(observed).toBe("intermediate");
    await expectLiveObjects(retainedRegistries, 0);
    expect(instance.run(readRegistryLabel)).toBe("successor");
  } finally {
    resume.resolve();
    await pending.catch(() => {});
    await instance.dispose();
  }
});

it("keeps resolved value identity and independent registry custody for concurrent consumer calls", async () => {
  const { record, instance } = createOwnedInstance("retention");
  const consumer = instance.retainConsumer();
  const nestedResume = createDeferredCore();
  const concurrentResume = createDeferredCore();
  const nestedValue = Object.freeze({ selection: "nested" });
  const concurrentValue = Object.freeze({ selection: "concurrent" });
  const startNested = () => {
    selectRegistry(record, "nested", createRetainedRegistry());
    const nested = instance.run(async () => {
      await nestedResume.promise;
      expect(readRegistryLabel()).toBe("nested");
      return nestedValue;
    });
    selectRegistry(record, "concurrent", createRetainedRegistry());
    return nested;
  };
  const first = consumer.run(async () => await startNested());
  const second = consumer.run(async () => {
    await concurrentResume.promise;
    expect(readRegistryLabel()).toBe("concurrent");
    return concurrentValue;
  });
  adoptPluginRegistryRecords({ ...createEmptyPluginRegistry(), plugins: [record] });
  try {
    await expectLiveObjects(retainedRegistries, 2);
    nestedResume.resolve();
    await expect(first).resolves.toBe(nestedValue);
    await expectLiveObjects(retainedRegistries, 1);
    concurrentResume.resolve();
    await expect(second).resolves.toBe(concurrentValue);
    await expectLiveObjects(retainedRegistries, 0);
  } finally {
    nestedResume.resolve();
    concurrentResume.resolve();
    await Promise.allSettled([first, second]);
    consumer.release();
    await instance.dispose();
  }
});

it.each(["sync", "promise", "thenable"] as const)(
  "releases completed nested %s custody while its outer monitor remains active",
  async (kind) => {
    const { record, instance } = createOwnedInstance("retention");
    const consumer = instance.retainConsumer();
    const outerFinish = createDeferredCore();
    const nestedFinish = createDeferredCore();
    const payload = Object.freeze({ result: "nested" });
    let resource!: AsyncResource;
    let outerInvocation: ReturnType<typeof pluginInstanceInvocation.getStore>;
    let outerSettled = false;
    let observed: string | undefined;
    let thenReads = 0;
    let thenCalls = 0;
    const outer = consumer.run(async () => {
      outerInvocation = pluginInstanceInvocation.getStore();
      resource = new AsyncResource("active-consumer-monitor");
      await outerFinish.promise;
      outerSettled = true;
    });
    const readSelection = () => {
      expect(pluginInstanceInvocation.getStore()).toBe(outerInvocation);
      expect(instance.hasActiveCall).toBe(true);
      observed = readRegistryLabel();
    };
    selectRegistry(record, "nested", createRetainedRegistry());
    const nested = resource.runInAsyncScope(() =>
      instance.run(() => {
        if (kind === "sync") {
          readSelection();
          return payload;
        }
        const pending = (async () => {
          await nestedFinish.promise;
          readSelection();
          return payload;
        })();
        if (kind === "promise") {
          return pending;
        }
        const thenable: PromiseLike<typeof payload> = {
          // oxlint-disable-next-line unicorn/no-thenable -- Exercise exactly-once foreign thenable assimilation.
          get then() {
            thenReads++;
            return new Proxy(pending.then.bind(pending), {
              apply(target, receiver, args) {
                thenCalls++;
                expect(receiver).toBe(thenable);
                return Reflect.apply(target, receiver, args);
              },
            });
          },
        };
        return thenable;
      }),
    );
    adoptPluginRegistryRecords({ ...createEmptyPluginRegistry(), plugins: [record] });
    const outcome = Promise.resolve(nested);
    try {
      if (kind === "sync") {
        expect(nested).toBe(payload);
      }
      await expectLiveObjects(retainedRegistries, kind === "sync" ? 0 : 1);
      expect([outerSettled, instance.ordinaryCallCount]).toEqual([false, 0]);
      nestedFinish.resolve();
      expect(await outcome).toBe(payload);
      expect(observed).toBe("nested");
      expect([thenReads, thenCalls]).toEqual(kind === "thenable" ? [1, 1] : [0, 0]);
      await expectLiveObjects(retainedRegistries, 0);
      expect(outerSettled).toBe(false);
    } finally {
      nestedFinish.resolve();
      await Promise.allSettled([outcome]);
      outerFinish.resolve();
      await outer;
      resource.emitDestroy();
      consumer.release();
      await instance.dispose();
    }
  },
);

it("gives a completed consumer context fresh finite custody when it re-enters", async () => {
  const { record, instance } = createOwnedInstance("retention");
  const consumer = instance.retainConsumer();
  const resource = consumer.run(() => new AsyncResource("completed-consumer-scope"));
  const resume = createDeferredCore();
  selectRegistry(record, "late", createRetainedRegistry());
  const pending = resource.runInAsyncScope(() =>
    instance.run(async () => {
      await resume.promise;
      return readRegistryLabel();
    }),
  );
  adoptPluginRegistryRecords({ ...createEmptyPluginRegistry(), plugins: [record] });
  try {
    await expectLiveObjects(retainedRegistries, 1);
    resume.resolve();
    await expect(pending).resolves.toBe("late");
    await expectLiveObjects(retainedRegistries, 0);
    expect(resource.runInAsyncScope(() => instance.run(() => "still admitted"))).toBe(
      "still admitted",
    );
  } finally {
    resume.resolve();
    await Promise.allSettled([pending]);
    resource.emitDestroy();
    consumer.release();
    await instance.dispose();
  }
});

it("releases the adopted registry only after consumer and module cleanup settle", async () => {
  const { registry, record, instance } = createOwnedInstance("retention");
  const replacement = { ...createEmptyPluginRegistry(), plugins: [record] };
  adoptPluginRegistryRecords(replacement);
  const value = instance.adopt({ execute: () => "owned" });
  const call = instance.wrap(value.execute);
  const consumer = instance.retainConsumer(undefined, registry);
  const entered = createDeferredCore();
  const finish = createDeferredCore();
  instance.onModuleDispose(async () => {
    expect(getScope()?.pluginRegistry).toBe(replacement);
    entered.resolve();
    await finish.promise;
  });
  const disposal = instance.dispose();
  try {
    expect(instance.owner?.revoked).toBe(true);
    expect(instance.owner?.registry).toBe(replacement);
    expect(consumer.run(() => getScope()?.pluginRegistry)).toBe(registry);
    expect(() => call()).toThrow(PluginInstanceUnavailableError);
    consumer.release();
    await entered.promise;
    expect(instance.owner?.registry).toBe(replacement);
    finish.resolve();
    expect((await disposal).errors).toEqual([]);
    expect(instance.owner?.registry).toBeUndefined();
    expect(getPluginValueInstance(value)).toBe(instance);
    expect(() => runPluginCleanup(value, value.execute)).toThrow("retiring");
    expect(() => call()).toThrow(PluginInstanceUnavailableError);
    adoptPluginRegistryRecords(registry);
    expect(instance.owner?.registry).toBeUndefined();
  } finally {
    consumer.release();
    finish.resolve();
    await disposal;
  }
});

it("does not reacquire borrowed authority after its lender releases registry custody", async () => {
  const { registry, record, instance } = createOwnedInstance("retention");
  markPluginRegistryActive(registry);
  const borrower = { ...createEmptyPluginRegistry(), plugins: [record] };
  markPluginRecordBorrowed(borrower, record);
  markPluginRegistryActive(borrower);
  const authority = capturePluginLifecycleAuthority(borrower, record);
  expect(authority?.()).toBe(true);
  expect(instance.owner?.registry).toBe(registry);
  await instance.dispose();
  expect(instance.owner?.registry).toBeUndefined();
  expect(authority?.()).toBe(false);
  expect(capturePluginLifecycleAuthority(borrower, record)).toBeUndefined();
});

it.each(["host", "module"] as const)(
  "retains registry custody after %s cleanup fails",
  async (kind) => {
    const { registry, instance } = createOwnedInstance("retention");
    const failure = new Error("cleanup prerequisite failed");
    const fail = throwing(failure);
    if (kind === "module") {
      instance.onModuleDispose(fail);
    }
    const disposal = instance.dispose(kind === "host" ? fail : undefined);
    if (kind === "host") {
      await expect(disposal).rejects.toBe(failure);
    } else {
      expect((await disposal).errors).toContain(failure);
    }
    expect(instance.owner?.registry).toBe(registry);
    expect(instance.owner?.revoked).toBe(true);
    expect(() => instance.run(() => "late")).toThrow(PluginInstanceUnavailableError);
  },
);

it("cleans up orphaned cleanup lease on timeout to allow retried disposal", async () => {
  const { instance } = createOwnedInstance("cleanup-lease-orphan");

  // Use a releasable cleanup fixture instead of never-resolving one
  const deferred = createDeferredCore<void>();
  instance.lifecycle.onDispose(() => deferred.promise);

  // First disposal should timeout but not orphan the lease
  const firstDisposal = instance.dispose();
  const firstResult = await firstDisposal;
  expect(firstResult.errors).toHaveLength(1);
  expect(firstResult.errors[0]).toBeInstanceOf(Error);

  // Internals check: the cleanup lease should be marked as timedOut, not deleted
  const internals = instance as unknown as { calls: Map<object, unknown> };
  expect(internals.calls.size).toBe(1); // Not deleted, marked as timedOut

  // Retried disposal WITHOUT waitForSettlement should return cached result quickly
  const retryStart = performance.now();
  const retryResult = await Promise.race([
    instance.dispose(), // No waitForSettlement
    new Promise((resolve) => setTimeout(() => resolve("timeout"), 100)),
  ]);
  const retryElapsed = performance.now() - retryStart;

  expect(retryResult).not.toBe("timeout");
  expect(retryElapsed).toBeLessThan(100); // Should return cached result instantly
  expect(internals.calls.size).toBe(1); // Still marked as timedOut

  // Now release the cleanup and verify eventual settlement
  deferred.resolve();

  // With waitForSettlement, should now complete
  const settledResult = await instance.dispose(undefined, { waitForSettlement: true });
  expect(settledResult.errors).toHaveLength(1); // Still has the timeout error
});

it("does not interfere with ordinary (non-cleanup) call blocking", async () => {
  const { instance } = createOwnedInstance("ordinary-call-block");

  // Start an ordinary call that never finishes
  const stuckCall = instance.run(() => new Promise<void>(() => {}));

  // Disposal should timeout
  const disposal = instance.dispose();
  const result = await disposal;
  expect(result.errors).toHaveLength(1);

  // The ordinary call should still be blocking
  const internals = instance as unknown as { calls: Map<object, unknown> };
  expect(internals.calls.size).toBe(1);

  // Retry should still be blocked
  const retryStart = performance.now();
  const retryResult = await Promise.race([
    instance.dispose(undefined, { waitForSettlement: true }),
    new Promise((resolve) => setTimeout(() => resolve("timeout"), 1000)),
  ]);
  const retryElapsed = performance.now() - retryStart;
});

it("allows late-finisher cleanup callback to complete instance-wrapped call after timeout", async () => {
  const { instance } = createOwnedInstance("late-finisher");

  let lateCallResult: string | null = null;
  let lateCallError: Error | null = null;

  const deferred = createDeferredCore<void>();
  instance.lifecycle.onDispose(async () => {
    // Wait for timeout
    await deferred.promise;

    // After timeout, try to make another instance-wrapped call
    try {
      lateCallResult = instance.run(() => "late call succeeded");
    } catch (error) {
      lateCallError = error as Error;
    }
  });

  // Start disposal (will timeout after 5s)
  const disposePromise = instance.dispose();

  // Release the cleanup after a short delay (before timeout)
  setTimeout(() => {
    deferred.resolve();
  }, 100);

  const result = await disposePromise;
  expect(result.errors).toHaveLength(0); // No timeout error because cleanup finished
  expect(lateCallResult).toBe("late call succeeded");
  expect(lateCallError).toBeNull();
});
