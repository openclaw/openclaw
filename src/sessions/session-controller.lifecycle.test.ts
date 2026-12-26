import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import {
  controllerGate,
  controllerSource as rawSource,
  controllerTarget,
} from "./controller-core.test-support.js";
import { withSessionTurn as rawTurn } from "./session-controller.admission.js";
import { captureGatewaySessionWorkAdmissionInterruption } from "./session-controller.lifecycle-work.js";
import {
  beginSessionEffect as rawEffect,
  bindSessionControllerTarget as bindTarget,
  captureSessionTarget as captureTarget,
  captureGatewaySessionControllerWork as captureGatewayWork,
  isSessionMutationActive as mutationActive,
  runSessionMutation as rawMutation,
  SessionMutationPreemptTimeoutError,
  startSessionControllerInterruption as interrupt,
  withSessionControllerOwner as withOwner,
} from "./session-controller.lifecycle.js";
import {
  retireSessionControllerInput as retire,
  claimSessionControllerTask as rawClaim,
  releaseSessionControllerClaim as releaseClaim,
  trackSessionControllerSourceWork as trackWork,
} from "./session-controller.mailbox.js";
import { createReplyOperation as rawOperation } from "./session-controller.operation.js";
import { registerRpcSource } from "./session-controller.rpc-sources.js";
import type { SessionTarget } from "./session-controller.target.js";
import { onSessionLifecycleEvent, type SessionLifecycleEvent } from "./session-lifecycle-events.js";

const cleanups: Array<() => void> = [];
const settlements: Promise<unknown>[] = [];
let cleaning = false;
function onCleanup(release: () => void) {
  if (cleaning) {
    release();
  } else {
    cleanups.push(release);
  }
}
function track<T>(promise: Promise<T>) {
  settlements.push(promise.catch(() => undefined));
  return promise;
}
afterEach(async () => {
  cleaning = true;
  try {
    for (const release of cleanups.splice(0)) {
      release();
    }
    while (settlements.length) {
      await Promise.all(settlements.splice(0));
    }
  } finally {
    cleaning = false;
    cleanups.length = settlements.length = 0;
    vi.useRealTimers();
  }
});
function createReplyOperation(...args: Parameters<typeof rawOperation>) {
  const operation = rawOperation(...args);
  onCleanup(() => operation.complete());
  settlements.push(operation.ownerSettlement);
  return operation;
}
function reserveSource(...args: Parameters<typeof rawSource>) {
  const source = rawSource(...args);
  onCleanup(() => retire(source));
  settlements.push(source.settlement.promise);
  return source;
}
async function claimTask(...args: Parameters<typeof rawClaim>) {
  const claim = await rawClaim(...args);
  onCleanup(() => releaseClaim(claim));
  settlements.push(claim.settlement.promise);
  return claim;
}
function beginEffect(...args: Parameters<typeof rawEffect>) {
  return track(
    rawEffect(...args).then((effect) => {
      onCleanup(effect.release);
      settlements.push(effect.released);
      return effect;
    }),
  );
}
function mutate<T>(params: Parameters<typeof rawMutation<T>>[0]) {
  return track(rawMutation(params));
}
function withSessionTurn<T>(...args: Parameters<typeof rawTurn<T>>) {
  return track(rawTurn(...args));
}
function targetFixture(name: string, incarnation?: string) {
  return controllerTarget(`${name}.sqlite`, `agent:main:${name}`, incarnation);
}
const abortAndCancel = {
  policy: "preempt",
  preempt: { activeRun: "abort", waitingInputs: "cancel", cause: "reset" },
} as const;
const compact = {
  kind: "compaction",
  policy: "preempt",
  preempt: { activeRun: "abort-if-abortable", waitingInputs: "keep", cause: "compact" },
} as const;
const waitOrPreempt = (policy: "wait" | "preempt") =>
  policy === "preempt" ? { kind: "reset" as const, ...abortAndCancel } : { policy };
const turnOptions = (target: SessionTarget) => ({
  target,
  sessionKey: target.sessionKey,
  sessionId: expectDefined(target.incarnation, "Expected a session incarnation"),
});
function boundOperation(target: SessionTarget, bindAtCreation = false) {
  const operation = createReplyOperation({
    sessionKey: target.sessionKey,
    sessionId: expectDefined(target.incarnation, "Expected a session incarnation"),
    resetTriggered: false,
    ...(bindAtCreation ? { target } : {}),
  });
  bindTarget(operation, target);
  return operation;
}
function pause() {
  const { entered: started, release: finish, run } = controllerGate();
  onCleanup(finish);
  return { started, finish, run };
}
async function abortableTurn(target: SessionTarget) {
  const started = createDeferred();
  const caller = new AbortController();
  onCleanup(() => caller.abort());
  const active = withSessionTurn(
    { ...turnOptions(target), abortSignal: caller.signal },
    async (_operation, signal) => {
      started.resolve();
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve());
      });
    },
  );
  await started.promise;
  return { active };
}

it.each([
  ["wait", "operation"],
  ["preempt", "operation"],
  ["wait", "claim"],
  ["preempt", "claim"],
] as const)("%s mutation does not capture another incarnation's %s", async (policy, kind) => {
  vi.useFakeTimers();
  const target = targetFixture(`mutation-${policy}-${kind}`, "new");
  const old = captureTarget({
    storeScope: target.storeScope,
    sessionKey: target.sessionKey,
    incarnation: "old",
  });
  const operation =
    kind === "operation"
      ? createReplyOperation({ ...turnOptions(target), resetTriggered: false })
      : undefined;
  const input = kind === "claim" ? reserveSource(target) : undefined;
  const claim = input ? await claimTask(input, () => {}) : undefined;
  const run = vi.fn(async () => {});
  const mutation = mutate({ target: old, requiredSessionId: "old", ...waitOrPreempt(policy), run });
  await vi.advanceTimersByTimeAsync(0);
  expect(operation?.abortSignal.aborted ?? claim?.abortController.signal.aborted).toBe(false);
  expect(run).toHaveBeenCalledOnce();
  await mutation;
});

it("captures unbound Gateway work by its source owner, not the stack that wakes it", async () => {
  const target = targetFixture("gateway-claim", "gateway-claim-id");
  const resolver = () => () => {
    throw new Error("capture must not resolve a Gateway context");
  };
  const gatewayA = resolver();
  const gatewayB = resolver();
  const firstPause = pause();
  const secondPause = pause();
  const cleanup = pause();
  const first = withPluginRuntimeGatewayContextResolver(gatewayA, () =>
    withSessionTurn({ sessionKey: target.sessionKey, target }, firstPause.run),
  );
  await firstPause.started;
  const input = withPluginRuntimeGatewayContextResolver(gatewayB, () =>
    reserveSource(target, {
      adapter: { onSettled: cleanup.run },
    }),
  );
  const second = withSessionTurn(
    { sessionKey: target.sessionKey, target, controllerInput: input },
    async (operation) => {
      expect(operation).toBeUndefined();
      await secondPause.run();
    },
  );
  const query = {
    scope: target.storeScope,
    sessionKey: target.sessionKey,
    sessionId: "gateway-claim-id",
  };
  firstPause.finish();
  await first;
  await secondPause.started;
  const claim = input.claim;
  if (!claim) {
    throw new Error("selected source has no claim");
  }
  const captured = captureGatewayWork(gatewayB);
  expect(captured.targets.get(target.storeScope)).toContain(target.sessionKey);
  expect(captured.isActive(query)).toBe(true);
  expect(captureGatewayWork(gatewayA).isActive(query)).toBe(false);
  secondPause.finish();
  await second;
  await cleanup.started;
  expect(captured.isActive(query)).toBe(true);
  cleanup.finish();
  await claim.settlement.promise;
  expect(captured.isActive(query)).toBe(false);
  await withPluginRuntimeGatewayContextResolver(gatewayB, () =>
    withSessionTurn({ sessionKey: target.sessionKey, target }, async () => {
      expect(captured.isActive(query)).toBe(false);
      expect(captureGatewayWork(gatewayB).isActive(query)).toBe(true);
    }),
  );
});

it("groups live restart effects by producer, awaited operation, and active callback count", async () => {
  const resolver = () => undefined;
  const makeEffect = (name: string) =>
    beginEffect({
      target: targetFixture(name),
      resolveGatewayContext: resolver,
      producer: "reply-turn",
      inspectAwaitedOperation: () => "reply-database-release",
      isSettling: () => true,
    });
  const first = await makeEffect("private-first");
  const second = await makeEffect("private-second");
  const active = await makeEffect("private-active");
  const activeWithoutRelease = await makeEffect("private-active-without-release");
  const callback = pause();
  const pending = track(active.run(callback.run));
  const otherCallback = pause();
  const otherPending = track(activeWithoutRelease.run(otherCallback.run));
  await callback.started;
  await otherCallback.started;
  active.release();
  const captured = captureGatewaySessionWorkAdmissionInterruption(resolver);
  const interrupted = captured.interrupt(new Error("Gateway restarting"));
  const expected = {
    producer: "reply-turn",
    operation: "reply-database-release",
  };
  expect(captured.describePending()).toEqual([
    { ...expected, effects: 2, activeCallbacks: 0, settling: 2, releaseRequested: 0 },
    { ...expected, effects: 2, activeCallbacks: 1, settling: 2, releaseRequested: 1 },
  ]);
  first.release();
  second.release();
  activeWithoutRelease.release();
  callback.finish();
  otherCallback.finish();
  await pending;
  await otherPending;
  await interrupted.released;
  expect(captured.describePending()).toEqual([]);
});

it.each(["reset", "compaction"] as const)(
  "%s retains a frozen owner until actual settlement",
  async (kind) => {
    const target = targetFixture("frozen-owner", "frozen-id");
    const operation = boundOperation(target, kind === "compaction");
    operation.freezeAbort();
    const prepared = createDeferred();
    const run = vi.fn(async () => {});
    const mutation = mutate({
      target,
      ...(kind === "reset" ? { kind, ...abortAndCancel } : compact),
      prepare: async () => prepared.resolve(),
      run,
    });
    await prepared.promise;
    expect(operation.abortByUser()).toBe(false);
    expect(operation.abortSignal.aborted).toBe(false);
    expect(run).not.toHaveBeenCalled();
    expect(mutationActive(target.storeScope, target.aliases)).toBe(true);
    const admitted = vi.fn();
    const effect = beginEffect({ target, assertAllowed: admitted });
    await Promise.resolve();
    expect(admitted).not.toHaveBeenCalled();
    operation.complete();
    await mutation;
    (await effect).release();
    expect(run).toHaveBeenCalledOnce();
    expect(admitted).toHaveBeenCalledOnce();
  },
);

it("borrows the exact in-band owner without interrupting or awaiting its own stack", async () => {
  const target = targetFixture("own-stack", "own-id");
  const operation = boundOperation(target);
  await withOwner(operation, () =>
    mutate({
      target,
      kind: "reset",
      ...abortAndCancel,
      run: async () => {
        const interruption = interrupt({ target });
        await interruption.released;
        expect(operation.abortSignal.aborted).toBe(false);
      },
    }),
  );
});

it("sharing can revoke a live turn while scoped effects remain subordinate to it", async () => {
  const target = targetFixture("live-sharing", "sharing-id");
  const operation = boundOperation(target);
  const effect = await beginEffect({ target, operation });
  const run = vi.fn(async () => {});
  await mutate({ target, policy: "allow-live", run });
  expect(run).toHaveBeenCalledOnce();
  expect(operation.abortSignal.aborted).toBe(false);
  expect(effect.isActive()).toBe(true);
});

it("release cannot manufacture completion while captured writer cleanup is still running", async () => {
  const target = targetFixture("retained-effect");
  const effect = await beginEffect({ target });
  const writer = pause();
  const running = effect.run(writer.run);
  await writer.started;
  const interruption = interrupt({ target });
  const settled = vi.fn();
  void interruption.released.then(settled);
  effect.release();
  await Promise.resolve();
  expect(effect.isActive()).toBe(false);
  expect(settled).not.toHaveBeenCalled();
  writer.finish();
  await running;
  await interruption.released;
  expect(settled).toHaveBeenCalledOnce();
});

it("joins interrupted cleanup except for the captured source handoff", async ({ signal }) => {
  const target = targetFixture("handoff-source");
  const deferredCleanup = createDeferred();
  const otherCleanup = createDeferred();
  onCleanup(deferredCleanup.resolve);
  onCleanup(otherCleanup.resolve);
  const deferredInput = reserveSource(target);
  const otherInput = reserveSource(target);
  trackWork(deferredInput, deferredCleanup.promise);
  trackWork(otherInput, otherCleanup.promise);
  const deferredSettled = vi.fn();
  void deferredInput.settlement.promise.then(deferredSettled);
  const interruption = interrupt({
    target,
    admissionsOnly: true,
    deferSourceSettlement: deferredInput,
  });
  const interruptedSettled = vi.fn();
  void interruption.released.then(interruptedSettled);
  expect(deferredInput.abortSignal.aborted).toBe(true);
  expect(otherInput.abortSignal.aborted).toBe(true);
  await mutate({
    target: captureTarget({ ...target, storeScope: "foreign-handoff-source.sqlite" }),
    run: async () => {},
  });
  expect(interruptedSettled).not.toHaveBeenCalled();
  otherCleanup.resolve();
  await withinTest(interruption.released, signal);
  expect(deferredSettled).not.toHaveBeenCalled();
  expect(interruptedSettled).toHaveBeenCalledOnce();
  deferredCleanup.resolve();
  await Promise.all([deferredInput.settlement.promise, interruption.released]);
  expect(deferredSettled).toHaveBeenCalledOnce();
});

it("preempt interrupts a captured subordinate effect before running the mutation", async () => {
  const target = targetFixture("preempt-effect", "preempt-effect-session");
  let releaseEffect = () => {};
  const interrupted = vi.fn(() => releaseEffect());
  const effect = await beginEffect({ target, onInterrupt: interrupted });
  releaseEffect = effect.release;
  const run = vi.fn(async () => {});

  await mutate({ target, kind: "reset", ...abortAndCancel, run });

  expect(interrupted).toHaveBeenCalledOnce();
  expect(effect.isActive()).toBe(false);
  expect(run).toHaveBeenCalledOnce();
});

it.each(["wait", "preempt"] as const)(
  "%s mutation joins unclaimed source cleanup without blocking a foreign store",
  async (policy) => {
    const target = targetFixture("retiring-source", "retiring-source-id");
    const cleanup = pause();
    const input = reserveSource(target, {
      adapter: { onSettled: cleanup.run },
    });
    retire(input);
    const run = vi.fn(async () => {});
    const mutation = mutate({ target, ...waitOrPreempt(policy), run });
    await mutate({
      target: captureTarget({ ...target, storeScope: "foreign-source.sqlite" }),
      ...waitOrPreempt(policy),
      run: async () => {},
    });
    expect(run).not.toHaveBeenCalled();
    cleanup.finish();
    await input.settlement.promise;
    await mutation;
    expect(run).toHaveBeenCalledOnce();
  },
);

it.each([
  ["reset", "cancel", true],
  ["delete", "cancel", false],
  ["compaction", "keep", false],
] as const)(
  "%s preemption applies its queued-input and child policy through Stop",
  async (kind, waitingInputs, stopsChildren) => {
    const target = targetFixture(`${kind}-preempt`, `${kind}-session`);
    const { active } = await abortableTurn(target);
    const firstQueued = reserveSource(target);
    const secondQueued = reserveSource(target);
    const stopChildren = vi.fn(async (applyParentStop: () => Promise<boolean>) => {
      await applyParentStop();
      return { stopped: 2, failed: 0 };
    });

    await mutate({
      target,
      kind,
      policy: "preempt",
      preempt: {
        cause: kind === "compaction" ? "compact" : kind,
        activeRun: kind === "compaction" ? "abort-if-abortable" : "abort",
        waitingInputs,
        stopChildren: stopsChildren ? stopChildren : undefined,
      },
      run: async () => {},
    });

    expect(firstQueued.abortSignal.aborted).toBe(waitingInputs === "cancel");
    expect(secondQueued.abortSignal.aborted).toBe(waitingInputs === "cancel");
    expect(stopChildren).toHaveBeenCalledTimes(stopsChildren ? 1 : 0);
    await active;
  },
);

it("cancels queued inputs independently of abort-if-abortable active policy", async () => {
  const target = targetFixture("preempt-queued", "preempt-queued-session");
  const input = reserveSource(target);
  const applied = createDeferred();
  const run = vi.fn(async () => {});
  const mutation = mutate({
    target,
    kind: "compaction",
    policy: "preempt",
    preempt: {
      cause: "compact",
      activeRun: "abort-if-abortable",
      waitingInputs: "cancel",
      stopChildren: async (applyParentStop) => {
        await applyParentStop();
        applied.resolve();
        return { stopped: 0, failed: 0 };
      },
    },
    run,
  });
  await applied.promise;
  expect(input.abortSignal.aborted).toBe(true);
  await mutation;
  expect(run).toHaveBeenCalledOnce();
});

it.each([
  { stage: "cleanup", invalidation: "caller" },
  { stage: "preparation", invalidation: "caller" },
  { stage: "preparation", invalidation: "authority" },
] as const)(
  "rechecks $invalidation cancellation after $stage before mutation effects",
  async ({ stage, invalidation }) => {
    const target = targetFixture(`mutation-${stage}-${invalidation}`);
    const onInterrupt = vi.fn();
    const effect = stage === "preparation" ? await beginEffect({ target, onInterrupt }) : undefined;
    const pending = pause();
    const input =
      stage === "cleanup"
        ? reserveSource(target, { adapter: { onSettled: pending.run } })
        : undefined;
    const caller = new AbortController();
    const reason = new Error("mutation authority revoked while awaiting work");
    let current = true;
    const run = vi.fn(async () => {});
    const mutation = mutate({
      target,
      kind: "reset",
      ...abortAndCancel,
      signal: caller.signal,
      assertCurrent: () => {
        if (!current) {
          throw reason;
        }
      },
      prepare: stage === "preparation" ? pending.run : undefined,
      run,
    });
    const rejected = expect(mutation).rejects.toBe(reason);
    await pending.started;
    expect(run).not.toHaveBeenCalled();
    if (invalidation === "caller") {
      caller.abort(reason);
    } else {
      current = false;
    }
    pending.finish();
    await rejected;
    expect(onInterrupt).not.toHaveBeenCalled();
    if (effect) {
      expect(effect.isActive()).toBe(true);
    }
    await input?.settlement.promise;
    expect(run).not.toHaveBeenCalled();
  },
);

it("bounds preempt settlement with a typed mutation timeout", async () => {
  vi.useFakeTimers();
  const target = targetFixture("preempt-timeout", "preempt-timeout-session");
  await beginEffect({ target });
  const run = vi.fn(async () => {});
  const mutation = mutate({
    target,
    kind: "delete",
    policy: "preempt",
    preempt: {
      activeRun: "abort",
      waitingInputs: "cancel",
      cause: "delete",
      settleTimeoutMs: 1_000,
    },
    run,
  });
  const observedMutation = mutation.catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(1_000);
  const timeoutError = await observedMutation;
  expect(timeoutError).toBeInstanceOf(SessionMutationPreemptTimeoutError);
  expect(timeoutError).toMatchObject({
    name: "SessionMutationPreemptTimeoutError",
    sessionKey: target.sessionKey,
    mutationKind: "delete",
  });
  expect(run).not.toHaveBeenCalled();
});

it.each([
  { stuck: "a child stop", saveMs: 0, saves: 0, refusedAfterMs: 1_000 },
  { stuck: "a child stop after a slow save", saveMs: 5_000, saves: 1, refusedAfterMs: 6_000 },
  { stuck: "a child stop after two slow saves", saveMs: 5_000, saves: 2, refusedAfterMs: 11_000 },
])("limits reset when $stuck never ends", async ({ saveMs, saves, refusedAfterMs }) => {
  vi.useFakeTimers();
  const run = vi.fn(async () => {});
  const mutation = mutate({
    target: targetFixture(`preempt-stuck-${saves}`, `preempt-stuck-${saves}-session`),
    kind: "reset",
    policy: "preempt",
    preempt: {
      activeRun: "abort",
      waitingInputs: "cancel",
      cause: "reset",
      settleTimeoutMs: 1_000,
      stopChildren: async (applyParentStop, onSaveWait) => {
        await applyParentStop();
        for (let index = 0; index < saves; index += 1) {
          const save = new Promise<void>((resolve) => {
            setTimeout(resolve, saveMs);
          });
          onSaveWait(save);
          await save;
        }
        return await new Promise<never>(() => {});
      },
    },
    run,
  });
  const refused = vi.fn();
  void mutation.catch(refused);
  await vi.advanceTimersByTimeAsync(refusedAfterMs - 100);
  expect(refused).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(200);
  expect(refused).toHaveBeenCalledExactlyOnceWith(expect.any(SessionMutationPreemptTimeoutError));
  expect(run).not.toHaveBeenCalled();
});

it("reset preserves its effect source and cancels waiting input", async ({ signal }) => {
  const target = targetFixture("effect-source-reset", "effect-source-session");
  const input = reserveSource(target);
  const sibling = reserveSource(target);
  const effect = await beginEffect({ target, sourceInput: input });
  const reason = new Error("reset waiting inputs");
  const run = vi.fn(async () => {});
  await effect.run(async () =>
    mutate({
      target,
      kind: "reset",
      policy: "preempt",
      preempt: { activeRun: "abort", waitingInputs: "cancel", cause: "reset", reason },
      signal,
      run,
    }),
  );
  expect(run).toHaveBeenCalledOnce();
  expect(effect.isActive()).toBe(true);
  expect(input.claim).toBeUndefined();
  expect(input.abortSignal.aborted).toBe(false);
  expect(input.retirementRequested).not.toBe(true);
  expect(sibling.abortSignal).toMatchObject({ aborted: true });
  expect(sibling.abortSignal.reason).toBe(reason);
  await sibling.settlement.promise;
});

for (const policy of ["wait", "preempt"] as const) {
  it(`keeps a queued-source effect through ${policy} until its turn`, async ({ signal }) => {
    const target = targetFixture("queued-source-effect-compaction", "queued-source-session");
    const input = reserveSource(target);
    const interrupted = vi.fn();
    const effect = await beginEffect({ target, sourceInput: input, onInterrupt: interrupted });
    const effectReleased = vi.fn();
    const sourceSettled = vi.fn();
    void effect.released.then(effectReleased);
    void input.settlement.promise.then(sourceSettled);
    const order: string[] = [];
    await mutate({
      target,
      ...(policy === "wait" ? { kind: "compaction" as const, policy } : compact),
      signal,
      run: async () => {
        order.push("compaction");
      },
    });
    expect(interrupted).not.toHaveBeenCalled();
    expect(effect.isActive()).toBe(true);
    expect(effectReleased).not.toHaveBeenCalled();
    expect(input.abortSignal.aborted).toBe(false);
    expect(input.claim).toBeUndefined();
    expect(sourceSettled).not.toHaveBeenCalled();
    await withSessionTurn(
      { ...turnOptions(target), controllerInput: input, abortSignal: signal },
      async () =>
        await effect.run(async () => {
          order.push("source");
        }),
    );
    expect(order).toEqual(["compaction", "source"]);
  });
}

it("keeps a queued turn behind compaction until the mutation finishes", async () => {
  const target = targetFixture("queued-behind-compaction", "queued-behind-session");
  const { active } = await abortableTurn(target);
  const runQueued = vi.fn(async () => {});
  const queued = withSessionTurn(turnOptions(target), runQueued);
  const work = pause();
  const mutation = mutate({ target, ...compact, run: work.run });
  await work.started;
  await active;
  expect(runQueued).not.toHaveBeenCalled();
  work.finish();
  await mutation;
  await queued;
  expect(runQueued).toHaveBeenCalledOnce();
});

it.each(["maintenance", "autonomous", "rpc"] as const)(
  "publishes settlement only for autonomous backend turns (%s)",
  async (source) => {
    const target = targetFixture(`settlement-${source}`, `settlement-${source}-id`);
    const input =
      source === "rpc" ? reserveSource(target, { protocolRunId: "rpc-run" }) : undefined;
    if (input) {
      registerRpcSource("rpc-run", { input, adapter: { kind: "chat-send" } });
    }
    const events: SessionLifecycleEvent[] = [];
    const unsubscribe = onSessionLifecycleEvent((event) => events.push(event));
    onCleanup(unsubscribe);
    await withSessionTurn({ ...turnOptions(target), controllerInput: input }, async (operation) => {
      if (source !== "maintenance") {
        expectDefined(operation, "admitted operation").attachBackend({
          kind: "embedded",
          runId: "backend-run",
          cancel: () => {},
          isStreaming: () => false,
        });
      }
    });
    expect(events).toEqual(
      source === "autonomous"
        ? [
            {
              sessionKey: target.sessionKey,
              agentId: "main",
              reason: "agent.input.settled",
              scope: "runtime",
            },
          ]
        : [],
    );
  },
);
