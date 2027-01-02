import { createAssistantMessageEventStream } from "@openclaw/ai/event-stream";
import { describe, expect, it, vi } from "vitest";
import {
  areDiagnosticsEnabledForProcess,
  setDiagnosticsEnabledForProcess,
} from "../../../src/infra/diagnostic-events.js";
import { diagnosticLogger } from "../../../src/logging/diagnostic-runtime.js";
import { toolRepeatDiagnostics } from "../../../src/logging/diagnostic-tool-loop.js";
import {
  captureAgent,
  createTurnSequenceStream,
  finishMessageStream,
  makeAssistantMessage,
  makeCall,
  makeLabeledTool,
  makeTool,
  reply,
  startToolCalls,
  user,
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
  observeToolRepeat,
  type ToolRepeatVerdict,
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

describe("opt-in tool repeat recovery", () => {
  const reads = (count: number) => turns(count, (index) => makeCall("read", `read-${index + 1}`));
  const blocked = "Not executed: read was called with the same arguments 20 times in a row.";
  const guidance =
    "This call stays blocked. Answer from the results you already have, or say what is missing.";

  it.each([
    { recoveryAttempts: 0, calls: 20, expectedRequests: 20 },
    { recoveryAttempts: 1, calls: 20, expectedRequests: 21 },
    { recoveryAttempts: 2, calls: 20, expectedRequests: 21 },
    { recoveryAttempts: 2, calls: 21, expectedRequests: 22 },
  ])(
    "makes $expectedRequests requests for $calls reads with budget $recoveryAttempts",
    async ({ recoveryAttempts, calls, expectedRequests }) => {
      const executed: string[] = [];
      const snapshots: string[] = [];
      const { agent, requests } = captureAgent([makeTool("read", executed)], {
        streamFn: createTurnSequenceStream([...reads(calls), answer], [], ({ messages }) => {
          const firstBlock = messages.find(
            (message) => message.role === "toolResult" && message.toolCallId === "read-20",
          );
          if (firstBlock?.role === "toolResult") {
            snapshots.push(JSON.stringify(firstBlock.content));
          }
        }),
      });
      setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts });
      await agent.prompt("start");
      expect(executed).toHaveLength(19);
      expect(requests).toHaveLength(expectedRequests);
      expect(snapshots).toEqual(
        Array(expectedRequests - 20).fill(
          JSON.stringify([{ type: "text", text: `${blocked} ${guidance}` }]),
        ),
      );
      expect(agent.state.messages.at(-1)).toMatchObject(
        recoveryAttempts === 0
          ? { stopReason: "error", errorCode: "tool_repeat_limit" }
          : { stopReason: "stop", content: answer },
      );
    },
  );

  it("logs a blocked call on recovery and a turn end only after exhaustion", async () => {
    const enabled = areDiagnosticsEnabledForProcess();
    const log = vi.spyOn(diagnosticLogger, "error").mockImplementation(() => {});
    const executed: string[] = [];
    const { agent, requests } = captureAgent([makeTool("read", executed)], {}, reads(21));
    setInternalToolRepeatPolicy(agent, {
      enabled: true,
      recoveryAttempts: 1,
      onVerdict: toolRepeatDiagnostics({ sessionId: "repeat-diagnostics" }),
    });
    setDiagnosticsEnabledForProcess(true);
    try {
      await agent.prompt("start");
      expect(executed).toHaveLength(19);
      expect(requests).toHaveLength(21);
      expect(agent.state.messages.at(-1)).toMatchObject({ errorCode: "tool_repeat_limit" });
      expect(log.mock.calls.map(([line]) => line)).toEqual([
        expect.stringContaining('count=20 message="repeat limit reached; call blocked"'),
        expect.stringContaining('count=21 message="repeat limit reached; turn ended"'),
      ]);
    } finally {
      setDiagnosticsEnabledForProcess(enabled);
      log.mockRestore();
    }
  });

  it("uses the ordinary stop after the last recovery request", async () => {
    const { agent, requests } = captureAgent([makeTool("read")], {}, [...reads(22), answer]);
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 2 });
    await agent.prompt("start");
    expect(requests).toHaveLength(22);
    expect(agent.state.messages.at(-1)).toMatchObject({
      stopReason: "error",
      errorCode: "tool_repeat_limit",
      errorMessage:
        "OpenClaw stopped this turn: the model called read with the same arguments 22 times in a row. Send a new message to continue.",
    });
  });

  it("charges once for two streamed batches and still requests an answer beside text", async () => {
    const executed: string[] = [];
    const calls: AgentToolCall[] = [
      { ...makeCall("read", "first"), async: true },
      { ...makeCall("read", "second"), async: true },
    ];
    const message = makeAssistantMessage([...calls, { type: "text", text: "not the answer" }]);
    const stream = createTurnSequenceStream(reads(19));
    let request = 0;
    const { agent, requests } = captureAgent([makeTool("read", executed)], {
      streamFn: (...args) => {
        request++;
        if (request <= 19) {
          return stream(...args);
        }
        if (request === 20) {
          const response = createAssistantMessageEventStream();
          startToolCalls(response, calls);
          finishMessageStream(response, message);
          return response;
        }
        return reply(makeAssistantMessage(answer));
      },
    });
    const terminal: string[] = [];
    setInternalToolTurnCompletion(agent, ({ terminalToolCallIds }) => {
      terminal.push(...terminalToolCallIds);
      return false;
    });
    const recoveryBudget = { recoveriesUsed: 0 };
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1, recoveryBudget });
    await agent.prompt("start");
    expect(executed).toHaveLength(19);
    expect(terminal).toEqual([]);
    expect(requests).toHaveLength(21);
    expect(requests.at(-1)?.filter((m) => m.role === "toolResult" && m.isError)).toMatchObject(
      calls.map(({ id }, index) => ({
        toolCallId: id,
        details: { status: "blocked", deniedReason: "tool_repeat_limit", count: 20 + index },
      })),
    );
    expect(recoveryBudget.recoveriesUsed).toBe(1);
    expect(agent.state.messages.at(-1)).toMatchObject({ content: answer });
  });

  it("shares only the spent budget on retry and resets it for the next user", async () => {
    const policy = { enabled: true, recoveryAttempts: 1, recoveryBudget: { recoveriesUsed: 0 } };
    const first = captureAgent([makeTool("read")], {}, [...reads(20), answer]);
    setInternalToolRepeatPolicy(first.agent, policy);
    await first.agent.prompt("start");
    expect(first.requests).toHaveLength(21);
    const executed: string[] = [];
    const retry = captureAgent([makeTool("read", executed)], {}, [
      ...reads(20),
      ...reads(20),
      answer,
    ]);
    setInternalToolRepeatPolicy(retry.agent, policy);
    await retry.agent.prompt("start");
    expect(executed).toHaveLength(19);
    expect(retry.agent.state.messages.at(-1)).toMatchObject({ errorCode: "tool_repeat_limit" });
    await retry.agent.prompt("new input");
    expect(executed).toHaveLength(38);
    expect(retry.agent.state.messages.at(-1)).toMatchObject({ content: answer });
  });

  it("resets the streak but not the recovery budget on a repeatable call", async () => {
    const { agent, requests } = captureAgent(
      [makeTool("read"), { ...makeTool("wait"), repeatable: true }],
      {},
      [...reads(20), [makeCall("wait")], ...reads(20), answer],
    );
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
    await agent.prompt("start");
    expect(requests).toHaveLength(41);
    expect(agent.state.messages.at(-1)).toMatchObject({ errorCode: "tool_repeat_limit" });
  });

  it("honors an abort during the recovery request", async () => {
    const { agent, requests } = captureAgent([makeTool("read")], {
      streamFn: createTurnSequenceStream([...reads(20), answer], [], (_, request) => {
        if (request === 21) {
          agent.abort();
        }
      }),
    });
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
    await agent.prompt("start");
    expect(requests).toHaveLength(21);
    expect(agent.state.messages.findLast((message) => message.role === "assistant")).toMatchObject({
      stopReason: "aborted",
    });
  });

  it("continues from a v2026.12.25 blocked result without rewriting it", async () => {
    const saved = {
      role: "toolResult" as const,
      toolName: "read",
      toolCallId: "blocked",
      timestamp: 2,
      content: [{ type: "text" as const, text: blocked }],
      details: { status: "blocked", deniedReason: "tool_repeat_limit", count: 20 },
      isError: true,
    };
    const messages = [
      user(),
      makeAssistantMessage([makeCall("read", "blocked")]),
      structuredClone(saved),
    ];
    const { agent, requests } = captureAgent([makeTool("read")], { initialState: { messages } }, [
      answer,
    ]);
    setInternalToolRepeatPolicy(agent, { enabled: true, recoveryAttempts: 1 });
    await agent.continue();
    expect(requests[0]?.at(-1)).toEqual(saved);
    expect(agent.state.messages.at(-1)).toMatchObject({ stopReason: "stop", content: answer });
  });
});
