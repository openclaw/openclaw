import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rotateAgentEventLifecycleGeneration } from "../../../infra/agent-events.js";
import { rotateAgentRunRegistryLifecycleGeneration } from "../../../infra/agent-run-registry.js";
import { expectCollected } from "../../../test-utils/retention.js";
import { createOperationalRunInstanceRef } from "../../admitted-run-context.js";
import {
  addSession,
  canAwaitWorkerCommand,
  deleteSession,
  getSession,
  markExited,
  markProcessAwaitedByYield,
  beginNotifyOnExit,
  markExitNoticeAdopted,
  settleNotifyOnExit,
} from "../../bash-process-registry.js";
import { createProcessSessionFixture } from "../../bash-process-registry.test-helpers.js";
import type { SubagentRunRecord } from "../registry/subagent-registry.types.js";
import { copySubagentRunRuntimeOwner as copyOwner } from "../registry/subagent-run-generation.js";
import { transferFollowupCohort } from "./session-followup-cohort.js";
import {
  SessionFollowupCompletion,
  getFollowupForCohort,
  commandWaitScope,
  promoteFollowupYield,
} from "./session-followup-completion.js";

let owner: SessionFollowupCompletion;
let controller: AbortController;
const release = vi.fn();
const noop = () => {};
beforeEach(() => {
  controller = new AbortController();
  release.mockClear();
  owner = SessionFollowupCompletion.bind({
    runId: "first",
    requesterSessionKey: "A",
    requesterSessionId: "A-session",
    requesterAgentId: "main",
    targetAgentId: "main",
    targetSessionKey: "B",
    custody: {
      signal: controller.signal,
      release,
      assertCurrent: () => controller.signal.throwIfAborted(),
      run: (run) => {
        controller.signal.throwIfAborted();
        return run();
      },
      runWithRequester: (run) => {
        controller.signal.throwIfAborted();
        return run();
      },
    },
  });
  owner.markAccepted("first");
});
afterEach(() => {
  owner.close();
  vi.useRealTimers();
});

const yielded = { status: "ok", yielded: true, terminalReply: { disposition: "empty" } } as const;

it("releases a cancelled self-followup's turn context while its command is running", async () => {
  owner.close();
  controller = new AbortController();
  owner = SessionFollowupCompletion.bind({
    ...owner.request,
    targetSessionKey: owner.request.requesterSessionKey,
    custody: { ...owner.request.custody, signal: controller.signal, release: noop },
  });
  owner.markAccepted(owner.runId);
  const command = createProcessSessionFixture({ id: "self-followup-command", backgrounded: true });
  command.notifySessionTarget = {
    sessionId: owner.request.requesterSessionId,
    generation: "origin",
    sessionKey: owner.request.targetSessionKey,
  };
  addSession(command);
  try {
    await markProcessAwaitedByYield(command, owner.runId);
    const turnScope = new AsyncLocalStorage<object>();
    const settle = async () => {
      const turn = { runId: owner.runId };
      await expect(turnScope.run(turn, () => owner.settle(owner.runId, yielded))).resolves.toEqual({
        kind: "yielded",
      });
      return new WeakRef(turn);
    };
    const turn = await settle();
    owner.finishExecution(owner.runId);
    controller.abort();
    await expectCollected(turn);
    expect(getSession(command.id)?.exited).toBe(false);
  } finally {
    markExited(command, 0, null, "completed");
    deleteSession(command.id);
  }
});

it("keeps the delegated worker pending until its command wake settles", async () => {
  owner.request.workerRequester = createOperationalRunInstanceRef("coordinator");
  const command = createProcessSessionFixture({ id: "worker-command" });
  command.notifySessionTarget = { sessionKey: "B", sessionId: "worker", generation: "worker" };
  await markProcessAwaitedByYield(command, "first");
  beginNotifyOnExit(command);
  try {
    expect(await owner.settle("first", yielded)).toEqual({ kind: "yielded" });
    owner.finishExecution("first");
    let returned = false;
    const result = owner.take().then((reply) => {
      returned = true;
      return reply;
    });
    await Promise.resolve();
    expect(returned).toBe(false);
    markExitNoticeAdopted(command);
    settleNotifyOnExit(command);
    await expect(result).resolves.toMatchObject({ status: "ok" });
  } finally {
    settleNotifyOnExit(command);
  }
});

it("does not finish an independent worker when the first command wakes it and it yields again", async () => {
  owner.request.workerRequester = createOperationalRunInstanceRef("coordinator");
  const first = createProcessSessionFixture({ id: "first-command" });
  const second = createProcessSessionFixture({ id: "second-command" });
  for (const command of [first, second]) {
    command.notifySessionTarget = { sessionKey: "B", sessionId: "worker", generation: "worker" };
    await markProcessAwaitedByYield(command, "first");
  }
  try {
    expect(await owner.settle("first", yielded)).toEqual({ kind: "yielded" });
    owner.finishExecution("first");
    let returned = false;
    const result = owner.take().then((reply) => {
      returned = true;
      return reply;
    });
    beginNotifyOnExit(first);
    await markProcessAwaitedByYield(second, "resumed");
    markExitNoticeAdopted(first);
    settleNotifyOnExit(first);
    await nextTurn();
    expect(returned).toBe(false);
    beginNotifyOnExit(second);
    markExitNoticeAdopted(second);
    settleNotifyOnExit(second);
    await expect(result).resolves.toMatchObject({ status: "ok" });
  } finally {
    settleNotifyOnExit(first);
    settleNotifyOnExit(second);
  }
});

it.each([true, false])(
  "tracks a new command started during the worker wake (silent: %s)",
  async (silent) => {
    owner.request.workerRequester = createOperationalRunInstanceRef("coordinator");
    const command = async (id: string, runId: string) => {
      const session = createProcessSessionFixture({ id });
      session.notifySessionTarget = { sessionKey: "B", sessionId: "worker", generation: "worker" };
      await markProcessAwaitedByYield(session, runId);
      beginNotifyOnExit(session);
      return session;
    };
    const first = await command("initial-command", "first");
    expect(await owner.settle("first", yielded)).toEqual({ kind: "yielded" });
    owner.finishExecution("first");
    let returned = false;
    const result = owner.take().then((reply) => {
      returned = true;
      return reply;
    });
    const next = await command("followup-command", "resumed");
    try {
      markExitNoticeAdopted(first, { yieldedRunId: "resumed" });
      settleNotifyOnExit(first);
      await nextTurn();
      expect(returned).toBe(false);
      markExitNoticeAdopted(next, { silent });
      settleNotifyOnExit(next);
      await expect(result).resolves.toMatchObject({
        status: "ok",
        terminalReply: { disposition: silent ? "silent" : "empty" },
      });
    } finally {
      settleNotifyOnExit(first);
      settleNotifyOnExit(next);
    }
  },
);

function childEntry(rearmGeneration: number): SubagentRunRecord {
  return {
    runId: "C",
    childSessionKey: "C-session",
    requesterSessionKey: "B",
    requesterDisplayKey: "B",
    task: "nested",
    cleanup: "keep",
    createdAt: 2,
    execution: { status: "terminal" },
    requesterSettleWake: { status: "pending", attemptCount: 0, rearmGeneration },
  };
}

async function yieldCohort(requesterTurnRunId = "first", rearmGeneration = 1, finish = true) {
  const entry = childEntry(rearmGeneration);
  promoteFollowupYield({ requesterTurnRunId, entries: [entry], rearmGeneration });
  expect(await owner.settle(requesterTurnRunId, yielded)).toEqual({ kind: "yielded" });
  if (finish) {
    owner.finishExecution(requesterTurnRunId);
  }
  return entry;
}

function successor(entry: SubagentRunRecord, runId = "second") {
  return owner.successor([entry], runId, noop);
}

function adopt(next: ReturnType<typeof successor>) {
  owner.adopt(next);
  owner.markAccepted(next.runId);
}

const final = {
  status: "ok",
  endedAt: 4,
  terminalReply: { disposition: "visible", text: "B_DONE" },
  replyText: "B_DONE",
} as const;

it.each([
  ["child", false],
  ["command", false],
  ["child", true],
  ["command", true],
] as const)(
  "waits for both worker obligations when %s finishes first (resumed: %s)",
  async (first, resumed) => {
    owner.request.workerRequester = createOperationalRunInstanceRef("coordinator");
    const command = createProcessSessionFixture({ id: "parallel" });
    command.notifySessionTarget = { sessionKey: "B", sessionId: "worker", generation: "worker" };
    const initial = createProcessSessionFixture({ id: "initial" });
    if (resumed) {
      initial.notifySessionTarget = command.notifySessionTarget;
      await markProcessAwaitedByYield(initial, "first");
      beginNotifyOnExit(initial);
      await owner.settle("first", yielded);
      owner.finishExecution("first");
      initial.execWakeRunId = "resumed";
    }
    await markProcessAwaitedByYield(command, resumed ? "resumed" : "first");
    beginNotifyOnExit(command);
    try {
      const child = resumed ? childEntry(1) : await yieldCohort();
      if (resumed) {
        promoteFollowupYield({
          requesterTurnRunId: "resumed",
          entries: [child],
          rearmGeneration: 1,
        });
        markExitNoticeAdopted(initial, { yieldedRunId: "resumed" });
        settleNotifyOnExit(initial);
      }
      const finishChild = async () => {
        const next = successor(child);
        await owner.prepareSuccessor(next);
        adopt(next);
        await owner.settle(
          next.runId,
          first === "child" ? final : { status: "ok", terminalReply: { disposition: "silent" } },
        );
        owner.finishExecution(next.runId);
      };
      const finishCommand = () => {
        markExitNoticeAdopted(command, { silent: first === "child" });
        settleNotifyOnExit(command);
      };
      let returned = false;
      const result = owner.take().then((reply) => {
        returned = true;
        return reply;
      });
      const steps =
        first === "child"
          ? ([finishChild, finishCommand] as const)
          : ([finishCommand, finishChild] as const);
      await steps[0]();
      await nextTurn();
      expect(returned).toBe(false);
      await steps[1]();
      await expect(result).resolves.toMatchObject(
        first === "child" ? final : { status: "ok", workerReplyVisible: true },
      );
    } finally {
      settleNotifyOnExit(initial);
      settleNotifyOnExit(command);
    }
  },
);

it.each([true, false])(
  "retains a second child started by a command wake (first child answered: %s)",
  async (answered) => {
    owner.request.workerRequester = createOperationalRunInstanceRef("coordinator");
    const command = createProcessSessionFixture({ id: "parallel-child" });
    command.notifySessionTarget = { sessionKey: "B", sessionId: "worker", generation: "worker" };
    await markProcessAwaitedByYield(command, "first");
    beginNotifyOnExit(command);
    try {
      const c = await yieldCohort();
      const finish = async (
        entry: SubagentRunRecord,
        runId: string,
        reply: typeof final | { status: "ok"; terminalReply: { disposition: "silent" } },
      ) => {
        const next = successor(entry, runId);
        await owner.prepareSuccessor(next);
        adopt(next);
        await owner.settle(runId, reply);
        owner.finishExecution(runId);
      };
      if (answered) {
        await finish(c, "first-child", final);
      }
      command.execWakeRunId = "from-command";
      const d = { ...childEntry(2), runId: "D", childSessionKey: "D-session" };
      promoteFollowupYield({
        requesterTurnRunId: "from-command",
        entries: [d],
        rearmGeneration: 2,
      });
      expect(getFollowupForCohort([d])).toBe(owner);
      markExitNoticeAdopted(command, { yieldedRunId: "from-command" });
      settleNotifyOnExit(command);
      if (!answered) {
        await finish(c, "first-child", final);
      }
      await expect(owner.take(1)).resolves.toBeUndefined();
      await finish(d, "second-child", { status: "ok", terminalReply: { disposition: "silent" } });
      await expect(owner.take()).resolves.toMatchObject({ status: "ok", workerReplyVisible: true });
    } finally {
      settleNotifyOnExit(command);
    }
  },
);

it("keeps pending commands with their assignment when the same worker takes a second request", async () => {
  owner.request.workerRequester = createOperationalRunInstanceRef("coordinator");
  const later = SessionFollowupCompletion.bind({
    ...owner.request,
    runId: "later",
    workerRequester: createOperationalRunInstanceRef("coordinator-2"),
  });
  later.markAccepted("later");
  const a = createProcessSessionFixture({ id: "slow" });
  const b = createProcessSessionFixture({ id: "fast" });
  a.startedByRunId = "first";
  b.startedByRunId = "later";
  a.notifySessionTarget = b.notifySessionTarget = {
    sessionKey: "B",
    sessionId: "worker",
    generation: "worker",
  };
  try {
    await markProcessAwaitedByYield(a, "first");
    beginNotifyOnExit(a);
    await owner.settle("first", yielded);
    owner.finishExecution("first");
    await markProcessAwaitedByYield(a, "later");
    await markProcessAwaitedByYield(b, "later");
    beginNotifyOnExit(b);
    await later.settle("later", yielded);
    later.finishExecution("later");
    markExitNoticeAdopted(b, { silent: true });
    settleNotifyOnExit(b);
    await expect(later.take(50)).resolves.toMatchObject({
      status: "ok",
      terminalReply: { disposition: "silent" },
    });
    markExitNoticeAdopted(a, { silent: false });
    settleNotifyOnExit(a);
    await expect(owner.take()).resolves.toMatchObject({ status: "ok", workerReplyVisible: true });
  } finally {
    settleNotifyOnExit(a);
    settleNotifyOnExit(b);
    later.close();
  }
});

it("hands the worker result from a resumed command to its committed child", async () => {
  owner.request.workerRequester = createOperationalRunInstanceRef("coordinator");
  const command = createProcessSessionFixture({ id: "before-child" });
  command.notifySessionTarget = { sessionKey: "B", sessionId: "worker", generation: "worker" };
  await markProcessAwaitedByYield(command, "first");
  beginNotifyOnExit(command);
  try {
    await owner.settle("first", yielded);
    owner.finishExecution("first");
    command.execWakeRunId = "resumed";
    const promote = (requesterTurnRunId: string) => {
      const entry = childEntry(1);
      promoteFollowupYield({ requesterTurnRunId, entries: [entry], rearmGeneration: 1 });
      return entry;
    };
    expect(getFollowupForCohort([promote("unrelated")])).toBeUndefined();
    const child = promote("resumed");
    expect(getFollowupForCohort([child])).toBe(owner);
    markExitNoticeAdopted(command, { yieldedRunId: "resumed" });
    settleNotifyOnExit(command);
    await nextTurn();
    const resumed = successor(child);
    await owner.prepareSuccessor(resumed);
    adopt(resumed);
    await owner.settle(resumed.runId, final);
    owner.finishExecution(resumed.runId);
    await expect(owner.take()).resolves.toEqual(final);
  } finally {
    settleNotifyOnExit(command);
  }
});

it.each(["replacement", "cleared wake", "cleared adopted wake"] as const)(
  "retains only the canonical committed cohort after publication: %s",
  async (publication) => {
    const c = await yieldCohort();
    const next = successor(c);
    await owner.prepareSuccessor(next);
    if (publication === "cleared adopted wake") {
      adopt(next);
    }
    const published =
      publication === "replacement"
        ? { ...c, runId: "C-next", taskRunId: c.runId }
        : copyOwner(c, { ...c, requesterSettleWake: undefined, suppressCompletionDelivery: true });
    transferFollowupCohort(c, published);
    expect(getFollowupForCohort([published])).toBe(owner);
    if (publication === "replacement") {
      expect(() => successor(published)).not.toThrow();
      expect(() => successor(c)).toThrow("cohort");
    } else {
      expect(() => next.assertCurrent()).toThrow("completion cohort");
      expect(() => successor(published)).toThrow("completion cohort");
    }
  },
);

it("publishes to exactly one consumer after the caller joins physical execution cleanup", async () => {
  let published = false;
  const taken = owner.take().then((reply) => {
    published = true;
    return reply;
  });
  try {
    expect(await owner.settle("first", final)).toEqual({ kind: "terminal", reply: final });
    await Promise.resolve();
    expect(published).toBe(false);
    owner.finishExecution("first");
    await expect(taken).resolves.toEqual(final);
    expect(published).toBe(true);
    await expect(owner.take()).rejects.toThrow("consumer");
  } finally {
    owner.close();
    await Promise.allSettled([taken]);
  }
});

it.each(["uncommitted yield", "inline timeout"] as const)(
  "settles only the admitted successor across committed yields: %s",
  async (mode) => {
    if (mode === "inline timeout") {
      vi.useFakeTimers();
      const inline = owner.take(10);
      await vi.advanceTimersByTimeAsync(10);
      await expect(inline).resolves.toBeUndefined();
    }
    const asynchronous = mode === "inline timeout" ? owner.take() : undefined;
    const chain = ["first", "second", "third"];
    const yields = mode === "inline timeout" ? 2 : 1;
    for (let index = 0; index < yields; index++) {
      const runId = chain[index]!;
      const nextRunId = chain[index + 1]!;
      const c = await yieldCohort(runId, index + 1);
      const next = successor(c, nextRunId);
      await owner.prepareSuccessor(next);
      adopt(next);
    }
    await expect(owner.settle("unrelated", final)).rejects.toThrow("replaced");
    await owner.settle(
      chain[yields]!,
      mode === "uncommitted yield" ? { status: "ok", yielded: true } : final,
    );
    owner.finishExecution(chain[yields]!);
    const result = asynchronous ?? owner.take();
    if (mode === "uncommitted yield") {
      await expect(result).resolves.toMatchObject({
        status: "error",
        error: expect.stringContaining("without a committed"),
      });
    } else {
      await expect(result).resolves.toEqual(final);
    }
  },
);

it.each([
  "source revocation",
  "explicit close",
  "generation retirement",
  "Gateway rotation",
] as const)(
  "rejects a waiting successor and retains its cohort tombstone after %s",
  async (retirement) => {
    const c = await yieldCohort("first", 1, false);
    const prepared = expect(owner.prepareSuccessor(successor(c))).rejects.toThrow();
    const rejected =
      retirement === "Gateway rotation" ? expect(owner.take()).rejects.toThrow() : undefined;
    if (retirement === "source revocation") {
      controller.abort(new Error("Original source revoked"));
    } else if (retirement === "generation retirement") {
      rotateAgentRunRegistryLifecycleGeneration();
      owner.finishExecution("first");
    } else if (retirement === "Gateway rotation") {
      owner.finishExecution("first");
      rotateAgentEventLifecycleGeneration();
      expect(release).toHaveBeenCalledOnce();
    } else {
      owner.close();
    }
    await prepared;
    await rejected;
    expect(getFollowupForCohort([c])).toBe(owner);
    expect(() => successor(c)).toThrow();
    await expect(owner.take()).rejects.toThrow();
    if (retirement !== "generation retirement") {
      expect(owner.signal.aborted).toBe(true);
    }
    owner.close();
    expect(release).toHaveBeenCalledOnce();
  },
);

it("materializes retained cancellation errors before notifying observers without replacing them", async () => {
  const cause = new Error("requester changed");
  const reason = new Error("custody revoked", { cause });
  const formatted = new Set<Error>();
  const prepareStackTrace = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace");
  Error.prepareStackTrace = (error) => {
    formatted.add(error);
    return `${error.name}: ${error.message}`;
  };
  let formattedAtAbort = false;
  owner.signal.addEventListener("abort", () => {
    formattedAtAbort = formatted.has(reason) && formatted.has(cause);
  });
  const taken = owner.take().catch((error: unknown) => error);
  try {
    owner.close(reason);
    expect(formattedAtAbort).toBe(true);
    expect(owner.signal.reason).toBe(reason);
    expect(await taken).toBe(reason);
    expect(reason.message).toBe("custody revoked");
    expect(reason.cause).toBe(cause);
    expect(release).toHaveBeenCalledOnce();
  } finally {
    if (prepareStackTrace) {
      Object.defineProperty(Error, "prepareStackTrace", prepareStackTrace);
    } else {
      Reflect.deleteProperty(Error, "prepareStackTrace");
    }
    await taken;
  }
});

it("allows the second command wake to keep waiting for the earlier command of this assignment", async () => {
  owner.request.workerRequester = createOperationalRunInstanceRef("coordinator");
  const slow = createProcessSessionFixture({ id: "slow-original" });
  const fast = createProcessSessionFixture({ id: "fast-successor" });
  slow.notifySessionTarget = fast.notifySessionTarget = {
    sessionKey: "B",
    sessionId: "worker",
    generation: "worker",
  };
  try {
    await markProcessAwaitedByYield(slow, "first");
    beginNotifyOnExit(slow);
    const next = successor(await yieldCohort());
    await owner.prepareSuccessor(next);
    adopt(next);
    await markProcessAwaitedByYield(fast, next.runId);
    beginNotifyOnExit(fast);
    await owner.settle(next.runId, yielded);
    owner.finishExecution(next.runId);
    await markProcessAwaitedByYield(slow, "fast-wake");
    markExitNoticeAdopted(fast, { yieldedRunId: "fast-wake" });
    settleNotifyOnExit(fast);
    await expect(owner.take(1)).resolves.toBeUndefined();
    markExitNoticeAdopted(slow, { silent: false });
    settleNotifyOnExit(slow);
    await expect(owner.take()).resolves.toMatchObject({ status: "ok", workerReplyVisible: true });
  } finally {
    settleNotifyOnExit(fast);
    settleNotifyOnExit(slow);
  }
});
it("releases a cancelled worker wait before a new yield on the same running command", async () => {
  owner.request.workerRequester = createOperationalRunInstanceRef("coordinator");
  const command = createProcessSessionFixture({ id: "worker-cancel" });
  command.notifySessionTarget = { sessionKey: "B", sessionId: "worker", generation: "worker" };
  await markProcessAwaitedByYield(command, "first");
  try {
    await owner.settle("first", yielded);
    owner.finishExecution("first");
    controller.abort();
    await markProcessAwaitedByYield(command, "later");
    expect(command.yieldWaiterRunId).toBe("later");
    expect(command.yieldWakeListeners?.size ?? 0).toBe(0);
  } finally {
    settleNotifyOnExit(command);
  }
});

it.each([false, true])(
  "reserves self-send commands for the active wake without taking the child result (child: %s)",
  async (child) => {
    owner.request.requesterSessionKey = owner.request.targetSessionKey;
    const a = createProcessSessionFixture({ id: "self-a" });
    const b = createProcessSessionFixture({ id: "self-b" });
    for (const process of [a, b]) {
      process.notifySessionTarget = { sessionKey: "B", sessionId: "worker", generation: "worker" };
      await markProcessAwaitedByYield(process, "first");
      beginNotifyOnExit(process);
    }
    try {
      const entry = child ? await yieldCohort() : undefined;
      if (!entry) {
        await owner.settle("first", yielded);
        owner.finishExecution("first");
      }
      a.execWakeRunId = "self-wake";
      expect(canAwaitWorkerCommand(b, commandWaitScope("other"))).toBe(false);
      expect(canAwaitWorkerCommand(b, commandWaitScope("self-wake"))).toBe(true);
      if (entry) {
        const next = successor(entry);
        await owner.prepareSuccessor(next);
        adopt(next);
        expect(canAwaitWorkerCommand(b, commandWaitScope(next.runId))).toBe(true);
        await owner.settle(next.runId, final);
        owner.finishExecution(next.runId);
        await expect(owner.take(50)).resolves.toEqual(final);
      } else {
        markExitNoticeAdopted(a, { yieldedRunId: "self-wake" });
        settleNotifyOnExit(a);
        await expect(owner.take(50)).resolves.toMatchObject({
          status: "ok",
          terminalReply: { disposition: "silent" },
        });
      }
      owner.close();
      expect(canAwaitWorkerCommand(b)).toBe(true);
    } finally {
      settleNotifyOnExit(a);
      settleNotifyOnExit(b);
    }
  },
);

it.each([true, false])(
  "restores first-exit settlement when a self-send child yields on commands alone (adopted: %s)",
  async (adopted) => {
    owner.request.requesterSessionKey = owner.request.targetSessionKey;
    const a = createProcessSessionFixture({ id: "child-first-a" });
    const b = createProcessSessionFixture({ id: "child-first-b" });
    for (const process of [a, b]) {
      process.notifySessionTarget = { sessionKey: "B", sessionId: "worker", generation: "worker" };
      await markProcessAwaitedByYield(process, "first");
      beginNotifyOnExit(process);
    }
    try {
      const next = successor(await yieldCohort());
      await owner.prepareSuccessor(next);
      adopt(next);
      await owner.settle(next.runId, yielded);
      owner.finishExecution(next.runId);
      if (adopted) {
        markExitNoticeAdopted(a);
      }
      settleNotifyOnExit(a);
      if (!adopted) {
        settleNotifyOnExit(b);
      }
      await expect(owner.take(50)).resolves.toMatchObject({ status: adopted ? "ok" : "error" });
    } finally {
      settleNotifyOnExit(a);
      settleNotifyOnExit(b);
    }
  },
);

it("retains a failed wake through another live child and an outstanding command", async () => {
  owner.request.workerRequester = createOperationalRunInstanceRef("coordinator");
  const first = createProcessSessionFixture({ id: "first-wake" });
  const slow = createProcessSessionFixture({ id: "pending-command" });
  for (const command of [first, slow]) {
    command.notifySessionTarget = { sessionKey: "B", sessionId: "worker", generation: "worker" };
    await markProcessAwaitedByYield(command, "first");
    beginNotifyOnExit(command);
  }
  try {
    const live = await yieldCohort();
    first.execWakeRunId = "resumed";
    const retired = { ...childEntry(2), runId: "retired", childSessionKey: "retired-chat" };
    promoteFollowupYield({ requesterTurnRunId: "resumed", entries: [retired], rearmGeneration: 2 });
    markExitNoticeAdopted(first, { yieldedRunId: "resumed" });
    settleNotifyOnExit(first);
    owner.retireWorkerYield("resumed", 1, "stale");
    owner.retireWorkerYield("resumed", 2, "worker wake failed");
    await expect(owner.take(1)).resolves.toBeUndefined();
    const next = successor(live);
    await owner.prepareSuccessor(next);
    adopt(next);
    await owner.settle(next.runId, final);
    owner.finishExecution(next.runId);
    await expect(owner.take(1)).resolves.toBeUndefined();
    markExitNoticeAdopted(slow, { silent: false });
    settleNotifyOnExit(slow);
    await expect(owner.take(100)).resolves.toMatchObject({
      status: "error",
      error: "worker wake failed",
    });
  } finally {
    settleNotifyOnExit(first);
    settleNotifyOnExit(slow);
  }
});

it("selects only current work when another turn left a command without a wait", () => {
  const command = createProcessSessionFixture({ id: "earlier-command" });
  command.startedByRunId = "earlier";
  expect(canAwaitWorkerCommand(command)).toBe(true);
  owner.request.workerRequester = createOperationalRunInstanceRef("coordinator");
  const scope = commandWaitScope(owner.runId);
  expect(canAwaitWorkerCommand(command, scope)).toBe(false);
  command.startedByRunId = owner.runId;
  expect(canAwaitWorkerCommand(command, scope)).toBe(true);
});
