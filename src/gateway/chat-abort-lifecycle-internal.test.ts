import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { createOperationalRunInstanceRef } from "../agents/admitted-run-context.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
  resetAgentRunRegistryForTest,
  validateAgentRunDelegatedAuthority,
} from "../infra/agent-run-registry.js";
import { decodePostgresError } from "../infra/postgres-sync/protocol.js";
import { createSqliteLifecycleAggregateError } from "../infra/sqlite-lifecycle-errors.js";
import { SqliteWorkerError, wrapSqliteWorkerError } from "../infra/sqlite-worker-error.js";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { captureSessionTarget } from "../sessions/session-controller.lifecycle.js";
import {
  captureSessionControllerSourceSettlement,
  retireSessionControllerInput,
  trackSessionControllerSourceWork,
} from "../sessions/session-controller.mailbox.js";
import {
  resetSessionControllerStateForTest,
  rpcSourceTesting,
} from "../sessions/session-lifecycle-admission.test-support.js";
import {
  bindChatAbortTerminalDispatch,
  captureChatAbortRegistrationGuard,
  markChatAbortTerminalPersistenceError,
  waitForChatAbortAcknowledgment,
  waitForChatAbortControllerRemoval,
  waitForChatAbortTerminalPersistence,
} from "./chat-abort-lifecycle-internal.js";
import { abortChatRunById, registerChatAbortController, type ChatAbortOps } from "./chat-abort.js";
import { errorShapeFromError } from "./error-shape.js";
import { createChatRunState } from "./server-chat-state.js";
import { createGatewayTerminalTracking } from "./server-runtime-terminal-tracking.js";

afterEach(() => resetSessionControllerStateForTest());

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
  const abort = (
    broadcast: ChatAbortOps["broadcast"] = () => {},
    nodeSendToSession: ChatAbortOps["nodeSendToSession"] = () => {},
  ) =>
    abortChatRunById(
      {
        chatRunState: createChatRunState(),
        removeChatRun: () => undefined,
        agentRunSeq: new Map(),
        broadcast,
        nodeSendToSession,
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

it.each(["saved", "refused", "replaced"] as const)(
  "publishes a queued Stop only after its cancellation is %s",
  async (outcome) => {
    const { runId, entry, abort } = registeredRun();
    const write = createDeferred();
    entry.input.abortSignal.addEventListener("abort", () => {
      entry.adapter.pendingInputCancellation = write.promise;
    });
    const broadcast = vi.fn();
    const node = vi.fn();
    expect(abort(broadcast, node)).toEqual({ aborted: true });
    expect(entry.input.abortSignal.aborted).toBe(true);
    const early = broadcast.mock.calls.length + node.mock.calls.length;
    if (outcome === "replaced") {
      rpcSourceTesting.deleteExpected(runId, entry);
      registeredRun({ runId, sessionKey: "agent:main:replacement" });
    }
    if (outcome === "refused") {
      write.reject(new Error("PRIVATE_WRITE"));
    } else {
      write.resolve();
    }
    await Promise.allSettled([write.promise]);
    expect(early).toBe(0);
    if (outcome === "replaced") {
      expect(broadcast).not.toHaveBeenCalled();
      expect(node).not.toHaveBeenCalled();
      return;
    }
    const frame =
      outcome === "saved"
        ? { state: "aborted" }
        : {
            state: "error",
            errorMessage: expect.stringMatching(
              /may still run.*check.*before resending or restarting/i,
            ),
          };
    expect(broadcast).toHaveBeenCalledExactlyOnceWith(
      "chat",
      expect.objectContaining({ runId, ...frame }),
      expect.anything(),
    );
    expect(node).toHaveBeenCalledExactlyOnceWith(
      "agent:main:terminal",
      "chat",
      broadcast.mock.calls[0]?.[1],
    );
    expect(JSON.stringify(broadcast.mock.calls[0]?.[1])).not.toContain("PRIVATE_WRITE");
  },
);

it.each(["cancellation", "projection"] as const)(
  "distinguishes a pending %s at the Stop deadline",
  async (pending) => {
    const { entry } = registeredRun();
    const hold = createDeferred();
    entry.adapter.pendingInputCancellation =
      pending === "cancellation" ? hold.promise : Promise.resolve();
    entry.adapter.projectSessionTerminalPersistence =
      pending === "projection" ? hold.promise : Promise.resolve();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const result = waitForChatAbortAcknowledgment(waitForChatAbortTerminalPersistence(entry), [
        entry,
      ]).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(15_000);
      const response = errorShapeFromError("UNAVAILABLE", await result);
      if (pending === "cancellation") {
        expect(response.message).toMatch(/may still run.*check.*before resending or restarting/i);
        expect(response.retryable).toBe(false);
      } else {
        expect(response.message).toContain("cleanup is still pending");
        expect(response.message).not.toContain("may still run");
      }
    } finally {
      hold.resolve();
      vi.useRealTimers();
    }
  },
);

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

const memoryPressure = Object.assign(new Error("PRIVATE_MEMORY"), {
  code: "ERR_WORKER_OUT_OF_MEMORY",
});
function storageError(code: string) {
  return Object.assign(new Error("PRIVATE_STORAGE"), { code });
}
const fullDisk = storageError("SQLITE_FULL");
const cancelledQuery = decodePostgresError({
  name: "error",
  code: "57014",
  message: "PRIVATE_QUERY",
});

it.each([
  [
    "storage worker memory pressure",
    wrapSqliteWorkerError("PRIVATE_STORAGE", "unavailable", memoryPressure),
    undefined,
    /storage worker ran out of memory.*operator/i,
  ],
  [
    "storage worker memory pressure and lost reply",
    wrapSqliteWorkerError("PRIVATE_STORAGE", "outcome-unknown", memoryPressure),
    "session_actor_reconciliation",
    /storage worker ran out of memory.*operator/i,
  ],
  ["read-only database", storageError("SQLITE_READONLY"), undefined, /check folder permissions/i],
  ["I/O failure", storageError("SQLITE_IOERR"), undefined, /check the storage/i],
  [
    "changed writer",
    storageError("transcript_writer_fenced"),
    undefined,
    /check its latest messages/i,
  ],
  [
    "I/O failure and lost reply",
    wrapSqliteWorkerError("PRIVATE_OUTCOME", "outcome-unknown", storageError("SQLITE_IOERR")),
    "session_actor_reconciliation",
    /check the storage/i,
  ],
  ["full disk", fullDisk, "SQLITE_FULL", /disk is full.*free up space/i],
  ["cancelled statement", cancelledQuery, "57014", /PostgreSQL.*cancel/i],
  [
    "full disk and lost reply",
    wrapSqliteWorkerError(
      "PRIVATE_OUTCOME",
      "outcome-unknown",
      new Error("PRIVATE_REPLY"),
      new Error("PRIVATE_WRITE", { cause: fullDisk }),
    ),
    "session_actor_reconciliation",
    /disk is full.*free up space/i,
  ],
  [
    "cancelled statement and lost reply",
    wrapSqliteWorkerError("PRIVATE_OUTCOME", "outcome-unknown", cancelledQuery),
    "session_actor_reconciliation",
    /PostgreSQL.*cancel/i,
  ],
] as const)(
  "keeps the storage diagnosis for an unconfirmed queued Stop: %s",
  async (_scenario, failure, code, diagnosis) => {
    const { entry } = registeredRun();
    entry.adapter.pendingInputCancellation = Promise.reject(failure);
    await expect(waitForChatAbortTerminalPersistence(entry)).rejects.toSatisfy((error: unknown) => {
      const result = errorShapeFromError("UNAVAILABLE", error, { retryable: true });
      expect(result.retryable).toBe(false);
      if (code) {
        expect(result.details).toMatchObject({ code });
      } else {
        expect(result.details).toBeUndefined();
      }
      if (code === "session_actor_reconciliation") {
        expect(result.message).not.toMatch(/couldn't save|nothing from it was saved/i);
      }
      expect(result.message).toMatch(diagnosis);
      expect(result.message).toMatch(/may still run.*check.*before resending or restarting/i);
      expect(result.message).not.toMatch(/PRIVATE_|please retry|if it still fails, restart/i);
      return error instanceof Error && error.cause === failure;
    });
  },
);

it.each([
  ["cancelled statement", cancelledQuery, fullDisk, /PostgreSQL.*cancel/i, /disk is full/i],
  [
    "disk full",
    fullDisk,
    wrapSqliteWorkerError("PRIVATE_CLEANUP", "unavailable", memoryPressure),
    /disk is full/i,
    /out of memory/i,
  ],
] as const)(
  "keeps the primary Stop diagnosis despite a separate cleanup failure: %s",
  async (_scenario, reason, cleanup, expected, unrelated) => {
    const { entry } = registeredRun();
    const primary = wrapSqliteWorkerError("PRIVATE_OUTCOME", "outcome-unknown", reason);
    const failure = createSqliteLifecycleAggregateError(
      [primary, cleanup],
      "PRIVATE_RELEASE",
      primary,
    );
    entry.adapter.pendingInputCancellation = Promise.reject(failure);
    await expect(waitForChatAbortTerminalPersistence(entry)).rejects.toSatisfy((error: unknown) => {
      const result = errorShapeFromError("UNAVAILABLE", error, { retryable: true });
      expect(result).toMatchObject({
        details: { code: "session_actor_reconciliation" },
        retryable: false,
      });
      expect(result.message).toMatch(expected);
      expect(result.message).not.toMatch(unrelated);
      expect(result.message).toMatch(/may still run/i);
      expect(result.message).not.toContain("PRIVATE_");
      return error instanceof Error && error.cause === failure;
    });
  },
);

it.each([
  ["SQLITE_BUSY", storageError("SQLITE_BUSY")],
  ["SQLITE_LOCKED", storageError("SQLITE_LOCKED")],
  ["native busy", Object.assign(storageError("ERR_SQLITE_ERROR"), { errcode: 5 })],
] as const)("keeps the status check for a queued Stop with %s", async (_scenario, failure) => {
  const { entry } = registeredRun();
  entry.adapter.pendingInputCancellation = Promise.reject(failure);
  await expect(waitForChatAbortTerminalPersistence(entry)).rejects.toSatisfy((error: unknown) => {
    const result = errorShapeFromError("UNAVAILABLE", error, { retryable: true });
    expect(result).toMatchObject({ details: { errorKind: "state_contention" }, retryable: false });
    expect(result.message).toBe(
      "The server is busy. The queued message may still run.\n\nCheck its status before resending or restarting OpenClaw.",
    );
    expect(result.message).not.toContain("PRIVATE_");
    return error instanceof Error && error.cause === failure;
  });
});

it("does not attribute a separate cleanup worker failure to storage", async () => {
  const { entry } = registeredRun();
  const failure = new AggregateError(
    [new SqliteWorkerError("PRIVATE_ROLLBACK", "unavailable"), memoryPressure],
    "PRIVATE_CLEANUP",
  );
  entry.adapter.pendingInputCancellation = Promise.reject(failure);
  await expect(waitForChatAbortTerminalPersistence(entry)).rejects.toSatisfy((error: unknown) => {
    const result = errorShapeFromError("UNAVAILABLE", error);
    expect(result.message).not.toMatch(/out of memory|PRIVATE_/i);
    expect(result.message).toMatch(/may still run/i);
    return result.retryable === false;
  });
});

it("warns before resending when a queued Stop rolls back with a cleanup failure", async () => {
  const { entry } = registeredRun();
  const rollback = new SqliteWorkerError("worker stopped", "unavailable");
  const failure = createSqliteLifecycleAggregateError(
    [rollback, new Error("cleanup failed")],
    "Pending input settlement failed",
    rollback,
  );
  entry.adapter.pendingInputCancellation = Promise.reject(failure);
  await expect(waitForChatAbortTerminalPersistence(entry)).rejects.toSatisfy((error: unknown) => {
    expect(errorShapeFromError("UNAVAILABLE", error, { retryable: true })).toMatchObject({
      message: expect.stringMatching(/may still run.*check.*before resending or restarting/i),
      details: { code: "unavailable" },
      retryable: false,
    });
    return error instanceof Error && error.cause === failure;
  });
});

it.each([
  ["projection", "saved"],
  ["projection", "refused"],
  ["cancellation", "saved"],
  ["cancellation", "refused"],
] as const)("settles %s first when queued Stop is %s", async (first, outcome) => {
  const { runId, entry } = registeredRun();
  const failure = new Error("terminal projection failed");
  const projection = createDeferred();
  const cancellation = createDeferred();
  const tracking = createGatewayTerminalTracking({ getScopedRpcSource: rpcSourceTesting.get });
  tracking.trackTrackedRunTerminalPersistence({
    runId,
    clientRunId: runId,
    persistence: projection.promise,
  });
  entry.adapter.pendingInputCancellation = cancellation.promise;
  void cancellation.promise.catch(() => {});
  const observed = vi.fn();
  const waiter = waitForChatAbortTerminalPersistence(entry).then(
    () => observed(undefined),
    (error: unknown) => observed(error),
  );
  const finish = () =>
    outcome === "saved" ? cancellation.resolve() : cancellation.reject(fullDisk);
  if (first === "projection") {
    projection.reject(failure);
  } else {
    finish();
  }
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  const replied = observed.mock.calls.length > 0;
  if (first === "projection") {
    finish();
  } else {
    projection.reject(failure);
  }
  await waiter;
  expect(observed).toHaveBeenCalledOnce();
  const error: unknown = observed.mock.calls[0]?.[0];
  if (outcome === "saved") {
    expect(error).toBe(failure);
  } else {
    const response = errorShapeFromError("UNAVAILABLE", error, { retryable: true });
    expect(response.retryable).toBe(false);
    expect(response.message).toMatch(/disk is full.*may still run/i);
  }
  expect(replied).toBe(first === "cancellation" && outcome === "refused");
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
