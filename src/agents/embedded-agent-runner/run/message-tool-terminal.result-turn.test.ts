import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { markReplyOperationUserReplyAccepted } from "../../../sessions/reply-operation-accepted-reply.js";
import { isOptionalSubagentResultTurn } from "../../reply-completion.js";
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

function resultTurn(params: {
  command?: true;
  child?: ["running" | "paused", boolean];
  userJoins?: boolean;
}) {
  const counts = { requests: 0 };
  const attempt = {
    inputProvenance: {
      kind: "internal_system",
      sourceTool: "exec",
      sourceRole: params.command ? undefined : "subagent",
    },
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
    isOptionalResultTurn: () => isOptionalSubagentResultTurn(attempt),
  });
  return { prompt: () => agent.prompt("A finished; B and C are still working."), counts };
}

describe("already_pending yield in a helper's result turn", () => {
  it("ends the turn without another model request", async () => {
    const run = resultTurn({});
    await run.prompt();
    expect(run.counts.requests).toBe(1);
  });

  it("returns the result to the model on a command's result turn", async () => {
    const run = resultTurn({ command: true });
    await run.prompt();
    expect(run.counts.requests).toBe(2);
  });

  it.each([
    ["paused", true],
    ["running", false],
  ] as const)(
    "returns the result to the model when no child will wake the session (%s, armed %s)",
    async (state, wakeArmed) => {
      const run = resultTurn({ child: [state, wakeArmed] });
      await run.prompt();
      expect(run.counts.requests).toBe(2);
    },
  );

  it("keeps the turn open for a person whose message joined the turn", async () => {
    const run = resultTurn({ userJoins: true });
    await run.prompt();
    expect(run.counts.requests).toBe(3);
  });
});
