import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { execNodeEvalSync } from "../test-utils/node-process.js";
import { runWithAsyncWorkResources, runWithTrackedCancellation } from "./async-work-resources.js";
import {
  AsyncWorkScope,
  captureAsyncWorkTracker,
  getAsyncWorkSignal,
  isAsyncWorkScopeActiveHere,
  runOutsideRetiredAsyncWorkScope,
  trackAsyncWork,
} from "./async-work-scope.js";
import { createDeferredCore, type Deferred } from "./deferred.js";
import { resolveGlobalSingleton } from "./global-singleton.js";

const scopes: AsyncWorkScope[] = [];
const gates: Deferred[] = [];
const background: Promise<unknown>[] = [];
const cleanups: (() => void)[] = [];
afterEach(async () => {
  gates.splice(0).forEach((gate) => gate.resolve());
  while (background.length || scopes.length) {
    await Promise.allSettled(background.splice(0));
    await Promise.all(scopes.splice(0).map((scope) => scope.drain()));
  }
  cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.restoreAllMocks();
});
function keep<T>(collection: T[], value: T): T {
  collection.push(value);
  return value;
}
const makeScope = () => keep(scopes, new AsyncWorkScope());
const makeGate = () => keep(gates, createDeferredCore());
const makeHeldScope = () => ({ scope: makeScope(), gate: makeGate() });
function own<T>(promise: Promise<T>): Promise<T> {
  void promise.catch(() => {});
  background.push(promise);
  return promise;
}
function expectContext(signal: AbortSignal | undefined, ...active: [AsyncWorkScope, boolean][]) {
  expect(getAsyncWorkSignal()).toBe(signal);
  for (const [scope, expected] of active) {
    expect(isAsyncWorkScopeActiveHere(scope)).toBe(expected);
  }
}
async function expectClosed(track: typeof trackAsyncWork) {
  const late = vi.fn();
  await expect(track(late)).rejects.toThrow("Async work scope is closed");
  expect(late).not.toHaveBeenCalled();
}
async function releaseHeld(
  closing: Promise<unknown>,
  gate: Deferred,
  ...work: (Promise<unknown> | undefined)[]
) {
  const pending = Symbol("pending");
  await expect(Promise.race([closing, nextTurn().then(() => pending)])).resolves.toBe(pending);
  gate.resolve();
  await Promise.all([closing, ...work]);
}
const carrier = resolveGlobalSingleton(
  Symbol.for("openclaw.asyncWorkScope"),
  () => new AsyncLocalStorage<AsyncWorkScope>(),
);

it("exposes an already-aborted signal when first read after drain", async () => {
  const scope = makeScope();
  await scope.drain();
  const signal = scope.signal;
  expect(signal.aborted).toBe(true);
  expect(signal.reason).toMatchObject({ name: "AbortError" });
  expect(scope.signal).toBe(signal);
});

it.each([false, true])("restores synchronous context (throws=%s)", async (throws) => {
  const scope = makeScope();
  const caller = new AsyncLocalStorage<string>();
  cleanups.push(() => caller.disable());
  const failure = new Error("scope callback failed");
  const readThen = vi.fn(() => {
    throw new Error("Caller owns thenable inspection");
  });
  const thenable = {
    // oxlint-disable-next-line unicorn/no-thenable -- Synchronous entry must not inspect the result.
    get then() {
      return readThen();
    },
  };
  caller.run("caller", () => {
    const invoke = vi.fn(() =>
      scope.run(() => {
        expectContext(scope.signal, [scope, true]);
        caller.enterWith("scope continuation");
        if (throws) {
          throw failure;
        }
        return thenable;
      }),
    );
    if (throws) {
      expect(invoke).toThrow();
      expect(invoke.mock.results[0]?.value).toBe(failure);
    } else {
      expect(invoke() === thenable).toBe(true);
    }
    expect(caller.getStore()).toBe("caller");
    expectContext(undefined, [scope, false]);
  });
  await scope.drain();
  expect(readThen).not.toHaveBeenCalled();
});

it.each([false, true])(
  "keeps cancellation and accepted work after foreground settlement (fails=%s)",
  async (fails) => {
    const { scope: owner, gate: finishWork } = makeHeldScope();
    const requester = new AbortController();
    const failure = new Error("foreground failed");
    let operationSignal: AbortSignal | undefined;
    let workSignal: AbortSignal | undefined;
    const result = owner.run(() =>
      runWithTrackedCancellation(requester.signal, (signal) => {
        operationSignal = signal;
        workSignal = getAsyncWorkSignal();
        void trackAsyncWork(() => finishWork.promise);
        if (fails) {
          throw failure;
        }
        return "accepted";
      }),
    );
    if (fails) {
      await expect(result).rejects.toBe(failure);
    } else {
      expect(await result).toBe("accepted");
    }
    expect(owner.hasPendingWork).toBe(true);
    expect(workSignal?.aborted).toBe(false);
    const cancelReason = new Error("requester cancelled");
    requester.abort(cancelReason);
    expect(operationSignal?.reason).toBe(cancelReason);
    const closeReason = new Error("owner closing");
    owner.beginClose(closeReason);
    expect(workSignal?.reason).toBe(closeReason);
    expect(owner.hasPendingWork).toBe(true);
    finishWork.resolve();
    await owner.drain();
    expect(owner.hasPendingWork).toBe(false);
  },
);

it.each(["released caller", "released helper"])(
  "joins work across the shipped scope carrier with a %s",
  async (direction) => {
    const { scope, gate: finish } = makeHeldScope();
    const work =
      direction === "released caller"
        ? carrier.run(scope, () => trackAsyncWork(() => finish.promise))
        : scope.run(() => carrier.getStore()!.track(() => finish.promise));
    await releaseHeld(own(scope.drain()), finish, work);
  },
);

it("does not inherit scope ancestry through a released detach helper", async () => {
  const [owner, detached] = [makeScope(), makeScope()];
  await owner.track(() =>
    carrier.exit(() => {
      expect(isAsyncWorkScopeActiveHere(owner)).toBe(false);
      return detached.track(() => expectContext(detached.signal, [owner, false], [detached, true]));
    }),
  );
});

it("excludes newly admitted disposal work while another owner enters its next phase", async () => {
  const [first, second] = [makeScope(), makeScope()];
  const [finishAbort, finishDisposal, disposalStarted] = [makeGate(), makeGate(), makeGate()];
  let disposing = false;
  const events: string[] = [];
  const abortWork = first.track(() => finishAbort.promise);
  const selectScopes = () => (disposing ? [second] : [first, second]);
  const disposal = own(
    AsyncWorkScope.runWhenAllIdle(selectScopes, () =>
      first.track(async () => {
        disposing = true;
        disposalStarted.resolve();
        await finishDisposal.promise;
        events.push("disposed");
      }),
    ),
  );
  const nextPhase = own(
    AsyncWorkScope.runWhenAllIdle(selectScopes, () => second.track(() => events.push("second"))),
  );
  finishAbort.resolve();
  await disposalStarted.promise;
  await nextTurn();
  expect(events).toEqual(["second"]);
  finishDisposal.resolve();
  await Promise.all([abortWork, disposal, nextPhase]);
});

it.each([false, true])(
  "joins synchronous descendants without duplicate pending work (settled=%s)",
  async (settled) => {
    const { scope, gate } = makeHeldScope();
    if (settled) {
      void own(scope.track(() => undefined));
    }
    const deferreds = vi.spyOn(
      Promise as PromiseConstructor & { withResolvers: typeof createDeferredCore },
      "withResolvers",
    );
    let child: Promise<void> | undefined;
    const closing = scope.run(() => {
      const drain = own(scope.drain());
      child = trackAsyncWork(() =>
        scope.run(() => {
          expect(getAsyncWorkSignal()).toBe(scope.signal);
          return gate.promise;
        }),
      );
      return drain;
    });
    const created = deferreds.mock.calls.length;
    deferreds.mockRestore();
    expect(scope.signal.aborted).toBe(true);
    expect(getAsyncWorkSignal()).toBeUndefined();
    await releaseHeld(closing, gate, child);
    const late = vi.fn();
    expect(() => scope.run(late)).toThrow("Async work scope is closed");
    expect(late).not.toHaveBeenCalled();
    expect(created).toBe(settled ? 1 : 2);
  },
);

it("settles work for cleanup without closing its captured tracker, then fences final drain", async () => {
  const scope = makeScope();
  const track = await scope.track(captureAsyncWorkTracker);
  scope.beginClose();
  const cleanup = vi.fn(() => Promise.resolve());
  await scope.runWhenIdle(() => {
    expect(getAsyncWorkSignal()).toBe(scope.signal);
    return track(cleanup);
  });
  expect(cleanup).toHaveBeenCalledOnce();
  const drained = scope.drain();
  await expectClosed(track);
  await drained;
});

it.each([true, false])(
  "captures work ownership without copying caller context (owned=%s)",
  async (owned) => {
    const [owner, caller] = [makeScope(), makeScope()];
    const authorization = new AsyncLocalStorage<string>();
    cleanups.push(() => authorization.disable());
    const gate = makeGate();
    const track = owned
      ? await authorization.run("requested", () => owner.track(captureAsyncWorkTracker))
      : captureAsyncWorkTracker();
    let producer: Promise<void> | undefined;
    let descendant: Promise<void> | undefined;
    await authorization.run("invoker", () =>
      caller.track(() => {
        expectContext(caller.signal, [caller, true], [owner, false]);
        producer = track(async () => {
          expect(authorization.getStore()).toBe("invoker");
          expectContext(owned ? owner.signal : undefined, [owner, owned], [caller, owned]);
          await Promise.resolve();
          if (owned) {
            await caller.track(() => expectContext(caller.signal, [owner, true]));
            expect(getAsyncWorkSignal()).toBe(owner.signal);
          }
          descendant = own(trackAsyncWork(() => gate.promise));
        });
      }),
    );
    expectContext(undefined, [caller, false], [owner, false]);
    await producer;
    await caller.drain();
    expect(owner.signal.aborted).toBe(false);
    expect(owner.hasPendingWork).toBe(owned);
    const closing = own(owned ? owner.drain() : descendant!);
    await releaseHeld(closing, gate, descendant);
    if (owned) {
      await expectClosed(track);
    }
  },
);

it("rejects a late async continuation before invoking its producer", async () => {
  const { scope, gate } = makeHeldScope();
  const producer = vi.fn();
  let continuation: Promise<unknown> | undefined;
  await scope.track(() => {
    continuation = gate.promise.then(() => trackAsyncWork(producer));
  });
  await scope.drain();
  gate.resolve();
  await expect(continuation).rejects.toThrow("Async work scope is closed");
  expect(producer).not.toHaveBeenCalled();
});

describe("async work resources", () => {
  it("releases settled results and producer data while accepted work remains", () => {
    const output = execNodeEvalSync(
      `import assert from "node:assert/strict";
       import { setImmediate as nextTurn } from "node:timers/promises";
       import { forceFullGc } from ${JSON.stringify(new URL("../test-utils/retention.ts", import.meta.url).href)};
       import { runWithAsyncWorkResources, runWithTrackedCancellation } from ${JSON.stringify(new URL("./async-work-resources.ts", import.meta.url).href)};
       import { AsyncWorkScope, trackAsyncWork } from ${JSON.stringify(new URL("./async-work-scope.ts", import.meta.url).href)};

       function createForegroundProducer(pendingWork) {
         const input = { text: "synthetic transcript text" };
         return {
           input: new WeakRef(input),
           run: () => {
             void trackAsyncWork(pendingWork);
             return { messagesSnapshot: [{ text: input.text }] };
           },
         };
       }

       async function completeForeground(mode, owner, signal, pendingWork, release) {
         const producer = createForegroundProducer(pendingWork);
         const output = await owner.run(() =>
           mode === "resources"
             ? runWithAsyncWorkResources(async (onAcquired) => {
                 onAcquired({ release, releaseBeforeResultWhenIdle: true });
                 return producer.run();
               })
             : runWithTrackedCancellation(signal, producer.run),
         );
         return { input: producer.input, output: new WeakRef(output) };
       }

       for (const mode of ["resources", "cancellation"]) {
         const owner = new AsyncWorkScope();
         const requester = new AbortController();
         const finishWork = Promise.withResolvers();
         let releases = 0;
         try {
           const references = await completeForeground(
             mode, owner, requester.signal, () => finishWork.promise, () => releases++,
           );
           const control = new WeakRef({});
           await nextTurn();
           forceFullGc();
           assert.equal(control.deref(), undefined, mode + " GC control");
           assert.equal(references.input.deref(), undefined, mode + " producer data");
           assert.equal(references.output.deref(), undefined, mode + " settled result");
           assert.equal(owner.hasPendingWork, true, mode + " accepted work remains");
           assert.equal(releases, 0, mode + " cleanup waits for accepted work");
         } finally {
           finishWork.resolve();
           await owner.drain();
         }
         assert.equal(releases, mode === "resources" ? 1 : 0, mode + " cleanup count");
       }
       console.log("foreground data released");`,
      {
        execArgv: ["--expose-gc"],
        imports: ["./scripts/tsx.mjs"],
        timeout: 10_000,
      },
    );
    expect(output.trim()).toBe("foreground data released");
  });

  it.each([
    { eager: true, fails: false },
    { eager: true, fails: true },
    { eager: false, fails: true },
  ])("releases idle resources once (eager=$eager, fails=$fails)", async ({ eager, fails }) => {
    const owner = makeScope();
    const cleanupStarted = makeGate();
    const finishCleanup = makeGate();
    const failure = new Error("resource cleanup failed");
    const release = vi.fn(async () => {
      cleanupStarted.resolve();
      await finishCleanup.promise;
      if (fails) {
        throw failure;
      }
    });
    let returned = false;
    const result = owner
      .run(() =>
        runWithAsyncWorkResources(async (onAcquired) => {
          onAcquired({ release, releaseBeforeResultWhenIdle: eager ? true : undefined });
          return "completed";
        }),
      )
      .then((value) => {
        returned = true;
        return value;
      });
    const outcome =
      eager && fails
        ? expect(result).rejects.toBe(failure)
        : expect(result).resolves.toBe("completed");
    await cleanupStarted.promise;
    await nextTurn();
    expect(returned).toBe(!eager);
    if (!eager) {
      expect(owner.hasPendingWork).toBe(true);
    }
    expect(release).toHaveBeenCalledOnce();
    finishCleanup.resolve();
    await owner.drain();
    await outcome;
    expect(release).toHaveBeenCalledOnce();
  });
});

describe("runOutsideRetiredAsyncWorkScope", () => {
  const read = () => runOutsideRetiredAsyncWorkScope(() => getAsyncWorkSignal());

  it("runs a continuation captured in a drained scope without that scope's abort", async () => {
    const drained = new AsyncWorkScope();
    const resume = drained.run(() => AsyncLocalStorage.snapshot());
    await drained.drain();

    expect(drained.isRetired).toBe(true);
    expect(resume(() => getAsyncWorkSignal()?.aborted)).toBe(true);
    expect(resume(read)).toBeUndefined();
  });

  it("keeps an open scope and an explicitly closed scope's reason", async () => {
    const open = new AsyncWorkScope();
    const closed = new AsyncWorkScope();
    const reason = new Error("Gateway is closing");
    const resume = closed.run(() => AsyncLocalStorage.snapshot());
    closed.beginClose(reason);

    expect(open.run(read)).toBe(open.signal);
    expect(closed.isRetired).toBe(false);
    expect(resume(read)?.reason).toBe(reason);
  });
});

it("avoids per-drain Error.prepareStackTrace allocations on clean close while preserving custom abort reasons", async () => {
  const originalPrepare = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace");
  let prepareCalls = 0;
  Error.prepareStackTrace = (err, stack) => {
    prepareCalls += 1;
    const original = originalPrepare?.value as
      | ((err: Error, stack: NodeJS.CallSite[]) => unknown)
      | undefined;
    return original ? original.call(Error, err, stack) : String(err);
  };
  try {
    const reasons: DOMException[] = [];
    for (let i = 0; i < 50; i += 1) {
      const scope = makeScope();
      const signal = scope.signal;
      await scope.drain();
      expect(signal.aborted).toBe(true);
      expect(signal.reason).toBeInstanceOf(DOMException);
      expect(signal.reason).toMatchObject({ name: "AbortError" });
      reasons.push(signal.reason as DOMException);
    }
    expect(prepareCalls).toBe(0);
    expect(new Set(reasons).size).toBe(50);
    Object.assign(reasons[0]!, { requestId: "req-1" });
    expect((reasons[1] as DOMException & { requestId?: string }).requestId).toBeUndefined();

    const lateScope = makeScope();
    await lateScope.drain();
    expect(lateScope.signal.reason).toBeInstanceOf(DOMException);
    expect(lateScope.signal.reason).not.toBe(reasons[0]);
    expect(prepareCalls).toBe(0);

    const customScope = makeScope();
    const customSignal = customScope.signal;
    const customReason = new Error("explicit shutdown");
    customScope.beginClose(customReason);
    expect(customSignal.reason).toBe(customReason);
    await customScope.drain();
  } finally {
    if (originalPrepare) {
      Object.defineProperty(Error, "prepareStackTrace", originalPrepare);
    } else {
      Reflect.deleteProperty(Error, "prepareStackTrace");
    }
  }
});
