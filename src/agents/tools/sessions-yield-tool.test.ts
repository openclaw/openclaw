import { describe, expect, it, vi } from "vitest";
import { runWithAgentToolExecutionContext } from "../../../packages/agent-core/src/tool-execution-context.js";
import { finalizeAgentToolAvailability } from "../agent-tool-availability.js";
import { wrapToolWithBeforeToolCallHook } from "../agent-tools.before-tool-call.js";
import { makeAgentAssistantMessage } from "../test-helpers/agent-message-fixtures.js";
import { createStubTool } from "../test-helpers/agent-tool-stubs.js";
import { isToolResultError } from "../tool-result-error.js";
import { jsonResult, type AnyAgentTool } from "./common.js";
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

  it("reports children an earlier turn already waits for instead of the generic error", async () => {
    const pendingChildren = [
      {
        runId: "run-child",
        childSessionKey: "agent:main:dashboard:child",
        label: "Work session",
        startedAt: Date.UTC(2026, 8, 21, 2, 50, 52),
        state: "running" as const,
        wakeArmed: true,
      },
    ];
    const { onYield, execute } = setup({ claimYield: () => ({ pendingChildren }) });
    const result = await execute();

    expect(isToolResultError(result)).toBe(false);
    expect(result.details).toMatchObject({
      status: "already_pending",
      message:
        "An earlier turn of this session already yielded for 1 child session whose completion is still pending: Work session (agent:main:dashboard:child), running, started 2026-09-21T02:50:52.000Z. Their completion will arrive in this session as a later turn; do not re-spawn, re-send, or poll to wake them. This turn owns no new claim, so no yield is needed: end this turn normally.",
    });
    expect(result.details).toHaveProperty("pendingChildren", pendingChildren);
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
      note: 'waitFor: "message" was not applied: this turn yielded for its own pending child completions or background commands, which resume this session. Omit waitFor when yielding for them.',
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

  describe("with the run's message tool", () => {
    const acknowledgment =
      "Draft attached; the review is still running.\nMEDIA:./reports/draft.pdf";

    function setupWithMessageTool(
      send: () => unknown,
      options: Parameters<typeof createSessionsYieldTool>[0] = {},
    ) {
      const order: string[] = [];
      const sent = vi.fn(async (_toolCallId: string, _args: unknown) => {
        order.push("send");
        return send();
      });
      const messageTool = wrapToolWithBeforeToolCallHook({
        ...createStubTool("message"),
        execute: sent,
      } as AnyAgentTool);
      let claimed = false;
      const claimYield = vi.fn(async (intent?: { beforeClaim?: () => Promise<void> }) => {
        order.push("reserve");
        await intent?.beforeClaim?.();
        claimed = true;
        order.push("claim");
        return true;
      });
      const yielded = setup({ claimYield, ...options });
      finalizeAgentToolAvailability([yielded.tool, messageTool]);
      return { ...yielded, sent, order, claimYield, wasClaimed: () => claimed };
    }

    it("sends the acknowledgment and its attachment before claiming the children", async () => {
      const { execute, onYield, sent, order, wasClaimed } = setupWithMessageTool(() =>
        jsonResult({ ok: true }),
      );
      const result = await execute({ message: "private", acknowledgment });

      expect(result.details).toEqual({ status: "yielded", acknowledgment });
      expect(sent.mock.calls.map((call) => call.slice(0, 2))).toEqual([
        ["call-1:acknowledgment", { action: "send", message: acknowledgment, final: false }],
      ]);
      expect(order).toEqual(["reserve", "send", "claim"]);
      expect(wasClaimed()).toBe(true);
      // The sent message is the acknowledgment; the turn does not repeat it as waiting text.
      expect(onYield).toHaveBeenCalledExactlyOnceWith("private", undefined, undefined);
    });

    it.each([
      ["returns an error", () => jsonResult({ status: "error", error: "upload failed" })],
      [
        "throws",
        () => {
          throw new Error("channel unavailable");
        },
      ],
    ])("keeps the turn and leaves the children unclaimed when the send %s", async (_, send) => {
      const { execute, onYield, wasClaimed } = setupWithMessageTool(send);
      const result = await execute({ acknowledgment });

      expect(result.details).toEqual({
        status: "error",
        error: expect.stringContaining("its child sessions are not claimed"),
      });
      expect(wasClaimed()).toBe(false);
      expect(onYield).not.toHaveBeenCalled();
    });

    it("sends an internal turn's acknowledgment, which has no waiting reply", async () => {
      const text = "Two reviews are still running.";
      const { execute, onYield, sent, wasClaimed } = setupWithMessageTool(
        () => jsonResult({ ok: true }),
        { inputProvenance: { kind: "inter_session", sourceTool: "subagent_settle" } },
      );
      const result = await execute({ acknowledgment: text });

      expect(result.details).toEqual({ status: "yielded", acknowledgment: text });
      expect(sent.mock.calls.map((call) => call[1])).toEqual([
        { action: "send", message: text, final: false },
      ]);
      expect(wasClaimed()).toBe(true);
      expect(onYield).toHaveBeenCalledExactlyOnceWith("Turn yielded.", undefined, undefined);
    });

    it("keeps a user turn's text acknowledgment as its waiting reply", async () => {
      const text = "Two reviews are still running.";
      const { execute, onYield, sent, claimYield } = setupWithMessageTool(() =>
        jsonResult({ ok: true }),
      );
      await execute({ acknowledgment: text });

      expect(sent).not.toHaveBeenCalled();
      expect(claimYield).toHaveBeenCalledExactlyOnceWith(undefined);
      expect(onYield).toHaveBeenCalledExactlyOnceWith("Turn yielded.", text, undefined);
    });

    it("keeps the waiting text when the message tool cannot run its hooks", async () => {
      const claimYield = vi.fn(() => true);
      const { tool, onYield } = setup({ claimYield });
      finalizeAgentToolAvailability([tool, createStubTool("message") as AnyAgentTool]);
      await tool.execute("call-1", { acknowledgment });

      expect(claimYield).toHaveBeenCalledExactlyOnceWith(undefined);
      expect(onYield).toHaveBeenCalledExactlyOnceWith("Turn yielded.", acknowledgment, undefined);
    });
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
