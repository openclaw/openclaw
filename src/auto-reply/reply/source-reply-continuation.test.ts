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
  type ExecRequestOwner,
} from "../../infra/exec-request-context.js";
import type { QueuedFollowupReplyDelivery } from "../get-reply-options.types.js";
import { setReplyPayloadMetadata, type ReplyPayload } from "../reply-payload.js";
import type { AgentTurnExecutionResult } from "./agent-runner-execution.types.js";
import { settleReplyPendingFinalDelivery } from "./dispatch-from-config.pending-final.js";
import { replyCallbackCustody } from "./reply-callback-custody.js";
import {
  resolveReplyDispatchDeliveryOutcome,
  shouldRetryReplyDispatch,
} from "./reply-dispatch-outcome.js";
import { createSessionEventReplyDelivery } from "./session-event-delivery.js";
import { prepareSourceReplyContinuation } from "./source-reply-continuation.js";
import { createMockFollowupRun } from "./test-helpers.js";

vi.mock("./dispatch-from-config.pending-final.js", async (original) => ({
  ...(await original<typeof import("./dispatch-from-config.pending-final.js")>()),
  settleReplyPendingFinalDelivery: vi.fn(),
}));

const sessionKey = "agent:main:a2a:default:direct:peer:ctx";
const yielded = {
  outcome: { kind: "settled", status: "ok", result: { meta: { yielded: true } } },
} as unknown as AgentTurnExecutionResult;

const request = () => Object.assign(vi.fn(), { ownsCompletion: () => true, onYielded: vi.fn() });

function startCommand(id: string, runId: string, owners?: ExecRequestOwner[]) {
  const command = withExecRequestOwners(
    createProcessSessionFixture({ id, backgrounded: true }),
    owners,
  );
  command.notifySessionTarget = { sessionId: "origin", generation: "origin", sessionKey };
  command.startedByRunId = runId;
  addSession(command);
  return command;
}

async function yieldFor(
  runId: string,
  deliver: QueuedFollowupReplyDelivery,
  commands: ProcessSession[],
  release?: () => void,
  sendPolicy: "allow" | "deny" = "allow",
  abortSignal?: AbortSignal,
) {
  for (const command of commands) {
    await markProcessAwaitedByYield(command, runId);
  }
  const followupRun = createMockFollowupRun({
    originatingChannel: "a2a",
    abortSignal,
    queuedFollowupReplyDisposition: { kind: "deliver", sendPolicy, deliver },
  });
  if (release) {
    Object.assign(followupRun, { [replyCallbackCustody]: { retain: () => release } });
  }
  await prepareSourceReplyContinuation({ followupRun, sessionKey }, runId)?.settle(yielded);
}

function wakeDelivery(command: ProcessSession) {
  command.exitInWake = true;
  const waiting = new Set(command.yieldedSourceReplies);
  const onDelivered = vi.fn();
  const delivery = createSessionEventReplyDelivery({
    options: {
      agentId: "main",
      sessionKey,
      source: "exec",
      readYieldedSourceReplies: () => waiting,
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
  return { delivery, onDelivered };
}

async function finish(command: ProcessSession, payload?: ReplyPayload, resumed = true) {
  const wake = wakeDelivery(command);
  if (payload) {
    await wake.delivery.deliver(payload, "final");
  }
  if (resumed) {
    await wake.delivery.confirmSources();
    markExitNoticeAdopted(command);
  }
  settleNotifyOnExit(command);
  deleteSession(command.id);
  await new Promise(setImmediate);
  return wake;
}

it("answers the source request when the command's wake answers", async () => {
  const [source, release] = [request(), vi.fn()];
  const command = startCommand("single", "single-run");
  await yieldFor("single-run", source, [command], release);
  expect(source.onYielded).toHaveBeenCalledOnce();
  expect(source).not.toHaveBeenCalled();
  expect(release).not.toHaveBeenCalled();

  const { delivery, onDelivered } = await finish(command, { text: "answer" });
  expect(source).toHaveBeenCalledOnce();
  expect(source.mock.calls[0]![0]).toMatchObject({
    payloads: [{ text: "answer" }],
    completion: { kind: "completed" },
  });
  expect(release).toHaveBeenCalledOnce();
  expect(delivery.delivered).toBe(true);
  expect(onDelivered).toHaveBeenCalledOnce();
});

it.each(["request", "command"])(
  "reports a stop of the %s that ends the wait as aborted",
  async (stopped) => {
    const source = request();
    const owner = createExecRequestOwner({ runId: `stop-${stopped}`, sessionKey });
    const command = startCommand(stopped, `stop-${stopped}`, [owner]);
    await yieldFor(`stop-${stopped}`, source, [command]);
    if (stopped === "request") {
      cancelExecRequestOwners([owner]);
    } else {
      command.requestCancelled = true;
    }
    await finish(command, undefined, false);
    expect(source.mock.calls).toMatchObject([[{ payloads: [], completion: { kind: "aborted" } }]]);
  },
);

it("fails the source request when the command ends without a wake", async () => {
  const source = request();
  const command = startCommand("lost", "lost-run");
  await yieldFor("lost-run", source, [command]);
  await finish(command, undefined, false);
  expect(source).toHaveBeenCalledOnce();
  expect(source.mock.calls[0]![0]).toMatchObject({ payloads: [], completion: { kind: "failed" } });
});

it.each([
  ["nothing", undefined],
  ["only a file", { mediaUrl: "file:///tmp/chart.png" }],
] as const)("keeps the request open when the first of two wakes has %s", async (label, first) => {
  const source = request();
  const commands = ["a", "b"].map((id) => startCommand(`${id}-${label}`, label));
  await yieldFor(label, source, commands);
  const { delivery } = await finish(commands[0]!, first);
  expect(source).not.toHaveBeenCalled();
  expect(delivery.delivered).toBe(false);
  await finish(commands[1]!, { text: "both results" });
  expect(source).toHaveBeenCalledOnce();
  expect(source.mock.calls[0]![0].payloads.at(-1)).toMatchObject({ text: "both results" });
});

it("moves the request to the next command when the wake yields again", async () => {
  const source = request();
  const commands = [startCommand("first", "two"), startCommand("sibling", "two")];
  await yieldFor("two", source, commands);
  const [passedOn] = commands[0]!.yieldedSourceReplies!;
  const next = startCommand("next", "first-wake");
  await yieldFor("first-wake", passedOn!.deliver, [next]);

  expect([...commands[1]!.yieldedSourceReplies!]).toEqual([]);
  await finish(commands[0]!);
  await finish(commands[1]!, { text: "sibling reply" });
  expect(source).not.toHaveBeenCalled();
  await finish(next, { text: "new answer" });
  expect(source).toHaveBeenCalledOnce();
  expect(source.mock.calls[0]![0]).toMatchObject({ payloads: [{ text: "new answer" }] });
});

it("gives a later request only the answer of its own command", async () => {
  const [first, second] = [request(), request()];
  const older = startCommand("older", "run-a");
  await yieldFor("run-a", first, [older]);
  const newer = startCommand("newer", "run-b");
  await yieldFor("run-b", second, [older, newer]);

  await finish(older, { text: "older answer" });
  expect(first).toHaveBeenCalledOnce();
  expect(second).not.toHaveBeenCalled();
  await finish(newer, { text: "newer answer" });
  expect(second.mock.calls).toMatchObject([[{ payloads: [{ text: "newer answer" }] }]]);
});

it("waits for an earlier turn's command when its own command gives no answer", async () => {
  const source = request();
  const earlier = startCommand("earlier", "closed-run");
  const own = startCommand("own", "open-run");
  await yieldFor("open-run", source, [earlier, own]);
  await finish(own);
  expect(source).not.toHaveBeenCalled();
  await finish(earlier, { text: "answer" });
  expect(source.mock.calls).toMatchObject([[{ payloads: [{ text: "answer" }] }]]);
});

it("keeps an earlier command when a later request yields in the same chat", async () => {
  const [source, later] = [request(), request()];
  const earlier = startCommand("kept-earlier", "kept-closed");
  const own = startCommand("kept-own", "kept-run");
  await yieldFor("kept-run", source, [earlier, own]);
  const laterOwn = startCommand("later-own", "later-run");
  await yieldFor("later-run", later, [earlier, own, laterOwn]);
  await finish(own);
  expect(source).not.toHaveBeenCalled();
  await finish(earlier, { text: "answer" });
  expect(source.mock.calls).toMatchObject([[{ payloads: [{ text: "answer" }] }]]);
  expect(later).not.toHaveBeenCalled();
  await finish(laterOwn, { text: "later answer" });
  expect(later.mock.calls).toMatchObject([[{ payloads: [{ text: "later answer" }] }]]);
});

it("records only the payloads that the request took as delivered", async () => {
  const source = request();
  const command = startCommand("mixed", "mixed-run");
  await yieldFor("mixed-run", source, [command]);
  const { delivery } = wakeDelivery(command);
  const [text, file] = [{ text: "answer" }, { mediaUrl: "file:///chart.png" }];
  await delivery.deliver(text, "final");
  await delivery.deliver(file, "final");
  await delivery.confirmSources();
  expect(vi.mocked(settleReplyPendingFinalDelivery).mock.calls.slice(-2)).toEqual([
    [text, "delivered", ["unknown"]],
    [file, "suppressed", ["unknown"]],
  ]);
});

it("records a file as suppressed when the request took no text", async () => {
  const source = request();
  const command = startCommand("file-only", "file-run");
  await yieldFor("file-run", source, [command]);
  const { delivery, onDelivered } = wakeDelivery(command);
  const file = { mediaUrl: "file:///chart.png" };
  await delivery.deliver(file, "final");
  await delivery.confirmSources();
  expect(source).toHaveBeenCalledOnce();
  expect(vi.mocked(settleReplyPendingFinalDelivery).mock.lastCall).toEqual([
    file,
    "suppressed",
    ["unknown"],
  ]);
  expect(delivery.delivered).toBe(false);
  expect(onDelivered).not.toHaveBeenCalled();
});

it.each(["closes", "keeps"] as const)(
  "%s the record of a file when two commands end in the same wake",
  async (end) => {
    const [source, other] = [request(), request()];
    if (end === "keeps") {
      other.mockRejectedValue(new Error("store is full"));
    }
    const commands = ["one", "two"].map((id) => startCommand(`${end}-${id}`, `${end}-run`));
    await yieldFor(`${end}-run`, source, commands);
    await yieldFor(`${end}-later`, other, commands);
    commands[1]!.exitInWake = true;
    const { delivery } = wakeDelivery(commands[0]!);
    const file = { mediaUrl: "file:///chart.png" };
    vi.mocked(settleReplyPendingFinalDelivery).mockClear();
    await delivery.deliver(file, "final");
    await delivery.confirmSources();
    expect(source).toHaveBeenCalledOnce();
    expect(other).toHaveBeenCalledOnce();
    expect(vi.mocked(settleReplyPendingFinalDelivery).mock.calls).toEqual(
      end === "closes" ? [[file, "suppressed", ["unknown"]]] : [],
    );
  },
);

it("suppresses a waiting status that the request does not get", async () => {
  const command = startCommand("status", "status-run");
  await yieldFor("status-run", request(), [command]);
  const status = setReplyPayloadMetadata({ text: "waiting" }, { continuationStatus: true });
  expect(await wakeDelivery(command).delivery.deliver(status, "final")).toEqual({
    visibleReplySent: false,
    suppression: { reason: "channel_transform" },
  });
});

it("does not wait for a service that the same turn started", async () => {
  const source = request();
  const service = startCommand("service", "service-run");
  service.independentService = true;
  const command = startCommand("beside-service", "service-run");
  await yieldFor("service-run", source, [service, command]);
  await finish(command, undefined, false);
  expect(source.mock.calls).toMatchObject([[{ completion: { kind: "failed" } }]]);
});

it("waits for an earlier command when its own turn started only a service", async () => {
  const source = request();
  const service = startCommand("only-service", "only-service-run");
  service.independentService = true;
  const earlier = startCommand("earlier-command", "closed-run");
  await yieldFor("only-service-run", source, [service, earlier]);
  await finish(earlier, { text: "answer" });
  expect(source.mock.calls).toMatchObject([[{ payloads: [{ text: "answer" }] }]]);
});

it.each(["rejects it", "still waits"])(
  "leaves the record open when the request %s",
  async (reason) => {
    const source = request();
    source.mockRejectedValue(new Error("store is full"));
    const command = startCommand(`open-${reason}`, `run-${reason}`);
    const other = startCommand(`other-${reason}`, `run-${reason}`);
    const waits = reason === "still waits";
    await yieldFor(`run-${reason}`, source, waits ? [command, other] : [command]);
    const { delivery } = wakeDelivery(command);
    vi.mocked(settleReplyPendingFinalDelivery).mockClear();
    await delivery.deliver(waits ? { mediaUrl: "file:///a.png" } : { text: "answer" }, "final");
    await delivery.confirmSources();
    expect(settleReplyPendingFinalDelivery).not.toHaveBeenCalled();
  },
);

it("ends the request when its own command is stopped while an earlier one runs", async () => {
  const source = request();
  const earlier = startCommand("still-running", "closed-run");
  const own = startCommand("stopped-own", "stopped-run");
  await yieldFor("stopped-run", source, [earlier, own]);
  own.requestCancelled = true;
  await finish(own, undefined, false);
  expect(source.mock.calls).toMatchObject([[{ completion: { kind: "aborted" } }]]);
});

it("does not count an answer that the request held back after a second yield", async () => {
  const source = request();
  const first = startCommand("denied-first", "denied-two");
  await yieldFor("denied-two", source, [first], undefined, "deny");
  const [passedOn] = first.yieldedSourceReplies!;
  const next = startCommand("denied-next", "denied-wake");
  await yieldFor("denied-wake", passedOn!.deliver, [next]);
  await finish(first);
  const { delivery, onDelivered } = await finish(next, { text: "answer" });
  expect(source.mock.calls).toMatchObject([[{ payloads: [], completion: { kind: "completed" } }]]);
  expect(delivery.delivered).toBe(false);
  expect(onDelivered).not.toHaveBeenCalled();
});

it("answers every request that waits for a command when one of them rejects", async () => {
  const [refused, stored] = [request(), request()];
  refused.mockRejectedValue(new Error("store is full"));
  const command = startCommand("shared", "run-shared");
  await yieldFor("run-shared", refused, [command]);
  await yieldFor("run-later", stored, [command]);
  const { delivery, onDelivered } = await finish(command, { text: "answer" });
  expect(refused).toHaveBeenCalledOnce();
  expect(stored).toHaveBeenCalledOnce();
  expect(delivery).toMatchObject({ delivered: true, deliveryError: "store is full" });
  expect(onDelivered).toHaveBeenCalledOnce();
});

it("does not count an answer that the request's own send policy holds back", async () => {
  const source = request();
  const command = startCommand("denied", "denied-run");
  await yieldFor("denied-run", source, [command], undefined, "deny");
  const { delivery, onDelivered } = await finish(command, { text: "answer" });
  expect(source.mock.calls).toMatchObject([[{ payloads: [], completion: { kind: "completed" } }]]);
  expect(delivery.delivered).toBe(false);
  expect(onDelivered).not.toHaveBeenCalled();
});

it("does not count an answer for a request whose channel stopped", async () => {
  const source = request();
  const channel = new AbortController();
  const command = startCommand("closed", "closed-channel");
  await yieldFor("closed-channel", source, [command], undefined, "allow", channel.signal);
  const { delivery } = wakeDelivery(command);
  await delivery.deliver({ text: "answer" }, "final");
  channel.abort();
  await delivery.confirmSources();
  expect(source).not.toHaveBeenCalled();
  expect(delivery.delivered).toBe(false);
});

it("does not count an answer as delivered when the request rejects it", async () => {
  const source = request();
  source.mockRejectedValue(new Error("store is full"));
  const command = startCommand("rejected", "rejected-run");
  await yieldFor("rejected-run", source, [command]);
  const { delivery, onDelivered } = await finish(command, { text: "answer" });
  expect(delivery).toMatchObject({ delivered: false, deliveryError: "store is full" });
  expect(onDelivered).not.toHaveBeenCalled();
});

it("keeps the final when a part of the answer was offered before it", async () => {
  const source = request();
  const command = startCommand("early", "early-run");
  await yieldFor("early-run", source, [command]);
  const { delivery } = wakeDelivery(command);
  const answer = { text: "answer", mediaUrl: "file:///tmp/chart.png" };
  const early = await delivery.deliver(answer, "block");
  expect(shouldRetryReplyDispatch(resolveReplyDispatchDeliveryOutcome(early))).toBe(true);
  await finish(command, answer);
  expect(source.mock.calls).toMatchObject([[{ payloads: [answer] }]]);
});
