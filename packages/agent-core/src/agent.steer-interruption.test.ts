import { expect, it } from "vitest";
import {
  captureAgent,
  makeAssistantMessage,
  makeCall,
  makeTool,
  model,
} from "./agent-loop.test-support.js";
import { Agent } from "./agent.js";
import { setInternalBeforeRequest, setInternalToolTurnCompletion } from "./internal-hooks.js";
import { getAgentToolExecutionContext } from "./tool-execution-context.js";
import type { ToolInterruptions } from "./tool-interruption.js";
import { TOOL_REPEAT_LIMIT_CODE, TOOL_REPEAT_STOP_AT } from "./tool-repeat-guard.js";

function runningWait() {
  const agent = new Agent({
    initialState: { model },
    streamFn: async () => {
      throw new Error("no request in this test");
    },
  });
  const interruptions = (agent as unknown as { toolInterruptions: ToolInterruptions })
    .toolInterruptions;
  const call = interruptions.register({ id: "call-verify", name: "exec" }, true);
  call.ready(true, {});
  return { agent, call };
}

const execResult = {
  role: "user" as const,
  content: [{ type: "text" as const, text: "Exec completed (abc12345, code 0, 1s): done" }],
  timestamp: 0,
  provenance: { kind: "internal_system", sourceTool: "exec", runId: "starting-run" },
};

it("reports only interrupting input to a tool waiting behind a passive exit", async () => {
  const observed: boolean[] = [];
  const tool = makeTool("exec");
  const { agent } = captureAgent([tool]);
  tool.execute = async () => {
    const input = getAgentToolExecutionContext()?.pendingInput;
    if (!input) {
      throw new Error("Missing tool input observer");
    }
    const unsubscribe = input.subscribe(() => observed.push(input.hasPending()));
    agent.steer(execResult);
    agent.steer({ role: "user", content: "Stop that.", timestamp: 1 });
    unsubscribe();
    return { content: [{ type: "text", text: "done" }], details: {} };
  };
  await agent.prompt("Verify");
  expect(observed).toEqual([false, true]);
});

it("keeps a running wait when the run's own background result arrives", () => {
  const { agent, call } = runningWait();
  agent.steer(execResult);
  expect(call.interrupted).toBe(false);
});

it.each([
  { kind: "external_user", sourceTool: "exec" },
  { kind: "internal_system", sourceTool: "other" },
])("interrupts a wait for $kind input from $sourceTool", (provenance) => {
  const { agent, call } = runningWait();
  const input = { ...execResult, provenance };
  agent.steer(input);
  expect(call.interrupted).toBe(true);
});

it("ends a running wait when a new message arrives, also after a background result", () => {
  const { agent, call } = runningWait();
  agent.steer(execResult);
  agent.steer({ role: "user", content: [{ type: "text", text: "Stop that." }], timestamp: 0 });
  expect(call.interrupted).toBe(true);
});

it.each(["one-at-a-time", "all"] as const)(
  "delivers passive exits and the first correction before replanning in %s mode",
  async (steeringMode) => {
    const executed: string[] = [];
    const { agent, requests } = captureAgent(
      [makeTool("first", executed), makeTool("second", executed)],
      { toolExecution: "sequential", steeringMode },
      [
        [makeCall("first"), makeCall("second")],
        [{ type: "text", text: "stopped" }],
        [{ type: "text", text: "done" }],
      ],
    );
    const exits = [execResult, { ...execResult, timestamp: 1 }];
    const stop = { role: "user" as const, content: "Stop that.", timestamp: 2 };
    const later = { ...stop, content: "Next question", timestamp: 3 };
    agent.subscribe((event) => {
      if (event.type === "tool_execution_start" && event.toolName === "first") {
        for (const message of [...exits, stop, later]) {
          agent.steer(message);
        }
      }
    });
    await agent.prompt("Verify");
    expect(executed).toEqual(["first"]);
    const users = requests.map((request) => request.filter((m) => m.role === "user").slice(1));
    expect(users[1]).toEqual(steeringMode === "all" ? [...exits, stop, later] : [...exits, stop]);
    expect(users.at(-1)).toEqual([...exits, stop, later]);
    expect(requests).toHaveLength(steeringMode === "all" ? 2 : 3);
  },
);

it.each(["tool", "continue"])(
  "checks for corrections during request preparation after a passive exit (%s)",
  async (source) => {
    const resume = source === "continue";
    const { agent, requests } = captureAgent(
      resume ? [] : [makeTool("first")],
      {
        initialState: {
          messages: resume ? [makeAssistantMessage([{ type: "text", text: "done" }])] : [],
        },
      },
      resume ? [[{ type: "text", text: "done" }]] : undefined,
    );
    const stop = { role: "user" as const, content: "Stop that.", timestamp: 1 };
    setInternalBeforeRequest(agent, async () => {
      if (agent.state.messages.includes(execResult)) {
        agent.steer(stop);
      }
      return undefined;
    });
    if (resume) {
      agent.steer(execResult);
      await agent.continue();
    } else {
      agent.subscribe((event) => {
        if (event.type === "tool_execution_start") {
          agent.steer(execResult);
        }
      });
      await agent.prompt("Verify");
    }
    expect(requests.at(-1)?.slice(-2)).toEqual([execResult, stop]);
    expect(requests).toHaveLength(resume ? 1 : 2);
  },
);

it.each([false, true])(
  "continues sequential verification unless a person steers (human: %s)",
  async (human) => {
    const executed: string[] = [];
    const { agent, requests } = captureAgent(
      [makeTool("first", executed), makeTool("second", executed)],
      {
        toolExecution: "sequential",
        steeringMode: "all",
      },
    );
    agent.subscribe((event) => {
      if (event.type === "tool_execution_start" && event.toolName === "first") {
        agent.steer(execResult);
        if (human) {
          agent.steer({ role: "user", content: "Stop that.", timestamp: 1 });
        }
      }
    });
    await agent.prompt("Verify");
    expect(executed).toEqual(human ? ["first"] : ["first", "second"]);
    expect(requests[1]).toContainEqual(execResult);
  },
);

it.each([false, true])(
  "keeps the original reply scope across an exec exit unless a user steers (human: %s)",
  async (human) => {
    const { agent, requests } = captureAgent(
      [makeTool("exec"), makeTool("message")],
      { steeringMode: "all" },
      [[makeCall("exec")], [makeCall("message")], [{ type: "text", text: "another answer" }]],
    );
    let original: object | undefined;
    setInternalToolTurnCompletion(agent, ({ inputScope, toolResults }) => {
      if (toolResults[0]?.toolName === "exec") {
        original = inputScope;
        agent.steer(execResult);
        if (human) {
          agent.steer({ role: "user", content: "Another question", timestamp: 1 });
        }
        return false;
      }
      return inputScope === original;
    });
    await agent.prompt("Verify");
    expect(requests[1]).toContainEqual(execResult);
    expect(requests).toHaveLength(human ? 3 : 2);
  },
);

it.each([false, true])(
  "counts identical exec calls across exits until a user steers (human: %s)",
  async (human) => {
    const executed: string[] = [];
    const { agent } = captureAgent([makeTool("exec", executed)], { steeringMode: "all" }, [
      ...Array.from({ length: TOOL_REPEAT_STOP_AT }, (_, i) => [makeCall("exec", "exec-" + i)]),
      [{ type: "text", text: "done" }],
    ]);
    agent.subscribe((event) => {
      if (event.type === "tool_execution_end" && executed.length < TOOL_REPEAT_STOP_AT) {
        agent.steer({ ...execResult, timestamp: executed.length });
        if (human && executed.length === TOOL_REPEAT_STOP_AT - 1) {
          agent.steer({ role: "user", content: "Run that again", timestamp: 100 });
        }
      }
    });
    await agent.prompt("Verify");
    expect(executed).toHaveLength(human ? TOOL_REPEAT_STOP_AT : TOOL_REPEAT_STOP_AT - 1);
    expect(agent.state.messages.at(-1)).toMatchObject(
      human ? { stopReason: "stop" } : { errorCode: TOOL_REPEAT_LIMIT_CODE },
    );
  },
);
