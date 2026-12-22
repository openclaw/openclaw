import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { createOperationalRunInstanceRef } from "../agents/admitted-run-context.js";
import {
  claimAgentRunDelegatedAuthority,
  clearAgentRunContext,
  getAgentRunContext,
  getAgentRunLifecycleGeneration,
  registerAgentRunContext,
  releaseAgentRunDelegatedAuthority,
  resetAgentRunRegistryForTest,
  validateAgentRunDelegatedAuthority,
} from "../infra/agent-run-registry.js";
import { withDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { captureSessionTarget } from "../sessions/session-controller.lifecycle.js";
import {
  captureSessionControllerSourceSettlement,
  retireSessionControllerInput,
  trackSessionControllerSourceWork,
} from "../sessions/session-controller.mailbox.js";
import {
  registerRpcSource,
  requestRpcSourceCancellation,
} from "../sessions/session-controller.rpc-sources.js";
import {
  resetSessionControllerStateForTest,
  rpcSourceTesting,
} from "../sessions/session-lifecycle-admission.test-support.js";
import {
  bindRpcCancellationPersistence,
  captureRpcCancellationPublication,
  requiresRpcCancellationInitialTarget,
} from "../sessions/terminal-cancellation-save.js";
import {
  bindChatAbortCancellationPersistence,
  bindChatAbortTerminalDispatch,
  captureChatAbortRegistrationGuard,
  markChatAbortTerminalPersistenceError,
  waitForChatAbortControllerRemoval,
  waitForChatAbortTerminalPersistence,
} from "./chat-abort-lifecycle-internal.js";
import { abortChatRunById, registerChatAbortController, type ChatAbortOps } from "./chat-abort.js";
import { createChatRunState } from "./server-chat-state.js";
import { createGatewayTerminalTracking } from "./server-runtime-terminal-tracking.js";
import { claimRpcSourceForTest, createRpcSourceForTest } from "./test-helpers.rpc-source.js";

afterEach(() => resetSessionControllerStateForTest());

it.each(["agent:main:dashboard:incognito-stop", "agent:main:cron:job-1:run:cron-run-1"])(
  "leaves Stop on the ordinary lifecycle path for %s",
  async (sessionKey) => {
    const runId = "ordinary-stop";
    const lifecycleGeneration = getAgentRunLifecycleGeneration();
    const target = { agentId: "main", sessionKey, sessionId: "ordinary-session" };
    const source = createRpcSourceForTest(
      { kind: "chat-send", lifecycleGeneration },
      { runId, ...target },
    );
    registerRpcSource(runId, source);
    await claimRpcSourceForTest(source);
    registerAgentRunContext(runId, { ...target, lifecycleGeneration });
    try {
      withDatabaseEngineSelection(
        {
          effectiveEngines: resolveDatabaseFamilyEngines({
            database: { families: { agent: { engine: "postgres" } } },
          }),
          postgres: { connection: "postgresql://localhost/stop_test", schemaPrefix: "stop_test" },
        },
        () => {
          expect(captureRpcCancellationPublication(source, runId, "revision")).toBeUndefined();
          expect(requiresRpcCancellationInitialTarget(source, runId)).toBe(false);
        },
      );
    } finally {
      clearAgentRunContext(runId, lifecycleGeneration);
    }
  },
);

it.each(["commit", "refusal"] as const)(
  "keeps a startup Stop context until exact save %s",
  async (outcome) => {
    const runId = "startup-stop-" + outcome;
    const lifecycleGeneration = getAgentRunLifecycleGeneration();
    const target = {
      agentId: "main",
      sessionKey: "agent:main:startup",
      sessionId: "startup-session",
    };
    const source = createRpcSourceForTest(
      { kind: "chat-send", lifecycleGeneration },
      { runId, ...target },
    );
    registerRpcSource(runId, source);
    await claimRpcSourceForTest(source);
    registerAgentRunContext(runId, { ...target, lifecycleGeneration });
    const original = getAgentRunContext(runId);
    const publish = withDatabaseEngineSelection(
      {
        effectiveEngines: resolveDatabaseFamilyEngines({
          database: { families: { agent: { engine: "postgres" } } },
        }),
        postgres: { connection: "postgresql://localhost/stop_test", schemaPrefix: "stop_test" },
      },
      () => captureRpcCancellationPublication(source, runId, "revision"),
    );
    if (!original || !publish) {
      throw new Error("Expected a projecting RPC with an exact startup revision");
    }
    const save = createDeferred();
    expect(requestRpcSourceCancellation(source, new Error("stop"))).toBe(true);
    const settlement = publish(() => {
      expect(
        bindRpcCancellationPersistence(
          {
            ...target,
            runId,
            lifecycleGeneration,
            stream: "lifecycle",
            data: { phase: "end", status: "cancelled", aborted: true, stopReason: "rpc" },
          },
          save.promise,
        ),
      ).toBe(true);
    });
    clearAgentRunContext(runId, lifecycleGeneration);
    try {
      expect(getAgentRunContext(runId)).toBe(original);
    } finally {
      if (outcome === "commit") {
        save.resolve();
        await settlement;
      } else {
        const failure = new Error("commit refused");
        save.reject(failure);
        await expect(settlement).rejects.toBe(failure);
      }
    }
    expect(getAgentRunContext(runId)).toBeUndefined();
  },
);

function registeredRun(
  options: {
    runId?: string;
    sessionKey?: string;
    sessionId?: string;
    onRemoved?: () => void;
    sourceWork?: Promise<unknown>;
  } = {},
) {
  const runId = options.runId ?? "terminal-drain";
  const sessionKey = options.sessionKey ?? "agent:main:terminal";
  const sessionId = options.sessionId ?? "terminal-session";
  const registration = registerChatAbortController({
    target: captureSessionTarget({
      storeScope: `/synthetic/${runId}/${sessionKey}/sessions`,
      sessionKey,
      incarnation: sessionId,
    }),
    runId,
    sessionId,
    sessionKey,
    timeoutMs: 60_000,
    onRemoved: options.onRemoved,
    sourceWork: options.sourceWork,
  });
  if (!registration.entry) {
    throw new Error("Expected a registered run");
  }
  const entry = registration.entry;
  const drain = () =>
    waitForChatAbortControllerRemoval({
      targets: [{ runId, entry }],
      timeoutMs: 1_000,
    });
  const abort = (broadcast: ChatAbortOps["broadcast"] = () => {}) =>
    abortChatRunById(
      {
        chatRunState: createChatRunState(),
        removeChatRun: () => undefined,
        agentRunSeq: new Map(),
        broadcast,
        nodeSendToSession: () => {},
      },
      { diagnosticReason: "rpc", runId },
    );
  return { runId, entry, registration, drain, abort };
}

it.each(
  ["settled", "pending", "writing", "failed"].flatMap((state) =>
    [false, true].map((alreadyRemoved) => ({ state, alreadyRemoved })),
  ),
)(
  "checks $state terminal ownership when alreadyRemoved=$alreadyRemoved",
  async ({ state, alreadyRemoved }) => {
    const { runId, entry, drain } = registeredRun();
    if (state === "pending") {
      entry.adapter.projectSessionTerminalPending = true;
    } else if (state === "writing") {
      entry.adapter.projectSessionTerminalPersistence = new Promise<void>(() => {});
    } else if (state === "failed") {
      markChatAbortTerminalPersistenceError(entry, new Error("terminal write failed"));
    }
    if (alreadyRemoved) {
      rpcSourceTesting.deleteExpected(runId, entry);
    }
    const result = drain();
    rpcSourceTesting.deleteExpected(runId, entry);
    expect(await result).toBe(state === "settled");
  },
);

it("finishes an empty selection without draining unrelated registrations", async () => {
  const { runId } = registeredRun();
  expect(await waitForChatAbortControllerRemoval({ targets: [], timeoutMs: 1_000 })).toBe(true);
  expect(rpcSourceTesting.has(runId)).toBe(true);
});

it("waits for an accepted final save after the run registration is removed", async () => {
  const { runId, entry, drain } = registeredRun();
  const save = createDeferred();
  const tracking = createGatewayTerminalTracking({ getScopedRpcSource: rpcSourceTesting.get });
  retireSessionControllerInput(entry.input);
  expect(
    tracking.trackTrackedRunTerminalPersistence({
      runId,
      clientRunId: runId,
      persistence: save.promise,
    }),
  ).toBe(true);
  await entry.input.settlement.promise;
  expect(rpcSourceTesting.has(runId)).toBe(false);

  const draining = drain();
  save.resolve();
  await expect(draining).resolves.toBe(true);
});

it("releases the reserved terminal owner when no lifecycle subscriber adopts it", async () => {
  const { runId, drain, abort } = registeredRun();
  const result = drain();
  expect(abort()).toEqual({ aborted: true });
  expect(await result).toBe(true);
  expect(rpcSourceTesting.has(runId)).toBe(false);
});

it("marks captured cancellation without publishing over a replacement", () => {
  const { runId, entry, abort } = registeredRun();
  let replacement: ReturnType<typeof registeredRun> | undefined;
  entry.input.abortSignal.addEventListener("abort", () => {
    rpcSourceTesting.deleteExpected(runId, entry);
    replacement = registeredRun({ runId, sessionKey: "agent:main:replacement" });
  });
  const broadcast = vi.fn();
  expect(abort(broadcast)).toEqual({ aborted: true });
  expect(broadcast).not.toHaveBeenCalled();
  expect(entry.input.abortSignal.aborted).toBe(true);
  expect(entry.adapter.terminalOutcomeObserved).toBe(true);
  expect(replacement).toBeDefined();
  expect(replacement?.entry.input.abortSignal.aborted).toBe(false);
  expect(replacement?.entry.adapter.terminalOutcomeObserved).toBeUndefined();
  expect(rpcSourceTesting.get(runId)).toBe(replacement?.entry);
});

it.each([true, false])(
  "binds retired terminal publication to its Gateway (same=%s)",
  (sameGateway) => {
    const resolveGatewayContext = () => undefined;
    const resolveForeign = () => undefined;
    const original = withPluginRuntimeGatewayContextResolver(resolveGatewayContext, () =>
      registeredRun(),
    );
    const isCurrent = captureChatAbortRegistrationGuard([
      { runId: original.runId, entry: original.entry },
    ]);
    expect(isCurrent()).toBe(true);
    rpcSourceTesting.deleteExpected(original.runId, original.entry);
    expect(isCurrent()).toBe(true);
    withPluginRuntimeGatewayContextResolver(
      sameGateway ? resolveGatewayContext : resolveForeign,
      () => registeredRun({ runId: original.runId, sessionKey: "agent:other:replacement" }),
    );
    expect(isCurrent()).toBe(!sameGateway);
  },
);

it("retires promise-only source work while preserving its persistence rejection", async () => {
  const onRemoved = vi.fn();
  const { runId, entry, registration } = registeredRun({ onRemoved });
  const persistence = createDeferred();
  entry.adapter.projectSessionTerminalPersistence = persistence.promise;
  registration.cleanup();
  expect(rpcSourceTesting.get(runId)).toBe(entry);
  expect(onRemoved).not.toHaveBeenCalled();
  const failure = new Error("terminal write failed");
  const sourceSettlement = captureSessionControllerSourceSettlement(entry.input);
  const sourceOutcome = expect(sourceSettlement).rejects.toBe(failure);
  persistence.reject(failure);
  await sourceOutcome;
  await expect(waitForChatAbortTerminalPersistence(entry)).rejects.toBe(failure);
  expect(rpcSourceTesting.has(runId)).toBe(false);
  expect(onRemoved).toHaveBeenCalledOnce();
});

it("joins accepted dispatch before reporting an already-rejected prepared write", async ({
  signal,
}) => {
  const { entry, registration } = registeredRun();
  const dispatch = createDeferred();
  const persistenceFailure = new Error("prepared terminal write failed");
  const persistence = Promise.reject(persistenceFailure);
  void persistence.catch(() => {});
  entry.adapter.projectSessionTerminalPersistence = persistence;
  bindChatAbortTerminalDispatch([entry], dispatch.promise, {
    failure: { error: new Error("accepted terminal dispatch failed") },
  });
  const observed = vi.fn();
  const waiter = waitForChatAbortTerminalPersistence(entry).then(
    () => observed({ ok: true }),
    (error: unknown) => observed({ ok: false, error }),
  );
  try {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(observed).not.toHaveBeenCalled();
    dispatch.resolve();
    await withinTest(waiter, signal);
    expect(observed).toHaveBeenCalledExactlyOnceWith({ ok: false, error: persistenceFailure });
  } finally {
    dispatch.resolve();
    await Promise.allSettled([waiter]);
    registration.cleanup();
    await Promise.allSettled([entry.input.settlement.promise]);
  }
});

it.each(["settled", "pending", "writing"] as const)(
  "retains %s terminal ownership while joining the raw producer",
  async (state) => {
    const producer = createDeferred();
    const { entry, registration } = registeredRun({ sourceWork: producer.promise });
    const write = createDeferred();
    if (state === "pending") {
      entry.adapter.projectSessionTerminalPending = true;
    }
    if (state === "writing") {
      entry.adapter.projectSessionTerminalPersistence = write.promise;
    }
    registration.cleanup();
    let drained = false;
    const settled = captureSessionControllerSourceSettlement(entry.input).then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    entry.adapter.projectSessionTerminalPending = false;
    entry.adapter.projectSessionTerminalPersistence = undefined;
    markChatAbortTerminalPersistenceError(entry, undefined);
    write.resolve();
    producer.resolve();
    await settled;
    expect(drained).toBe(true);
  },
);

it("waits for every selected source without draining unrelated registrations", async () => {
  const first = registeredRun({ runId: "first-tail" });
  const sibling = registeredRun({ runId: "sibling-tail" });
  const unrelated = registeredRun({ runId: "unrelated-tail" });
  const producer = createDeferred();
  trackSessionControllerSourceWork(sibling.entry.input, producer.promise);
  let drained = false;
  const result = waitForChatAbortControllerRemoval({
    targets: [
      { runId: first.runId, entry: first.entry },
      { runId: sibling.runId, entry: sibling.entry },
    ],
    timeoutMs: 1_000,
  }).then((settled) => {
    drained = true;
    return settled;
  });
  first.registration.cleanup();
  sibling.registration.cleanup();
  await first.entry.input.settlement.promise;
  expect(drained).toBe(false);
  expect(rpcSourceTesting.get(unrelated.runId)).toBe(unrelated.entry);
  producer.resolve();
  expect(await result).toBe(true);
  expect(rpcSourceTesting.has(first.runId)).toBe(false);
  expect(rpcSourceTesting.has(sibling.runId)).toBe(false);
  expect(rpcSourceTesting.get(unrelated.runId)).toBe(unrelated.entry);
  unrelated.registration.cleanup();
});

describe("delegated abort authority", () => {
  beforeEach(resetAgentRunRegistryForTest);

  function createAuthorityAbortFixture(runId: string, sessionless = false) {
    const sessionKey = "agent:main:authority";
    const operationalRunInstance = createOperationalRunInstanceRef(runId);
    rpcSourceTesting.clear();
    const registration = registerChatAbortController({
      runId,
      sessionId: `session-${runId}`,
      sessionKey: sessionless ? undefined : sessionKey,
      target: !sessionless
        ? captureSessionTarget({
            storeScope: `/synthetic/authority/${runId}`,
            sessionKey,
            incarnation: `session-${runId}`,
          })
        : undefined,
      timeoutMs: 60_000,
      operationalRunInstance,
    });
    onTestFinished(registration.cleanup);
    const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
    if (registration.registered) {
      registration.bindAgentRunDelegatedAuthority(authority);
    }
    const chatRunState = createChatRunState();
    const ops: ChatAbortOps = {
      chatRunState,
      removeChatRun: vi.fn(() => undefined),
      agentRunSeq: new Map(),
      broadcast: vi.fn(),
      nodeSendToSession: vi.fn(),
    };
    const abort = (
      options: Omit<Parameters<typeof abortChatRunById>[1], "runId" | "diagnosticReason"> = {},
    ) => abortChatRunById(ops, { runId, diagnosticReason: "rpc", ...options });
    return { authority, operationalRunInstance, chatRunState, ops, registration, abort };
  }

  it("binds delegated authority only to the exact operational instance object", () => {
    const { authority, operationalRunInstance, registration } =
      createAuthorityAbortFixture("run-exact-authority");

    expect(registration.entry?.adapter.agentRunDelegatedAuthority).toBe(authority);
    expect(registration.entry?.adapter.operationalRunInstance).toBe(operationalRunInstance);
    expect(() =>
      registration.bindAgentRunDelegatedAuthority({
        ...authority,
        operationalRunInstance: Object.freeze({ ...operationalRunInstance }),
      }),
    ).toThrow("does not belong to this exact RPC source");

    registration.cleanup();
    expect(validateAgentRunDelegatedAuthority(authority)).toBe(false);
  });

  it("leaves sessionless authority with the outer admission owner", () => {
    const { registration, authority } = createAuthorityAbortFixture("run-sessionless", true);
    const unrelatedInstance = createOperationalRunInstanceRef("run-unrelated-authority");
    const unrelatedAuthority = claimAgentRunDelegatedAuthority(unrelatedInstance);

    expect(registration.registered).toBe(false);
    expect(rpcSourceTesting.size).toBe(0);
    const authorities = [authority, unrelatedAuthority];
    for (const delegated of authorities) {
      expect(() => registration.bindAgentRunDelegatedAuthority(delegated)).toThrow(
        "Unregistered source cannot own a projected run authority",
      );
    }
    registration.cleanup();
    expect(authorities.map((delegated) => validateAgentRunDelegatedAuthority(delegated))).toEqual([
      true,
      true,
    ]);
    expect(authorities.map(releaseAgentRunDelegatedAuthority)).toEqual([true, true]);
  });

  it("prepares before cancellation and publishes only after exact authority retirement", () => {
    const runId = "run-authority-abort";
    const { authority, chatRunState, ops, registration, abort } =
      createAuthorityAbortFixture("run-authority-abort");
    const entry = registration.entry!;
    const expectRetired = () => {
      expect(validateAgentRunDelegatedAuthority(authority)).toBe(false);
      expect(entry.input.abortSignal.aborted).toBe(true);
    };
    const onAbortPrepared = vi.fn(() => {
      expect(validateAgentRunDelegatedAuthority(authority)).toBe(true);
      expect(entry.input.abortSignal.aborted).toBe(false);
      expect(chatRunState.hasAbortMarker(runId)).toBe(true);
    });
    const onAbortCommitted = vi.fn(expectRetired);
    ops.onRunAborted = vi.fn(expectRetired);

    expect(abort({ stopReason: "user", onAbortPrepared, onAbortCommitted })).toEqual({
      aborted: true,
    });
    expect(ops.onRunAborted).toHaveBeenCalledOnce();
    expect(abort({ onAbortCommitted })).toEqual({ aborted: false });
    expect(onAbortCommitted).toHaveBeenCalledOnce();
  });

  it("does not revoke a same-id successor from a stale abort controller", () => {
    const runId = "run-authority-successor";
    const { abort } = createAuthorityAbortFixture(runId);
    const successorInstance = createOperationalRunInstanceRef(runId);
    const successor = claimAgentRunDelegatedAuthority(successorInstance);

    expect(abort({ stopReason: "stale" })).toEqual({ aborted: true });
    expect(validateAgentRunDelegatedAuthority(successor)).toBe(true);
    expect(releaseAgentRunDelegatedAuthority(successor)).toBe(true);
  });
});

it.each([false, true])(
  "retains the exact cancellation save after newer terminal tracking (fails=%s)",
  async (fails) => {
    const { runId, entry } = registeredRun();
    const exact = createDeferred();
    const failure = new Error("reserved cancellation save failed");
    bindChatAbortCancellationPersistence(entry, exact.promise);
    const tracking = createGatewayTerminalTracking({ getScopedRpcSource: rpcSourceTesting.get });
    const newer = Promise.resolve();
    expect(
      tracking.trackTrackedRunTerminalPersistence({
        runId,
        clientRunId: runId,
        persistence: newer,
      }),
    ).toBe(true);
    await newer;
    const wait = waitForChatAbortTerminalPersistence(entry);
    if (fails) {
      const refusal = expect(wait).rejects.toBe(failure);
      exact.reject(failure);
      await refusal;
    } else {
      exact.resolve();
      await expect(wait).resolves.toBeUndefined();
    }
  },
);

it("does not replace a required cancellation save with another receipt", async () => {
  const { entry } = registeredRun();
  const exact = createDeferred();
  bindChatAbortCancellationPersistence(entry, exact.promise);
  expect(() => bindChatAbortCancellationPersistence(entry, exact.promise)).not.toThrow();
  expect(() => bindChatAbortCancellationPersistence(entry, Promise.resolve())).toThrow(
    "different reserved persistence receipt",
  );
  exact.resolve();
  await expect(waitForChatAbortTerminalPersistence(entry)).resolves.toBeUndefined();
});

it.each([false, true])(
  "joins accepted terminal saves before reporting the reserved failure (laterFails=%s)",
  async (laterFails) => {
    const { runId, entry } = registeredRun();
    const exact = createDeferred();
    const later = createDeferred();
    const exactFailure = new Error("reserved save refused");
    const laterFailure = new Error("later save refused");
    bindChatAbortCancellationPersistence(entry, exact.promise);
    const tracking = createGatewayTerminalTracking({ getScopedRpcSource: rpcSourceTesting.get });
    expect(
      tracking.trackTrackedRunTerminalPersistence({
        runId,
        clientRunId: runId,
        persistence: later.promise,
      }),
    ).toBe(true);
    let settled = false;
    const waiting = waitForChatAbortTerminalPersistence(entry).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    void waiting.then(() => {
      settled = true;
    });
    try {
      exact.reject(exactFailure);
      await expect(exact.promise).rejects.toBe(exactFailure);
      expect(settled).toBe(false);
      if (laterFails) {
        later.reject(laterFailure);
        const outcome = await waiting;
        expect(outcome.ok).toBe(false);
        if (outcome.ok) {
          throw new Error("Accepted terminal failures were lost");
        }
        expect(outcome.error).toBeInstanceOf(AggregateError);
        if (!(outcome.error instanceof AggregateError)) {
          throw new Error("Terminal cleanup did not retain both failures");
        }
        expect(outcome.error.errors).toEqual([exactFailure, laterFailure]);
      } else {
        later.resolve();
        await expect(waiting).resolves.toEqual({ ok: false, error: exactFailure });
      }
    } finally {
      exact.resolve();
      later.resolve();
      await waiting;
    }
  },
);
