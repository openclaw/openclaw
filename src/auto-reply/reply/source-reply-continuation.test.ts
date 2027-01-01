import { expect, it, vi } from "vitest";
import {
  addSession,
  deleteSession,
  markExitNoticeAdopted,
  markProcessAwaitedByYield,
  settleNotifyOnExit,
} from "../../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../../agents/bash-process-registry.test-helpers.js";
import type {
  QueuedFollowupReplyBatch,
  QueuedFollowupReplyDelivery,
} from "../get-reply-options.types.js";
import type { AgentTurnExecutionResult } from "./agent-runner-execution.types.js";
import { settleReplyPendingFinalDelivery } from "./dispatch-from-config.pending-final.js";
import { replyCallbackCustody } from "./reply-callback-custody.js";
import {
  resolveReplyDispatchDeliveryOutcome,
  shouldRetryReplyDispatch,
} from "./reply-dispatch-outcome.js";
import type { YieldedSourceReply } from "./session-event-contract.js";
import { createSessionEventReplyDelivery } from "./session-event-delivery.js";
import { prepareSourceReplyContinuation } from "./source-reply-continuation.js";
import { createMockFollowupRun } from "./test-helpers.js";

// The record write is the one part that a test cannot fail from outside.
vi.mock("./dispatch-from-config.pending-final.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./dispatch-from-config.pending-final.js")>();
  return {
    ...actual,
    settleReplyPendingFinalDelivery: vi.fn(actual.settleReplyPendingFinalDelivery),
  };
});

const sessionKey = "agent:main:a2a:default:direct:peer:ctx";
const yielded = {
  outcome: { kind: "settled", status: "ok", result: { meta: { yielded: true } } },
} as unknown as AgentTurnExecutionResult;

// The wake that passes a request on hands the next wait a callback like the one a channel sets.
const asCallback = ({ deliver }: YieldedSourceReply): QueuedFollowupReplyDelivery =>
  Object.assign(
    async (batch: QueuedFollowupReplyBatch) => {
      await deliver(batch);
    },
    {
      deliverWithReceipt: deliver,
      ownsCompletion: deliver.ownsCompletion,
      onYielded: deliver.onYielded,
    },
  );

it.each(["answers", "yields again", "is lost", "is shared"] as const)(
  "keeps the source request open until the command's wake %s",
  async (wake) => {
    const reply = () => Object.assign(vi.fn(), { ownsCompletion: () => true, onYielded: vi.fn() });
    const [source, second] = [reply(), reply()];
    const startCommand = async (runId: string, deliver: QueuedFollowupReplyDelivery) => {
      const command = createProcessSessionFixture({ id: runId, backgrounded: true });
      command.notifySessionTarget = { sessionId: "origin", generation: "origin", sessionKey };
      addSession(command);
      await markProcessAwaitedByYield(command, runId);
      const followupRun = createMockFollowupRun({
        originatingChannel: "a2a",
        queuedFollowupReplyDisposition: { kind: "deliver", sendPolicy: "allow", deliver },
      });
      await prepareSourceReplyContinuation({ followupRun, sessionKey }, runId)?.settle(yielded);
      return command;
    };
    const finish = (command: Awaited<ReturnType<typeof startCommand>>, text?: string) => {
      command.yieldedSourceReplies?.forEach(({ finals }) =>
        finals.push(...(text ? [{ text }] : [])),
      );
      if (wake !== "is lost") {
        markExitNoticeAdopted(command);
      }
      settleNotifyOnExit(command);
      deleteSession(command.id);
    };
    let command = await startCommand("first", source);
    if (wake === "is shared") {
      await markProcessAwaitedByYield(command, "later");
      finish(await startCommand("later", second), "other");
      await vi.waitFor(() => expect(second).toHaveBeenCalledOnce());
    }
    if (wake === "yields again") {
      const next = await startCommand("second", asCallback([...command.yieldedSourceReplies!][0]!));
      finish(command);
      command = next;
    }
    await new Promise(setImmediate);
    expect(source).not.toHaveBeenCalled();
    finish(command, wake === "is lost" ? undefined : "answer");
    await vi.waitFor(() => expect(source).toHaveBeenCalledOnce());
    expect(source.mock.calls[0]![0]).toMatchObject(
      wake === "is lost"
        ? { payloads: [], completion: { kind: "failed", notice: expect.stringContaining("retry") } }
        : { payloads: [{ text: "answer" }], completion: { kind: "completed" } },
    );
    expect(second).toHaveBeenCalledTimes(wake === "is shared" ? 1 : 0);
  },
);

it("keeps the request open when the first wake answers nothing", async () => {
  const source = Object.assign(vi.fn(), { ownsCompletion: () => true, onYielded: vi.fn() });
  const start = (id: string) => {
    const command = createProcessSessionFixture({ id, backgrounded: true });
    command.notifySessionTarget = { sessionId: "origin", generation: "origin", sessionKey };
    command.startedByRunId = "quiet-run";
    addSession(command);
    return command;
  };
  const commands = [start("quiet-first"), start("quiet-second")];
  for (const command of commands) {
    await markProcessAwaitedByYield(command, "quiet-run");
  }
  const followupRun = createMockFollowupRun({
    originatingChannel: "a2a",
    queuedFollowupReplyDisposition: { kind: "deliver", sendPolicy: "allow", deliver: source },
  });
  await prepareSourceReplyContinuation({ followupRun, sessionKey }, "quiet-run")?.settle(yielded);
  const finish = (command: (typeof commands)[number], text?: string) => {
    command.yieldedSourceReplies?.forEach(({ finals }) => finals.push(...(text ? [{ text }] : [])));
    markExitNoticeAdopted(command);
    settleNotifyOnExit(command);
    deleteSession(command.id);
  };

  finish(commands[0]!);
  await new Promise(setImmediate);
  expect(source).not.toHaveBeenCalled();
  const [waiting] = commands[1]!.yieldedSourceReplies!;
  finish(commands[1]!, "both results");
  await vi.waitFor(() => expect(source).toHaveBeenCalledOnce());
  expect(source.mock.calls[0]![0]).toMatchObject({ payloads: [{ text: "both results" }] });
  // A later wake that still holds the request has nothing left to hand it.
  await expect(waiting!.send()).resolves.toBe(false);
});

it("does not hold a request for a service that need not exit", async () => {
  const source = Object.assign(vi.fn(), { ownsCompletion: () => true, onYielded: vi.fn() });
  const start = async (id: string, independentService?: true) => {
    const command = createProcessSessionFixture({ id, backgrounded: true });
    command.notifySessionTarget = { sessionId: "origin", generation: "origin", sessionKey };
    command.startedByRunId = "service-run";
    command.independentService = independentService;
    addSession(command);
    await markProcessAwaitedByYield(command, "service-run");
    return command;
  };
  const service = await start("service", true);
  const command = await start("command");
  const followupRun = createMockFollowupRun({
    originatingChannel: "a2a",
    queuedFollowupReplyDisposition: { kind: "deliver", sendPolicy: "allow", deliver: source },
  });
  await prepareSourceReplyContinuation({ followupRun, sessionKey }, "service-run")?.settle(yielded);
  markExitNoticeAdopted(command);
  settleNotifyOnExit(command);
  await vi.waitFor(() => expect(source).toHaveBeenCalledOnce());
  expect(source.mock.calls[0]).toMatchObject([{ payloads: [], completion: { kind: "completed" } }]);
  deleteSession(command.id);
  deleteSession(service.id);
});

it.each(["then answers", "then answers nothing"] as const)(
  "keeps the request open when the first wake has only a file and the second %s",
  async (second) => {
    const source = Object.assign(vi.fn(), { ownsCompletion: () => true, onYielded: vi.fn() });
    const start = async (id: string) => {
      const command = createProcessSessionFixture({ id, backgrounded: true });
      command.notifySessionTarget = { sessionId: "origin", generation: "origin", sessionKey };
      command.startedByRunId = `file-${second}`;
      addSession(command);
      await markProcessAwaitedByYield(command, `file-${second}`);
      return command;
    };
    const commands = [await start(`a-${second}`), await start(`b-${second}`)];
    const followupRun = createMockFollowupRun({
      originatingChannel: "a2a",
      queuedFollowupReplyDisposition: { kind: "deliver", sendPolicy: "allow", deliver: source },
    });
    await prepareSourceReplyContinuation({ followupRun, sessionKey }, `file-${second}`)?.settle(
      yielded,
    );
    const finish = (command: (typeof commands)[number]) => {
      markExitNoticeAdopted(command);
      settleNotifyOnExit(command);
      deleteSession(command.id);
    };
    const [waiting] = commands[0]!.yieldedSourceReplies!;
    const file = { mediaUrl: "file:///tmp/chart.png" };

    waiting!.finals.push(file);
    await expect(waiting!.send()).resolves.toBe(false);
    finish(commands[0]!);
    await new Promise(setImmediate);
    expect(source).not.toHaveBeenCalled();

    if (second === "then answers") {
      waiting!.finals.push({ text: "answer" });
      await expect(waiting!.send()).resolves.toBe(true);
    }
    finish(commands[1]!);
    await vi.waitFor(() => expect(source).toHaveBeenCalledOnce());
    expect(source.mock.calls[0]![0]).toMatchObject({
      payloads: second === "then answers" ? [file, { text: "answer" }] : [file],
      completion: { kind: "completed" },
    });
  },
);

it("keeps the callback's owner until its receipt settles", async () => {
  const stored = Promise.withResolvers<{ visibleReplySent: boolean }>();
  const source = Object.assign(vi.fn(), {
    ownsCompletion: () => true,
    onYielded: vi.fn(),
    deliverWithReceipt: vi.fn(() => stored.promise),
  });
  const command = createProcessSessionFixture({ id: "slow-store", backgrounded: true });
  command.notifySessionTarget = { sessionId: "origin", generation: "origin", sessionKey };
  addSession(command);
  await markProcessAwaitedByYield(command, "slow-store");
  const followupRun = createMockFollowupRun({
    originatingChannel: "a2a",
    queuedFollowupReplyDisposition: { kind: "deliver", sendPolicy: "allow", deliver: source },
  });
  const release = vi.fn();
  Object.assign(followupRun, { [replyCallbackCustody]: { retain: () => release } });
  await prepareSourceReplyContinuation({ followupRun, sessionKey }, "slow-store")?.settle(yielded);
  const [waiting] = command.yieldedSourceReplies!;
  waiting!.finals.push({ text: "answer" });

  const sent = waiting!.send();
  await new Promise(setImmediate);
  expect(release).not.toHaveBeenCalled();
  stored.resolve({ visibleReplySent: true });
  await expect(sent).resolves.toBe(true);
  expect(release).toHaveBeenCalledOnce();
  markExitNoticeAdopted(command);
  settleNotifyOnExit(command);
  deleteSession(command.id);
});

it("frees the other commands when a wake passes the request to a new command", async () => {
  const source = Object.assign(vi.fn(), { ownsCompletion: () => true, onYielded: vi.fn() });
  const start = async (id: string, runId: string) => {
    const command = createProcessSessionFixture({ id, backgrounded: true });
    command.notifySessionTarget = { sessionId: "origin", generation: "origin", sessionKey };
    command.startedByRunId = runId;
    addSession(command);
    await markProcessAwaitedByYield(command, runId);
    return command;
  };
  const wait = async (runId: string, deliver: QueuedFollowupReplyDelivery) => {
    const followupRun = createMockFollowupRun({
      originatingChannel: "a2a",
      queuedFollowupReplyDisposition: { kind: "deliver", sendPolicy: "allow", deliver },
    });
    await prepareSourceReplyContinuation({ followupRun, sessionKey }, runId)?.settle(yielded);
  };
  const finish = (command: Awaited<ReturnType<typeof start>>) => {
    markExitNoticeAdopted(command);
    settleNotifyOnExit(command);
    deleteSession(command.id);
  };
  const first = await start("first-of-two", "two-commands");
  const sibling = await start("sibling", "two-commands");
  await wait("two-commands", source);
  const [passedOn] = sibling.yieldedSourceReplies!;
  const next = await start("next", "first-wake");
  await wait("first-wake", asCallback(passedOn!));

  // The sibling's own reply takes its normal route, because no task waits for it now.
  expect([...sibling.yieldedSourceReplies!]).toEqual([]);
  finish(first);
  finish(sibling);
  await new Promise(setImmediate);
  expect(source).not.toHaveBeenCalled();
  const [waiting] = next.yieldedSourceReplies!;
  waiting!.finals.push({ text: "new answer" });
  await expect(passedOn!.send()).resolves.toBe(false);
  await expect(waiting!.send()).resolves.toBe(true);
  expect(source).toHaveBeenCalledOnce();
  expect(source.mock.calls[0]).toMatchObject([{ payloads: [{ text: "new answer" }] }]);
  finish(next);
});

it.each([
  ["took the answer", { visibleReplySent: true }, true],
  ["took nothing", { visibleReplySent: false }, false],
  ["reports nothing, as plugins do today,", undefined, true],
] as const)("tells the wake when the source %s", async (_label, receipt, sent) => {
  // A callback that opts in is asked for its receipt; any other has delivered once it resolves.
  const source = Object.assign(vi.fn(), {
    ownsCompletion: () => true,
    onYielded: vi.fn(),
    ...(receipt && { deliverWithReceipt: vi.fn(async () => receipt) }),
  });
  const command = createProcessSessionFixture({ id: "receipt", backgrounded: true });
  command.notifySessionTarget = { sessionId: "origin", generation: "origin", sessionKey };
  addSession(command);
  await markProcessAwaitedByYield(command, "receipt-run");
  const followupRun = createMockFollowupRun({
    originatingChannel: "a2a",
    queuedFollowupReplyDisposition: { kind: "deliver", sendPolicy: "allow", deliver: source },
  });
  await prepareSourceReplyContinuation({ followupRun, sessionKey }, "receipt-run")?.settle(yielded);
  const [waiting] = command.yieldedSourceReplies!;
  waiting!.finals.push({ text: "answer" });
  await expect(waiting!.send()).resolves.toBe(sent);
  markExitNoticeAdopted(command);
  settleNotifyOnExit(command);
  deleteSession(command.id);
});

it("gives a later request only the answer of its own command", async () => {
  const reply = () => Object.assign(vi.fn(), { ownsCompletion: () => true, onYielded: vi.fn() });
  const start = (id: string, runId: string) => {
    const command = createProcessSessionFixture({ id, backgrounded: true });
    command.notifySessionTarget = { sessionId: "origin", generation: "origin", sessionKey };
    command.startedByRunId = runId;
    addSession(command);
    return command;
  };
  const wait = async (runId: string, deliver: QueuedFollowupReplyDelivery) => {
    const followupRun = createMockFollowupRun({
      originatingChannel: "a2a",
      queuedFollowupReplyDisposition: { kind: "deliver", sendPolicy: "allow", deliver },
    });
    await prepareSourceReplyContinuation({ followupRun, sessionKey }, runId)?.settle(yielded);
  };
  const finish = (command: ReturnType<typeof start>, text: string) => {
    command.yieldedSourceReplies?.forEach(({ finals }) => finals.push({ text }));
    markExitNoticeAdopted(command);
    settleNotifyOnExit(command);
    deleteSession(command.id);
  };
  const [first, second] = [reply(), reply()];
  const older = start("older", "run-a");
  await markProcessAwaitedByYield(older, "run-a");
  await wait("run-a", first);
  const newer = start("newer", "run-b");
  await markProcessAwaitedByYield(older, "run-b");
  await markProcessAwaitedByYield(newer, "run-b");
  await wait("run-b", second);

  finish(older, "older answer");
  await vi.waitFor(() => expect(first).toHaveBeenCalledOnce());
  expect(second).not.toHaveBeenCalled();
  finish(newer, "newer answer");
  await vi.waitFor(() => expect(second).toHaveBeenCalledOnce());
  expect(second.mock.calls[0]![0]).toMatchObject({ payloads: [{ text: "newer answer" }] });
});

it.each(["stores", "rejects"] as const)(
  "counts the wake's answer as delivered only when the task %s it",
  async (store) => {
    const stored = Promise.withResolvers<boolean>();
    const onDelivered = vi.fn();
    const sources = new Set([
      {
        finals: [] as { text: string }[],
        replyMode: "automatic" as const,
        deliver: vi.fn(),
        hasAnswer: () => true,
        send: () => stored.promise,
      },
    ]);
    const delivery = createSessionEventReplyDelivery({
      options: {
        agentId: "main",
        sessionKey,
        source: "exec",
        readYieldedSourceReplies: () => sources,
      },
      agentId: "main",
      sessionKey,
      signal: new AbortController().signal,
      target: () => undefined,
      route: () => undefined,
      prepareCurrent: async () => {},
      assertCurrent: () => {},
      assertEffectCurrent: () => {},
      sourceReplyDelivered: () => false,
      onDelivered,
    });
    // The reply dispatcher must not record the buffered answer as sent.
    await expect(delivery.deliver({ text: "answer" }, "final")).resolves.toMatchObject({
      visibleReplySent: false,
      suppression: { reason: "adapter_returned_no_identity" },
    });
    const confirmed = delivery.confirmSources();
    expect(delivery.delivered).toBe(false);
    expect(onDelivered).not.toHaveBeenCalled();
    if (store === "stores") {
      stored.resolve(true);
    } else {
      stored.reject(new Error("store is full"));
    }
    await confirmed;
    expect(delivery.delivered).toBe(store === "stores");
    expect(onDelivered).toHaveBeenCalledTimes(store === "stores" ? 1 : 0);
  },
);

it("records the delivery of one task when another task's write is refused", async () => {
  const onDelivered = vi.fn();
  const source = (send: () => Promise<boolean>) => ({
    hasAnswer: () => true,
    finals: [] as { text: string }[],
    replyMode: "automatic" as const,
    deliver: vi.fn(),
    send,
  });
  const sources = new Set([
    source(async () => true),
    source(async () => {
      throw new Error("store is full");
    }),
  ]);
  const delivery = createSessionEventReplyDelivery({
    options: {
      agentId: "main",
      sessionKey,
      source: "exec",
      readYieldedSourceReplies: () => sources,
    },
    agentId: "main",
    sessionKey,
    signal: new AbortController().signal,
    target: () => undefined,
    route: () => undefined,
    prepareCurrent: async () => {},
    assertCurrent: () => {},
    assertEffectCurrent: () => {},
    sourceReplyDelivered: () => false,
    onDelivered,
  });
  await delivery.deliver({ text: "answer" }, "final");
  vi.mocked(settleReplyPendingFinalDelivery).mockClear();
  await delivery.confirmSources();
  expect(delivery.deliveryError).toBe("store is full");
  expect(delivery.delivered).toBe(true);
  expect(settleReplyPendingFinalDelivery).toHaveBeenCalledOnce();
  expect(onDelivered).toHaveBeenCalledOnce();
});

it("settles the wake when the delivery record cannot be written", async () => {
  const onDelivered = vi.fn();
  const sources = new Set([
    {
      finals: [] as { text: string }[],
      replyMode: "automatic" as const,
      deliver: vi.fn(),
      hasAnswer: () => true,
      send: async () => true,
    },
  ]);
  const delivery = createSessionEventReplyDelivery({
    options: {
      agentId: "main",
      sessionKey,
      source: "exec",
      readYieldedSourceReplies: () => sources,
    },
    agentId: "main",
    sessionKey,
    signal: new AbortController().signal,
    target: () => undefined,
    route: () => undefined,
    prepareCurrent: async () => {},
    assertCurrent: () => {},
    assertEffectCurrent: () => {},
    sourceReplyDelivered: () => false,
    onDelivered,
  });
  await delivery.deliver({ text: "answer" }, "final");
  vi.mocked(settleReplyPendingFinalDelivery).mockRejectedValueOnce(new Error("database is gone"));
  await expect(delivery.confirmSources()).resolves.toBeUndefined();
  expect(delivery.deliveryError).toBe("database is gone");
  expect(onDelivered).toHaveBeenCalledOnce();
});

it("leaves a reply sent before the final to be carried by the final", async () => {
  const onDelivered = vi.fn();
  const source = {
    finals: [] as { text: string }[],
    replyMode: "automatic" as const,
    deliver: vi.fn(),
    hasAnswer: () => true,
    send: async () => true,
  };
  const delivery = createSessionEventReplyDelivery({
    options: {
      agentId: "main",
      sessionKey,
      source: "exec",
      readYieldedSourceReplies: () => new Set([source]),
    },
    agentId: "main",
    sessionKey,
    signal: new AbortController().signal,
    target: () => undefined,
    route: () => undefined,
    prepareCurrent: async () => {},
    assertCurrent: () => {},
    assertEffectCurrent: () => {},
    sourceReplyDelivered: () => false,
    onDelivered,
  });
  const answer = { text: "answer", mediaUrl: "chart.png" };
  const early = await delivery.deliver(answer, "block");
  // Any "delivered" outcome here makes the runner drop the final, and the text with it.
  expect(shouldRetryReplyDispatch(resolveReplyDispatchDeliveryOutcome(early))).toBe(true);
  expect(source.finals).toEqual([]);
  await delivery.deliver(answer, "final");
  await delivery.confirmSources();
  expect(source.finals).toEqual([answer]);
  expect(onDelivered).toHaveBeenCalledOnce();
});
