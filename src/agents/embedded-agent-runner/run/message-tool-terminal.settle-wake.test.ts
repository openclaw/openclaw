// A settle wake that owes no reply ends at a resuming already_pending yield.
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { markReplyOperationUserReplyAccepted } from "../../../sessions/reply-operation-accepted-reply.js";
import { isOptionalTopLevelSettleWake } from "../../reply-completion.js";
import { Agent, type AgentTool } from "../../runtime/index.js";
import { makeAgentUserMessage } from "../../test-helpers/agent-message-fixtures.js";
import { installMessageToolTerminalHook } from "./message-tool-terminal.js";
import {
  createTerminalTestModel,
  terminalResponse,
  terminalToolCall,
} from "./message-tool-terminal.test-support.js";

function sessionsYieldTool(state: "running" | "paused", wakeArmed: boolean): AgentTool {
  return {
    name: "sessions_yield",
    label: "Yield",
    description: "Wait for pending children",
    parameters: Type.Object({}),
    execute: async () => ({
      content: [{ type: "text", text: '{"status":"already_pending"}' }],
      details: {
        status: "already_pending",
        pendingChildren: [
          { runId: "child-c", childSessionKey: "agent:main:subagent:c", state, wakeArmed },
        ],
      },
    }),
  };
}

function settleWakeRun(params: {
  sourceTool?: string;
  child?: ["running" | "paused", boolean];
  // A person's message joins the run during request 1, which answers with text only.
  userJoins?: boolean;
}) {
  const counts = { requests: 0 };
  const attempt = {
    inputProvenance: { kind: "inter_session", sourceTool: params.sourceTool ?? "subagent_settle" },
    sessionKey: "agent:main:main",
    replyOperation: {},
  } as const;
  const yieldAt = params.userJoins ? 2 : 1;
  const agent: Agent = new Agent({
    initialState: {
      model: createTerminalTestModel(),
      tools: [sessionsYieldTool(...(params.child ?? ["running", true]))],
    },
    streamFn: () => {
      counts.requests += 1;
      if (params.userJoins && counts.requests === 1) {
        // As accepted steering records it for an automatic run.
        markReplyOperationUserReplyAccepted(attempt.replyOperation, "required");
        agent.steer(makeAgentUserMessage({ content: "Any news?", timestamp: 2 }));
        return terminalResponse([{ type: "text", text: "NO_REPLY" }], "stop");
      }
      if (counts.requests === yieldAt) {
        return terminalResponse([terminalToolCall("sessions_yield", "yield")], "toolUse");
      }
      return terminalResponse([{ type: "text", text: "C is still running." }], "stop");
    },
  });
  installMessageToolTerminalHook({
    agent,
    sourceReplyDeliveryMode: "automatic",
    isOptionalSettleWake: () => isOptionalTopLevelSettleWake(attempt),
  });
  return { prompt: () => agent.prompt("A finished; B and C are still working."), counts };
}

describe("already_pending yield in a settle wake", () => {
  it("ends the wake's turn without another model request", async () => {
    const run = settleWakeRun({});
    await run.prompt();
    expect(run.counts.requests).toBe(1);
  });

  it("returns the result to the model on another completion turn", async () => {
    const run = settleWakeRun({ sourceTool: "subagent_announce" });
    await run.prompt();
    expect(run.counts.requests).toBe(2);
  });

  it.each([
    ["paused", true],
    ["running", false],
  ] as const)(
    "returns the result to the model when no child will wake the session (%s, armed %s)",
    async (state, wakeArmed) => {
      const run = settleWakeRun({ child: [state, wakeArmed] });
      await run.prompt();
      expect(run.counts.requests).toBe(2);
    },
  );

  it("keeps the turn open for a person whose message joined the wake", async () => {
    const run = settleWakeRun({ userJoins: true });
    await run.prompt();
    expect(run.counts.requests).toBe(3);
  });
});
