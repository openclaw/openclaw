import { expect, it, vi } from "vitest";
import {
  addSession,
  deleteSession,
  markExited,
  markProcessAwaitedByYield,
  settleNotifyOnExit,
} from "../../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../../agents/bash-process-registry.test-helpers.js";
import { noteReplyOperationSteeredUserInput } from "../../sessions/reply-operation-steered-input.js";
import type { QueuedFollowupReplyDelivery } from "../get-reply-options.types.js";
import type { ReplyPayload } from "../reply-payload.js";
import { createSettledExecution } from "./followup-delivery.test-helpers.js";
import { prepareSourceReplyContinuation } from "./source-reply-continuation.js";
import { createMockFollowupRun, createMockReplyOperation } from "./test-helpers.js";
import { answerHeldReply } from "./yielded-command-reply.js";

async function startCommand(id: string, startedByRunId: string, awaitedBy: string) {
  const command = createProcessSessionFixture({ id, backgrounded: true });
  command.startedByRunId = startedByRunId;
  addSession(command);
  await markProcessAwaitedByYield(command, awaitedBy);
  return command;
}

const answer = { text: "answer" };
type Case =
  | "answered"
  | "silent"
  | "refused"
  | "throws"
  | "rewaited"
  | "steered"
  | "two"
  | "ended"
  | "older";

it.each<[Case, unknown[][]]>([
  ["answered", [[answer]]],
  ["silent", [[]]],
  ["refused", [[answer], []]],
  ["throws", [[answer], []]],
  ["rewaited", [[]]],
  ["steered", []],
  ["two", []],
  ["ended", []],
  ["older", []],
])("settles a request that waits for one command only: %s", async (run, calls) => {
  const commands = [await startCommand(run, run === "older" ? "earlier" : run, run)];
  if (run === "two" || run === "ended") {
    commands.push(await startCommand(`${run} 2`, run, run));
  }
  if (run === "ended") {
    markExited(commands[1]!, 0, null, "completed");
    settleNotifyOnExit(commands[1]!);
  }
  const settle = vi.fn(async (reply?: ReplyPayload) => {
    if (reply && run === "throws") {
      throw new Error("not saved");
    }
    return run !== "refused";
  });
  const deliver: QueuedFollowupReplyDelivery = Object.assign(async () => {}, {
    ownsCompletion: () => true,
    onYielded: () => {},
    onCommandWait: () => settle,
  });
  const { replyOperation } = createMockReplyOperation();
  if (run === "steered") {
    noteReplyOperationSteeredUserInput(replyOperation);
  }
  const execution = createSettledExecution();
  execution.outcome.result.meta.yielded = true;
  const followupRun = createMockFollowupRun({
    originatingChannel: "a2a",
    queuedFollowupReplyDisposition: { kind: "deliver", sendPolicy: "allow", deliver },
  });
  const sessionKey = "agent:main:a2a:default:direct:peer:ctx";
  await prepareSourceReplyContinuation({ followupRun, sessionKey, replyOperation }, run)?.settle(
    execution,
  );
  if (run === "rewaited") {
    await markProcessAwaitedByYield(commands[0]!, "later");
  }
  if (run !== "silent") {
    expect(await answerHeldReply(run, answer)).toBe(run === "answered");
  }
  for (const command of commands) {
    settleNotifyOnExit(command);
    deleteSession(command.id);
  }
  await new Promise(setImmediate);
  expect(settle.mock.calls).toEqual(calls);
});
