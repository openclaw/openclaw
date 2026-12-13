import { describe, expect, it } from "vitest";
import { captureAgent, makeCall, makeTool } from "./agent-loop.test-support.js";
import {
  markInternalToolResultNoProgress,
  setInternalToolRepeatPolicy,
  setInternalToolTurnCompletion,
} from "./internal-hooks.js";
import {
  TOOL_REPEAT_LIMIT_CODE,
  TOOL_REPEAT_NOTE_AT,
  TOOL_REPEAT_STOP_AT,
  createToolRepeatState,
  observeToolRepeat,
  observeToolRepeatResult,
  resetToolRepeatState,
  type ToolRepeatVerdict,
} from "./tool-repeat-guard.js";
import type { AgentTool, AgentToolCall, AgentToolResult } from "./types.js";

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

describe("no-progress repeatable results", () => {
  const idle: AgentTool = { ...makeTool("sessions_yield"), repeatable: true };
  const yieldCall = (args: Record<string, unknown> = { waitFor: "message" }, id = "y") =>
    call("sessions_yield", args, id);
  const noProgress = (): AgentToolResult<unknown> =>
    markInternalToolResultNoProgress({
      content: [{ type: "text", text: "nothing pending" }],
      details: { status: "nothing_pending" },
    });
  const progressed = (): AgentToolResult<unknown> => ({
    content: [{ type: "text", text: "yielded" }],
    details: { status: "yielded" },
  });

  it("notes the third and stops the twentieth identical no-progress call", () => {
    const state = createToolRepeatState();
    const verdicts = Array.from({ length: TOOL_REPEAT_STOP_AT }, (_, index) => {
      const toolCall = yieldCall({ waitFor: "message" }, `y${index}`);
      const verdict = observeToolRepeat(state, toolCall, idle);
      observeToolRepeatResult(state, toolCall, idle, noProgress());
      return verdict;
    });
    expect(
      verdicts.flatMap((verdict, index) => (verdict ? [[index + 1, verdict.kind]] : [])),
    ).toEqual([
      [TOOL_REPEAT_NOTE_AT, "note"],
      [TOOL_REPEAT_STOP_AT, "stop"],
    ]);
  });

  it("keeps the exemption while repeatable results make progress", () => {
    const state = createToolRepeatState();
    for (let index = 0; index < TOOL_REPEAT_STOP_AT + 5; index++) {
      const toolCall = yieldCall({}, `y${index}`);
      expect(observeToolRepeat(state, toolCall, idle)).toBeUndefined();
      observeToolRepeatResult(state, toolCall, idle, progressed());
    }
    expect(state.count).toBe(0);
  });

  it("restores the exemption once the same call makes progress again", () => {
    const state = createToolRepeatState();
    const toolCall = yieldCall();
    observeToolRepeat(state, toolCall, idle);
    observeToolRepeatResult(state, toolCall, idle, noProgress());
    observeToolRepeat(state, toolCall, idle);
    expect(state.count).toBe(2);
    observeToolRepeatResult(state, toolCall, idle, progressed());
    expect(state.noProgressKey).toBeUndefined();
    expect(observeToolRepeat(state, toolCall, idle)).toBeUndefined();
    expect(state.count).toBe(0);
  });

  it("restarts the streak when the arguments change", () => {
    const state = createToolRepeatState();
    const first = yieldCall({ waitFor: "message" }, "a");
    observeToolRepeat(state, first, idle);
    observeToolRepeatResult(state, first, idle, noProgress());
    observeToolRepeat(state, first, idle);
    observeToolRepeatResult(state, first, idle, noProgress());
    expect(state.count).toBe(2);
    const other = yieldCall({}, "b");
    expect(observeToolRepeat(state, other, idle)).toBeUndefined();
    observeToolRepeatResult(state, other, idle, noProgress());
    expect(state.count).toBe(1);
    observeToolRepeat(state, other, idle);
    observeToolRepeatResult(state, other, idle, noProgress());
    expect(observeToolRepeat(state, other, idle)).toMatchObject({ kind: "note", count: 3 });
  });

  it("ignores results from tools that are not repeatable", () => {
    const state = createToolRepeatState();
    const read = makeTool("read");
    const toolCall = call("read", { path: "a" });
    observeToolRepeat(state, toolCall, read);
    observeToolRepeatResult(state, toolCall, read, noProgress());
    expect(state.count).toBe(1);
    expect(state.noProgressKey).toBeUndefined();
  });

  it("clears the no-progress key on reset", () => {
    const state = createToolRepeatState();
    const toolCall = yieldCall();
    observeToolRepeat(state, toolCall, idle);
    observeToolRepeatResult(state, toolCall, idle, noProgress());
    expect(state.noProgressKey).toBeDefined();
    resetToolRepeatState(state);
    expect(state.noProgressKey).toBeUndefined();
    expect(observeToolRepeat(state, toolCall, idle)).toBeUndefined();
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

  it("bounds a repeatable tool whose identical results make no progress", async () => {
    const executed: string[] = [];
    const idle: AgentTool = {
      ...makeTool("idle", executed),
      repeatable: true,
      execute: async () => {
        executed.push("idle");
        return markInternalToolResultNoProgress({
          content: [{ type: "text", text: "nothing pending" }],
          details: { status: "nothing_pending" },
        });
      },
    };
    const { agent, requests } = captureAgent([idle], {}, [
      ...turns(TOOL_REPEAT_STOP_AT, (index) => makeCall("idle", `idle-${index}`)),
      answer,
    ]);

    await agent.prompt("start");

    expect(executed).toHaveLength(TOOL_REPEAT_STOP_AT - 1);
    expect(requests).toHaveLength(TOOL_REPEAT_STOP_AT);
    const results = agent.state.messages.filter((message) => message.role === "toolResult");
    expect(results[2]?.content.at(-1)).toMatchObject({
      text: expect.stringContaining("same arguments 3 times in a row"),
    });
    expect(results.at(-1)).toMatchObject({
      toolCallId: `idle-${TOOL_REPEAT_STOP_AT - 1}`,
      isError: true,
      details: { status: "blocked", deniedReason: TOOL_REPEAT_LIMIT_CODE },
    });
    expect(agent.state.messages.at(-1)).toMatchObject({
      role: "assistant",
      stopReason: "error",
      errorCode: TOOL_REPEAT_LIMIT_CODE,
    });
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
