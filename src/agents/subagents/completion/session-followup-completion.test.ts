import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rotateAgentEventLifecycleGeneration } from "../../../infra/agent-events.js";
import { rotateAgentRunRegistryLifecycleGeneration } from "../../../infra/agent-run-registry.js";
import { expectCollected } from "../../../test-utils/retention.js";
import {
  addSession,
  deleteSession,
  getSession,
  markExited,
  markProcessAwaitedByYield,
} from "../../bash-process-registry.js";
import { createProcessSessionFixture } from "../../bash-process-registry.test-helpers.js";
import type { SubagentRunRecord } from "../registry/subagent-registry.types.js";
import { copySubagentRunRuntimeOwner as copyOwner } from "../registry/subagent-run-generation.js";
import { transferFollowupCohort } from "./session-followup-cohort.js";
import {
  SessionFollowupCompletion,
  getFollowupForCohort,
  promoteFollowupYield,
} from "./session-followup-completion.js";

const logInfo = vi.hoisted(() => vi.fn());
vi.mock("../../../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../logger.js")>()),
  logInfo,
}));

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

it("logs the run id and reason when a yielded self-followup's command ends without resuming it", async () => {
  owner.close();
  controller = new AbortController();
  owner = SessionFollowupCompletion.bind({
    ...owner.request,
    targetSessionKey: owner.request.requesterSessionKey,
    custody: { ...owner.request.custody, signal: controller.signal, release: noop },
  });
  owner.markAccepted(owner.runId);
  const command = createProcessSessionFixture({ id: "trail-command", backgrounded: true });
  command.notifySessionTarget = {
    sessionId: owner.request.requesterSessionId,
    generation: "origin",
    sessionKey: owner.request.targetSessionKey,
  };
  addSession(command);
  logInfo.mockClear();
  try {
    await markProcessAwaitedByYield(command, owner.runId);
    expect(await owner.settle(owner.runId, yielded)).toEqual({ kind: "yielded" });
    owner.finishExecution(owner.runId);
    markExited(command, 0, null, "completed");
    await vi.waitFor(() =>
      expect(logInfo).toHaveBeenCalledWith(
        `followup: yielded run ${owner.runId} resolved (commands ended without resuming).`,
      ),
    );
  } finally {
    deleteSession(command.id);
  }
});

it.each(["stored", "not stored", "waits again", "stopped", "two commands"] as const)(
  "gives a source request the answer of the turn that its command resumed: %s",
  async (mode) => {
    const source = SessionFollowupCompletion.bind({
      runId: "first",
      targetAgentId: "main",
      targetSessionKey: "B",
      getSourceReplyDeliveryMode: () => "automatic",
      custody: { ...owner.request.custody, signal: controller.signal, release: noop },
    });
    source.markAccepted("first");
    const commands: ReturnType<typeof createProcessSessionFixture>[] = [];
    const wait = async (runId: string) => {
      const command = createProcessSessionFixture({
        id: `source-${commands.length}`,
        backgrounded: true,
      });
      command.startedByRunId = runId;
      command.notifySessionTarget = { sessionId: "s", generation: "g", sessionKey: "B" };
      commands.push(command);
      addSession(command);
      await markProcessAwaitedByYield(command, runId);
    };
    try {
      if (mode === "stored") {
        await wait("first");
        await markProcessAwaitedByYield(commands[0]!);
        commands[0]!.terminalPollObserved = true;
      }
      await wait("first");
      if (mode === "two commands") {
        await wait("first");
        expect(await source.settle("first", yielded)).toMatchObject({ kind: "terminal" });
        expect(SessionFollowupCompletion.waitingForCommand("first")).toBeUndefined();
        return;
      }
      expect(await source.settle("first", yielded)).toEqual({ kind: "yielded" });
      source.finishExecution("first");
      expect(SessionFollowupCompletion.waitingForCommand("first")).toBe(source);
      source.resumeCommand("first", "resumed");
      if (mode === "waits again") {
        await wait("resumed");
        expect(await source.settle("resumed", yielded)).toEqual({ kind: "yielded" });
        await expect(source.answerCommand("resumed", { status: "ok" })).resolves.toBe(true);
        expect(SessionFollowupCompletion.waitingForCommand("resumed")).toBe(source);
        return;
      }
      if (mode === "stopped") {
        controller.abort();
        await expect(source.answerCommand("resumed", { status: "ok" })).resolves.toBe(false);
        return;
      }
      const taken = source.take();
      const answered = source.answerCommand("resumed", { status: "ok", replyText: "answer" });
      source.finishExecution("resumed");
      await expect(taken).resolves.toEqual({ status: "ok", replyText: "answer" });
      source.confirmAnswerStored(mode === "stored");
      await expect(answered).resolves.toBe(mode === "stored");
    } finally {
      source.close();
      for (const command of commands) {
        markExited(command, 0, null, "completed");
        deleteSession(command.id);
      }
    }
  },
);

async function yieldCohort(requesterTurnRunId = "first", rearmGeneration = 1, finish = true) {
  const entry: SubagentRunRecord = {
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
