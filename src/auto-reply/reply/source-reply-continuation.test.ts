import { expect, it, vi } from "vitest";
import {
  addSession,
  deleteSession,
  markExitNoticeAdopted,
  markProcessAwaitedByYield,
  settleNotifyOnExit,
  type ProcessSession,
} from "../../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../../agents/bash-process-registry.test-helpers.js";
import {
  cancelExecRequestOwners,
  createExecRequestOwner,
  withExecRequestOwners,
} from "../../infra/exec-request-context.js";
import type { QueuedFollowupReplyDelivery } from "../get-reply-options.types.js";
import { setReplyPayloadMetadata, type ReplyPayload } from "../reply-payload.js";
import { createSettledExecution } from "./followup-delivery.test-helpers.js";
import { replyCallbackCustody } from "./reply-callback-custody.js";
import {
  resolveReplyDispatchDeliveryOutcome,
  shouldRetryReplyDispatch,
} from "./reply-dispatch-outcome.js";
import { createSessionEventReplyDelivery } from "./session-event-delivery.js";
import { prepareSourceReplyContinuation } from "./source-reply-continuation.js";
import { createMockFollowupRun } from "./test-helpers.js";
import { claimYieldedSourceReplies } from "./yielded-source-replies.js";

const sessionKey = "agent:main:a2a:default:direct:peer:ctx";
const yielded = createSettledExecution();
yielded.outcome.result.meta.yielded = true;
const withheld = { visibleReplySent: false, suppression: { reason: "channel_transform" } };

const request = (awaitsCommands = true) => {
  const source = vi.fn<NonNullable<QueuedFollowupReplyDelivery["deliverAfterCommands"]>>(
    async (batch) => batch.payloads.length > 0,
  );
  return Object.assign(source, {
    ownsCompletion: () => true,
    onYielded: vi.fn(),
    deliverAfterCommands: awaitsCommands ? source : undefined,
  });
};

function startCommand(id: string, runId: string, owner = createExecRequestOwner({ runId })) {
  const command = withExecRequestOwners(createProcessSessionFixture({ id, backgrounded: true }), [
    owner,
  ]);
  command.notifySessionTarget = { sessionId: "origin", generation: "origin", sessionKey };
  command.startedByRunId = runId;
  addSession(command);
  return command;
}

async function yieldFor(
  runId: string,
  source: ReturnType<typeof request> | QueuedFollowupReplyDelivery,
  commands: ProcessSession[],
  {
    sendPolicy = "allow" as "allow" | "deny",
    abortSignal = undefined as AbortSignal | undefined,
  } = {},
) {
  for (const command of commands) {
    await markProcessAwaitedByYield(command, runId);
  }
  const custody = vi.fn();
  const deliver: QueuedFollowupReplyDelivery = Object.assign(
    async (...batch: Parameters<QueuedFollowupReplyDelivery>) => {
      await source(...batch);
    },
    {
      ownsCompletion: source.ownsCompletion,
      onYielded: source.onYielded,
      deliverAfterCommands: source.deliverAfterCommands,
    },
  );
  const followupRun = createMockFollowupRun({
    originatingChannel: "a2a",
    abortSignal,
    queuedFollowupReplyDisposition: { kind: "deliver", sendPolicy, deliver },
  });
  Object.assign(followupRun, { [replyCallbackCustody]: { retain: () => custody } });
  await prepareSourceReplyContinuation({ followupRun, sessionKey }, runId)?.settle(yielded);
  return { followupRun, custody };
}

function wake(
  command: ProcessSession,
  signal = new AbortController().signal,
  newerInputJoined = false,
) {
  const claim = claimYieldedSourceReplies(command.startedByRunId, signal);
  const onDelivered = vi.fn();
  const delivery = createSessionEventReplyDelivery({
    options: { agentId: "main", sessionKey, source: "exec" },
    agentId: "main",
    sessionKey,
    signal,
    target: () => undefined,
    route: () => undefined,
    prepareCurrent: async () => {},
    assertCurrent: () => {},
    assertEffectCurrent: () => {},
    sourceReplyDelivered: () => false,
    yieldedReplies: claim.read,
    newerInputJoined: () => newerInputJoined,
    onDelivered,
  });
  return { claim, delivery, onDelivered };
}

async function release(command: ProcessSession, adopted = true) {
  if (adopted) {
    markExitNoticeAdopted(command);
  }
  settleNotifyOnExit(command);
  deleteSession(command.id);
  await new Promise(setImmediate);
}

async function finish(command: ProcessSession, text?: string) {
  const turn = wake(command);
  if (text) {
    await turn.delivery.deliver({ text }, "final");
  }
  await release(command);
  return turn;
}

const answered = (text: string) => ({ payloads: [{ text }], completion: { kind: "completed" } });

it("answers the source request once when the command's wake answers", async () => {
  const source = request();
  const command = startCommand("single", "single");
  const { custody } = await yieldFor("single", source, [command]);
  expect(source.onYielded).toHaveBeenCalledOnce();
  expect(source).not.toHaveBeenCalled();
  expect(custody).not.toHaveBeenCalled();

  const { delivery, onDelivered } = wake(command);
  await delivery.deliver({ text: "answer" }, "final");
  expect(source.mock.calls).toMatchObject([[answered("answer")]]);
  expect(custody).toHaveBeenCalledOnce();
  expect(delivery.delivered).toBe(true);
  expect(onDelivered).toHaveBeenCalledOnce();
  expect(await delivery.deliver({ text: "more" }, "final")).toEqual(withheld);
  await release(command);
  expect(source).toHaveBeenCalledOnce();
});

it.each([
  ["whose source does not await commands", false, false],
  ["that only started a declared service", true, true],
])("does not hold a request %s", async (label, awaitsCommands, independentService) => {
  const source = request(awaitsCommands);
  const command = startCommand(label, label);
  command.independentService = independentService || undefined;
  const { followupRun } = await yieldFor(label, source, [command]);
  expect(source.onYielded).not.toHaveBeenCalled();
  expect(followupRun.queuedFollowupReplyDisposition?.kind).toBe("deliver");
  await release(command);
  expect(source).not.toHaveBeenCalled();
});

type Owner = ReturnType<typeof createExecRequestOwner>;
type Stop = (command: ProcessSession, owner: Owner, channel: AbortController) => void;
it.each<[string, Stop, boolean, object | undefined]>([
  ["the command is cancelled", (c) => (c.requestCancelled = true), false, { kind: "aborted" }],
  [
    "an agent stops the command with the process tool",
    (c) => Object.assign(c, { cancellationRequested: true, exitReason: "manual-cancel" }),
    false,
    { kind: "aborted" },
  ],
  [
    "the request owner is cancelled",
    (_c, o) => cancelExecRequestOwners([o]),
    false,
    { kind: "aborted" },
  ],
  [
    "no wake is adopted",
    () => {},
    false,
    { kind: "failed", error: "The command did not resume the chat." },
  ],
  ["the adopted wake has no text", () => {}, true, { kind: "completed" }],
  ["the channel stops", (_c, _o, channel) => channel.abort(), false, undefined],
])("ends the wait without an answer when %s", async (label, stop, adopted, completion) => {
  const source = request();
  const [owner, channel] = [createExecRequestOwner({ runId: label }), new AbortController()];
  const command = startCommand(label, label, owner);
  const { custody } = await yieldFor(label, source, [command], {
    abortSignal: channel.signal,
  });
  stop(command, owner, channel);
  await release(command, adopted);
  expect(source.mock.calls).toMatchObject(completion ? [[{ payloads: [], completion }]] : []);
  expect(custody).toHaveBeenCalledOnce();
});

it.each<[string, ReplyPayload | undefined, "block" | "final"]>([
  ["nothing", undefined, "final"],
  ["only a file", { mediaUrl: "file:///tmp/chart.png" }, "final"],
  [
    "a waiting status",
    setReplyPayloadMetadata({ text: "waiting" }, { continuationStatus: true }),
    "final",
  ],
  ["an early block", { text: "both results" }, "block"],
])("keeps the request open when the first of two wakes has %s", async (label, payload, kind) => {
  const source = request();
  const [first, second] = ["a", "b"].map((id) => startCommand(`${id}-${label}`, label));
  await yieldFor(label, source, [first!, second!]);
  const { delivery } = wake(first!);
  if (payload) {
    const outcome = await delivery.deliver(payload, kind);
    expect(outcome).toEqual(kind === "final" ? withheld : { visibleReplySent: false });
    expect(shouldRetryReplyDispatch(resolveReplyDispatchDeliveryOutcome(outcome))).toBe(
      kind === "block",
    );
  }
  await release(first!);
  expect(source).not.toHaveBeenCalled();
  expect(delivery.delivered).toBe(false);
  await finish(second!, "both results");
  expect(source.mock.calls).toMatchObject([[answered("both results")]]);
});

it("fails the request when only an earlier wake was adopted", async () => {
  const source = request();
  const [first, last] = ["adopted", "lost"].map((id) => startCommand(id, "partly-lost"));
  await yieldFor("partly-lost", source, [first!, last!]);
  await finish(first!);
  await release(last!, false);
  expect(source.mock.calls).toMatchObject([[{ payloads: [], completion: { kind: "failed" } }]]);
});

it("gives a later request only the answer of its own command", async () => {
  const [first, second] = [request(), request()];
  const older = startCommand("older", "run-a");
  await yieldFor("run-a", first, [older]);
  const newer = startCommand("newer", "run-b");
  await yieldFor("run-b", second, [older, newer]);
  await finish(older, "older answer");
  expect(first.mock.calls).toMatchObject([[answered("older answer")]]);
  expect(second).not.toHaveBeenCalled();
  await finish(newer, "newer answer");
  expect(second.mock.calls).toMatchObject([[answered("newer answer")]]);
});

it.each([false, true])(
  "weighs an earlier run's command after its own command ends (cancelled: %s)",
  async (cancelled) => {
    const source = request();
    const earlier = startCommand(`earlier-${cancelled}`, `closed-${cancelled}`);
    const own = startCommand(`own-${cancelled}`, `open-${cancelled}`);
    await yieldFor(`open-${cancelled}`, source, [earlier, own]);
    own.requestCancelled = cancelled || undefined;
    await release(own);
    expect(source.mock.calls).toMatchObject(
      cancelled ? [[{ completion: { kind: "aborted" } }]] : [],
    );
    await finish(earlier, "answer");
    expect(source).toHaveBeenCalledOnce();
    expect(source.mock.lastCall![0]).toMatchObject(
      cancelled ? { payloads: [] } : answered("answer"),
    );
  },
);

it.each(["answers", "is stopped", "is denied"] as const)(
  "moves the request to the next command when the wake yields again and %s",
  async (end) => {
    const source = request();
    const [first, sibling] = ["first", "sibling"].map((id) => startCommand(`${id}-${end}`, end));
    await yieldFor(end, source, [first!, sibling!], {
      sendPolicy: end === "is denied" ? "deny" : "allow",
    });
    const turn = new AbortController();
    const { claim } = wake(first!, turn.signal);
    const next = startCommand(`next-${end}`, `wake-${end}`);
    await yieldFor(`wake-${end}`, claim.bindDelivery(vi.fn()), [next]);
    expect(wake(sibling!).claim.read()).toBeUndefined();
    await release(first!);
    await release(sibling!);
    expect(source).not.toHaveBeenCalled();

    if (end === "is stopped") {
      turn.abort();
      await release(next, false);
      expect(source.mock.calls).toMatchObject([
        [{ payloads: [], completion: { kind: "aborted" } }],
      ]);
      return;
    }
    const { delivery } = wake(next);
    const sent = delivery.deliver({ text: "new answer" }, "final");
    if (end === "is denied") {
      await expect(sent).rejects.toThrow("No waiting request took the answer.");
    } else {
      await sent;
    }
    await release(next);
    expect(source.mock.calls).toMatchObject([
      [end === "is denied" ? { payloads: [] } : answered("new answer")],
    ]);
    expect(delivery.delivered).toBe(end === "answers");
  },
);

it.each([
  ["the answer to a newer message", false],
  ["the request's own answer", true],
])("gives the request, after a newer message joined its wake, %s: %s", async (label, own) => {
  const source = request();
  const command = startCommand(label, label);
  await yieldFor(label, source, [command]);
  const { delivery } = wake(command, undefined, true);
  await delivery.deliver(
    setReplyPayloadMetadata({ text: "answer" }, own ? { precedingInputAnswer: true } : {}),
    "final",
  );
  await release(command);
  expect(source.mock.calls).toMatchObject([
    [own ? answered("answer") : { payloads: [], completion: { kind: "completed" } }],
  ]);
});

it("does not count an answer that the request's send policy holds back", async () => {
  const source = request();
  const command = startCommand("denied", "denied");
  await yieldFor("denied", source, [command], { sendPolicy: "deny" });
  const { delivery, onDelivered } = await finish(command, "answer");
  expect(source.mock.calls).toMatchObject([[{ payloads: [], completion: { kind: "completed" } }]]);
  expect(delivery.delivered).toBe(false);
  expect(onDelivered).not.toHaveBeenCalled();
});

const lost = async () => {
  throw new Error("store is gone");
};
const refused = async () => false;
const stored = async () => true;
it.each([
  ["the first save throws", lost, stored, undefined],
  ["the first task refuses it", refused, stored, undefined],
  ["both saves throw", lost, lost, "store is gone"],
  ["one task refuses it and the other save throws", refused, lost, "did not store the answer"],
  ["both tasks refuse it", refused, refused, "did not store the answer"],
])("counts an answer as delivered only when a task stored it: %s", async (label, a, b, error) => {
  const [first, second] = [request(), request()];
  first.mockImplementation(a);
  second.mockImplementation(b);
  const command = startCommand(label, label);
  await yieldFor(label, first, [command]);
  await yieldFor(`later ${label}`, second, [command]);
  const { delivery, onDelivered } = wake(command);
  const sent = delivery.deliver({ text: "answer" }, "final");
  await (error ? expect(sent).rejects.toThrow(error) : sent);
  expect(first).toHaveBeenCalledOnce();
  expect(second).toHaveBeenCalledOnce();
  expect(delivery.delivered).toBe(!error);
  expect(onDelivered).toHaveBeenCalledTimes(error ? 0 : 1);
  await release(command);
});
