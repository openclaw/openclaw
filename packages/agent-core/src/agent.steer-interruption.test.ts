import * as fc from "fast-check";
import { expect, it, vi } from "vitest";
import {
  captureAgent as captureBareAgent,
  makeAssistantMessage,
  makeCall,
  makeTool,
  model,
  reply,
} from "./agent-loop.test-support.js";
import type { Agent } from "./agent.js";
import { playSteerPlan, steerPlans } from "./agent.steer-plan.test-support.js";
import { convertToLlm } from "./harness/messages.js";
import { setInternalBackgroundResults, setInternalToolTurnCompletion } from "./internal-hooks.js";
import { buildExecResultUpdate } from "./operator-messages.js";
import { TOOL_REPEAT_LIMIT_CODE, TOOL_REPEAT_STOP_AT } from "./tool-repeat-guard.js";
import type { AgentMessage } from "./types.js";

const captureAgent: typeof captureBareAgent = (tools, options, replies) =>
  captureBareAgent(tools, { convertToLlm, ...options }, replies);

const execResult = buildExecResultUpdate("exec:job", "Exec completed (abc12345, code 0, 1s): done");
const carriesExit = (request: unknown) => JSON.stringify(request ?? "").includes("abc12345");

function finishResults(agent: Agent, onTurnAccepted = () => {}) {
  const finished: AgentMessage[] = [];
  setInternalBackgroundResults(agent, {
    take: () => finished.splice(0),
    onTurnAccepted: () => {
      onTurnAccepted();
      return undefined;
    },
  });
  return (message: AgentMessage) => finished.push(message);
}

it("plays the same chat for a person and the tools with and without background results", async () => {
  let delivered = 0;
  await fc.assert(
    fc.asyncProperty(steerPlans, async (plan) => {
      const { trace } = await playSteerPlan(plan, false);
      const withResults = await playSteerPlan(plan, true);
      expect(withResults.trace).toEqual(trace);
      expect(trace.filter((line) => line.startsWith("asked for"))).toEqual([]);
      delivered += withResults.results.length;
    }),
    { seed: 226_406, numRuns: 500 },
  );
  expect(delivered).toBeGreaterThan(500);
}, 120_000);

it("starts no further call of a sequential plan once a person's steer waits", async () => {
  await fc.assert(
    fc.asyncProperty(steerPlans, async (plan) => {
      const { trace } = await playSteerPlan({ ...plan, sequential: true }, true);
      let waiting = 0;
      let started = false;
      for (const event of trace) {
        if (event.startsWith("request ")) {
          started = false;
        } else if (event.startsWith("run ")) {
          expect(waiting > 0 && started, trace.join("\n")).toBe(false);
          started = true;
        } else if (event.endsWith(": steer") || event.endsWith(": steer after the tool")) {
          waiting++;
        } else if (event.startsWith("cancelled steer") || event.startsWith("saved steer")) {
          waiting--;
        }
      }
    }),
    { seed: 226_406, numRuns: 500 },
  );
}, 120_000);

it.each([false, true])(
  "keeps the original reply scope across an exec exit unless a user steers (human: %s)",
  async (human) => {
    const { agent, requests } = captureAgent(
      [makeTool("exec"), makeTool("message")],
      { steeringMode: "all" },
      [[makeCall("exec")], [makeCall("message")], [{ type: "text", text: "another answer" }]],
    );
    const finish = finishResults(agent);
    let original: object | undefined;
    setInternalToolTurnCompletion(agent, ({ inputScope, toolResults }) => {
      if (toolResults[0]?.toolName === "exec") {
        original = inputScope;
        finish(execResult);
        if (human) {
          agent.steer({ role: "user", content: "Another question", timestamp: 1 });
        }
        return false;
      }
      return inputScope === original;
    });
    await agent.prompt("Verify");
    expect(carriesExit(requests[1])).toBe(true);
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
    const finish = finishResults(agent);
    agent.subscribe((event) => {
      if (event.type === "tool_execution_end" && executed.length < TOOL_REPEAT_STOP_AT) {
        finish({ ...execResult, timestamp: executed.length });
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

function observeExit({
  agent,
  requests,
}: Pick<ReturnType<typeof captureAgent>, "agent" | "requests">) {
  const delivered = vi.fn();
  const finish = finishResults(agent, () => {
    if (!delivered.mock.calls.length && carriesExit(requests.at(-1))) {
      delivered();
    }
  });
  return { delivered, finish };
}

const text = (value: string) => [{ type: "text" as const, text: value }];
const handoff = Object.assign(new Error("yield"), { turnHandoff: true });
type Ending = {
  response?: Parameters<typeof reply>[0];
  duringTool?: (agent: Agent) => void;
  atEnd?: () => void;
};
const endings: Record<string, [accepted: boolean, ending: Ending]> = {
  "an answer": [true, { response: makeAssistantMessage(text("done")) }],
  "a tool call": [true, { response: makeAssistantMessage([makeCall("exec", "next")]) }],
  "a yield during its tool": [
    true,
    {
      response: makeAssistantMessage([makeCall("exec", "next")]),
      duringTool: (agent) => agent.abort(handoff),
    },
  ],
  "a repetition guard stop": [
    false,
    { response: makeAssistantMessage(text("Checking the report again now.\n".repeat(600))) },
  ],
  "a provider error": [
    false,
    { response: { ...makeAssistantMessage(text("partial")), stopReason: "error" } },
  ],
  "a refusal with text": [
    false,
    {
      response: {
        ...makeAssistantMessage(text("I can't help with that.")),
        diagnostics: [{ type: "provider_refusal", timestamp: 0 }],
      },
    },
  ],
  "a content filter": [
    false,
    {
      response: {
        ...makeAssistantMessage(text("partial")),
        stopReason: "error",
        errorMessage: "Provider incomplete_reason: content_filter",
      },
    },
  ],
  "an output limit during a tool call": [
    false,
    { response: { ...makeAssistantMessage([makeCall("exec", "next")]), stopReason: "length" } },
  ],
  "a provider abort": [
    false,
    { response: { ...makeAssistantMessage(text("partial")), stopReason: "aborted" } },
  ],
  "an output limit": [
    false,
    { response: { ...makeAssistantMessage(text("partial")), stopReason: "length" } },
  ],
  "an empty response": [false, { response: makeAssistantMessage(text(" ")) }],
  "reasoning only": [
    false,
    { response: makeAssistantMessage([{ type: "thinking", thinking: "hm" }]) },
  ],
  "a dropped connection": [false, {}],
  "a run abort or timeout during its tool": [
    false,
    {
      response: makeAssistantMessage([makeCall("exec", "next")]),
      duringTool: (agent) => agent.abort(new Error("timed out")),
    },
  ],
  "a rejection while it is saved": [
    false,
    {
      response: makeAssistantMessage(text("done")),
      atEnd: () => {
        throw new Error("rejected");
      },
    },
  ],
};

it.each(Object.entries(endings))(
  "confirms a carried exit only for an accepted turn: %s",
  async (_name, [accepted, { response, duringTool, atEnd }]) => {
    const exit = { ...execResult };
    const tool = makeTool("exec");
    const { agent, requests } = captureAgent([tool], {
      streamFn: async () => {
        if (requests.length === 1) {
          return reply(makeAssistantMessage([makeCall("exec")]));
        }
        if (requests.length > 2) {
          return reply(makeAssistantMessage(text("done")));
        }
        if (!response) {
          throw new Error("connection reset");
        }
        return reply(response);
      },
    });
    const { delivered, finish } = observeExit({ agent, requests });
    const beforeNextRequest: number[] = [];
    tool.execute = async () => {
      if (requests.length === 1) {
        finish(exit);
      } else {
        duringTool?.(agent);
      }
      return { content: text("result"), details: {} };
    };
    agent.subscribe((event) => {
      if (event.type === "message_end" && event.message.role === "assistant") {
        if (requests.length === 2) {
          atEnd?.();
        }
      }
      if (event.type === "agent_end" || (event.type === "turn_start" && requests.length === 2)) {
        beforeNextRequest.push(delivered.mock.calls.length);
      }
    });
    await agent.prompt("Verify").catch(() => {});
    expect(carriesExit(requests[1])).toBe(true);
    expect(delivered).toHaveBeenCalledTimes(accepted ? 1 : 0);
    if (accepted) {
      expect(beforeNextRequest[0]).toBe(1);
    }
  },
);

it("confirms a carried exit only at the next turn when a response with a tool call is refused", async () => {
  const tool = makeTool("exec");
  const refused = {
    ...makeAssistantMessage([makeCall("exec", "next")]),
    diagnostics: [{ type: "provider_refusal", timestamp: 0 }],
  };
  const { agent, requests } = captureAgent([tool], {
    streamFn: async () =>
      reply(
        [makeAssistantMessage([makeCall("exec")]), refused][requests.length - 1] ??
          makeAssistantMessage(text("done")),
      ),
  });
  const { delivered, finish } = observeExit({ agent, requests });
  tool.execute = async () => {
    if (requests.length === 1) {
      finish(execResult);
    }
    return { content: text("result"), details: {} };
  };
  const atTurnStart: number[] = [];
  agent.subscribe((event) => {
    if (event.type === "turn_start") {
      atTurnStart.push(delivered.mock.calls.length);
    }
  });
  await agent.prompt("Verify");
  expect(requests.map(carriesExit)).toEqual([false, true, true]);
  expect(atTurnStart).toEqual([0, 0, 0]);
  expect(delivered).toHaveBeenCalledOnce();
});

it("leaves a carried exit unconfirmed when the repeat guard stops its turn", async () => {
  const exit = { ...execResult };
  const executed: string[] = [];
  const { agent, requests } = captureAgent(
    [makeTool("exec", executed)],
    {},
    Array.from({ length: TOOL_REPEAT_STOP_AT }, (_, i) => [makeCall("exec", "exec-" + i)]),
  );
  const { delivered, finish } = observeExit({ agent, requests });
  agent.subscribe((event) => {
    if (event.type === "tool_execution_end" && executed.length === TOOL_REPEAT_STOP_AT - 1) {
      finish(exit);
    }
  });
  await agent.prompt("Verify");
  expect(carriesExit(requests.at(-1))).toBe(true);
  expect(agent.state.messages.at(-1)).toMatchObject({ errorCode: TOOL_REPEAT_LIMIT_CODE });
  expect(delivered).not.toHaveBeenCalled();
});

it("confirms a carried exit once when a retry of the failed response is accepted", async () => {
  const exit = { ...execResult };
  const { agent, requests } = captureAgent([], {
    streamFn: async () =>
      reply(
        requests.length === 1
          ? { ...makeAssistantMessage([]), stopReason: "error", errorMessage: "overloaded" }
          : makeAssistantMessage(text("done")),
      ),
  });
  const { delivered } = observeExit({ agent, requests });
  await agent.prompt([exit]);
  expect(delivered).not.toHaveBeenCalled();
  agent.state.messages = agent.state.messages.slice(0, -1);
  await agent.continue();
  await agent.prompt("Anything else?");
  expect(delivered).toHaveBeenCalledOnce();
});

it("puts a correction sent while a result is saved into the request that carries the result", async () => {
  const tool = makeTool("exec");
  const { agent, requests } = captureAgent([tool], {}, [[makeCall("exec")], text("done")]);
  const finish = finishResults(agent);
  tool.execute = async () => {
    finish(execResult);
    return { content: text("result"), details: {} };
  };
  agent.subscribe(async (event) => {
    if (event.type === "message_end" && carriesExit(event.message)) {
      agent.steer({ role: "user", content: "Use the other file", timestamp: 1 });
    }
  });
  await agent.prompt("Verify");
  expect(requests).toHaveLength(2);
  expect(carriesExit(requests[1])).toBe(true);
  expect(JSON.stringify(requests[1])).toContain("Use the other file");
});

it("asks for results with the model of the coming request", async () => {
  const asked: string[] = [];
  const used: string[] = [];
  const { agent, requests } = captureAgent([makeTool("exec")], {
    prepareNextTurn: async () => ({ model: { ...model, id: "next-model" } }),
    streamFn: async (current) => {
      used.push(current.id);
      return reply(makeAssistantMessage(used.length === 1 ? [makeCall("exec")] : text("done")));
    },
  });
  setInternalBackgroundResults(agent, {
    take: (next) => {
      asked.push(next.id);
      return [];
    },
    onTurnAccepted: () => undefined,
  });
  await agent.prompt("Verify");
  expect(requests).toHaveLength(2);
  expect(used).toEqual([model.id, "next-model"]);
  expect(asked).toEqual(used);
});
