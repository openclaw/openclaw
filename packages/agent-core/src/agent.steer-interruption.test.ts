import { setImmediate } from "node:timers/promises";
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
import {
  separateRequestInputs,
  setInternalBackgroundResults,
  setInternalSteeringPreparation,
  setInternalToolTurnCompletion,
} from "./internal-hooks.js";
import { buildExecResultUpdate } from "./operator-messages.js";
import { PendingMessageQueue } from "./pending-message-queue.js";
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

type LateSteer = {
  mode: "all" | "one-at-a-time";
  earlier: number;
  from: "tool" | "continue";
  sentAt: "before" | "start" | "end" | "both";
  stop?: "abort" | "yield" | "refusal";
};
const lateSteers = (["all", "one-at-a-time"] as const).flatMap((mode) =>
  [0, 1, 2].flatMap((earlier) =>
    (["tool", "continue"] as const).flatMap((from) =>
      (["before", "start", "end", "both"] as const).flatMap((sentAt) =>
        ([undefined, "abort", "yield", "refusal"] as const).map((stop): LateSteer => ({
          mode,
          earlier,
          from,
          sentAt,
          stop,
        })),
      ),
    ),
  ),
);

async function playLateSteer({ mode, earlier, from, sentAt, stop }: LateSteer) {
  const tool = makeTool("exec");
  const answers = [
    makeAssistantMessage([makeCall("exec")]),
    stop === "refusal"
      ? {
          ...makeAssistantMessage(text("No.")),
          diagnostics: [{ type: "provider_refusal", timestamp: 0 }],
        }
      : makeAssistantMessage(text("done")),
  ];
  const { agent, requests } = captureAgent([tool], {
    steeringMode: mode,
    streamFn: async () => reply(answers[requests.length - 1] ?? makeAssistantMessage(text("ok"))),
  });
  const accepted = vi.fn();
  const finish = finishResults(agent, accepted);
  const sent: string[] = [];
  const steer = (name: string) => {
    sent.push(name);
    agent.steer({ role: "user", content: name, timestamp: 1 });
  };
  const queueEarlier = () => {
    for (let index = 1; index <= earlier; index++) {
      steer(`early-${index}`);
    }
    finish(execResult);
  };
  tool.execute = async () => {
    if (from === "tool") {
      queueEarlier();
    }
    return { content: text("result"), details: {} };
  };
  agent.subscribe(async (event) => {
    const isToolEnd = event.type === "message_end" && event.message.role === "toolResult";
    if (sentAt === "before" && isToolEnd && from === "tool") {
      steer("late-before");
    }
    if (!("message" in event) || !carriesExit(event.message)) {
      return;
    }
    if (event.type === "message_start" && (sentAt === "start" || sentAt === "both")) {
      steer("late-start");
    }
    if (event.type === "message_end") {
      await setImmediate();
      if (sentAt === "end" || sentAt === "both") {
        steer("late-end");
      }
      if (stop === "abort" || stop === "yield") {
        agent.abort(stop === "yield" ? handoff : new Error("stopped"));
      }
    }
  });
  if (from === "tool") {
    await agent.prompt("Verify");
  } else {
    agent.state.messages = [
      { role: "user", content: "Verify", timestamp: 0 },
      makeAssistantMessage(text("partial")),
    ];
    answers.shift();
    queueEarlier();
    if (sentAt === "before") {
      steer("late-before");
    }
    await (sent.length > 0 ? agent.continue() : agent.prompt("Go on"));
  }
  const steersIn = (request: unknown) =>
    [...JSON.stringify(request).matchAll(/"content":"((?:early|late)-[a-z0-9]+)"/gu)].map(
      ([, name = ""]) => name,
    );
  const carrying = requests.findIndex(carriesExit);
  return { agent, requests, sent, accepted, carrying, steers: requests.map(steersIn) };
}

it.each(lateSteers)(
  "$mode, $earlier earlier steers, from a $from, sent $sentAt the save, then $stop",
  async (play) => {
    const { agent, requests, sent, accepted, carrying, steers } = await playLateSteer(play);
    if (play.stop === "abort" || play.stop === "yield") {
      expect(carrying).toBe(-1);
      expect(accepted).toHaveBeenCalledTimes(play.from === "tool" ? 1 : 0);
      const saved = JSON.stringify(agent.state.messages);
      const wasSaved = sent.filter((name) => saved.includes(name));
      expect(wasSaved).toEqual(sent.slice(0, wasSaved.length));
      expect(agent.hasQueuedMessages()).toBe(wasSaved.length < sent.length);
      return;
    }
    expect(steers.at(-1)).toEqual(sent);
    expect(agent.hasQueuedMessages()).toBe(false);
    if (play.mode === "all") {
      expect(steers[carrying]).toEqual(sent);
      expect(requests).toHaveLength(carrying + 1);
      return;
    }
    const counts = steers.map(({ length }) => length);
    counts.forEach((count, index) => expect(count - (counts[index - 1] ?? 0)).toBeLessThan(2));
  },
);

const person = (content: string): AgentMessage => ({ role: "user", content, timestamp: 1 });

it("takes a correction along that arrives while another one or a system update is saved", async () => {
  const tool = makeTool("exec");
  const { agent, requests } = captureAgent([tool], { steeringMode: "all" }, [
    [makeCall("exec")],
    text("done"),
  ]);
  tool.execute = async () => {
    agent.steer(person("first"));
    agent.steer({ ...execResult, details: undefined });
    return { content: text("result"), details: {} };
  };
  const next: Record<string, string> = { first: "second", abc12345: "third", third: "fourth" };
  agent.subscribe((event) => {
    const saved = event.type === "message_end" ? JSON.stringify(event.message) : "";
    for (const [name, correction] of Object.entries(next)) {
      if (saved.includes(name)) {
        agent.steer(person(correction));
      }
    }
  });
  await agent.prompt("Verify");
  expect(requests).toHaveLength(2);
  for (const correction of ["first", "second", "third", "fourth"]) {
    expect(JSON.stringify(requests[1])).toContain(`"${correction}"`);
  }
});

it.each(["earlier", "late"])(
  "keeps an %s input that needs its own request alone",
  async (alone) => {
    const tool = makeTool("exec");
    const { agent, requests } = captureAgent([tool], { steeringMode: "all" }, [
      [makeCall("exec")],
      text("done"),
      text("done"),
    ]);
    const finish = finishResults(agent);
    const steer = (name: string) => {
      const message = person(name);
      if (name === alone) {
        separateRequestInputs.add(message);
      }
      agent.steer(message);
    };
    tool.execute = async () => {
      steer("earlier");
      finish(execResult);
      return { content: text("result"), details: {} };
    };
    agent.subscribe((event) => {
      if (event.type === "message_end" && carriesExit(event.message)) {
        steer("late");
      }
    });
    await agent.prompt("Verify");
    const holds = (name: string) =>
      requests.map((request) => JSON.stringify(request).includes(name));
    expect(holds("earlier")).toEqual([false, true, true]);
    expect(holds("late")).toEqual([false, false, true]);
  },
);

it("shares one edit lookup limit between continued input and a late correction", async () => {
  const { agent, requests } = captureAgent([makeTool("exec")], { steeringMode: "all" }, [
    text("Ready."),
    [makeCall("exec")],
    text("Done."),
  ]);
  using clock = vi.spyOn(performance, "now").mockReturnValue(10_000);
  const spent: number[] = [];
  const correction = (content: string) => {
    const message = person(content);
    setInternalSteeringPreparation(message, async (_signal, startedAt) => {
      spent.push(performance.now() - startedAt);
      clock.mockReturnValue(performance.now() + 2_500);
      return () => {};
    });
    return message;
  };
  await agent.prompt("Start");
  agent.subscribe((event) => {
    if (event.type === "message_end" && spent.length === 1) {
      agent.steer(correction("second"));
    } else if (event.type === "tool_execution_end") {
      agent.steer(correction("third"));
    }
  });
  agent.steer(correction("first"));
  await agent.continue();
  expect(spent).toEqual([0, 2_500, 0]);
  expect(JSON.stringify(requests[1])).toMatch(/first.*second/u);
  expect(JSON.stringify(requests[2])).toContain("third");
});

it("adds nothing to a batch that the live response already took", () => {
  const queue = new PendingMessageQueue("all");
  const sent = person("sent");
  const waiting = person("waiting");
  const late = person("late");
  queue.enqueue(sent);
  queue.reserve([sent], true);
  queue.enqueue(waiting);
  expect(queue.drain()).toEqual([sent]);
  queue.enqueue(late);
  expect(queue.drainLate()).toEqual([]);
  expect(queue.drain()).toEqual([waiting, late]);
  queue.enqueue(person("later"));
  expect(queue.drainLate()).toHaveLength(1);
});

it("keeps a correction out of a live batch that was the only queued input", () => {
  const queue = new PendingMessageQueue("all");
  const sent = person("sent");
  const late = person("late");
  queue.enqueue(sent);
  queue.reserve([sent], true);
  expect(queue.drain()).toEqual([sent]);
  queue.enqueue(late);
  expect(queue.drainLate()).toEqual([]);
  expect(queue.drain()).toEqual([late]);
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
