import { describe, expect, it, vi } from "vitest";
import {
  captureAgent,
  makeCall,
  makeTool,
  toolResultMessages,
} from "../../../packages/agent-core/src/agent-loop.test-support.js";
import { runWithAgentToolExecutionContext } from "../../../packages/agent-core/src/tool-execution-context.js";
import { TOOL_REPEAT_LIMIT_CODE } from "../../../packages/agent-core/src/tool-repeat-guard.js";
import {
  claimSteeredUserInputAcknowledgmentGate,
  noteReplyOperationSourceReply,
  noteReplyOperationSteeredUserInput,
} from "../../sessions/reply-operation-steered-input.js";
import { createRequesterAcknowledgmentGate } from "../openclaw-tools.requester-yield.js";
import { makeAgentAssistantMessage } from "../test-helpers/agent-message-fixtures.js";
import { isToolResultError } from "../tool-result-error.js";
import {
  createSessionsYieldTool,
  isResumingAlreadyPendingSessionsYieldResult,
} from "./sessions-yield-tool.js";

function setup(options: Parameters<typeof createSessionsYieldTool>[0]) {
  const onYield = vi.fn();
  const tool = createSessionsYieldTool({ sessionId: "test-session", onYield, ...options });
  return { onYield, tool, execute: (args = {}) => tool.execute("call-1", args) };
}

describe("sessions_yield tool", () => {
  it("documents waiting for already-started work in a subsequent tool batch", () => {
    const { tool } = setup({});
    expect(tool.description).toContain("call in a subsequent tool batch");
    expect(tool.description).toContain("never alongside exec/sessions_spawn");
  });

  it("defers without error or yielding when earlier async results are unobserved", async () => {
    const claimYield = vi.fn(() => true);
    const { onYield, tool } = setup({ claimYield });
    const result = await runWithAgentToolExecutionContext(
      {
        assistantMessage: makeAgentAssistantMessage({
          content: [],
          api: "test-api",
          provider: "test-provider",
          stopReason: "toolUse",
        }),
        toolCall: { type: "toolCall", id: "call-1", name: "sessions_yield", arguments: {} },
        hasUnobservedAsyncToolResults: true,
      },
      () => tool.execute("call-1", {}),
    );

    expect(result.details).toMatchObject({ status: "deferred" });
    expect(isToolResultError(result)).toBe(false);
    expect(claimYield).not.toHaveBeenCalled();
    expect(onYield).not.toHaveBeenCalled();
  });

  it.each([
    { name: "no session context", options: { sessionId: undefined }, error: "No session context" },
    {
      name: "no callback",
      options: { onYield: undefined },
      error: "Yield not supported in this context",
    },
    {
      name: "a rejected claim",
      options: { claimYield: () => ({ error: "Yield unsupported for this session kind" }) },
      error: "Yield unsupported for this session kind",
    },
  ])("returns the specific error for $name without yielding", async ({ options, error }) => {
    const { onYield, execute } = setup(options);
    expect((await execute()).details).toMatchObject({ status: "error", error });
    expect(onYield).not.toHaveBeenCalled();
  });

  it("keeps continuation context private with an acknowledgment", async () => {
    const acknowledgment = "Research started; results will follow.";
    const message = "SYNTHETIC_PRIVATE_CONTINUATION_MARKER";
    const { onYield, execute } = setup({ claimYield: () => true });
    const result = await execute({ message, acknowledgment });

    expect(result.details).toEqual({
      status: "yielded",
      acknowledgment,
    });
    expect(JSON.stringify(result)).not.toContain(message);
    expect(onYield).toHaveBeenCalledExactlyOnceWith(message, acknowledgment, undefined);
  });

  it("claims completion ownership before aborting the requester run", async () => {
    const order: string[] = [];
    const { execute } = setup({
      claimYield: () => {
        order.push("claim");
        return true;
      },
      onYield: () => {
        order.push("abort");
      },
    });

    await execute();

    expect(order).toEqual(["claim", "abort"]);
  });

  it("does not abort the requester when yield intent cannot persist", async () => {
    const failure = new Error("sqlite unavailable");
    const { onYield, execute } = setup({
      claimYield: () => {
        throw failure;
      },
    });

    await expect(execute()).rejects.toThrow(failure);
    expect(onYield).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, "test-session", "Reply to the user now"],
    ["message", "root", "No active native task registered this message wait"],
  ] as const)(
    "keeps an ineligible turn active with intent %s",
    async (waitFor, sessionId, message) => {
      const { onYield, execute } = setup({ sessionId, claimYield: () => false });
      const result = await execute({ waitFor });
      expect(isToolResultError(result)).toBe(false);
      expect(result.details).toMatchObject({
        status: "nothing_pending",
        message: expect.stringContaining(message),
      });
      if (waitFor) {
        expect(JSON.stringify(result)).not.toContain("set waitFor");
      }
      expect(onYield).not.toHaveBeenCalled();
    },
  );

  it("reports which earlier children have a wake without promising another turn", async () => {
    const pendingChildren = [
      {
        runId: "run-child",
        childSessionKey: "agent:main:dashboard:child",
        label: "Work session",
        startedAt: Date.UTC(2026, 8, 21, 2, 50, 52),
        state: "completing" as const,
        wakeArmed: true,
      },
      {
        runId: "run-sibling",
        childSessionKey: "agent:main:subagent:sibling",
        state: "completing" as const,
        wakeArmed: false,
      },
    ];
    const { onYield, execute } = setup({ claimYield: () => ({ pendingChildren }) });
    const result = await execute();

    expect(isToolResultError(result)).toBe(false);
    expect(result.details).toMatchObject({
      status: "already_pending",
      message: expect.stringContaining(
        "Work session (agent:main:dashboard:child), completing, started 2026-09-21T02:50:52.000Z (wake registered); agent:main:subagent:sibling, completing (no wake registered)",
      ),
      pendingChildren,
    });
    expect(result.details).not.toHaveProperty(
      "message",
      expect.stringContaining("results still pending"),
    );
    expect(onYield).not.toHaveBeenCalled();
  });

  it("tells the model a paused child needs a continuation instead of promising completion", async () => {
    const { onYield, execute } = setup({
      claimYield: () => ({
        pendingChildren: [
          {
            runId: "run-paused",
            childSessionKey: "agent:main:subagent:worker",
            startedAt: Date.UTC(2026, 8, 21, 3, 0, 0),
            state: "paused" as const,
            wakeArmed: false,
          },
        ],
      }),
    });

    const result = await execute();
    expect(result.details).toMatchObject({
      status: "already_pending",
      message:
        "1 child session spawned by an earlier turn of this session is paused by its own sessions_yield and will not complete until an incoming continuation arrives: agent:main:subagent:worker, paused, started 2026-09-21T03:00:00.000Z. An authorized caller can send that continuation with sessions_send; owning a child does not grant that tool. Otherwise the work stays waiting. This turn owns no new claim, so no yield is needed: end this turn normally.",
    });
    expect(onYield).not.toHaveBeenCalled();
  });

  it.each([
    ["running", true, "yielded"],
    ["running", false, "already_pending"],
    ["paused", true, "already_pending"],
  ] as const)(
    "preserves a waiting acknowledgment only for an active armed completion (%s, %s)",
    async (state, wakeArmed, status) => {
      const pendingChildren = [
        { runId: "earlier-child", childSessionKey: "agent:helper:child", state, wakeArmed },
      ];
      const acknowledgment = "The existing task is still running; I will report its result.";
      const message = "PRIVATE_PENDING_WORK_CONTEXT";
      const { onYield, execute } = setup({ claimYield: () => ({ pendingChildren }) });

      const result = await execute({ message, acknowledgment });

      expect(result.details).toMatchObject({ status, pendingChildren });
      expect(JSON.stringify(result)).not.toContain(message);
      if (status === "yielded") {
        expect(result.details).toHaveProperty("acknowledgment", acknowledgment);
        expect(onYield).toHaveBeenCalledExactlyOnceWith(message, acknowledgment, undefined);
      } else {
        expect(onYield).not.toHaveBeenCalled();
      }
    },
  );

  it("reports when waitFor was not applied because the turn yielded for its own children", async () => {
    const { tool } = setup({ sessionId: "runner-session", claimYield: () => true });
    const childWait = await tool.execute("child-wait", { waitFor: "message" });
    expect(childWait.details).toEqual({
      status: "yielded",
      note: 'waitFor: "message" was not applied: this turn yielded for its own pending child completions or background commands, which resume this session. Omit waitFor when yielding for them. Your requester did not get the acknowledgment; put any question in your final reply.',
    });
    expect((await tool.execute("plain", {})).details).toEqual({ status: "yielded" });

    const paused = setup({
      sessionId: "runner-session",
      claimYield: () => ({ messageWaitRegistered: true }),
    });
    expect((await paused.tool.execute("message-wait", { waitFor: "message" })).details).toEqual({
      status: "yielded",
    });
    expect(paused.onYield).toHaveBeenCalledWith("Turn yielded.", undefined, true);
  });

  it("passes explicit message intent to its owner without treating private text as intent", async () => {
    const claimYield = vi.fn(() => true);
    const { onYield, tool } = setup({ sessionId: "child-session", claimYield });
    await tool.execute("private-text", { message: 'waitFor: "message"' });
    expect(claimYield).toHaveBeenLastCalledWith(undefined);
    await tool.execute("explicit-message", { waitFor: "message" });
    expect(claimYield).toHaveBeenLastCalledWith({ waitFor: "message" });
    const invalid = await tool.execute("invalid-intent", { waitFor: "anything" });
    expect(invalid.details).toMatchObject({ status: "error" });
    expect(claimYield).toHaveBeenCalledTimes(2);
    expect(onYield).toHaveBeenCalledTimes(2);
  });
});

describe("sessions_yield steered user input acknowledgment", () => {
  function setupSteered() {
    const operation = {};
    const claimYield = vi.fn(() => true);
    const harness = setup({
      claimYield,
      claimAcknowledgmentGate: () => claimSteeredUserInputAcknowledgmentGate(operation),
    });
    return { ...harness, claimYield, operation };
  }

  it("asks once for an acknowledgment before yielding over an unanswered steer", async () => {
    const { onYield, execute, claimYield, operation } = setupSteered();
    noteReplyOperationSteeredUserInput(operation);
    noteReplyOperationSteeredUserInput(operation);

    const first = await execute();
    expect(first.details).toMatchObject({ status: "acknowledgment_required" });
    expect(isToolResultError(first)).toBe(false);
    expect(claimYield).toHaveBeenCalledOnce();
    expect(onYield).not.toHaveBeenCalled();

    expect((await execute()).details).toMatchObject({ status: "yielded" });
    expect(claimYield).toHaveBeenCalledTimes(2);
    expect(onYield).toHaveBeenCalledOnce();
  });

  it("yields at once when the call carries an acknowledgment", async () => {
    const { onYield, execute, operation } = setupSteered();
    noteReplyOperationSteeredUserInput(operation);

    expect((await execute({ acknowledgment: "On it." })).details).toMatchObject({
      status: "yielded",
      acknowledgment: "On it.",
    });
    expect(onYield).toHaveBeenCalledOnce();
  });

  it("reaches the waiting-status floor when an earlier child is still running", async () => {
    const operation = {};
    noteReplyOperationSteeredUserInput(operation);
    const pendingChildren = [
      {
        runId: "worker",
        childSessionKey: "agent:main:subagent:worker",
        state: "running" as const,
        wakeArmed: true,
      },
    ];
    const claimYield = vi.fn(() => ({ pendingChildren }));
    const { execute, onYield } = setup({
      claimYield,
      claimAcknowledgmentGate: () => claimSteeredUserInputAcknowledgmentGate(operation),
    });

    expect((await execute()).details).toMatchObject({ status: "acknowledgment_required" });
    expect(onYield).not.toHaveBeenCalled();
    expect((await execute()).details).toMatchObject({ status: "yielded", pendingChildren });
    expect(onYield).toHaveBeenCalledOnce();
    expect(claimYield).toHaveBeenCalledTimes(2);
  });

  it.each([
    { label: "no steer", steer: false, replyAfter: false },
    { label: "a steer answered after it arrived", steer: true, replyAfter: true },
  ])("does not ask with $label", async ({ steer, replyAfter }) => {
    const { onYield, execute, operation } = setupSteered();
    if (steer) {
      noteReplyOperationSteeredUserInput(operation);
    }
    if (replyAfter) {
      noteReplyOperationSourceReply(operation);
    }

    expect((await execute()).details).toMatchObject({ status: "yielded" });
    expect(onYield).toHaveBeenCalledOnce();
  });

  it("still asks when the only reply came before the steer", async () => {
    const { execute, operation } = setupSteered();
    noteReplyOperationSourceReply(operation);
    noteReplyOperationSteeredUserInput(operation);

    expect((await execute()).details).toMatchObject({ status: "acknowledgment_required" });
  });

  it.each([
    { claim: false, status: "nothing_pending" },
    { claim: { error: "Unavailable" }, status: "error" },
    {
      claim: { exitedExecs: [{ text: "done", details: {}, acknowledge: vi.fn() }] },
      status: "exec_exited",
    },
    {
      claim: {
        pendingChildren: [
          {
            runId: "paused",
            childSessionKey: "agent:main:subagent:paused",
            state: "paused" as const,
            wakeArmed: false,
          },
        ],
      },
      status: "already_pending",
    },
  ])("preserves $status before asking for acknowledgment", async ({ claim, status }) => {
    const operation = {};
    noteReplyOperationSteeredUserInput(operation);
    const claimYield = vi.fn(() => claim);
    const claimAcknowledgmentGate = vi.fn(() => claimSteeredUserInputAcknowledgmentGate(operation));
    const { execute, onYield } = setup({ claimYield, claimAcknowledgmentGate });

    expect((await execute()).details).toMatchObject({ status });
    expect(claimYield).toHaveBeenCalledOnce();
    expect(claimAcknowledgmentGate).not.toHaveBeenCalled();
    expect(onYield).not.toHaveBeenCalled();
  });

  it.each([
    { label: "a subagent", requesterSessionKey: "agent:main:subagent:worker" },
    { label: "a cron run", requesterSessionKey: "agent:main:cron:nightly" },
    { label: "a turn without a run id", requesterSessionKey: "agent:main:main", noRunId: true },
    {
      label: "a swarm collector",
      requesterSessionKey: "agent:main:main",
      swarmCollector: true,
    },
  ])("never gates $label", ({ requesterSessionKey, noRunId, swarmCollector }) => {
    expect(
      createRequesterAcknowledgmentGate({
        requesterSessionKey,
        requesterTurnRunId: noRunId ? undefined : "run-1",
        swarmCollector,
      }),
    ).toBeUndefined();
  });

  it("gates an interactive requester turn", () => {
    expect(
      createRequesterAcknowledgmentGate({
        requesterSessionKey: "agent:main:telegram:group:1:topic:1",
        requesterTurnRunId: "run-1",
      }),
    ).toBeTypeOf("function");
  });
});

describe("isResumingAlreadyPendingSessionsYieldResult", () => {
  const result = (status: string, children: unknown[]) => ({
    content: [],
    details: { status, pendingChildren: children },
  });
  const child = (state: string, wakeArmed: boolean) => ({
    runId: "earlier-child",
    childSessionKey: "agent:main:subagent:child",
    state,
    wakeArmed,
  });

  it.each([
    ["an active armed child", [child("running", true)], true],
    ["an armed child among paused ones", [child("paused", false), child("completing", true)], true],
    ["only an unarmed child", [child("running", false)], false],
    ["only a paused child", [child("paused", true)], false],
    ["no children", [], false],
  ])("requires a child that wakes the session: %s", (_name, children, expected) => {
    expect(
      isResumingAlreadyPendingSessionsYieldResult(
        "sessions_yield",
        result("already_pending", children),
      ),
    ).toBe(expected);
  });

  it("ignores other statuses and tools", () => {
    const armed = [child("running", true)];
    expect(
      isResumingAlreadyPendingSessionsYieldResult("sessions_yield", result("yielded", armed)),
    ).toBe(false);
    expect(
      isResumingAlreadyPendingSessionsYieldResult("message", result("already_pending", armed)),
    ).toBe(false);
  });
});

describe("sessions_yield under the tool repeat guard", () => {
  const answer = [{ type: "text" as const, text: "done" }];
  const nothingPendingYield = (index: number) => [
    { ...makeCall("sessions_yield", `yield-${index}`), arguments: { waitFor: "message" } },
  ];

  it.each([
    { status: "nothing_pending", batched: false, executed: 19 },
    { status: "nothing_pending", batched: true, executed: 0 },
    { status: "already_pending", batched: false, executed: 19 },
    { status: "already_pending", batched: true, executed: 0 },
  ])("bounds $status yields (batched: $batched)", async ({ status, batched, executed }) => {
    const claims = vi.fn(() =>
      status === "nothing_pending"
        ? false
        : {
            pendingChildren: [
              {
                runId: "earlier-child",
                childSessionKey: "agent:main:subagent:child",
                state: "running" as const,
                wakeArmed: true,
              },
            ],
          },
    );
    const onYield = vi.fn();
    const tool = createSessionsYieldTool({ sessionId: "s", onYield, claimYield: claims });
    const calls = Array.from({ length: 25 }, (_, index) => nothingPendingYield(index));
    const { agent, events } = captureAgent([tool], {}, [
      ...(batched ? [calls.flat()] : calls),
      answer,
    ]);

    await agent.prompt("start");

    // Batch preflight blocks every matching call once that batch reaches the limit.
    expect(claims).toHaveBeenCalledTimes(executed);
    expect(onYield).not.toHaveBeenCalled();
    const results = toolResultMessages(events);
    expect(results).toHaveLength(batched ? 25 : 20);
    for (const result of results.slice(0, executed)) {
      expect(result).toMatchObject({ details: { status } });
    }
    for (const result of results.slice(executed)) {
      expect(result).toMatchObject({
        details: { status: "blocked", deniedReason: TOOL_REPEAT_LIMIT_CODE, count: 20 },
      });
    }
    expect(agent.state.messages.at(-1)).toMatchObject({ errorCode: TOOL_REPEAT_LIMIT_CODE });
  });

  it("preserves a later tool's repeat streak across mixed-batch result finalization", async () => {
    const claims = vi.fn(() => false);
    const tool = createSessionsYieldTool({ sessionId: "s", onYield: vi.fn(), claimYield: claims });
    const executed: string[] = [];
    const { agent } = captureAgent([tool, makeTool("read", executed)], {}, [
      [
        ...nothingPendingYield(0),
        ...Array.from({ length: 19 }, (_, index) => makeCall("read", `read-${index}`)),
      ],
      [makeCall("read", "read-20")],
      answer,
    ]);

    await agent.prompt("start");

    expect(claims).toHaveBeenCalledTimes(1);
    expect(executed).toHaveLength(19);
    expect(agent.state.messages.at(-1)).toMatchObject({ errorCode: TOOL_REPEAT_LIMIT_CODE });
  });
});
