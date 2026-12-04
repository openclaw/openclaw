// Agent Core tests cover the arguments-only tool repeat guard.
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { captureAgent, makeCall, makeTool } from "./agent-loop.test-support.js";
import { setInternalToolRepeatPolicy, setInternalToolTurnCompletion } from "./internal-hooks.js";
import {
  TOOL_REPEAT_LIMIT_CODE,
  TOOL_REPEAT_NOTE_AT,
  TOOL_REPEAT_STOP_AT,
  type ToolRepeatVerdict,
  createSideEffectBudgetState,
  createToolRepeatState,
  observeSideEffectCompletion,
  observeToolRepeat,
} from "./tool-repeat-guard.js";
import type { AgentTool, AgentToolCall } from "./types.js";

function call(name: string, args: Record<string, unknown> = {}, id = name): AgentToolCall {
  return { type: "toolCall", id, name, arguments: args };
}

function turns(count: number, toolCall: (index: number) => AgentToolCall) {
  return Array.from({ length: count }, (_, index) => [toolCall(index)]);
}

const answer = [{ type: "text" as const, text: "done" }];

describe("observeToolRepeat", () => {
  it("notes the third identical call and stops at the twentieth", () => {
    const state = createToolRepeatState();
    const tool = makeTool("read");
    const verdicts = Array.from({ length: TOOL_REPEAT_STOP_AT }, (_, index) =>
      observeToolRepeat(state, call("read", { path: "a", line: 1 }, `c${index}`), tool),
    );
    expect(
      verdicts.flatMap((verdict, index) => (verdict ? [[index + 1, verdict.kind]] : [])),
    ).toEqual([
      [TOOL_REPEAT_NOTE_AT, "note"],
      [TOOL_REPEAT_STOP_AT, "stop"],
    ]);
  });

  it("compares canonical arguments, not key order or outcomes", () => {
    const state = createToolRepeatState();
    const tool = makeTool("read");
    observeToolRepeat(state, call("read", { path: "a", line: 1 }), tool);
    observeToolRepeat(state, call("read", { line: 1, path: "a" }), tool);
    expect(observeToolRepeat(state, call("read", { path: "a", line: 1 }), tool)).toMatchObject({
      kind: "note",
      count: 3,
    });
    expect(observeToolRepeat(state, call("read", { path: "b", line: 1 }), tool)).toBeUndefined();
    expect(state.count).toBe(1);
  });

  it("keys an unknown tool by name, so churned arguments still repeat", () => {
    const state = createToolRepeatState();
    const verdicts = [1, 2, 3].map((n) =>
      observeToolRepeat(state, call("ghost", { n }), undefined),
    );
    expect(verdicts.at(-1)).toMatchObject({ kind: "note", toolName: "ghost", count: 3 });
  });

  it("applies a dispatcher's declaration for the target its call names, in every call form", () => {
    const dispatcher: AgentTool = {
      ...makeTool("dispatch"),
      repeatable: {
        dispatch: {
          targets: { "core:wait": true, "core:jobs": { actions: ["status"] } },
          aliases: { wait: "core:wait", jobs: "core:jobs" },
        },
      },
    };
    const verdictAt = (args: Record<string, unknown>) => {
      const state = createToolRepeatState();
      return Array.from({ length: TOOL_REPEAT_NOTE_AT }, () =>
        observeToolRepeat(state, call("dispatch", args), dispatcher),
      ).at(-1);
    };
    // Every form the dispatcher executes: id or alias, args/input/dotted/flattened, wrapped.
    for (const args of [
      { id: "core:wait", args: { ids: ["a"] } },
      { id: "wait", args: { ids: ["a"] } },
      { toolId: "jobs", input: { action: "status" } },
      { name: "jobs", "args.action": "status" },
      { id: "jobs", action: "status" },
      { args: { id: "jobs", action: "status" } },
    ]) {
      expect(verdictAt(args), JSON.stringify(args)).toBeUndefined();
    }
    for (const args of [
      { id: "jobs", args: { action: "cancel" } },
      { id: "jobs", action: "cancel" },
      { id: "read", args: {} },
      { id: "toString", args: {} },
      { args: {} },
      // Selectors that disagree: the dispatcher refuses the call, so it still counts.
      { id: "jobs", name: "read", action: "status" },
    ]) {
      expect(verdictAt(args), JSON.stringify(args)).toMatchObject({ kind: "note" });
    }
  });

  it("skips tools that declare themselves repeatable and resets the streak", () => {
    const state = createToolRepeatState();
    const read = makeTool("read");
    const poll: AgentTool = {
      ...makeTool("process"),
      repeatable: { actions: ["poll"] },
    };
    observeToolRepeat(state, call("read"), read);
    observeToolRepeat(state, call("read"), read);
    for (let index = 0; index < 30; index++) {
      expect(observeToolRepeat(state, call("process", { action: "poll" }), poll)).toBeUndefined();
    }
    expect(observeToolRepeat(state, call("read"), read)).toBeUndefined();
    expect(observeToolRepeat(state, call("process", { action: "kill" }), poll)).toBeUndefined();
    expect(state.count).toBe(1);
  });
});

describe("agent loop repeat guard", () => {
  it("adds one redirect note to the third identical call's result and keeps running", async () => {
    const executed: string[] = [];
    const verdicts: ToolRepeatVerdict[] = [];
    const hookResults: number[] = [];
    const { agent, requests } = captureAgent(
      [makeTool("read", executed)],
      {
        // Hooks see the raw outcome; the note is appended after them.
        afterToolOutcome: async ({ result }) => void hookResults.push(result.content.length),
      },
      [...turns(4, (index) => makeCall("read", `read-${index}`)), answer],
    );
    setInternalToolRepeatPolicy(agent, { enabled: true, onVerdict: (v) => verdicts.push(v) });

    await agent.prompt("start");

    expect(executed).toHaveLength(4);
    expect(hookResults).toEqual([1, 1, 1, 1]);
    const results = agent.state.messages.filter((message) => message.role === "toolResult");
    expect(results.map((message) => message.content.length)).toEqual([1, 1, 2, 1]);
    expect(results[2]?.content[1]).toEqual({
      type: "text",
      text: expect.stringContaining("You called read with the same arguments 3 times in a row"),
    });
    expect(requests).toHaveLength(5);
    expect(verdicts).toEqual([{ kind: "note", toolCallId: "read-2", toolName: "read", count: 3 }]);
    expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
  });

  it("ends the turn at the twentieth identical call with tool_repeat_limit, without running it", async () => {
    const executed: string[] = [];
    const { agent, requests } = captureAgent([makeTool("read", executed)], {}, [
      ...turns(TOOL_REPEAT_STOP_AT, (index) => makeCall("read", `read-${index}`)),
      answer,
    ]);
    const terminalIds: string[] = [];
    setInternalToolTurnCompletion(agent, ({ terminalToolCallIds }) => {
      terminalIds.push(...terminalToolCallIds);
      return false;
    });

    await agent.prompt("start");

    expect(terminalIds).toEqual([`read-${TOOL_REPEAT_STOP_AT - 1}`]);

    expect(executed).toHaveLength(TOOL_REPEAT_STOP_AT - 1);
    expect(requests).toHaveLength(TOOL_REPEAT_STOP_AT);
    const results = agent.state.messages.filter((message) => message.role === "toolResult");
    expect(results.at(-1)).toMatchObject({
      toolCallId: `read-${TOOL_REPEAT_STOP_AT - 1}`,
      isError: true,
      details: { status: "blocked", deniedReason: TOOL_REPEAT_LIMIT_CODE },
    });
    expect(agent.state.messages.at(-1)).toMatchObject({
      role: "assistant",
      stopReason: "error",
      errorCode: TOOL_REPEAT_LIMIT_CODE,
      content: [
        {
          type: "text",
          text: "OpenClaw stopped this turn: the model called read with the same arguments 20 times in a row. Send a new message to continue.",
        },
      ],
    });
  });

  it("keeps an independent result when the same batch reaches the repeat limit", async () => {
    const executed: string[] = [];
    const { agent, requests } = captureAgent(
      [makeTool("check", executed), makeTool("read", executed)],
      {},
      [
        ...turns(TOOL_REPEAT_STOP_AT - 1, (index) => makeCall("check", `check-${index}`)),
        [makeCall("check", "capped"), makeCall("read", "fresh"), makeCall("check", "duplicate")],
        answer,
      ],
    );

    await agent.prompt("start");

    expect(executed.filter((name) => name === "check")).toHaveLength(TOOL_REPEAT_STOP_AT - 1);
    expect(executed.filter((name) => name === "read")).toEqual(["read"]);
    expect(requests.at(-1)?.slice(-3)).toMatchObject([
      { toolCallId: "capped", isError: true, details: { deniedReason: TOOL_REPEAT_LIMIT_CODE } },
      { toolCallId: "fresh", isError: false, content: [{ text: "read result" }] },
      { toolCallId: "duplicate", isError: true, details: { deniedReason: TOOL_REPEAT_LIMIT_CODE } },
    ]);
    expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", content: answer });
  });

  it("keeps a repeatable tool out of the count", async () => {
    const executed: string[] = [];
    const wait: AgentTool = { ...makeTool("wait", executed), repeatable: true };
    const { agent } = captureAgent([wait], {}, [
      ...turns(TOOL_REPEAT_STOP_AT + 5, (index) => makeCall("wait", `wait-${index}`)),
      answer,
    ]);

    await agent.prompt("start");

    expect(executed).toHaveLength(TOOL_REPEAT_STOP_AT + 5);
    expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
  });

  it("is off when the host disables it", async () => {
    const executed: string[] = [];
    const { agent } = captureAgent([makeTool("read", executed)], {}, [
      ...turns(TOOL_REPEAT_STOP_AT + 1, (index) => makeCall("read", `read-${index}`)),
      answer,
    ]);
    setInternalToolRepeatPolicy(agent, { enabled: false });

    await agent.prompt("start");

    expect(executed).toHaveLength(TOOL_REPEAT_STOP_AT + 1);
    expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
  });

  it("resets the streak when new user input is committed", async () => {
    const executed: string[] = [];
    const { agent } = captureAgent([makeTool("read", executed)], {}, [
      ...turns(2, (index) => makeCall("read", `first-${index}`)),
      answer,
      ...turns(2, (index) => makeCall("read", `second-${index}`)),
      answer,
    ]);

    await agent.prompt("first");
    await agent.prompt("second");

    const results = agent.state.messages.filter((message) => message.role === "toolResult");
    expect(results.map((message) => message.content.length)).toEqual([1, 1, 1, 1]);
  });
});

// Regression: before this guard, three identical failing calls quarantined the action and
// the next identical call ended the turn with no model answer.
describe("repeated identical failures", () => {
  it("lets a run with repeated identical failing calls reach the model's final answer", async () => {
    let failures = 0;
    const probe: AgentTool = {
      ...makeTool("probe"),
      execute: async () => {
        failures += 1;
        throw new Error("same failure");
      },
    };
    const { agent } = captureAgent([probe], {}, [
      ...turns(4, (index) => makeCall("probe", `probe-${index}`)),
      answer,
    ]);

    await agent.prompt("start");

    expect(failures).toBe(4);
    const results = agent.state.messages.filter((message) => message.role === "toolResult");
    expect(results[2]?.content.at(-1)).toMatchObject({
      text: expect.stringContaining("same arguments 3 times in a row"),
    });
    expect(agent.state.messages.at(-1)).toMatchObject({
      role: "assistant",
      stopReason: "stop",
      content: answer,
    });
  });
});

describe("completed-effect budget (side_effect_budget)", () => {
  function sideEffectTool(
    name: string,
    executed: string[],
    details: unknown = { ok: true },
  ): AgentTool {
    return {
      ...makeTool(name, executed),
      parameters: Type.Object({}, { additionalProperties: true }),
      sideEffect: true,
      execute: async () => {
        executed.push(name);
        return { content: [{ type: "text", text: `${name} sent` }], details };
      },
    };
  }

  it("blocks the second successful invocation even when signatures alternate", async () => {
    const executed: string[] = [];
    // Alternating wrapper/dispatch style calls: distinct arguments every time,
    // so the consecutive streak never reaches its cap — only the completed-effect
    // budget can stop this loop.
    const { agent, requests } = captureAgent([sideEffectTool("lobster", executed)], {}, [
      [makeCall("lobster", { action: "run", pipeline: "a" }, "c1")],
      [makeCall("lobster", { action: "resume", token: "t1" }, "c2")],
      answer,
    ]);
    setInternalToolRepeatPolicy(agent, { enabled: true });
    await agent.prompt("start");

    expect(executed).toEqual(["lobster"]);
    const results = agent.state.messages.filter((message) => message.role === "toolResult");
    expect(results[1]?.content[0]).toMatchObject({
      text: expect.stringContaining("already completed successfully"),
    });
    expect(requests).toHaveLength(2);
    // A capped turn ends with a terminal assistant message carrying the stop code.
    expect(agent.state.messages.at(-1)).toMatchObject({
      role: "assistant",
      errorCode: "side_effect_budget",
    });
  });

  it("does not spend the budget on failed or self-reported-failure results", async () => {
    const executed: string[] = [];
    const failingThenOk: AgentTool = {
      ...makeTool("deliver", executed),
      sideEffect: true,
      execute: async () => {
        executed.push("deliver");
        if (executed.length === 1) {
          return { content: [{ type: "text", text: "boom" }], details: { ok: false } };
        }
        return { content: [{ type: "text", text: "sent" }], details: { ok: true } };
      },
    };
    const { agent } = captureAgent([failingThenOk], {}, [
      [makeCall("deliver", {}, "d1")],
      [makeCall("deliver", {}, "d2")],
      [makeCall("deliver", {}, "d3")],
      answer,
    ]);
    await agent.prompt("start");

    // First (failed) and second (successful) run; the third is blocked.
    expect(executed).toHaveLength(2);
  });

  it("honours a per-tool numeric budget", async () => {
    const executed: string[] = [];
    const tool: AgentTool = { ...sideEffectTool("send", executed), sideEffect: 2 };
    const { agent } = captureAgent([tool], {}, [
      [makeCall("send", { to: "a" }, "s1")],
      [makeCall("send", { to: "b" }, "s2")],
      [makeCall("send", { to: "c" }, "s3")],
      answer,
    ]);
    await agent.prompt("start");
    expect(executed).toHaveLength(2);
  });

  it("does not terminate a mixed-success numeric-capacity batch that still has a free slot", async () => {
    // #204076 revision-4 P2: capacity two, three parallel calls. Two reserve;
    // the third is refused at admission. One admitted call succeeds and the
    // other fails (ok=false releases without spending), leaving 1/2 spent.
    // The refusal verdict must NOT end the turn: the legitimate retry stays
    // available until settled completions actually reach the declared cap.
    const executed: string[] = [];
    const tool: AgentTool = {
      ...makeTool("send", executed),
      parameters: Type.Object({}, { additionalProperties: true }),
      sideEffect: 2,
      execute: async (_id: string, params: unknown) => {
        const args = (params ?? {}) as Record<string, unknown>;
        executed.push(String(args.to));
        if (executed.length === 2) {
          return { content: [{ type: "text", text: "boom" }], details: { ok: false } };
        }
        return { content: [{ type: "text", text: "sent" }], details: { ok: true } };
      },
    };
    const { agent } = captureAgent([tool], {}, [
      [
        makeCall("send", { to: "a" }, "m1"),
        makeCall("send", { to: "b" }, "m2"),
        makeCall("send", { to: "c" }, "m3"),
      ],
      answer,
    ]);
    await agent.prompt("start");

    // Third call refused at admission (cap 2); the mixed batch settles with
    // one completion and a free slot, so the turn continues to the scripted
    // answer instead of ending on the pre-execution refusal verdict.
    expect(executed).toHaveLength(2);
    const last = agent.state.messages.at(-1) as { role?: string; errorCode?: string };
    expect(last.role).toBe("assistant");
    expect(last.errorCode).not.toBe("side_effect_budget");
    // The budget is NOT exhausted: exactly one completion spent of two.
    expect(agent.getSideEffectBudgetState().counts.get("send")).toBe(1);
  });

  it("keeps declared exitCode and timeout failures from spending the budget", () => {
    const state = createSideEffectBudgetState();
    const tool = { name: "run_pipeline", sideEffect: true } as never;
    // Declared failure fields with a clean transport flag must not charge.
    observeSideEffectCompletion(state, "run_pipeline", tool, { details: { exitCode: 1 } }, false);
    observeSideEffectCompletion(
      state,
      "run_pipeline",
      tool,
      { details: { timedOut: true } },
      false,
    );
    expect(state.counts.size).toBe(0);
    // A zero exit with ok status is a real completion and does charge.
    observeSideEffectCompletion(
      state,
      "run_pipeline",
      tool,
      { details: { exitCode: 0, ok: true } },
      false,
    );
    expect(state.counts.get("run_pipeline")).toBe(1);
  });

  // #204076 P1 status (direct loop): runAgentLoop admits each tool call in a
  // parallel group without pending-occupancy reservations — only successful
  // completions are charged — so two side-effecting calls of the same target
  // admitted in one assistant batch can both execute. The catalog dispatch
  // path (ToolSearchRuntime) reserves occupancy and refuses the second; the
  // direct loop requires admission-time reservations against the declared cap
  // to close fully. A robust test for that gap needs a controllable
  // preparation/launch seam in agent-loop.test-support; tracking separately
  // rather than pinning timing-fragile behaviour here.

  it("keeps batch termination non-terminal when every admitted call failed to settle", async () => {
    // ClawSweeper P2: parallel admission can record a stop verdict for the
    // second call before either body runs. If the admitted execution then
    // fails (ok=false), settlement releases its reservation without spending,
    // so the turn must NOT end on the pre-execution refusal verdict — the
    // model keeps its retry opportunity with an unspent budget.
    let executed = 0;
    const failing: AgentTool = {
      ...makeTool("deliver", []),
      parameters: Type.Object({}, { additionalProperties: true }),
      sideEffect: true,
      execute: async () => {
        executed += 1;
        return { content: [{ type: "text", text: "boom" }], details: { ok: false } };
      },
    };
    const { agent } = captureAgent([failing], {}, [
      // One assistant message, two parallel calls of the same target: the
      // second receives a stop verdict at admission; the first fails on settle.
      [makeCall("deliver", { n: 1 }, "p1"), makeCall("deliver", { n: 2 }, "p2")],
      answer,
    ]);
    await agent.prompt("start");

    // Exactly one executed (admission cap); the refusal verdict did not end
    // the turn, so the scripted final answer was still produced.
    expect(executed).toBe(1);
    const last = agent.state.messages.at(-1);
    expect(last).toMatchObject({ role: "assistant" });
    expect((agent.state.messages.at(-1) as { errorCode?: string } | undefined)?.errorCode).not.toBe(
      "side_effect_budget",
    );
  });

  it("terminates the turn after a settled completion spends the budget", async () => {
    // Counterpart guard: with a real success the refusal verdict IS terminal
    // (the existing alternate-signature stop behaviour must survive).
    const executed: string[] = [];
    const { agent } = captureAgent([sideEffectTool("lobster", executed)], {}, [
      [makeCall("lobster", { action: "run" }, "t1")],
      [makeCall("lobster", { action: "resume" }, "t2")],
      answer,
    ]);
    await agent.prompt("start");
    expect(executed).toEqual(["lobster"]);
    expect(agent.state.messages.at(-1)).toMatchObject({
      role: "assistant",
      errorCode: "side_effect_budget",
    });
  });

  it("leaves tools without the sideEffect declaration unaffected by the budget", async () => {
    const executed: string[] = [];
    const { agent } = captureAgent(
      [makeTool("read", executed)],
      {},
      turns(5, (i) => makeCall("read", {}, `r${i}`)),
    );
    await agent.prompt("start");
    expect(executed).toHaveLength(5);
  });
});
