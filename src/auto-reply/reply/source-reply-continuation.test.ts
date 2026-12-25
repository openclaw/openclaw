import { expect, it, vi } from "vitest";
import {
  addSession,
  deleteSession,
  markExitNoticeAdopted,
  markProcessAwaitedByYield,
  settleNotifyOnExit,
} from "../../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../../agents/bash-process-registry.test-helpers.js";
import type { QueuedFollowupReplyDelivery } from "../get-reply-options.types.js";
import type { AgentTurnExecutionResult } from "./agent-runner-execution.types.js";
import { prepareSourceReplyContinuation } from "./source-reply-continuation.js";
import { createMockFollowupRun } from "./test-helpers.js";

const sessionKey = "agent:main:a2a:default:direct:peer:ctx";
const yielded = {
  outcome: { kind: "settled", status: "ok", result: { meta: { yielded: true } } },
} as unknown as AgentTurnExecutionResult;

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
      const next = await startCommand("second", [...command.yieldedSourceReplies!][0]!.deliver);
      finish(command);
      command = next;
    }
    await new Promise(setImmediate);
    expect(source).not.toHaveBeenCalled();
    finish(command, wake === "is lost" ? undefined : "answer");
    await vi.waitFor(() => expect(source).toHaveBeenCalledOnce());
    expect(source.mock.calls[0]![0]).toMatchObject(
      wake === "is lost"
        ? { payloads: [], completion: { kind: "failed" } }
        : { payloads: [{ text: "answer" }], completion: { kind: "completed" } },
    );
    expect(second).toHaveBeenCalledTimes(wake === "is shared" ? 1 : 0);
  },
);
