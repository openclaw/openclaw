import { setImmediate } from "node:timers/promises";
import {
  AgentHarnessPreflightError,
  embeddedAgentLog,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { afterEach, expect, it, vi } from "vitest";
import {
  closeCodexStartupClientBestEffort,
  interruptCodexTurnAndWaitBestEffort,
  unsubscribeCodexThreadBestEffort,
  terminateCodexBackgroundTerminals,
  shouldRetireCodexStartupClient,
} from "./attempt-client-cleanup.js";
import { CodexAppServerStartupError, isCodexAppServerStartupError } from "./attempt-timeouts.js";
import { isCodexAppServerIndeterminateTransportError } from "./client.js";
import {
  CodexAppServerScopedRequestRejectedError,
  codexPrewriteRejectionCause,
} from "./rpc-error.js";
import { createClientHarness } from "./test-support.js";
import { getCodexAppServerTurnRouter } from "./turn-router.js";

type Harness = ReturnType<typeof createClientHarness>;
const harnesses: Harness[] = [];
function trackedHarness(options: Parameters<typeof createClientHarness>[0] = {}) {
  const harness = createClientHarness(options);
  harnesses.push(harness);
  return harness;
}
afterEach(() => {
  for (const harness of harnesses.splice(0)) {
    harness.client.close();
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});
function interrupt(
  harness: Harness,
  timeoutMs = 100,
  extra: Partial<Parameters<typeof interruptCodexTurnAndWaitBestEffort>[1]> = {},
) {
  return interruptCodexTurnAndWaitBestEffort(harness.client, {
    threadId: "thread-1",
    turnId: "turn-1",
    timeoutMs,
    ...extra,
  });
}
function lastRequest(harness: Harness) {
  return JSON.parse(harness.writes.at(-1) ?? "{}") as { id: number };
}
function sendTurn(
  harness: Harness,
  method: "started" | "completed",
  turnId = "turn-1",
  threadId = "thread-1",
  status = method === "started" ? "inProgress" : "completed",
) {
  harness.send({
    method: `turn/${method}`,
    params: {
      threadId,
      turn: { id: turnId, status, ...(method === "completed" ? { items: [] } : {}) },
    },
  });
}
function rejectInterrupt(harness: Harness, id = lastRequest(harness).id) {
  harness.send({ id, error: { code: -32_600, message: "no active turn to interrupt" } });
}

it.each([
  [
    "startup timeout",
    new CodexAppServerStartupError("timed_out"),
    isCodexAppServerStartupError,
    true,
  ],
  [
    "model-independent preflight",
    new AgentHarnessPreflightError("preflight refused"),
    (error: unknown) => codexPrewriteRejectionCause(error) instanceof AgentHarnessPreflightError,
    false,
  ],
] as const)(
  "preserves %s only for definite pre-write rejection",
  async (_name, cause, matches, retireBefore) => {
    const harness = trackedHarness();
    const signal = new AbortController().signal;
    const refuse = () => {
      throw cause;
    };
    const request = (options: Parameters<typeof harness.client.request>[2]) =>
      harness.client.request("thread/start", {}, options).catch((error: unknown) => error);
    const before = await request({ assertCurrent: refuse });
    expect(before).toBeInstanceOf(CodexAppServerScopedRequestRejectedError);
    expect(before).toMatchObject({ cause });
    expect(matches(before)).toBe(true);
    expect(await shouldRetireCodexStartupClient(harness.client, before, undefined, signal)).toBe(
      retireBefore,
    );
    expect(harness.writes).toHaveLength(0);

    const after = await request({
      withCurrent: async (write) => {
        write();
        refuse();
      },
    });
    expect(isCodexAppServerIndeterminateTransportError(after)).toBe(true);
    expect(matches(after)).toBe(false);
    expect(await shouldRetireCodexStartupClient(harness.client, after, undefined, signal)).toBe(
      true,
    );
    expect(harness.writes).toHaveLength(1);
  },
);

it.each([
  { setting: undefined, override: undefined, bound: 5_000 },
  { setting: 250, override: undefined, bound: 250 },
  { setting: 9_000, override: undefined, bound: 9_000 },
  { setting: 250, override: 800, bound: 800 },
  { setting: -1, override: undefined, bound: 5_000 },
])(
  "waits $bound ms for interrupt confirmation (setting=$setting override=$override)",
  async ({ setting, override, bound }) => {
    vi.useFakeTimers();
    const harness = trackedHarness();
    const settled = vi.fn();
    const result = interruptCodexTurnAndWaitBestEffort(harness.client, {
      threadId: "thread-1",
      turnId: "turn-1",
      config: setting === undefined ? {} : { timeouts: { "plugin.codex.turn.interrupt": setting } },
      timeoutMs: override,
    });
    void result.then(settled);
    harness.send({ id: lastRequest(harness).id, result: {} });
    await vi.advanceTimersByTimeAsync(bound - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe(false);
  },
);

it.each([false, true])(
  "drains native terminals without claiming OS cleanup (oneShot=%s)",
  async (oneShot) => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ data: [{ processId: "10" }, { processId: "20" }] })
      .mockResolvedValueOnce({ terminated: true })
      .mockResolvedValueOnce({ terminated: true })
      .mockResolvedValueOnce({ data: [] });
    const cleanup = terminateCodexBackgroundTerminals({ request } as never, "thread-1", oneShot);
    if (oneShot) {
      await expect(cleanup).rejects.toThrow("Codex background-terminal cleanup");
    } else {
      await expect(cleanup).resolves.toBeUndefined();
    }
    expect(request.mock.calls.map(([method, params]) => [method, params])).toEqual([
      ["thread/backgroundTerminals/list", { threadId: "thread-1" }],
      ["thread/backgroundTerminals/terminate", { threadId: "thread-1", processId: "10" }],
      ["thread/backgroundTerminals/terminate", { threadId: "thread-1", processId: "20" }],
      ["thread/backgroundTerminals/list", { threadId: "thread-1", limit: 1 }],
    ]);
  },
);

it("reports a terminal that remains running after termination", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce({ data: [{ processId: "10" }] })
    .mockResolvedValueOnce({ terminated: false })
    .mockResolvedValueOnce({ data: [{ processId: "10" }] });
  await expect(terminateCodexBackgroundTerminals({ request } as never, "thread-1")).rejects.toThrow(
    "Codex background-terminal cleanup failed",
  );
});

it("rechecks cleanup authority before terminating each inventoried process", async () => {
  let current = true;
  const revoked = new Error("Native child authority was revoked");
  const harness = trackedHarness({
    onWrite(line, send) {
      const request = JSON.parse(line) as { id: number; method: string };
      if (request.method === "thread/backgroundTerminals/list") {
        send({ id: request.id, result: { data: [{ processId: "10" }, { processId: "20" }] } });
      } else {
        current = false;
        send({ id: request.id, result: { terminated: true } });
      }
    },
  });
  await expect(
    terminateCodexBackgroundTerminals(harness.client, "thread-1", false, undefined, () => {
      if (!current) {
        throw revoked;
      }
    }),
  ).rejects.toMatchObject({
    cause: expect.objectContaining({ cause: revoked }),
  });
  expect(harness.writes.map((line) => JSON.parse(line))).toEqual([
    expect.objectContaining({
      method: "thread/backgroundTerminals/list",
      params: { threadId: "thread-1" },
    }),
    expect.objectContaining({
      method: "thread/backgroundTerminals/terminate",
      params: { threadId: "thread-1", processId: "10" },
    }),
  ]);
});

it("keeps strict startup retirement failures visible to lifecycle owners", async () => {
  const closeAndWait = vi.fn().mockRejectedValue(new Error("strict client retirement failed"));

  await expect(closeCodexStartupClientBestEffort({ closeAndWait } as never)).rejects.toThrow(
    "strict client retirement failed",
  );
});

it("does not retry interruption after its requester expires during overload backoff", async () => {
  vi.useFakeTimers();
  const harness = trackedHarness();
  let current = true;
  const completion = interrupt(harness, 5_000, {
    assertCurrent: () => {
      if (!current) {
        throw new Error("Requester expired");
      }
    },
  });
  await vi.advanceTimersByTimeAsync(0);
  const first = JSON.parse(harness.writes[0] ?? "{}");
  harness.send({ id: first.id, error: { code: -32_001, message: "Server overloaded" } });
  await vi.advanceTimersByTimeAsync(0);
  current = false;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await completion).toBe(false);
  expect(harness.writes).toHaveLength(1);
  expect(harness.client.getCloseError()).toBeUndefined();
});

it.each([
  { name: "after native activation", startBeforeError: true, releaseRoute: false },
  { name: "after subscription release", startBeforeError: false, releaseRoute: true },
])(
  "cancels an acknowledged turn when activation races an early interrupt ($name)",
  async ({ startBeforeError, releaseRoute }) => {
    const harness = trackedHarness();
    const route = getCodexAppServerTurnRouter(harness.client).reserveThread({
      threadId: "thread-1",
      onNotification: vi.fn(),
    });
    const completion = interrupt(harness, 1_000);
    const settled = vi.fn();
    void completion.then(settled);
    if (startBeforeError) {
      sendTurn(harness, "started");
    }
    rejectInterrupt(harness);
    await setImmediate();
    expect(settled).not.toHaveBeenCalled();
    if (releaseRoute) {
      route.release();
    }

    sendTurn(harness, "started", "peer-turn", "peer-thread");
    await setImmediate();
    expect(harness.writes).toHaveLength(startBeforeError ? 2 : 1);
    if (!startBeforeError) {
      sendTurn(harness, "started");
    }
    await vi.waitFor(() => expect(harness.writes).toHaveLength(2));
    const second = lastRequest(harness);
    expect(second).toMatchObject({
      method: "turn/interrupt",
      params: { threadId: "thread-1", turnId: "turn-1" },
    });
    harness.send({ id: second.id, result: {} });
    await setImmediate();
    expect(settled).not.toHaveBeenCalled();
    sendTurn(harness, "completed", "turn-other", "thread-1", "interrupted");
    await setImmediate();
    expect(settled).not.toHaveBeenCalled();
    sendTurn(harness, "completed", "turn-1", "thread-1", "interrupted");
    await expect(completion).resolves.toBe(true);
    expect(harness.client.getCloseError()).toBeUndefined();
  },
);

it("preserves a terminal receipt that precedes an interrupt rejection: expected active turn id turn-1 but found turn-2", async () => {
  const harness = trackedHarness();
  const completion = interrupt(harness, 100);
  const first = lastRequest(harness);
  sendTurn(harness, "started", "turn-1", "thread-1");
  sendTurn(harness, "completed", "turn-1", "thread-1", "completed");
  sendTurn(harness, "started", "turn-2", "thread-1");
  harness.send({
    id: first.id,
    error: { code: -32_600, message: "expected active turn id turn-1 but found turn-2" },
  });
  await expect(completion).resolves.toBe(true);
  expect(harness.writes).toHaveLength(1);
  expect(harness.client.getCloseError()).toBeUndefined();
});

it("does not interrupt after its deadline when timeout callbacks are delayed", async () => {
  vi.useFakeTimers();
  vi.spyOn(performance, "now").mockImplementation(() => Date.now());
  const harness = trackedHarness();
  const completion = interrupt(harness, 100);
  sendTurn(harness, "started", "turn-1", "thread-1");
  vi.setSystemTime(Date.now() + 100);
  rejectInterrupt(harness);
  await vi.advanceTimersByTimeAsync(0);
  expect(harness.writes).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(100);
  await expect(completion).resolves.toBe(false);
  expect(harness.writes).toHaveLength(1);
});

it("keeps the interrupt deadline bounded when the wall clock rewinds", async () => {
  vi.useFakeTimers();
  const harness = trackedHarness();
  const requestSpy = vi.spyOn(harness.client, "request");
  const completion = interrupt(harness, 100);
  rejectInterrupt(harness);
  await vi.advanceTimersByTimeAsync(60);
  vi.setSystemTime(Date.now() - 300_000);
  sendTurn(harness, "started", "turn-1", "thread-1");
  await vi.advanceTimersByTimeAsync(0);
  expect(harness.writes).toHaveLength(2);
  const rpcTimeoutMs = requestSpy.mock.calls.findLast(
    ([method]) => method === "turn/interrupt",
  )?.[2]?.timeoutMs;
  expect(rpcTimeoutMs).toBeLessThanOrEqual(40);
  expect(rpcTimeoutMs).toBeGreaterThan(0);
  const rpcRejected = vi.fn();
  void Promise.resolve(requestSpy.mock.results.at(-1)?.value).catch(rpcRejected);
  await vi.advanceTimersByTimeAsync(40);
  await expect(completion).resolves.toBe(false);
  expect(rpcRejected).toHaveBeenCalledOnce();
});

it.each([
  {
    fault: "missing completion",
    stage: "terminal-notification",
    reason: "not-observed",
    request: "acknowledged",
  },
  {
    fault: "process loss",
    stage: "interrupt-request",
    reason: "client-closed",
    request: "unconfirmed",
  },
  {
    fault: "already closed",
    stage: "interrupt-request",
    reason: "client-closed",
    request: "not-sent",
  },
  {
    fault: "stale authority",
    stage: "interrupt-request",
    reason: "request-failed",
    request: "not-sent",
  },
] as const)(
  "reports $fault without disclosing request or error contents",
  async ({ fault, stage, reason, request }) => {
    vi.useFakeTimers();
    const debug = vi.spyOn(embeddedAgentLog, "debug").mockImplementation(() => {});
    const harness = trackedHarness();
    if (fault === "already closed") {
      harness.client.close();
    }
    const completion = interrupt(harness, 100, {
      ...(fault === "already closed" ? { turnId: "" } : {}),
      assertCurrent: () => {
        if (fault === "stale authority") {
          throw new Error("private authority detail");
        }
      },
    });
    if (fault === "missing completion") {
      harness.send({ id: lastRequest(harness).id, result: {} });
      sendTurn(harness, "completed", "sibling-turn", "sibling-thread");
      await vi.advanceTimersByTimeAsync(100);
    } else if (fault === "process loss") {
      harness.process.emit("exit", 1, null);
    }
    await expect(completion).resolves.toBe(false);
    expect(harness.writes).toHaveLength(request === "not-sent" ? 0 : 1);
    expect(debug).toHaveBeenCalledExactlyOnceWith(
      "codex app-server turn interruption unconfirmed",
      {
        stage,
        reason,
        request,
      },
    );
  },
);

it("does not act on queued activation after its physical client closes", async () => {
  const harness = trackedHarness();
  const completion = interrupt(harness, 100);
  sendTurn(harness, "started", "turn-1", "thread-1");
  harness.client.close();
  rejectInterrupt(harness);
  await expect(completion).resolves.toBe(false);
  expect(harness.writes).toHaveLength(1);
});

it("uses retained bound-turn completion after a later cleanup request", async () => {
  const harness = trackedHarness();
  const route = getCodexAppServerTurnRouter(harness.client).reserveThread({
    threadId: "thread-1",
    onNotification: vi.fn(),
  });
  route.armTurn();
  await route.bindTurn("turn-1");
  sendTurn(harness, "completed", "turn-1", "thread-1", "completed");
  const completion = interrupt(harness, 100);
  await expect(completion).resolves.toBe(true);
  expect(harness.writes).toHaveLength(0);
  route.release();
});

it("swallows unsubscribe cleanup failures", async () => {
  const request = vi.fn().mockRejectedValue(new Error("already gone"));

  await expect(
    unsubscribeCodexThreadBestEffort({ request } as never, {
      threadId: "thread-1",
      timeoutMs: 123,
    }),
  ).resolves.toBe(false);

  expect(request).toHaveBeenCalledWith(
    "thread/unsubscribe",
    { threadId: "thread-1" },
    { timeoutMs: 123 },
  );
});
