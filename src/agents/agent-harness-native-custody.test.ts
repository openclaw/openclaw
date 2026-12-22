import { setImmediate } from "node:timers/promises";
import { afterEach, assert, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { createContext } from "../gateway/server-plugin-in-process-dispatch.test-support.js";
import { onAgentEventForRun, resetAgentEventsForTest } from "../infra/agent-events.js";
import { getGatewayContextLifetime } from "../plugins/runtime/gateway-request-scope.js";
import {
  beginGatewayRestartSignalAdmission,
  captureGatewayRootWorkReleaseObserver,
  getActiveGatewayRootWorkCount,
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
  tryBeginGatewayRootWorkAdmission,
  tryBeginGatewaySuspendAdmission,
} from "../process/gateway-work-admission.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createTestAdmittedRunContext } from "./admitted-run-context.test-support.js";
import {
  captureAgentHarnessCompletionCustody,
  createAgentHarnessCompletionEventSink,
  runWithAgentHarnessCompletionCustody,
  type AgentHarnessCompletionCustody,
} from "./agent-harness-completion-custody.js";
import { createAgentHarnessCompletionScope } from "./agent-harness-completion-scope.js";
import { withGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

afterEach(() => {
  resetAgentEventsForTest({ preserveListeners: true });
  resetGatewayWorkAdmission();
  clearRuntimeConfigSnapshot();
});

function withRetainedSource(
  run: (params: {
    custody: AgentHarnessCompletionCustody;
    scope: ReturnType<typeof createAgentHarnessCompletionScope>;
    emit: ReturnType<typeof createAgentHarnessCompletionEventSink>;
    received: ReturnType<typeof vi.fn>;
    runId: string;
    closeGateway: () => void;
    replaceSource: () => void;
  }) => void | Promise<void>,
  options?: { duringCapture?: () => void; owner?: "embedded" | "no root" | "offline" },
) {
  return withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const context = createContext();
    if (options?.owner === "embedded" || options?.owner === "no root") {
      context.localEmbedded = true;
    }
    const resolver = () => context;
    context.resolveGatewayContext = resolver;
    const scope = createAgentHarnessCompletionScope({
      requesterSessionKey: "agent:main:main",
      gatewayContextResolver: resolver,
    });
    const runId = "native:child";
    const received = vi.fn();
    const stop = onAgentEventForRun(runId, received);
    const root =
      options?.owner === "no root"
        ? undefined
        : tryBeginGatewayRootWorkAdmission("test:native-event")!;
    const offline =
      options?.owner === "offline"
        ? (
            await import("../state/openclaw-state-db-async-lifecycle.js")
          ).createOpenClawDatabaseMaintenanceScope()
        : undefined;
    let callerCurrent = true;
    let sourceCurrent = true;
    let custody: AgentHarnessCompletionCustody | undefined;
    try {
      const capture = () =>
        withGatewayToolCallerIdentity(
          {
            agentId: "main",
            sessionKey: scope.requesterSessionKey,
            operationalRunInstance:
              createTestAdmittedRunContext("parent-run").operationalRunInstance,
            receiptAuthority: () => {
              if (!callerCurrent) {
                throw new Error("agent tool caller authority is no longer active");
              }
            },
            gatewayContextResolver: resolver,
          },
          () => captureAgentHarnessCompletionCustody(scope),
        );
      const admit = () => (root ? root.run(capture) : capture());
      const capturing = offline ? offline.run(admit) : admit();
      options?.duringCapture?.();
      custody = await capturing;
      assert.ok(custody, "Expected admitted native completion custody");
      const emit = createAgentHarnessCompletionEventSink({
        scope,
        completionCustody: custody,
        runId,
        isSourceCurrent: () => sourceCurrent,
      });
      root?.release();
      callerCurrent = false;
      await run({
        custody,
        scope,
        emit,
        received,
        runId,
        closeGateway: () => getGatewayContextLifetime(resolver).abort(),
        replaceSource: () => {
          sourceCurrent = false;
        },
      });
    } finally {
      custody?.release();
      root?.release();
      stop();
      await offline?.close();
    }
    expect(getActiveGatewayRootWorkCount()).toBe(0);
  });
}

it.each(["source-replaced", "released", "gateway-closed", "settled"] as const)(
  "retains the admitted source through yield but fences %s events",
  (ending) =>
    withRetainedSource(({ custody, scope, emit, received, runId, closeGateway, replaceSource }) => {
      markGatewayRestartDraining();
      expect(getActiveGatewayRootWorkCount()).toBe(1);
      emit({ stream: "assistant", data: { text: "Native result" } });
      expect(received).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ runId, agentId: "main", stream: "assistant" }),
      );
      if (ending === "source-replaced") {
        replaceSource();
      } else if (ending === "released") {
        custody.release();
      } else if (ending === "gateway-closed") {
        closeGateway();
      } else {
        custody.settleExecution();
        expect(getActiveGatewayRootWorkCount()).toBe(0);
        expect(runWithAgentHarnessCompletionCustody(custody, scope, () => true)).toBe(true);
      }
      expect(() => emit({ stream: "assistant", data: { text: "Late result" } })).toThrow();
      expect(received).toHaveBeenCalledOnce();
    }),
);

it("releases idle root work and restores only the paused caller's execution", () =>
  withRetainedSource(({ custody, scope, emit, received, runId }) => {
    const resume = custody.pauseExecution?.();
    expect(getActiveGatewayRootWorkCount()).toBe(0);
    assert.ok(resume);
    expect(runWithAgentHarnessCompletionCustody(custody, scope, () => true)).toBe(true);
    const event = { stream: "assistant" as const, data: { text: "Progress" } };
    expect(() => emit(event)).toThrow();
    const passive = custody.retain();
    const passiveEmit = createAgentHarnessCompletionEventSink({
      scope,
      completionCustody: passive,
      runId,
      isSourceCurrent: () => true,
    });
    try {
      expect([resume(), resume()]).toEqual([true, false]);
      expect(getActiveGatewayRootWorkCount()).toBe(1);
      emit(event);
      expect(() => passiveEmit(event)).toThrow();
      expect(received).toHaveBeenCalledOnce();
      const next = custody.pauseExecution?.();
      assert.ok(next);
      expect(getActiveGatewayRootWorkCount()).toBe(0);
      expect(resume()).toBe(false);
      expect(next()).toBe(true);
      const child = custody.retain();
      try {
        custody.settleExecution();
        expect(getActiveGatewayRootWorkCount()).toBe(1);
        expect(custody.pauseExecution?.()).toBeUndefined();
      } finally {
        child.release();
      }
      expect(getActiveGatewayRootWorkCount()).toBe(0);
    } finally {
      passive.release();
    }
  }));

it.each(["suspension", "restart fence"] as const)(
  "preserves a paused execution until a temporary %s reopens",
  (closure) =>
    withRetainedSource(async ({ custody, emit, received }) => {
      const resume = custody.pauseExecution?.();
      assert.ok(resume);
      const gate =
        closure === "suspension"
          ? tryBeginGatewaySuspendAdmission(() => {})
          : beginGatewayRestartSignalAdmission();
      assert.ok(gate);
      if ("commit" in gate) {
        expect(gate.commit()).toBe(true);
      }
      const wait = resume();
      assert.ok(typeof wait === "function");
      const cancelled = new AbortController();
      const rejected = wait(cancelled.signal);
      cancelled.abort(new Error("Request cancelled"));
      const cancellation = { name: "AbortError", cause: cancelled.signal.reason };
      await expect(rejected).rejects.toMatchObject(cancellation);
      await expect(wait(cancelled.signal)).rejects.toMatchObject(cancellation);
      const ready = vi.fn();
      const pending = wait().then(ready);
      await Promise.resolve();
      expect(ready).not.toHaveBeenCalled();
      expect(getActiveGatewayRootWorkCount()).toBe(0);
      const event = { stream: "assistant" as const, data: { text: "Resumed" } };
      expect(() => emit(event)).toThrow();
      expect("release" in gate ? gate.release() : gate.rollback()).toBe(true);
      await pending;
      expect(ready).toHaveBeenCalledOnce();
      expect(getActiveGatewayRootWorkCount()).toBe(0);
      expect(resume()).toBe(true);
      expect(getActiveGatewayRootWorkCount()).toBe(1);
      emit(event);
      expect(received).toHaveBeenCalledOnce();
    }),
);

it("wakes current and future waiters on settlement while admission stays closed", () =>
  withRetainedSource(async ({ custody, scope }) => {
    const resume = custody.pauseExecution?.();
    assert.ok(resume);
    const gate = beginGatewayRestartSignalAdmission();
    assert.ok(gate);
    try {
      const wait = resume();
      assert.ok(typeof wait === "function");
      const woke = vi.fn();
      const pending = wait().then(woke);
      custody.settleExecution();
      const later = wait().then(woke);
      await setImmediate();
      expect(woke).toHaveBeenCalledTimes(2);
      await Promise.all([pending, later]);
      expect(resume()).toBe(false);
      expect(runWithAgentHarnessCompletionCustody(custody, scope, () => true)).toBe(true);
      expect(getActiveGatewayRootWorkCount()).toBe(0);
    } finally {
      gate.rollback();
    }
  }));

it("does not attach an old waiter to a new pause", () =>
  withRetainedSource(async ({ custody }) => {
    const first = custody.pauseExecution?.();
    assert.ok(first);
    const closed = beginGatewayRestartSignalAdmission();
    assert.ok(closed);
    const wait = first();
    assert.ok(typeof wait === "function");
    expect(closed.rollback()).toBe(true);
    expect(first()).toBe(true);
    const second = custody.pauseExecution?.();
    assert.ok(second);
    const gate = beginGatewayRestartSignalAdmission();
    assert.ok(gate);
    try {
      const next = second();
      assert.ok(typeof next === "function");
      const woke = vi.fn();
      const old = wait().then(() => woke("first"));
      const current = next().then(() => woke("second"));
      await setImmediate();
      expect(woke).toHaveBeenCalledExactlyOnceWith("first");
      expect(first()).toBe(false);
      custody.settleExecution();
      await Promise.all([old, current]);
      expect(woke).toHaveBeenLastCalledWith("second");
      expect(second()).toBe(false);
    } finally {
      gate.rollback();
    }
  }));

it("keeps the original Gateway generation when reset overlaps requester capture", () =>
  withRetainedSource(
    ({ custody }) => {
      const resume = custody.pauseExecution?.();
      assert.ok(resume);
      expect(resume()).toBe(false);
      expect(getActiveGatewayRootWorkCount()).toBe(0);
    },
    { duringCapture: resetGatewayWorkAdmission },
  ));

it.each(["drain", "reset", "released", "gateway-closed", "settled"] as const)(
  "refuses to resume paused execution after %s",
  (ending) =>
    withRetainedSource(async ({ custody, emit, received, closeGateway }) => {
      const resume = custody.pauseExecution?.();
      expect(getActiveGatewayRootWorkCount()).toBe(0);
      assert.ok(resume);
      const fence = beginGatewayRestartSignalAdmission();
      assert.ok(fence);
      try {
        const wait = resume();
        assert.ok(typeof wait === "function");
        const pending = wait();
        if (ending === "drain") {
          markGatewayRestartDraining();
        } else if (ending === "reset") {
          resetGatewayWorkAdmission();
        } else if (ending === "released") {
          custody.release();
        } else if (ending === "gateway-closed") {
          closeGateway();
        } else {
          custody.settleExecution();
        }
        if (ending === "settled") {
          await expect(pending).resolves.toBeUndefined();
        } else {
          await expect(pending).rejects.toMatchObject({ name: "AbortError" });
        }
        expect(resume()).toBe(false);
        expect(getActiveGatewayRootWorkCount()).toBe(0);
        expect(() => emit({ stream: "assistant", data: { text: "Late" } })).toThrow();
        expect(received).not.toHaveBeenCalled();
      } finally {
        fence.rollback();
      }
    }),
);

it.each([false, true])(
  "keeps a running sibling when paused work requests admission (draining: %s)",
  (draining) =>
    withRetainedSource(({ custody, scope, runId, received }) => {
      const sibling = custody.retain();
      try {
        const resume = custody.pauseExecution?.();
        assert.ok(resume);
        expect(getActiveGatewayRootWorkCount()).toBe(1);
        if (draining) {
          markGatewayRestartDraining();
        }
        expect(resume()).toBe(!draining);
        const emit = createAgentHarnessCompletionEventSink({
          scope,
          completionCustody: sibling,
          runId,
          isSourceCurrent: () => true,
        });
        emit({ stream: "assistant", data: { text: "Sibling" } });
        expect(received).toHaveBeenCalledOnce();
        expect(getActiveGatewayRootWorkCount()).toBe(1);
      } finally {
        sibling.release();
      }
      expect(getActiveGatewayRootWorkCount()).toBe(draining ? 0 : 1);
    }),
);

it("keeps a settlement made by the root release listener during pause", () =>
  withRetainedSource(({ custody, scope }) => {
    const observe = runWithAgentHarnessCompletionCustody(
      custody,
      scope,
      captureGatewayRootWorkReleaseObserver,
    );
    assert.ok(observe);
    const settle = vi.fn(() => custody.settleExecution());
    const stop = observe(settle);
    try {
      const resume = custody.pauseExecution?.();
      assert.ok(resume);
      expect(settle).toHaveBeenCalledExactlyOnceWith("settled");
      expect(resume()).toBe(false);
      expect(getActiveGatewayRootWorkCount()).toBe(0);
    } finally {
      stop();
    }
  }));

it("checks the captured owner even when a caller cached an earlier currentness result", () =>
  withRetainedSource(({ custody, closeGateway }) => {
    const resume = custody.pauseExecution?.();
    assert.ok(resume);
    const snapshot = custody.isCurrent();
    expect(snapshot).toBe(true);
    closeGateway();
    expect(custody.isCurrent()).toBe(false);
    custody.isCurrent = () => snapshot;
    expect.soft(resume()).toBe(false);
    expect(getActiveGatewayRootWorkCount()).toBe(0);
  }));

it.each(["embedded", "no root", "offline"] as const)(
  "settles local retries without readmitting work (%s)",
  (owner) =>
    withRetainedSource(
      ({ custody, scope, emit }) => {
        const sibling = custody.retain();
        try {
          const resume = custody.pauseExecution?.();
          assert.ok(resume);
          expect(getActiveGatewayRootWorkCount()).toBe(owner === "no root" ? 0 : 1);
          const retrySibling = sibling.pauseExecution?.();
          assert.ok(retrySibling);
          expect(getActiveGatewayRootWorkCount()).toBe(0);
          expect([resume(), retrySibling(), resume()]).toEqual([false, false, false]);
          expect(getActiveGatewayRootWorkCount()).toBe(0);
          expect(() => emit({ stream: "assistant", data: { text: "Late" } })).toThrow();
          expect(runWithAgentHarnessCompletionCustody(custody, scope, () => true)).toBe(true);
        } finally {
          sibling.release();
        }
      },
      { owner },
    ),
);
