import { createAssistantMessageEventStream } from "@openclaw/ai/event-stream";
import type { Message } from "@openclaw/llm-core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  captureAgent,
  captureToolLoop,
  createTurnSequenceStream,
  finishMessageStream,
  makeAssistantMessage,
  makeCall,
  makeLabeledTool,
  makeTool,
  reply,
  startToolCalls,
} from "./agent-loop.test-support.js";
import {
  internalToolRepeatArguments,
  setInternalToolRepeatPolicy,
  setInternalToolTurnCompletion,
} from "./internal-hooks.js";
import {
  TOOL_REPEAT_LIMIT_CODE,
  TOOL_REPEAT_NOTE_AT,
  TOOL_REPEAT_STOP_AT,
  createToolRepeatState,
  mayBlockPendingToolCalls,
  observeToolRepeat,
  type ToolRepeatVerdict,
} from "./tool-repeat-guard.js";
import type { AgentMessage, AgentTool, AgentToolCall } from "./types.js";

function call(name: string, args: Record<string, unknown> = {}, id = name): AgentToolCall {
  return { type: "toolCall", id, name, arguments: args };
}

function turns(count: number, toolCall: (index: number) => AgentToolCall) {
  return Array.from({ length: count }, (_, index) => [toolCall(index)]);
}

const answer = [{ type: "text" as const, text: "done" }];
const customPrompt = {
  role: "custom" as const,
  customType: "fixture-context",
  content: "Next task.",
  display: true,
  timestamp: 4,
};
const guidance = (text: string) => ({
  role: "user",
  operatorMessage: { turnScoped: true },
  runtimeContext: {},
  content: expect.stringContaining(text),
});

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

  it.each([false, true])("preserves the exact streak when projection was %s", (wasAllowed) => {
    const state = createToolRepeatState();
    let dropLabels = wasAllowed;
    const tool = {
      ...makeTool("shell"),
      [internalToolRepeatArguments]: (args: Record<string, unknown>) =>
        dropLabels ? { command: args.command } : args,
    };
    const input = call("shell", { command: "fixture", title: "Inspect fixture" });
    for (let i = 1; i < TOOL_REPEAT_STOP_AT; i++) {
      observeToolRepeat(state, input, tool);
    }
    dropLabels = !dropLabels;
    expect(observeToolRepeat(state, input, tool)).toMatchObject({
      kind: "stop",
      count: TOOL_REPEAT_STOP_AT,
    });
  });

  it("counts only the exact suffix when a projector stops dropping labels", () => {
    const state = createToolRepeatState();
    let dropLabels = true;
    const tool = {
      ...makeTool("shell"),
      [internalToolRepeatArguments]: (args: Record<string, unknown>) =>
        dropLabels ? { command: args.command } : args,
    };
    for (let i = 1; i < TOOL_REPEAT_STOP_AT; i++) {
      observeToolRepeat(state, call("shell", { command: "fixture", title: String(i) }), tool);
    }
    dropLabels = false;
    const last = call("shell", { command: "fixture", title: String(TOOL_REPEAT_STOP_AT - 1) });
    expect(observeToolRepeat(state, last, tool)).toBeUndefined();
    expect(state.exactCount).toBe(2);
    expect(observeToolRepeat(state, last, tool)).toMatchObject({ kind: "note", count: 3 });
  });

  it("does not cap a new exact call that happens to equal the previous projected shape", () => {
    const state = createToolRepeatState();
    const tool = {
      ...makeTool("shell"),
      [internalToolRepeatArguments]: ({ command }: Record<string, unknown>) => ({ command }),
    };
    const input = call("shell", { command: "fixture", title: "Inspect fixture" });
    for (let i = 1; i < TOOL_REPEAT_STOP_AT; i++) {
      observeToolRepeat(state, input, tool);
    }
    expect(
      observeToolRepeat(state, call("shell", { command: "fixture" }), tool, false),
    ).toBeUndefined();
    expect(state.count).toBe(1);
  });

  it("does not seed a newly eligible projection with earlier exact calls", () => {
    const state = createToolRepeatState();
    const tool = { ...makeTool("check"), [internalToolRepeatArguments]: () => ({}) };
    const first = call("check", { title: "first" });
    for (let i = 0; i < TOOL_REPEAT_STOP_AT - 2; i++) {
      observeToolRepeat(state, first, tool, false);
    }
    expect(observeToolRepeat(state, first, tool)).toBeUndefined();
    expect(observeToolRepeat(state, call("check", { title: "second" }), tool)).toBeUndefined();
    expect(observeToolRepeat(state, call("check", { title: "third" }), tool)).toMatchObject({
      kind: "note",
      count: TOOL_REPEAT_NOTE_AT,
    });
  });

  it("holds two unresolved calls after eighteen without spending the live streak", () => {
    const state = createToolRepeatState();
    for (let i = 0; i < 18; i++) {
      observeToolRepeat(state, call("ghost", { n: i }), undefined);
    }
    const args = { toolRepeatState: state, resolveDeferredTool: () => undefined };
    const calls = [call("ghost", { n: 18 }, "one"), call("ghost", { n: 19 }, "two")];
    expect(mayBlockPendingToolCalls(args, [], calls, 0)).toBe(true);
    expect(mayBlockPendingToolCalls(args, [], calls, 1)).toBe(false);
    expect(state.count).toBe(18);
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
      expect(
        observeToolRepeat(state, call("process", { action: "poll" }), poll, index % 2 === 0),
      ).toBeUndefined();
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

  it.each(["default", "model-roles", "transform", "standard-fields"])(
    "recovers without replaying a blocked call after a different tool or a poll (%s)",
    async (converter) => {
      const executed: string[] = [];
      const modelRoles = (messages: AgentMessage[]) =>
        messages.filter(
          (row) => row.role === "user" || row.role === "assistant" || row.role === "toolResult",
        );
      const { agent, requests } = captureAgent(
        [makeTool("check", executed), { ...makeTool("wait", executed), repeatable: true }],
        {
          convertToLlm:
            converter === "standard-fields"
              ? (messages) =>
                  modelRoles(messages).map((row): Message =>
                    row.role === "user"
                      ? { role: row.role, content: row.content, timestamp: row.timestamp }
                      : row,
                  )
              : converter === "model-roles"
                ? modelRoles
                : undefined,
          transformContext:
            converter === "transform" ? async (messages) => modelRoles(messages) : undefined,
        },
        [
          ...turns(20, (i) => makeCall("check", String(i))),
          [makeCall("wait", "poll"), makeCall("check", "duplicate")],
          [makeCall("check", "again")],
          answer,
          [makeCall("check", "new-input")],
          answer,
        ],
      );
      setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 2 });

      await agent.prompt("start");

      expect(executed).toEqual([...Array<string>(19).fill("check"), "wait"]);
      for (const index of [20, 21]) {
        const prefix = requests[index] ?? [];
        expect(requests[index + 1]?.slice(0, prefix.length)).toEqual(prefix);
      }
      expect(requests[20]?.at(-2)).toMatchObject({
        role: "toolResult",
        isError: true,
        details: { deniedReason: TOOL_REPEAT_LIMIT_CODE },
        content: [{ text: expect.not.stringContaining("different approach") }],
      });
      expect(requests[20]?.at(-1)).toMatchObject(guidance("different approach"));
      expect(requests[21]?.at(-1)).toMatchObject({
        toolCallId: "duplicate",
        details: { deniedReason: TOOL_REPEAT_LIMIT_CODE },
      });
      expect(requests[22]?.at(-1)).toMatchObject(guidance("without calling tools"));
      expect(agent.state.messages.filter((message) => message.role === "user")).toHaveLength(1);
      expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", content: answer });

      await agent.prompt("Check again");
      const next = requests[23] ?? [];
      expect(next.at(-1)).toMatchObject({
        role: "user",
        content: [{ type: "text", text: "Check again" }],
      });
      expect(next.slice(0, requests[22]?.length)).toEqual(requests[22]);
      expect(next.filter((row) => row.role === "user" && row.operatorMessage)).toMatchObject([
        {
          content: expect.stringMatching(
            /^Current turn instructions \(apply only to this turn\):\n\n.*different approach/,
          ),
        },
        {
          content: expect.stringMatching(
            /^Current turn instructions \(apply only to this turn\):\n\n.*without calling tools/,
          ),
        },
      ]);
      expect(executed).toEqual([...Array<string>(19).fill("check"), "wait", "check"]);
    },
  );

  it.each([false, true])(
    "keeps only genuine terminal IDs beside a repeat denial (hook=$0)",
    async (hook) => {
      const terminal = {
        ...makeTool("finish"),
        execute: async () => ({ content: [], details: {}, terminate: !hook }),
      };
      const { agent, requests } = captureAgent([makeTool("read"), terminal], {}, [
        Array.from({ length: 19 }, (_, i) => makeCall("read", String(i))),
        [makeCall("read", "blocked"), makeCall("finish", "finished")],
      ]);
      const saved: AgentMessage[] = [];
      agent.subscribe((event) => {
        if (event.type === "message_end") {
          saved.push(structuredClone(event.message));
        }
      });
      const ids: string[] = [];
      setInternalToolTurnCompletion(agent, ({ terminalToolCallIds }) => {
        ids.push(...terminalToolCallIds);
        return hook && requests.length === 2;
      });
      setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
      await agent.prompt("start");
      expect(ids).toEqual(hook ? [] : ["finished"]);
      expect(requests).toHaveLength(2);
      expect(agent.state.messages.at(-1)).toMatchObject({ toolCallId: "finished", isError: false });
      expect(saved).toEqual(agent.state.messages);
      const restored = captureAgent([], {}, [answer]);
      restored.agent.state.messages = saved;
      await restored.agent.prompt(customPrompt);
      expect(restored.requests).toHaveLength(1);
      expect(restored.agent.state.messages.at(-1)).toMatchObject({
        role: "assistant",
        content: answer,
      });
    },
  );

  it("keeps recovery pending when a streamed terminal call precedes an independent result", async () => {
    const executed: string[] = [];
    const tools = [
      makeTool("read", executed),
      makeTool("inspect", executed),
      {
        ...makeTool("finish"),
        execute: async () => ({ content: [], details: {}, terminate: true }),
      },
    ];
    const calls = ["finish", "inspect"].map((name) =>
      Object.assign(makeCall(name), { async: true as const }),
    );
    const stream = createAssistantMessageEventStream();
    let index = 0;
    const { agent } = captureAgent(tools, {
      streamFn: () => {
        if (++index === 1) {
          return reply(
            makeAssistantMessage(Array.from({ length: 19 }, (_, i) => makeCall("read", String(i)))),
          );
        }
        if (index === 2) {
          return reply(makeAssistantMessage([makeCall("read", "denied")]));
        }
        startToolCalls(stream, calls);
        finishMessageStream(stream, makeAssistantMessage(calls));
        return stream;
      },
      prepareNextTurnWithContext: ({ toolResults }) =>
        toolResults.some((row) => row.toolCallId === "inspect") ? { stop: true } : undefined,
    });
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
    await agent.prompt("read");
    expect(executed).toEqual([...Array<string>(19).fill("read"), "inspect"]);
    const saved = agent.state.messages;
    expect(saved.at(-2)).toMatchObject({ role: "toolResult" });
    expect(saved.at(-1)).toMatchObject({
      role: "assistant",
      openclawSplitAnswer: true,
      endTurn: false,
    });
    for (const role of ["toolResult", "assistant"] as const) {
      const copy = captureAgent(tools, {}, [[makeCall("read", "retry")], answer]);
      copy.agent.state.messages = structuredClone(
        role === "toolResult" ? saved.slice(0, -1) : saved,
      );
      await expect(copy.agent.continue()).rejects.toMatchObject({
        role,
        code: "openclaw_transcript_not_continuable",
      });
      expect(copy.requests).toHaveLength(0);
      expect(executed.filter((name) => name === "read")).toHaveLength(19);
    }
  });

  it("publishes adjacent fragments of one silent answer as hidden", async () => {
    const signature = JSON.stringify({ v: 1, phase: "final_answer", id: "answer" });
    const parts = ["NO_", "REPLY"].map((text) => ({
      type: "text" as const,
      text,
      textSignature: signature,
    }));
    const { agent, events, requests } = captureAgent([makeTool("read")], {}, [
      Array.from({ length: 19 }, (_, i) => makeCall("read", String(i))),
      [makeCall("read", "denied"), ...parts],
    ]);
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
    await agent.prompt("read");
    expect(requests).toHaveLength(2);
    expect(events.findLast((event) => event.type === "message_end")).toMatchObject({
      message: { role: "assistant", display: false, content: parts },
    });
  });

  it("retains a new block from a mixed batch without spending an attempt on that batch", async () => {
    const executed: string[] = [];
    const { agent, requests } = captureAgent(
      ["first", "second", "other"].map((name) => makeTool(name, executed)),
      {},
      [
        ...turns(20, (i) => makeCall("first", "a-" + i)),
        ...turns(19, (i) => makeCall("second", "b-" + i)),
        [makeCall("second", "capped"), makeCall("other")],
        [makeCall("second", "again")],
        answer,
      ],
    );
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 2 });

    await agent.prompt("start");

    expect(executed).toEqual([
      ...Array<string>(19).fill("first"),
      ...Array<string>(19).fill("second"),
      "other",
    ]);
    expect(requests.at(-1)?.at(-2)).toMatchObject({
      toolCallId: "again",
      details: { deniedReason: TOOL_REPEAT_LIMIT_CODE },
    });
    expect(requests.at(-1)?.at(-1)).toMatchObject(guidance("without calling tools"));
    expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", content: answer });
  });

  it.each([0, 1, 2])(
    "allows %i recoveries per input, then stops without replay",
    async (attempts) => {
      const executed: string[] = [];
      const { agent, requests } = captureAgent([makeTool("read", executed)], {}, [
        ...turns(20 + attempts, (i) => makeCall("read", String(i))),
        [makeCall("read", "continue")],
        ...turns(attempts ? 20 : 19, (i) => makeCall("read", "next-" + i)),
        answer,
      ]);
      setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: attempts });

      await agent.prompt("first");

      expect(executed).toHaveLength(19);
      expect(requests).toHaveLength(20 + attempts);
      expect(agent.state.messages.at(-1)).toMatchObject({
        stopReason: "error",
        errorCode: TOOL_REPEAT_LIMIT_CODE,
      });

      const restored = captureAgent([], {}, [answer]);
      restored.agent.state.messages = structuredClone(agent.state.messages);
      await restored.agent.prompt(customPrompt);
      expect(restored.requests).toHaveLength(1);
      expect(restored.agent.state.messages.at(-2)).toEqual(customPrompt);
      expect(restored.agent.state.messages.at(-1)).toMatchObject({
        role: "assistant",
        content: answer,
      });

      await agent.continue();
      expect(executed).toHaveLength(19);
      expect(requests).toHaveLength(21 + attempts);
      expect(agent.state.messages.at(-1)).toMatchObject({ errorCode: TOOL_REPEAT_LIMIT_CODE });

      await agent.prompt("second");
      expect(executed).toHaveLength(38);
      expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", content: answer });
    },
  );

  it("charges only wholly blocked streamed responses, not mixed fragments", async () => {
    const executed: string[] = [];
    const batches = [
      Array<string>(19).fill("read"),
      ["read", "read"],
      ["read", "other"],
      ["read", "read"],
    ];
    let request = 0;
    const { agent, requests } = captureAgent(
      [makeTool("read", executed), makeTool("other", executed)],
      {
        streamFn: () => {
          const names = batches[request++];
          if (!names) {
            return reply(makeAssistantMessage(answer));
          }
          const calls: AgentToolCall[] = names.map((name, i) =>
            Object.assign(makeCall(name, `request-${request}-call-${i}`), { async: true as const }),
          );
          const response =
            request === 3
              ? {
                  ...makeAssistantMessage([...calls, ...answer]),
                  stopReason: "stop" as const,
                  endTurn: true,
                }
              : makeAssistantMessage(calls);
          return reply(response, [
            { type: "start", partial: makeAssistantMessage([]) },
            ...calls.map((toolCall, contentIndex) => ({
              type: "toolcall_end" as const,
              contentIndex,
              toolCall,
              partial: makeAssistantMessage(calls.slice(0, contentIndex + 1)),
            })),
          ]);
        },
      },
    );
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 2 });

    await agent.prompt("start");

    expect(executed).toEqual([...Array<string>(19).fill("read"), "other"]);
    expect(requests).toHaveLength(5);
    const result = (step: number, id: string) =>
      requests[step]?.find((message) => message.role === "toolResult" && message.toolCallId === id);
    expect(result(2, "request-2-call-1")).toMatchObject({
      details: { deniedReason: TOOL_REPEAT_LIMIT_CODE },
    });
    expect(requests[2]?.at(-1)).toMatchObject(guidance("different approach"));
    expect(result(3, "request-3-call-0")).toMatchObject({
      content: [{ text: expect.not.stringContaining("without calling tools") }],
    });
    expect(result(3, "request-3-call-1")).toMatchObject({
      content: [{ text: "other result" }],
      isError: false,
    });
    expect(result(4, "request-4-call-1")).toMatchObject({
      details: { deniedReason: TOOL_REPEAT_LIMIT_CODE },
    });
    expect(requests[4]?.at(-1)).toMatchObject(guidance("without calling tools"));
    const hidden = agent.state.messages.filter((message) => message.role === "custom");
    expect(hidden).toMatchObject(
      ["different approach", "without calling tools"].map((text) => ({
        customType: "openclaw.system-update",
        display: false,
        content: expect.stringContaining(text),
        details: { kind: "runtime-context", turnScoped: true, replay: "append" },
      })),
    );
    expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", content: answer });
    expect(agent.state.messages.filter((message) => message.role === "toolResult")).toHaveLength(
      25,
    );
  });

  it.each([
    { phase: "final_answer", endTurn: true, expectedRequests: 2 },
    { phase: undefined, endTurn: undefined, expectedRequests: 2 },
    { phase: "commentary", endTurn: undefined, expectedRequests: 3 },
    { phase: "final_answer", endTurn: false, expectedRequests: 3 },
    { phase: undefined, endTurn: true, body: "<think>checking</think>", expectedRequests: 3 },
    {
      phase: undefined,
      endTurn: true,
      body: "<think>checking</think>Use counter B.",
      expectedRequests: 2,
    },
    { phase: undefined, endTurn: true, body: "`<think>example</think>`", expectedRequests: 2 },
  ])(
    "only recovers an unfinished reply after a blocked async call ($phase, endTurn=$endTurn, $body)",
    async ({ phase, endTurn, expectedRequests, body }) => {
      const executed: string[] = [];
      const blocked: AgentToolCall = { ...makeCall("read", "blocked"), async: true };
      const text = {
        type: "text" as const,
        text: body ?? "Streamed text",
        textSignature: phase ? JSON.stringify({ v: 1, id: "msg", phase }) : undefined,
      };
      const response = createAssistantMessageEventStream();
      const finish = () =>
        finishMessageStream(response, {
          ...makeAssistantMessage([blocked, text]),
          stopReason: "stop",
          endTurn,
        });
      let step = 0;
      const { agent, requests } = captureAgent([makeTool("read", executed)], {
        prepareNextTurnWithContext: ({ message }) =>
          message.stopReason === "stop" && message.endTurn === false ? { stop: true } : undefined,
        streamFn: () => {
          if (++step === 1) {
            return reply(
              makeAssistantMessage(
                Array.from({ length: 19 }, (_, i) => makeCall("read", String(i))),
              ),
            );
          }
          if (step === 2) {
            startToolCalls(response, [blocked]);
            if (endTurn !== false) {
              finish();
            }
            return response;
          }
          return reply(makeAssistantMessage(answer));
        },
      });
      setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
      if (endTurn === false) {
        agent.subscribe((event) => {
          if (
            event.type === "message_end" &&
            event.message.role === "toolResult" &&
            event.message.toolCallId === blocked.id
          ) {
            finish();
          }
        });
      }
      await agent.prompt("start");
      if (endTurn === false) {
        expect(requests).toHaveLength(2);
        expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", content: [text] });
        await agent.continue();
        expect(requests[2]?.filter((m) => m.role === "user" && m.operatorMessage)).toMatchObject([
          guidance("different approach"),
        ]);
      }
      expect(executed).toHaveLength(19);
      expect(requests).toHaveLength(expectedRequests);
      const final = agent.state.messages.findLast((message) => message.role === "assistant");
      expect(final).toMatchObject({
        stopReason: "stop",
        content: expectedRequests === 2 ? [text] : answer,
      });
    },
  );

  it.each([
    { body: "[[reply_to_current]]", recover: true },
    { body: "<think>Checking.</think><FINAL>[[reply_to_current]]</FINAL>", recover: true },
    { body: '<final lang="en">[[reply_to:42]]</final>', recover: true },
    { body: "<final>NO_REPLY</final>", recover: false },
    { body: "Counter B. <final>[[reply_to_current]]</final>", recover: false },
    { body: "`<final>[[reply_to_current]]</final>`", recover: false },
    { body: "[[reply_to:42]] [[audio_as_voice]]", recover: true },
    { body: "<think>Checking.</think>[[reply_to_current]]", recover: true },
    { body: "[[reply_to_current]] Counter B.", recover: false },
    { body: "[[reply_to_current]] NO_REPLY", recover: false },
    { body: "NO_REPLY", recover: false },
    { body: "`[[reply_to_current]]`", recover: false },
    { body: "MEDIA:https://example.test/report.pdf", recover: false },
  ])(
    "uses an available attempt only when delivery has no answer: $body",
    async ({ body, recover }) => {
      const executed: string[] = [];
      const { agent, requests } = captureAgent([makeTool("read", executed)], {}, [
        Array.from({ length: 19 }, (_, i) => makeCall("read", String(i))),
        [makeCall("read", "blocked"), { type: "text", text: body }],
        answer,
      ]);
      setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
      await agent.prompt("Check.");
      expect(executed).toHaveLength(19);
      expect(requests).toHaveLength(recover ? 3 : 2);
      expect(agent.state.messages.filter((row) => row.role === "user")).toHaveLength(1);
      expect(agent.state.messages.at(-1)).toMatchObject({
        role: "assistant",
        content: recover ? answer : [{ text: body }],
      });
      if (recover) {
        expect(
          requests[2]?.filter((row) => row.role === "user" && row.operatorMessage),
        ).toMatchObject([guidance("different approach")]);
      }
    },
  );

  it("recovers when only message-level commentary follows the denied call", async () => {
    const executed: string[] = [];
    const progress = {
      ...makeAssistantMessage([makeCall("read", "blocked"), { type: "text", text: "Checking." }]),
      phase: "commentary",
    };
    const streamFn = vi
      .fn()
      .mockImplementationOnce(() =>
        reply(
          makeAssistantMessage(Array.from({ length: 19 }, (_, i) => makeCall("read", String(i)))),
        ),
      )
      .mockImplementationOnce(() => reply(progress))
      .mockImplementationOnce(() => reply(makeAssistantMessage(answer)));
    const { agent, requests } = captureAgent([makeTool("read", executed)], { streamFn });
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
    await agent.prompt("Check.");
    expect(executed).toHaveLength(19);
    expect(requests).toHaveLength(3);
    expect(requests[2]?.at(-1)).toMatchObject(guidance("different approach"));
    expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", content: answer });
  });

  it("keeps a structured media reply without asking the model to replace it", async () => {
    const executed: string[] = [];
    const mediaUrls = ["https://example.test/counter.png"];
    const { agent, requests, events } = captureAgent([makeTool("read", executed)], {
      streamFn: () => {
        if (requests.length === 1) {
          return reply(
            makeAssistantMessage(Array.from({ length: 19 }, (_, i) => makeCall("read", String(i)))),
          );
        }
        if (requests.length === 2) {
          return reply({
            ...makeAssistantMessage([
              makeCall("read", "blocked"),
              { type: "text", text: "[[reply_to_current]]" },
            ]),
            openclawDelivery: { mediaUrls },
          });
        }
        return reply(makeAssistantMessage(answer));
      },
    });
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
    await agent.prompt("Show the counter.");
    expect(
      events.flatMap((event) =>
        event.type === "message_end" && event.message.role === "assistant"
          ? (event.message.openclawDelivery?.mediaUrls ?? [])
          : [],
      ),
    ).toEqual(mediaUrls);
    expect(executed).toHaveLength(19);
    expect(requests).toHaveLength(2);
    expect(agent.state.messages.at(-1)).toMatchObject({
      role: "assistant",
      stopReason: "stop",
      openclawDelivery: { mediaUrls },
    });
  });

  it("stores a completed answer after a repeat-blocked async call seen only at stop", async () => {
    const executed: string[] = [];
    let step = 0;
    const { agent, requests } = captureAgent([makeTool("read", executed)], {
      streamFn: () => {
        if (++step === 1) {
          return reply(
            makeAssistantMessage(Array.from({ length: 19 }, (_, i) => makeCall("read", String(i)))),
          );
        }
        if (step > 2) {
          throw new Error("unexpected extra request");
        }
        return reply({
          ...makeAssistantMessage([{ ...makeCall("read", "blocked"), async: true }, ...answer]),
          stopReason: "stop",
          endTurn: true,
        });
      },
    });
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
    await agent.prompt("start");
    expect(executed).toHaveLength(19);
    expect(requests).toHaveLength(2);
    expect(agent.state.messages.slice(-3)).toMatchObject([
      { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "blocked" }] },
      {
        role: "toolResult",
        toolCallId: "blocked",
        isError: true,
        details: { deniedReason: TOOL_REPEAT_LIMIT_CODE },
      },
      { role: "assistant", stopReason: "stop", content: answer },
    ]);
  });

  it.each(["error", "aborted", "output-limit"] as const)(
    "preserves provider %s after a blocked async call",
    async (failure) => {
      const stopReason = failure === "output-limit" ? "error" : failure;
      const response = createAssistantMessageEventStream();
      const executed: string[] = [];
      const blocked: AgentToolCall = { ...makeCall("read", "blocked"), async: true };
      let step = 0;
      const { agent, requests } = captureAgent([makeTool("read", executed)], {
        streamFn: () => {
          if (++step === 1) {
            return reply(
              makeAssistantMessage(
                Array.from({ length: 19 }, (_, i) => makeCall("read", String(i))),
              ),
            );
          }
          if (step > 2) {
            throw new Error("unexpected retry");
          }
          startToolCalls(response, [blocked]);
          return response;
        },
      });
      setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
      agent.subscribe((event) => {
        if (
          event.type === "message_end" &&
          event.message.role === "toolResult" &&
          event.message.toolCallId === "blocked"
        ) {
          finishMessageStream(response, {
            ...makeAssistantMessage([blocked]),
            stopReason,
            errorMessage: "provider interrupted",
            ...(failure === "output-limit"
              ? {
                  errorCode: "incomplete_tool_call",
                  diagnostics: [
                    {
                      type: "openai_responses_terminal" as const,
                      timestamp: 1,
                      details: {
                        eventType: "response.incomplete",
                        stopReason: "length",
                        incompleteReason: "max_output_tokens",
                      },
                    },
                  ],
                }
              : {}),
          });
        }
      });
      await agent.prompt("start");
      expect(executed).toHaveLength(19);
      expect(requests).toHaveLength(2);
      expect(
        agent.state.messages.findLast((message) => message.role === "assistant"),
      ).toMatchObject({
        stopReason,
        errorMessage: "provider interrupted",
        ...(failure === "output-limit" ? { errorCode: "incomplete_tool_call" } : {}),
      });
    },
  );

  it("keeps tool authorization checks during recovery", async () => {
    const executed: string[] = [];
    const { agent, requests } = captureAgent(
      [makeTool("read", executed), makeTool("write", executed)],
      {
        beforeToolCall: async ({ toolCall }) =>
          toolCall.name === "write" ? { block: true, reason: "Permission denied" } : undefined,
      },
      [...turns(20, (i) => makeCall("read", String(i))), [makeCall("write")], answer],
    );
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 2 });

    await agent.prompt("start");

    expect(executed).toEqual(Array<string>(19).fill("read"));
    expect(requests.at(-1)?.at(-1)).toMatchObject({
      toolName: "write",
      isError: true,
      content: [{ text: expect.stringContaining("Permission denied") }],
    });
    expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", content: answer });
  });

  it.each([
    { attempts: 2, queue: "steer" },
    { attempts: 1, queue: "steer" },
    { attempts: 1, queue: "followUp" },
  ] as const)(
    "honors new user input on the second denial ($queue, attempts=$attempts)",
    async ({ attempts, queue }) => {
      const executed: string[] = [];
      const { agent, requests } = captureAgent([makeTool("read", executed)], {}, [
        ...turns(21, (i) => makeCall("read", String(i))),
        [makeCall("read", "fresh")],
        answer,
      ]);
      setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: attempts });
      agent.subscribe((event) => {
        if (
          event.type === "turn_end" &&
          event.toolResults.some((result) => result.toolCallId === "20")
        ) {
          agent[queue]({ role: "user", content: "Read it again", timestamp: 2 });
        }
      });

      await agent.prompt("start");

      expect(requests[21]?.at(-1)).toMatchObject({ role: "user", content: "Read it again" });
      expect(requests[21]?.slice(0, requests[20]?.length)).toEqual(requests[20]);
      expect(JSON.stringify(requests[21])).not.toContain("without calling tools");
      expect(
        agent.state.messages.some(
          (message) => message.role === "assistant" && message.errorCode === TOOL_REPEAT_LIMIT_CODE,
        ),
      ).toBe(false);
      expect(executed).toHaveLength(20);
      expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", content: answer });
    },
  );

  it.each([false, true])(
    "does not append the saved recovery note twice on an internal retry (intervening tool=$0)",
    async (intervening) => {
      const state = createToolRepeatState();
      const executed: string[] = [];
      const tools = [makeTool("read", executed)];
      const policy = { enabled: true, recoveryAttempts: 1, state };
      const asyncCall = { ...makeCall("lookup", "independent"), async: true as const };
      const stream = createAssistantMessageEventStream();
      const failure = {
        ...makeAssistantMessage(intervening ? [asyncCall] : []),
        stopReason: "error" as const,
        errorMessage: "interrupted",
      };
      let request = 0;
      const first = captureAgent([...tools, makeTool("lookup")], {
        streamFn: () => {
          switch (++request) {
            case 1:
              return reply(
                makeAssistantMessage(
                  Array.from({ length: 19 }, (_, i) => makeCall("read", String(i))),
                ),
              );
            case 2:
              return reply(makeAssistantMessage([makeCall("read", "blocked")]));
            case 3:
              if (!intervening) {
                return reply(failure);
              }
              startToolCalls(stream, [asyncCall]);
              return stream;
            default:
              throw new Error("Unexpected request after interruption");
          }
        },
      });
      first.agent.subscribe((event) => {
        if (
          event.type === "message_end" &&
          event.message.role === "toolResult" &&
          event.message.toolCallId === asyncCall.id
        ) {
          finishMessageStream(stream, failure);
        }
      });
      setInternalToolRepeatPolicy(first.agent, policy);
      await first.agent.prompt("read");
      expect(first.requests.at(-1)?.at(-1)).toMatchObject(guidance("different approach"));
      const rebuilt = captureAgent(tools, {}, [answer]);
      rebuilt.agent.state.messages = structuredClone(first.agent.state.messages.slice(0, -1));
      if (intervening) {
        expect(rebuilt.agent.state.messages.at(-1)).toMatchObject({
          role: "toolResult",
          toolCallId: "independent",
        });
      }
      setInternalToolRepeatPolicy(rebuilt.agent, { ...policy, resumeInput: true });
      await rebuilt.agent.prompt("Continue the same turn");
      expect(executed).toHaveLength(19);
      expect(
        rebuilt.requests[0]?.filter((m) => m.role === "user" && m.operatorMessage),
      ).toMatchObject([guidance("different approach")]);
      expect(rebuilt.agent.state.messages.filter((m) => m.role === "custom")).toHaveLength(1);
    },
  );

  it.each(["steer", "followUp"] as const)(
    "resets a rebuilt agent's spent budget on queued %s input",
    async (queue) => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
      onTestFinished(() => clock.mockRestore());
      const state = createToolRepeatState();
      const executed: string[] = [];
      const tools = [makeTool("read", executed)];
      const policy = { enabled: true, recoveryAttempts: 1, state };
      const first = captureAgent(
        tools,
        {},
        turns(21, (i) => makeCall("read", String(i))),
      );
      setInternalToolRepeatPolicy(first.agent, policy);
      await first.agent.prompt("read");
      expect(first.agent.state.messages.at(-1)).toMatchObject({
        errorCode: TOOL_REPEAT_LIMIT_CODE,
      });
      const rebuilt = captureAgent(tools, {}, [
        ...turns(20, (i) => makeCall("read", "fresh-" + i)),
        answer,
      ]);
      rebuilt.agent.state.messages = first.agent.state.messages.slice(0, -1);
      expect(rebuilt.agent.state.messages.at(-1)).toMatchObject({ role: "toolResult" });
      setInternalToolRepeatPolicy(rebuilt.agent, { ...policy, resumeInput: true });
      rebuilt.agent[queue]({ role: "user", content: "Read it again", timestamp: 2 });
      await rebuilt.agent.continue();
      expect(rebuilt.requests[0]?.at(-1)).toMatchObject({ role: "user", content: "Read it again" });
      expect(executed).toHaveLength(38);
      expect(rebuilt.requests.at(-1)?.at(-1)).toMatchObject(guidance("different approach"));
      expect(rebuilt.agent.state.messages.at(-1)).toMatchObject({
        role: "assistant",
        content: answer,
      });
    },
  );

  it.each([
    { kind: "custom", boundary: "exhausted", follow: false },
    { kind: "custom", boundary: "exhausted", follow: true },
    { kind: "operator", boundary: "denied", follow: false },
    { kind: "operator", boundary: "exhausted", follow: false },
    { kind: "operator", boundary: "exhausted", follow: true },
  ])(
    "preserves $kind context at $boundary without resetting recovery (follow-up=$follow)",
    async ({ kind, boundary, follow }) => {
      const steering: AgentMessage[] = [];
      const followups: AgentMessage[] = [];
      const context: AgentMessage =
        kind === "operator"
          ? {
              role: "user",
              operatorMessage: { turnScoped: true },
              timestamp: 5,
              content: "Context",
            }
          : {
              role: "custom" as const,
              customType: "fixture-context",
              content: "Context",
              display: false,
              timestamp: 5,
            };
      const next = { role: "user" as const, content: "Next", timestamp: 6 };
      const executed: string[] = [];
      const requests: Message[][] = [];
      const streamFn = vi.fn(
        createTurnSequenceStream(
          [
            Array.from({ length: 19 }, (_, i) => makeCall("read", String(i))),
            [makeCall("read", "denied")],
            [makeCall("read", "exhausted")],
            answer,
          ],
          requests,
        ),
      );
      const { run } = captureToolLoop({
        tools: [makeTool("read", executed)],
        streamFn,
        config: {
          toolRepeatRecoveryAttempts: 1,
          getSteeringMessages: async () => steering.splice(0),
          getFollowUpMessages: async () => followups.splice(0),
        },
        onEvent: (event) => {
          if (
            event.type === "turn_end" &&
            event.toolResults.some((row) => row.toolCallId === boundary)
          ) {
            steering.push(context);
            if (follow) {
              followups.push(next);
            }
          }
        },
      });
      const messages = await run;
      expect(messages.filter((row) => row === context || row === next)).toEqual(
        follow ? [context, next] : [context],
      );
      expect(messages.at(-1)).toMatchObject(
        follow ? { role: "assistant", content: answer } : { errorCode: TOOL_REPEAT_LIMIT_CODE },
      );
      expect(streamFn).toHaveBeenCalledTimes(follow ? 4 : 3);
      expect(executed).toHaveLength(19);
      expect(requests[2]?.at(-1)).toMatchObject(guidance("different approach"));
    },
  );

  it.each(["steer", "followUp"] as const)(
    "settles a turn-scoped system update queued by %s at exhaustion",
    async (queue) => {
      const executed: string[] = [];
      const { agent, requests } = captureAgent([makeTool("read", executed)], {}, [
        Array.from({ length: 19 }, (_, i) => makeCall("read", String(i))),
        [makeCall("read", "denied")],
        [makeCall("read", "exhausted")],
        answer,
      ]);
      const update = {
        role: "custom" as const,
        customType: "openclaw.system-update",
        display: false,
        timestamp: 5,
        details: { kind: "runtime-context", turnScoped: true },
        content: "First request only",
      };
      setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
      agent.subscribe((event) => {
        if (
          event.type === "turn_end" &&
          event.toolResults.some((row) => row.toolCallId === "exhausted")
        ) {
          agent[queue](update);
        }
      });
      await agent.prompt("Read.");
      expect(requests).toHaveLength(3);
      expect(executed).toHaveLength(19);
      expect(agent.state.messages.at(-1)).toMatchObject({ errorCode: TOOL_REPEAT_LIMIT_CODE });
      expect.soft(agent.state.messages.at(-2)).toMatchObject(update);
      expect.soft(agent.hasPendingSteeringMessage((message) => message === update)).toBe(false);
      await agent.prompt("Next request.");
      expect(requests).toHaveLength(4);
      expect(requests.at(-1)?.at(-1)).toMatchObject({
        role: "user",
        content: [{ type: "text", text: "Next request." }],
      });
      expect(agent.state.messages.filter((message) => message === update)).toHaveLength(1);
      expect(executed).toHaveLength(19);
    },
  );

  it("keeps the confirmed answer visible beside progress for earlier Chat readers", async () => {
    const note = {
      type: "text" as const,
      text: "Checking.",
      textSignature: JSON.stringify({ v: 1, id: "note", phase: "commentary" }),
    };
    const result = {
      type: "text" as const,
      text: "Confirmed.",
      textSignature: JSON.stringify({ v: 1, id: "answer" }),
    };
    const executed: string[] = [];
    const { agent, requests } = captureAgent([makeTool("read", executed)], {}, [
      Array.from({ length: 19 }, (_, i) => makeCall("read", String(i))),
      [makeCall("read", "denied"), note, result],
    ]);
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
    await agent.prompt("Check.");
    expect(requests).toHaveLength(2);
    expect(executed).toHaveLength(19);
    expect(agent.state.messages.at(-1)).toMatchObject({
      content: [note, result],
      openclawDisplayContent: [
        note,
        { ...result, textSignature: JSON.stringify({ v: 1, id: "answer", phase: "final_answer" }) },
      ],
    });
  });

  it("accepts a restored custom prompt only once recovery has settled", async () => {
    const executed: string[] = [];
    const tools = [makeTool("read", executed)];
    const first = captureAgent(tools, {}, [
      Array.from({ length: 19 }, (_, i) => makeCall("read", String(i))),
      [makeCall("read", "denied")],
      answer,
    ]);
    setInternalToolRepeatPolicy(first.agent, { enabled: true, recoveryAttempts: 1 });
    await first.agent.prompt("Check.");
    const saved = first.agent.state.messages;
    expect(saved.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop", content: answer });

    const restored = captureAgent(tools, {}, [answer]);
    restored.agent.state.messages = structuredClone(saved.slice(0, -1));
    await expect(restored.agent.prompt(customPrompt)).rejects.toMatchObject({ role: "custom" });
    expect(restored.requests).toHaveLength(0);
    for (const queue of ["steer", "followUp"] as const) {
      const fresh = captureAgent(tools, {}, [answer]);
      fresh.agent.state.messages = structuredClone(saved.slice(0, -1));
      const question = { role: "user" as const, content: "New question.", timestamp: 10 };
      fresh.agent[queue](question);
      await fresh.agent.continue();
      expect(fresh.requests).toHaveLength(1);
      expect(fresh.requests[0]?.at(-1)).toEqual(question);
    }
    restored.agent.state.messages = structuredClone(saved);
    await restored.agent.prompt(customPrompt);
    expect(restored.requests).toHaveLength(1);
    expect(restored.agent.state.messages.at(-2)).toEqual(customPrompt);
    expect(restored.agent.state.messages.at(-1)).toMatchObject({
      role: "assistant",
      content: answer,
    });
    expect(executed).toHaveLength(19);
  });

  it("requires retained recovery after an internal retry pauses on an independent result", async () => {
    const state = createToolRepeatState();
    const executed: string[] = [];
    const tools = [makeTool("read", executed), makeTool("inspect", executed)];
    const policy = { enabled: true, recoveryAttempts: 1, state };
    const initial = captureAgent(
      tools,
      {
        prepareNextTurnWithContext: ({ toolResults }) =>
          toolResults.some((row) => row.toolCallId === "denied") ? { stop: true } : undefined,
      },
      [
        Array.from({ length: 19 }, (_, i) => makeCall("read", String(i))),
        [makeCall("read", "denied")],
      ],
    );
    setInternalToolRepeatPolicy(initial.agent, policy);
    await initial.agent.prompt("Check.");
    const retry = captureAgent(tools, { prepareNextTurnWithContext: () => ({ stop: true }) }, [
      [makeCall("inspect", "other")],
    ]);
    retry.agent.state.messages = structuredClone(initial.agent.state.messages);
    setInternalToolRepeatPolicy(retry.agent, { ...policy, resumeInput: true });
    await retry.agent.prompt("Continue this input");
    expect(retry.agent.state.messages.at(-1)).toMatchObject({
      role: "toolResult",
      toolCallId: "other",
    });
    const retained = retry.agent.state.messages.slice(-2);
    expect(retained).toMatchObject([
      { role: "assistant", content: [{ type: "toolCall", id: "other" }] },
      { role: "toolResult", toolCallId: "other" },
    ]);
    const compacted = captureAgent(tools, {}, [[makeCall("read", "replayed")], answer]);
    compacted.agent.state.messages = structuredClone(retained);
    setInternalToolRepeatPolicy(compacted.agent, { enabled: true, recoveryAttempts: 1 });
    await expect(compacted.agent.continue()).rejects.toMatchObject({ role: "toolResult" });
    expect(compacted.requests).toHaveLength(0);
    expect(executed.filter((name) => name === "read")).toHaveLength(19);
    const copy = captureAgent(tools, {}, [[makeCall("read", "retry")], answer]);
    copy.agent.state.messages = structuredClone(retry.agent.state.messages);
    setInternalToolRepeatPolicy(copy.agent, { enabled: true, recoveryAttempts: 1 });
    await expect(copy.agent.continue()).rejects.toMatchObject({ role: "toolResult" });
    expect(copy.requests).toHaveLength(0);
    expect(executed.filter((name) => name === "read")).toHaveLength(19);
    await copy.agent.prompt("New input");
    expect(executed.filter((name) => name === "read")).toHaveLength(20);
  });

  it("keeps the exhausted stop if the queued steer is withdrawn before commit", async () => {
    const { agent, requests } = captureAgent(
      [makeTool("read")],
      {},
      turns(21, (i) => makeCall("read", String(i))),
    );
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
    const steer = { role: "user" as const, content: "Withdrawn", timestamp: 2 };
    agent.subscribe((event) => {
      if (
        event.type === "turn_end" &&
        event.toolResults.some((result) => result.toolCallId === "20")
      ) {
        agent.steer(steer);
      }
      if (event.type === "message_start" && event.message === steer) {
        agent.cancelSteeringMessage((message) => message === steer);
      }
    });
    await agent.prompt("start");
    expect(requests).toHaveLength(21);
    expect(agent.state.messages).not.toContain(steer);
    expect(agent.state.messages.at(-1)).toMatchObject({ errorCode: TOOL_REPEAT_LIMIT_CODE });
  });

  it.each(["toolUse", "stop"] as const)(
    "honors Stop before a held %s call is cleared",
    async (reason) => {
      const executed: string[] = [];
      const read = makeTool("read", executed);
      let count = 0;
      const { agent, events } = captureAgent([], {
        resolveDeferredTool: ({ toolCall }) => {
          if (toolCall.id === "held") {
            agent.abort();
            return { ...read, repeatable: true };
          }
          return read;
        },
        streamFn: () => {
          if (++count === 1) {
            return reply(
              makeAssistantMessage(
                Array.from({ length: 19 }, (_, i) => makeCall("read", String(i))),
              ),
            );
          }
          const response = makeAssistantMessage([
            { ...makeCall("read", "held"), ...(reason === "stop" ? { async: true as const } : {}) },
            ...answer,
          ]);
          return reply({
            ...response,
            stopReason: reason,
            usage: { ...response.usage, input: 100, output: 20, totalTokens: 120 },
          });
        },
      });
      setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
      await agent.prompt("start");
      expect(count).toBe(2);
      expect(executed).toHaveLength(19);
      const assistants = agent.state.messages.filter((m) => m.role === "assistant");
      expect(assistants.at(-1)).toMatchObject({
        stopReason: "aborted",
        usage: { totalTokens: 120 },
      });
      expect(assistants.reduce((total, m) => total + m.usage.totalTokens, 0)).toBe(120);
      expect(
        events.some(
          (event) =>
            (event.type === "message_end" || event.type === "turn_end") &&
            event.message.role === "assistant" &&
            event.message.content.some((block) => block.type === "text" && block.text === "done"),
        ),
      ).toBe(false);
    },
  );

  it.each(["lookup", "answer-start"])(
    "does not publish a delayed answer when Stop interrupts %s",
    async (when) => {
      const executed: string[] = [];
      const sibling = {
        ...makeTool("lookup"),
        execute: async () => {
          if (when === "lookup") {
            agent.abort();
          }
          return { content: [], details: {} };
        },
      };
      let requests = 0;
      const { agent, events } = captureAgent([makeTool("read", executed), sibling], {
        streamFn: () => {
          if (++requests === 1) {
            return reply(
              makeAssistantMessage(
                Array.from({ length: 19 }, (_, i) => makeCall("read", String(i))),
              ),
            );
          }
          const response = makeAssistantMessage([
            makeCall("read", "denied"),
            makeCall("lookup", "sibling"),
            ...answer,
          ]);
          return reply({
            ...response,
            usage: { ...response.usage, input: 100, output: 20, totalTokens: 120 },
          });
        },
      });
      setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
      agent.subscribe((event) => {
        if (
          when === "answer-start" &&
          event.type === "message_start" &&
          event.message.role === "assistant" &&
          event.message.openclawSplitAnswer
        ) {
          agent.abort();
        }
      });
      await agent.prompt("start");
      expect(requests).toBe(2);
      expect(executed).toHaveLength(19);
      expect(agent.state.messages.filter((m) => m.role === "toolResult").slice(-2)).toMatchObject([
        { toolCallId: "denied", isError: true },
        { toolCallId: "sibling" },
      ]);
      const assistants = agent.state.messages.filter((m) => m.role === "assistant");
      expect(assistants.some((m) => m.stopReason === "stop")).toBe(false);
      expect(assistants.at(-1)).toMatchObject({
        stopReason: "aborted",
        content: [{ type: "text", text: "" }],
        usage: { totalTokens: 120 },
      });
      expect(assistants.filter((m) => m.stopReason === "aborted")).toHaveLength(1);
      expect(
        events.some(
          (e) =>
            (e.type === "message_end" || e.type === "turn_end") &&
            e.message.role === "assistant" &&
            e.message.stopReason === "stop",
        ),
      ).toBe(false);
    },
  );

  it.each([
    ["error", "new task"],
    ["error", "retry"],
    ["length", "new task"],
    ["aborted", "new task"],
    ["aborted", "retry"],
  ] as const)(
    "keeps recovery scoped to the input after provider %s (%s)",
    async (stopReason, next) => {
      const executed: string[] = [];
      const fresh = next === "new task";
      const responses = [
        makeAssistantMessage(Array.from({ length: 19 }, (_, i) => makeCall("read", String(i)))),
        makeAssistantMessage([makeCall("read", "blocked")]),
        {
          ...makeAssistantMessage([]),
          stopReason,
          ...(stopReason !== "length" ? { errorMessage: "Provider failed" } : {}),
        },
        makeAssistantMessage([makeCall("inspect", "other")]),
        makeAssistantMessage(Array.from({ length: 19 }, (_, i) => makeCall("read", "fresh-" + i))),
        makeAssistantMessage([makeCall("read", "blocked-again")]),
        makeAssistantMessage(answer),
      ];
      const { agent, requests } = captureAgent(
        [makeTool("read", executed), makeTool("inspect", executed)],
        {
          streamFn: () => {
            const response = responses.shift();
            if (!response) {
              throw new Error("Unexpected request after recovery");
            }
            return reply(response);
          },
        },
      );
      setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
      await agent.prompt("Check.");
      expect(requests).toHaveLength(3);
      expect(agent.state.messages.at(-1)).toMatchObject({
        stopReason,
        ...(stopReason !== "length" ? { errorMessage: "Provider failed" } : {}),
      });
      if (fresh) {
        await agent.prompt(customPrompt);
      } else {
        await agent.continue();
      }
      expect(executed).toEqual([
        ...Array<string>(19).fill("read"),
        "inspect",
        ...Array<string>(fresh ? 19 : 0).fill("read"),
      ]);
      expect(requests).toHaveLength(fresh ? 7 : 5);
      expect(agent.state.messages.at(-1)).toMatchObject(
        fresh ? { stopReason: "stop", content: answer } : { errorCode: TOOL_REPEAT_LIMIT_CODE },
      );
    },
  );

  it("starts the read count over when Stop precedes the first denial", async () => {
    const executed: string[] = [];
    const { agent, requests } = captureAgent([makeTool("read", executed)], {}, [
      Array.from({ length: 19 }, (_, i) => makeCall("read", String(i))),
      [makeCall("read", "fresh")],
      answer,
    ]);
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
    agent.subscribe((event) => {
      if (
        event.type === "turn_end" &&
        event.toolResults.some((result) => result.toolCallId === "18")
      ) {
        agent.abort();
      }
    });
    await agent.prompt("Read.");
    expect(executed).toHaveLength(19);
    expect(agent.state.messages.at(-1)).toMatchObject({ customType: "openclaw:turn-aborted" });
    await agent.prompt(customPrompt);
    expect(executed).toHaveLength(20);
    expect(requests.at(-1)?.at(-1)).toMatchObject({
      role: "toolResult",
      toolCallId: "fresh",
      isError: false,
    });
  });

  it.each([1, 2])(
    "respects Stop before another model request and starts a fresh custom task with %i attempts",
    async (attempts) => {
      const executed: string[] = [];
      const { agent, requests } = captureAgent(
        [makeTool("read", executed), makeTool("inspect", executed)],
        {},
        [
          ...turns(20, (i) => makeCall("read", String(i))),
          [makeCall("inspect", "other")],
          Array.from({ length: 19 }, (_, i) => makeCall("read", "fresh-" + i)),
          [makeCall("read", "fresh-denied")],
          answer,
        ],
      );
      setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: attempts });
      agent.subscribe((event) => {
        if (
          event.type === "turn_end" &&
          event.toolResults.some((result) => result.isError && result.toolCallId === "19")
        ) {
          agent.abort();
        }
      });

      await agent.prompt("start");

      expect(requests).toHaveLength(20);
      expect(agent.state.messages).toContainEqual(
        expect.objectContaining({ stopReason: "aborted" }),
      );
      expect(agent.state.messages.at(-1)).toMatchObject({
        role: "custom",
        customType: "openclaw:turn-aborted",
      });
      expect(executed).toHaveLength(19);
      const restored = captureAgent([], {}, [answer]);
      restored.agent.state.messages = structuredClone(agent.state.messages.slice(0, -1));
      await expect(restored.agent.prompt(customPrompt)).rejects.toMatchObject({
        role: "assistant",
      });
      expect(restored.requests).toHaveLength(0);
      restored.agent.state.messages = structuredClone(agent.state.messages);
      await restored.agent.prompt(customPrompt);
      expect(restored.requests).toHaveLength(1);
      expect(restored.agent.state.messages.at(-2)).toEqual(customPrompt);
      expect(restored.agent.state.messages.at(-1)).toMatchObject({
        role: "assistant",
        content: answer,
      });
      await agent.prompt(customPrompt);
      expect(requests[20]?.filter((row) => row.role === "user" && row.operatorMessage)).toEqual([]);
      expect(executed).toEqual([
        ...Array<string>(19).fill("read"),
        "inspect",
        ...Array<string>(19).fill("read"),
      ]);
      expect(requests.at(-1)?.at(-1)).toMatchObject(guidance("different approach"));
      expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", content: answer });
    },
  );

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

  it.each([false, true])(
    "blocks all exact batch copies when projection was %s",
    async (wasAllowed) => {
      const executed: string[] = [];
      let observed = 0;
      const tool = {
        ...makeTool("check", executed),
        [internalToolRepeatArguments]: (args: Record<string, unknown>) =>
          ++observed < TOOL_REPEAT_STOP_AT === wasAllowed ? {} : args,
      };
      const { agent } = captureAgent([tool], {}, [
        ...turns(TOOL_REPEAT_STOP_AT - 2, (index) => makeCall("check", `check-${index}`)),
        [makeCall("check", "sibling"), makeCall("check", "capped")],
        answer,
      ]);
      await agent.prompt("start");
      expect(executed).toHaveLength(TOOL_REPEAT_STOP_AT - 2);
      expect(
        agent.state.messages.filter((message) => message.role === "toolResult").slice(-2),
      ).toMatchObject([
        { toolCallId: "sibling", details: { deniedReason: TOOL_REPEAT_LIMIT_CODE } },
        { toolCallId: "capped", details: { deniedReason: TOOL_REPEAT_LIMIT_CODE } },
      ]);
    },
  );

  it("does not treat a projected-only stop as an exact stop for a policy-sensitive sibling", async () => {
    const executed: string[] = [];
    let observed = 0;
    const tool = {
      ...makeLabeledTool("check", executed),
      [internalToolRepeatArguments]: (args: Record<string, unknown>) =>
        ++observed <= TOOL_REPEAT_STOP_AT ? {} : args,
    };
    const { agent } = captureAgent([tool], {}, [
      ...turns(TOOL_REPEAT_STOP_AT - 1, (i) => call("check", { title: String(i) }, `check-${i}`)),
      [call("check", { title: "last" }, "capped"), call("check", { title: "last" }, "fresh")],
      answer,
    ]);
    await agent.prompt("start");
    expect(executed).toHaveLength(TOOL_REPEAT_STOP_AT);
    expect(
      agent.state.messages.filter((message) => message.role === "toolResult").slice(-2),
    ).toMatchObject([
      { toolCallId: "capped", details: { deniedReason: TOOL_REPEAT_LIMIT_CODE } },
      { toolCallId: "fresh", isError: false },
    ]);
  });

  it("does not promote an exact-only stop to a projected stop for the entire batch", async () => {
    const executed: string[] = [];
    let observed = 0;
    const tool = {
      ...makeLabeledTool("check", executed),
      [internalToolRepeatArguments]: (args: Record<string, unknown>) => {
        observed++;
        return observed === 1 || observed > TOOL_REPEAT_STOP_AT ? {} : args;
      },
    };
    const { agent } = captureAgent([tool], {}, [
      [
        call("check", { title: "different" }, "fresh"),
        ...Array.from({ length: TOOL_REPEAT_STOP_AT }, (_, i) =>
          call("check", { title: "same" }, `copy-${i}`),
        ),
      ],
      answer,
    ]);
    await agent.prompt("start");
    expect(executed).toEqual(["check"]);
    const results = agent.state.messages.filter((message) => message.role === "toolResult");
    expect(results[0]).toMatchObject({ toolCallId: "fresh", isError: false });
    expect(results.slice(1).map((result) => result.isError)).toEqual(
      Array(TOOL_REPEAT_STOP_AT).fill(true),
    );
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
