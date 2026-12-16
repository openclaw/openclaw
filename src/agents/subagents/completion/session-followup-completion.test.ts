import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { rotateAgentEventLifecycleGeneration } from "../../../infra/agent-events.js";
import { rotateAgentRunRegistryLifecycleGeneration } from "../../../infra/agent-run-registry.js";
import { expectCollected } from "../../../test-utils/retention.js";
import { createOperationalRunInstanceRef } from "../../admitted-run-context.js";
import {
  type ProcessSession,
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
import type { FollowupReply } from "./session-followup-completion.types.js";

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
  await pause(requesterTurnRunId, finish);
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

function asWorker() {
  owner.request.workerRequester = createOperationalRunInstanceRef("coordinator");
}

function makeCommand(id: string) {
  const session = createProcessSessionFixture({ id });
  session.notifySessionTarget = { sessionKey: "B", sessionId: "worker", generation: "worker" };
  onTestFinished(() => settleNotifyOnExit(session));
  return session;
}

async function waitingCommand(id: string, runId = "first") {
  const session = makeCommand(id);
  await markProcessAwaitedByYield(session, runId);
  beginNotifyOnExit(session);
  return session;
}

function finishCommand(
  session: ProcessSession,
  wake?: Parameters<typeof markExitNoticeAdopted>[1],
) {
  markExitNoticeAdopted(session, wake);
  settleNotifyOnExit(session);
}

async function pause(runId = owner.runId, finish = true) {
  expect(await owner.settle(runId, yielded)).toEqual({ kind: "yielded" });
  if (finish) {
    owner.finishExecution(runId);
  }
}

async function resumeChild(entry: SubagentRunRecord, runId?: string) {
  const next = successor(entry, runId);
  await owner.prepareSuccessor(next);
  adopt(next);
  return next.runId;
}

async function finishChild(entry: SubagentRunRecord, reply: FollowupReply, runId?: string) {
  const resumed = await resumeChild(entry, runId);
  await owner.settle(resumed, reply);
  owner.finishExecution(resumed);
}

function watchResult() {
  let returned = false;
  const result = owner.take().then((reply) => {
    returned = true;
    return reply;
  });
  return {
    result,
    async expectPending() {
      await nextTurn();
      expect(returned).toBe(false);
    },
  };
}

const silentReply = { status: "ok", terminalReply: { disposition: "silent" } } as const;

it("keeps the delegated worker pending until its command wake settles", async () => {
  asWorker();
  const process = await waitingCommand("worker-command");
  await pause();
  const wait = watchResult();
  await wait.expectPending();
  finishCommand(process);
  await expect(wait.result).resolves.toMatchObject({ status: "ok" });
});

it("does not finish an independent worker when the first command wakes it and it yields again", async () => {
  asWorker();
  const first = makeCommand("first-command");
  const second = makeCommand("second-command");
  await markProcessAwaitedByYield(first, "first");
  await markProcessAwaitedByYield(second, "first");
  await pause();
  const wait = watchResult();
  beginNotifyOnExit(first);
  await markProcessAwaitedByYield(second, "resumed");
  finishCommand(first);
  await wait.expectPending();
  beginNotifyOnExit(second);
  finishCommand(second);
  await expect(wait.result).resolves.toMatchObject({ status: "ok" });
});

it.each([true, false])(
  "tracks a new command started during the worker wake (silent: %s)",
  async (silent) => {
    asWorker();
    const first = await waitingCommand("initial-command");
    await pause();
    const wait = watchResult();
    const next = await waitingCommand("followup-command", "resumed");
    finishCommand(first, { yieldedRunId: "resumed" });
    await wait.expectPending();
    finishCommand(next, { silent });
    await expect(wait.result).resolves.toMatchObject({
      status: "ok",
      terminalReply: { disposition: silent ? "silent" : "empty" },
    });
  },
);

it.each([
  ["child", false],
  ["command", false],
  ["child", true],
  ["command", true],
] as const)(
  "waits for both worker obligations when %s finishes first (resumed: %s)",
  async (first, resumed) => {
    asWorker();
    const initial = resumed ? await waitingCommand("initial") : undefined;
    if (initial) {
      await pause();
      initial.execWakeRunId = "resumed";
    }
    const parallel = await waitingCommand("parallel", resumed ? "resumed" : "first");
    const child = initial ? childEntry(1) : await yieldCohort();
    if (initial) {
      promoteFollowupYield({ requesterTurnRunId: "resumed", entries: [child], rearmGeneration: 1 });
      finishCommand(initial, { yieldedRunId: "resumed" });
    }
    const childFirst = first === "child";
    const completeChild = () => finishChild(child, childFirst ? final : silentReply);
    const completeCommand = () => finishCommand(parallel, { silent: childFirst });
    const wait = watchResult();
    await (childFirst ? completeChild() : completeCommand());
    await wait.expectPending();
    await (childFirst ? completeCommand() : completeChild());
    await expect(wait.result).resolves.toMatchObject(
      childFirst ? final : { status: "ok", workerReplyVisible: true },
    );
  },
);

it.each([true, false])(
  "retains a second child started by a command wake (first child answered: %s)",
  async (answered) => {
    asWorker();
    const process = await waitingCommand("parallel-child");
    const c = await yieldCohort();
    if (answered) {
      await finishChild(c, final, "first-child");
    }
    process.execWakeRunId = "from-command";
    const d = { ...childEntry(2), runId: "D", childSessionKey: "D-session" };
    promoteFollowupYield({ requesterTurnRunId: "from-command", entries: [d], rearmGeneration: 2 });
    expect(getFollowupForCohort([d])).toBe(owner);
    finishCommand(process, { yieldedRunId: "from-command" });
    if (!answered) {
      await finishChild(c, final, "first-child");
    }
    const wait = watchResult();
    await wait.expectPending();
    await finishChild(d, silentReply, "second-child");
    await expect(wait.result).resolves.toMatchObject({ status: "ok", workerReplyVisible: true });
  },
);

it("keeps pending commands with their assignment when the same worker takes a second request", async () => {
  asWorker();
  const later = SessionFollowupCompletion.bind({
    ...owner.request,
    runId: "later",
    workerRequester: createOperationalRunInstanceRef("coordinator-2"),
  });
  onTestFinished(() => later.close());
  later.markAccepted("later");
  const a = makeCommand("slow");
  const b = makeCommand("fast");
  a.startedByRunId = "first";
  b.startedByRunId = "later";
  await markProcessAwaitedByYield(a, "first");
  beginNotifyOnExit(a);
  await pause();
  await markProcessAwaitedByYield(a, "later");
  await markProcessAwaitedByYield(b, "later");
  beginNotifyOnExit(b);
  await later.settle("later", yielded);
  later.finishExecution("later");
  finishCommand(b, { silent: true });
  await expect(later.take(50)).resolves.toMatchObject(silentReply);
  finishCommand(a, { silent: false });
  await expect(owner.take()).resolves.toMatchObject({ status: "ok", workerReplyVisible: true });
});

it("hands the worker result from a resumed command to its committed child", async () => {
  asWorker();
  const process = await waitingCommand("before-child");
  await pause();
  process.execWakeRunId = "resumed";
  const promote = (requesterTurnRunId: string) => {
    const entry = childEntry(1);
    promoteFollowupYield({ requesterTurnRunId, entries: [entry], rearmGeneration: 1 });
    return entry;
  };
  expect(getFollowupForCohort([promote("unrelated")])).toBeUndefined();
  const unrelated = childEntry(1);
  owner.promoteYield("unrelated", [unrelated], 1);
  expect(getFollowupForCohort([unrelated])).toBeUndefined();
  const elsewhere = { ...childEntry(1), requesterSessionKey: "another-worker" };
  promoteFollowupYield({ requesterTurnRunId: "resumed", entries: [elsewhere], rearmGeneration: 1 });
  expect(getFollowupForCohort([elsewhere])).toBeUndefined();
  const child = promote("resumed");
  expect(getFollowupForCohort([child])).toBe(owner);
  finishCommand(process, { yieldedRunId: "resumed" });
  await nextTurn();
  await finishChild(child, final);
  await expect(owner.take()).resolves.toEqual(final);
});

it("allows the second command wake to keep waiting for the earlier command of this assignment", async () => {
  asWorker();
  const slow = await waitingCommand("slow-original");
  const runId = await resumeChild(await yieldCohort());
  const fast = await waitingCommand("fast-successor", runId);
  await pause(runId);
  await markProcessAwaitedByYield(slow, "fast-wake");
  finishCommand(fast, { yieldedRunId: "fast-wake" });
  const wait = watchResult();
  await wait.expectPending();
  finishCommand(slow, { silent: false });
  await expect(wait.result).resolves.toMatchObject({ status: "ok", workerReplyVisible: true });
});

it("releases a cancelled worker wait before a new yield on the same running command", async () => {
  asWorker();
  const process = makeCommand("worker-cancel");
  await markProcessAwaitedByYield(process, "first");
  await pause();
  expect(canAwaitWorkerCommand(process)).toBe(false);
  controller.abort();
  expect(canAwaitWorkerCommand(process)).toBe(true);
  await markProcessAwaitedByYield(process, "later");
  expect(process.yieldWaiterRunId).toBe("later");
});

it.each([false, true])(
  "reserves self-send commands for the active wake without taking the child result (child: %s)",
  async (child) => {
    owner.request.requesterSessionKey = owner.request.targetSessionKey;
    const a = await waitingCommand("self-a");
    const b = await waitingCommand("self-b");
    const entry = child ? await yieldCohort() : undefined;
    if (!entry) {
      await pause();
    }
    a.execWakeRunId = "self-wake";
    expect(canAwaitWorkerCommand(b, commandWaitScope("other"))).toBe(false);
    expect(canAwaitWorkerCommand(b, commandWaitScope("self-wake"))).toBe(true);
    if (entry) {
      const runId = await resumeChild(entry);
      expect(canAwaitWorkerCommand(b, commandWaitScope(runId))).toBe(true);
      await owner.settle(runId, final);
      owner.finishExecution(runId);
      await expect(owner.take(50)).resolves.toEqual(final);
    } else {
      finishCommand(a, { yieldedRunId: "self-wake" });
      await expect(owner.take(50)).resolves.toMatchObject(silentReply);
    }
    owner.close();
    expect(canAwaitWorkerCommand(b)).toBe(true);
  },
);

it.each([true, false])(
  "restores first-exit settlement when a self-send child yields on commands alone (adopted: %s)",
  async (adopted) => {
    owner.request.requesterSessionKey = owner.request.targetSessionKey;
    const a = await waitingCommand("child-first-a");
    const b = await waitingCommand("child-first-b");
    const runId = await resumeChild(await yieldCohort());
    await pause(runId);
    if (adopted) {
      markExitNoticeAdopted(a);
    }
    settleNotifyOnExit(a);
    if (!adopted) {
      settleNotifyOnExit(b);
    }
    await expect(owner.take(50)).resolves.toMatchObject({ status: adopted ? "ok" : "error" });
  },
);

it("retains a failed wake through another live child and an outstanding command", async () => {
  asWorker();
  const first = await waitingCommand("first-wake");
  const slow = await waitingCommand("pending-command");
  const live = await yieldCohort();
  first.execWakeRunId = "resumed";
  const retired = { ...childEntry(2), runId: "retired", childSessionKey: "retired-chat" };
  promoteFollowupYield({ requesterTurnRunId: "resumed", entries: [retired], rearmGeneration: 2 });
  finishCommand(first, { yieldedRunId: "resumed" });
  owner.retireWorkerYield("resumed", 1, "stale");
  owner.retireWorkerYield("resumed", 2, "worker wake failed");
  const wait = watchResult();
  await wait.expectPending();
  await finishChild(live, final);
  await wait.expectPending();
  finishCommand(slow, { silent: false });
  await expect(wait.result).resolves.toMatchObject({
    status: "error",
    error: "worker wake failed",
  });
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
