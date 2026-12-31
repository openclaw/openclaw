import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { setImmediate as nextTurn } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { emitChildProcessSpawnSample } from "../process/spawn-diagnostics.js";
import { createDeferredCore } from "../shared/deferred.js";
import { expectCollected } from "../test-utils/retention.js";
import { readChildRuntimeViability } from "./child-runtime-viability.js";
import { onDiagnosticEvent, setDiagnosticsEnabledForProcess } from "./diagnostic-events.js";
import { encodeSqliteAuthTransferFrame } from "./sqlite-readonly-auth-transfer.js";
import {
  captureSqliteReadOnlyWorkerScope,
  resolveSqliteInspectionSignal,
} from "./sqlite-readonly-worker-context.js";
import { createSqliteReadOnlyWorkerSession } from "./sqlite-readonly-worker-session.js";
import {
  createSqliteReadOnlyWorkerScope,
  createScopedSqliteReadOnlyWorker,
  withSqliteReadOnlyWorkerScope,
} from "./sqlite-readonly-worker.js";
import { observeSettlement } from "./sqlite-readonly.test-support.js";
import { createSqliteWorkerTransferOwner } from "./sqlite-worker-transfer.js";

type Send = (message: unknown, callback: (error: Error | null) => void) => boolean;
class MockChild extends EventEmitter {
  ref = vi.fn();
  unref = vi.fn();
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  send = vi.fn<Send>((_message, callback) => {
    callback(null);
    return true;
  });
  kill = vi.fn<(_signal?: NodeJS.Signals) => boolean>(() => true);
}
const mock = vi.hoisted(() => ({ spawn: vi.fn<(executable: string) => MockChild>() }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const mocked = { ...actual, spawn: mock.spawn };
  return { ...mocked, default: mocked };
});

type Session = ReturnType<typeof createSqliteReadOnlyWorkerSession>;
const sessions: Array<{ session: Session; child: MockChild }> = [];
function createSession(deadlineOwnedByCaller = () => true, ready = true) {
  const child = new MockChild();
  mock.spawn.mockReturnValueOnce(child);
  const readBudget = vi.fn<Parameters<typeof createSqliteReadOnlyWorkerSession>[0]["readBudget"]>(
    async () => ({ timeoutMs: 60_000, size: "fixture" }),
  );
  const requestArgs = vi.fn((file: string, { mode }: { mode: string }) => [mode, file]);
  const env = { OPENCLAW_STATE_DIR: "/fixture/state" };
  const session = createSqliteReadOnlyWorkerSession({
    env,
    cwd: "/fixture/launch",
    transport: { kind: "native" },
    argv: ["--fixture-readonly-session"],
    retainLifetime: false,
    retainOnOperationError: true,
    requestArgs,
    readBudget,
    deadlineOwnedByCaller,
    timeoutError: () => new Error("fixture budget expired"),
    closeTimeoutMs: 60_000,
  });
  sessions.push({ session, child });
  if (ready) {
    child.emit("message", "ready");
  }
  return { session, child, env, readBudget, requestArgs };
}
function requestId(child: MockChild): number {
  const request: unknown = child.send.mock.calls.at(-1)?.[0];
  if (!isRecord(request) || typeof request.id !== "number") {
    throw new Error("Expected a posted session request");
  }
  return request.id;
}
function reply(child: MockChild, result: unknown) {
  child.emit("message", { id: requestId(child), result });
}

async function expectRetirement(
  session: Session,
  child: MockChild,
  result: Promise<unknown>,
  message: string,
) {
  const settled = observeSettlement(result);
  await nextTurn();
  expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
  expect(settled.settled).toBe(false);
  const closing = session.close();
  const closeSettled = observeSettlement(closing);
  try {
    await nextTurn();
    expect([closeSettled.settled, settled.settled]).toEqual([false, false]);
  } finally {
    child.emit("close", null, "SIGKILL");
    await closing;
  }
  await expect(result).rejects.toThrow(message);
  expect(child.kill).toHaveBeenCalledOnce();
}

beforeEach(() => mock.spawn.mockReset());
afterEach(async () => {
  for (const { session, child } of sessions.splice(0)) {
    const closing = session.close();
    child.emit("close", 0, null);
    await closing;
  }
});

it("waits for the installed session handler before posting its first request", async () => {
  const { session, child } = createSession(() => true, false);
  const result = session.run("/fixture/source.sqlite", { mode: "staging-create" });
  const outcome = result.catch((error: unknown) => error);
  child.emit("spawn");
  await nextTurn();
  expect(child.send).not.toHaveBeenCalled();
  child.emit("message", "ready");
  await nextTurn();
  expect(child.send).toHaveBeenCalledExactlyOnceWith(
    { id: 1, args: ["staging-create", "/fixture/source.sqlite"] },
    expect.any(Function),
  );
  reply(child, { ok: true, location: "/fixture/staged" });
  await expect(outcome).resolves.toBe("/fixture/staged");
});

it("closes only after the installed handler is ready", async () => {
  const { session, child } = createSession(() => true, false);
  const closing = session.close();
  await nextTurn();
  expect(child.send).not.toHaveBeenCalled();
  child.emit("message", "ready");
  await nextTurn();
  expect(child.send).toHaveBeenCalledExactlyOnceWith("close", expect.any(Function));
  child.emit("close", 0, null);
  await closing;
});

it("retains cancellation while waiting for the installed handler", async () => {
  const { session, child } = createSession(() => true, false);
  const controller = new AbortController();
  const reason = new Error("cancelled before handler readiness");
  const result = session.run("/fixture/source.sqlite", {
    mode: "staging-create",
    signal: controller.signal,
  });
  const outcome = result.catch((error: unknown) => error);
  controller.abort(reason);
  await nextTurn();
  expect(child.send).not.toHaveBeenCalled();
  expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
  child.emit("close", null, "SIGKILL");
  expect(await outcome).toBe(reason);
});

it.each([
  { code: "EACCES", spawned: false },
  { code: "EPERM", spawned: true },
])(
  "attributes $code to startup only before the spawn event (spawned=$spawned)",
  async ({ code, spawned }) => {
    const { session, child } = createSession(() => true, false);
    const failure = Object.assign(new Error("fixture process refusal"), { code });
    const result = session.run("/fixture/snapshot", { mode: "staging-create" });
    const observed = result.catch((error: unknown) => error);
    const settled = observeSettlement(result);
    if (spawned) {
      child.emit("spawn");
    }
    child.emit("error", failure);
    await nextTurn();
    expect([settled.settled, session.notStarted]).toEqual([false, false]);
    child.emit("close", -1, null);
    const error = await observed;
    expect(session.notStarted).toBe(!spawned);
    if (spawned) {
      expect(error).toBe(failure);
    } else {
      expect(error).toMatchObject({ code, cause: failure });
      expect((error as Error).message).toContain(
        `runtime binary not executable: ${process.execPath}`,
      );
      expect((error as Error).message).toContain("/fixture/launch");
      expect((error as Error).message).not.toMatch(
        /disk space|XDG_CACHE_HOME|OPENCLAW_STATE_DIR|--fixture-readonly-session/,
      );
    }
    await session.close();
  },
);

it("does not mark a runnable runtime unavailable after an ordinary worker abort", async () => {
  const { session, child } = createSession();
  const result = session.run("/fixture/snapshot", { mode: "staging-create" });
  child.emit("spawn");
  child.emit("close", null, "SIGABRT");
  await expect(result).rejects.toThrow("SQLite read-only worker exited with signal SIGABRT");
  expect(readChildRuntimeViability().available).toBe(true);
});

it("keeps the runtime available when a ready worker fails to load a library", async () => {
  const { session, child } = createSession();
  const result = session.run("/fixture/snapshot", { mode: "staging-create" });
  child.stderr.emit(
    "data",
    Buffer.from("worker helper: error while loading shared libraries: libfixture.so"),
  );
  child.emit("close", 127, null);
  await expect(result).rejects.toThrow("SQLite read-only worker exited with code 127");
  expect(readChildRuntimeViability().available).toBe(true);
});

it("reuses its child after a well-formed staging refusal", async () => {
  const mode = "staging-create";
  const { session, child, readBudget } = createSession();
  const first = session.run("/fixture/first.sqlite", { mode });
  const observed = first.catch((error: unknown) => error);
  const firstId = requestId(child);
  reply(child, { ok: false, message: "fixture staging refused" });
  await nextTurn();
  expect(child.kill).not.toHaveBeenCalled();
  expect(await observed).toMatchObject({
    message: expect.stringContaining("fixture staging refused"),
  });

  const second = session.run("/fixture/second.sqlite", { mode });
  const secondId = requestId(child);
  expect(secondId).not.toBe(firstId);
  reply(child, { ok: true, location: "/fixture/staged" });
  await expect(second).resolves.toBe("/fixture/staged");
  expect(readBudget).not.toHaveBeenCalled();
  expect(mock.spawn).toHaveBeenCalledExactlyOnceWith(
    process.execPath,
    [
      "--conditions=openclaw-sqlite-readonly-typed-failures",
      "--fixture-readonly-session",
      "--openclaw-sqlite-readonly-ready",
    ],
    expect.objectContaining({
      env: {
        OPENCLAW_STATE_DIR: "/fixture/state",
      },
    }),
  );
  expect(child.kill).not.toHaveBeenCalled();
});

it("joins retirement for malformed staging refusals", async () => {
  const { session, child } = createSession();
  const result = session.run("/fixture/source.sqlite", { mode: "staging-create" });
  reply(child, { ok: false, message: "fixture refusal", unexpected: true });
  await expectRetirement(session, child, result, "returned an invalid result");
});

it("joins retirement after framed auth failure", async () => {
  const { session, child, env } = createSession();
  const result = session.run("/fixture/auth.sqlite", {
    mode: "auth-profile-rows",
    source: "canonical",
    expectedIdentity: "file:fixture-auth",
    env,
  });
  const id = requestId(child);
  expect(child.send.mock.calls[0]?.[0]).toMatchObject({
    id,
    auth: { expectedIdentity: "file:fixture-auth" },
  });
  const transfer = createSqliteWorkerTransferOwner();
  const handle = transfer.start(
    [{ kind: "fields", value: [{ kind: "object" }] }][Symbol.iterator](),
    { kinds: ["fields"] },
  );
  try {
    reply(child, { type: "start", handle });
    reply(child, {
      type: "frame",
      frame: encodeSqliteAuthTransferFrame(transfer.next(handle.id)),
    });
    reply(child, { ok: false, message: "fixture auth read refused" });
    await expectRetirement(session, child, result, "fixture auth read refused");
  } finally {
    transfer.cancel();
  }
});

it("refuses a run after close without budgeting or sending another request", async () => {
  const { session, child, readBudget, requestArgs } = createSession();
  const closing = session.close();
  expect(child.send).toHaveBeenLastCalledWith("close", expect.any(Function));
  child.emit("close", 0, null);
  await closing;
  const sends = child.send.mock.calls.length;
  const late = session.run("/fixture/late.sqlite", { mode: "staging-create" });
  void late.catch(() => undefined);
  await nextTurn();
  expect(child.send).toHaveBeenCalledTimes(sends);
  expect([readBudget.mock.calls, requestArgs.mock.calls]).toEqual([[], []]);
  await expect(late).rejects.toThrow("worker is closed");
  expect(child.kill).not.toHaveBeenCalled();
});

it("keeps detached staging budget inside a caller-owned deadline", async () => {
  using timer = vi.spyOn(globalThis, "setTimeout");
  await withSqliteReadOnlyWorkerScope(
    async () => {
      const child = new MockChild();
      mock.spawn.mockReturnValueOnce(child);
      const session = createScopedSqliteReadOnlyWorker({
        env: {},
        cwd: "/fixture",
        transport: { kind: "native" },
        retainLifetime: false,
        retainOnOperationError: true,
      });
      sessions.push({ session, child });
      child.emit("message", "ready");
      timer.mockClear();
      const result = session.run("/fixture/staging", { mode: "staging-create" });
      await vi.waitFor(() => expect(child.send).toHaveBeenCalledOnce());
      const budgeted = timer.mock.calls.some(([, delay]) => typeof delay === "number" && delay > 0);
      reply(child, { ok: true, location: "/fixture/staged" });
      await expect(result).resolves.toBe("/fixture/staged");
      expect(budgeted).toBe(true);
      expect(child.kill).not.toHaveBeenCalled();
    },
    { signal: new AbortController().signal, deadlineOwnedByCaller: true },
  );
});

it("does not send a request when its worker closes during budget preparation", async () => {
  const { session, child, readBudget, requestArgs } = createSession(() => false);
  const budget = createDeferredCore<{ timeoutMs: number; size: string }>();
  readBudget.mockReturnValueOnce(budget.promise);
  const result = session.run("/fixture/source.sqlite", { mode: "staging-create" });
  const rejected = expect(result).rejects.toThrow("exited with code 0");
  expect(child.send).not.toHaveBeenCalled();
  const closing = session.close();
  child.emit("close", 0, null);
  await closing;
  budget.resolve({ timeoutMs: 60_000, size: "fixture" });
  await nextTurn();
  await rejected;
  expect(requestArgs).not.toHaveBeenCalled();
  expect(child.send).toHaveBeenCalledExactlyOnceWith("close", expect.any(Function));
});

it("captures only read scope and refuses callbacks after owner retirement", async () => {
  const caller = new AsyncLocalStorage<string>();
  const withoutOwner = captureSqliteReadOnlyWorkerScope();
  const explicit = new AbortController().signal;
  expect(resolveSqliteInspectionSignal(explicit)).toBe(explicit);
  const controller = new AbortController();
  const owner = createSqliteReadOnlyWorkerScope({
    signal: controller.signal,
    deadlineOwnedByCaller: false,
  });
  const other = createSqliteReadOnlyWorkerScope();
  const run = owner.run(() => caller.run("startup", captureSqliteReadOnlyWorkerScope));
  const signal = owner.run(() => resolveSqliteInspectionSignal());
  const otherSignal = other.run(() => resolveSqliteInspectionSignal());
  expect(signal).toBeDefined();
  try {
    await other.run(async () => {
      expect(resolveSqliteInspectionSignal()).toBe(otherSignal);
      await caller.run("request", () =>
        run(async () => {
          await Promise.resolve();
          expect(resolveSqliteInspectionSignal()).toBe(signal);
          expect(caller.getStore()).toBe("request");
          expect(withoutOwner(() => resolveSqliteInspectionSignal())).toBeUndefined();
          expect(resolveSqliteInspectionSignal()).toBe(signal);
        }),
      );
      expect(resolveSqliteInspectionSignal()).toBe(otherSignal);
    });
    const late = vi.fn();
    const aborted = new Error("captured owner cancelled");
    controller.abort(aborted);
    expect(() => run(late)).toThrow(aborted);
    await owner.close();
    expect(owner.run(() => resolveSqliteInspectionSignal())).toBe(signal);
    expect(() => other.run(() => run(late))).toThrow(
      expect.objectContaining({
        message: "SQLite read-only worker scope closed",
        code: "SQLITE_READONLY_WORKER_SCOPE_CLOSED",
      }),
    );
    expect(late).not.toHaveBeenCalled();
  } finally {
    await Promise.all([owner.close(), other.close()]);
  }
});

it.each(["caller", "scope", "both already aborted"] as const)(
  "preserves %s cancellation in the read scope",
  async (source) => {
    const caller = new AbortController();
    const scope = new AbortController();
    const callerReason = new Error("caller cancelled");
    const scopeReason = new Error("scope cancelled");
    const owner = createSqliteReadOnlyWorkerScope({
      signal: scope.signal,
      deadlineOwnedByCaller: false,
    });
    try {
      if (source === "both already aborted") {
        scope.abort(scopeReason);
        caller.abort(callerReason);
      }
      const signal = owner.run(() => resolveSqliteInspectionSignal(caller.signal));
      if (source === "caller") {
        caller.abort(callerReason);
      } else if (source === "scope") {
        scope.abort(scopeReason);
      }
      expect(signal?.aborted).toBe(true);
      expect(signal?.reason).toBe(source === "scope" ? scopeReason : callerReason);
    } finally {
      await owner.close();
    }
  },
);

it("releases callers of close while retired read scopes remain reachable", async () => {
  class RetiredCaller {
    closed = false;
  }
  const callers: WeakRef<RetiredCaller>[] = [];
  async function retire() {
    const owner = createSqliteReadOnlyWorkerScope();
    const caller = new RetiredCaller();
    callers.push(new WeakRef(caller));
    const beforeCleanup = () => {
      caller.closed = true;
      return owner.close();
    };
    await beforeCleanup();
    return owner;
  }
  const retired = [];
  for (let generation = 0; generation < 20; generation++) {
    retired.push(await retire());
  }
  await expectCollected(...callers);
  for (const owner of retired) {
    const signal = owner.run(() => resolveSqliteInspectionSignal());
    expect(signal?.aborted).toBe(true);
    expect(signal?.reason).toMatchObject({ code: "SQLITE_READONLY_WORKER_SCOPE_CLOSED" });
    const captured = owner.run(captureSqliteReadOnlyWorkerScope);
    expect(() => captured(() => "late")).toThrow("SQLite read-only worker scope closed");
  }
});

it("counts admitted SQLite children in spawn diagnostics", () => {
  const originalExecPath = process.execPath;
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const events: unknown[] = [];
  const stop = onDiagnosticEvent((event) => {
    if (event.type === "diagnostic.child_process.spawn") {
      events.push(event);
    }
  });
  try {
    process.execPath = "/fixture/bin/node";
    setDiagnosticsEnabledForProcess(false);
    emitChildProcessSpawnSample();
    setDiagnosticsEnabledForProcess(true);
    const { child } = createSession();
    now = 60_000;
    emitChildProcessSpawnSample();
    expect(events).toEqual([]);
    child.emit("spawn");
    now = 120_000;
    emitChildProcessSpawnSample();
    expect(events).toEqual([
      expect.objectContaining({ family: "node", operation: "sqlite.session.native", count: 1 }),
    ]);
  } finally {
    process.execPath = originalExecPath;
    stop();
    setDiagnosticsEnabledForProcess(false);
    emitChildProcessSpawnSample();
    clock.mockRestore();
  }
});

it.each([
  [undefined, true],
  ["0", false],
] as const)(
  "makes natively spawned readers the preferred Linux OOM victim unless opted out (%s)",
  (optOut, adjusted) => {
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    const previous = process.env.OPENCLAW_CHILD_OOM_SCORE_ADJ;
    if (optOut === undefined) {
      delete process.env.OPENCLAW_CHILD_OOM_SCORE_ADJ;
    } else {
      process.env.OPENCLAW_CHILD_OOM_SCORE_ADJ = optOut;
    }
    const write = vi.spyOn(fs.promises, "writeFile").mockResolvedValue();
    const syncWrite = vi.spyOn(fs, "writeFileSync");
    const child = Object.assign(new MockChild(), { pid: 4242 });
    mock.spawn.mockReturnValueOnce(child);
    try {
      const session = createSqliteReadOnlyWorkerSession({
        env: { OPENCLAW_STATE_DIR: "/fixture/state" },
        cwd: "/fixture/launch",
        transport: { kind: "native" },
        argv: ["--fixture-readonly-session"],
        retainLifetime: false,
        retainOnOperationError: true,
        requestArgs: (file: string, { mode }: { mode: string }) => [mode, file],
        readBudget: async () => ({ timeoutMs: 60_000, size: "fixture" }),
        deadlineOwnedByCaller: () => true,
        timeoutError: () => new Error("fixture budget expired"),
        closeTimeoutMs: 60_000,
      });
      sessions.push({ session, child });
      expect(
        write.mock.calls.filter(
          ([file]) => typeof file === "string" && file.endsWith("/oom_score_adj"),
        ),
      ).toEqual(adjusted ? [["/proc/4242/oom_score_adj", "1000"]] : []);
      expect(syncWrite).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
      syncWrite.mockRestore();
      platform.mockRestore();
      if (previous === undefined) {
        delete process.env.OPENCLAW_CHILD_OOM_SCORE_ADJ;
      } else {
        process.env.OPENCLAW_CHILD_OOM_SCORE_ADJ = previous;
      }
    }
  },
);
