import { describe, expect, it, vi } from "vitest";
import { expectOversizedPromptRejected } from "./translator.bridge-test-helpers.js";
import {
  createChatEvent,
  createPendingPromptHarness,
  DEFAULT_SESSION_KEY,
} from "./translator.prompt-harness.test-support.js";
import { createPromptScenario } from "./translator.scenario.test-support.js";

describe("acp final chat snapshots", () => {
  it.each(["Hello", "A rewritten snapshot that is longer"])(
    "keeps the emitted answer baseline after %s",
    async (snapshot) => {
      const { agent, sessionUpdate, promptPromise, runId } = await createPendingPromptHarness();
      for (const [state, text] of [
        ["delta", "Hello wide"],
        ["delta", snapshot],
        ["final", "Hello wide world"],
      ]) {
        await agent.handleGatewayEvent(
          createChatEvent({
            sessionKey: DEFAULT_SESSION_KEY,
            runId,
            state,
            message: { content: [{ type: "text", text }] },
          }),
        );
      }
      await expect(promptPromise).resolves.toEqual({ stopReason: "end_turn" });
      expect(
        sessionUpdate.mock.calls.flatMap(([{ update }]) => {
          if (update.sessionUpdate !== "agent_message_chunk") {
            return [];
          }
          expect(update.content.type).toBe("text");
          return update.content.type === "text" ? [update.content.text] : [];
        }),
      ).toEqual(["Hello wide", " world"]);
    },
  );

  it.each(["length", "max_tokens"])(
    "preserves partial text and reports %s as max_tokens",
    async (stopReason) => {
      const { agent, sessionUpdate, promptPromise, runId } = await createPendingPromptHarness();
      const send = (payload: Record<string, unknown>) =>
        agent.handleGatewayEvent(
          createChatEvent({ sessionKey: DEFAULT_SESSION_KEY, runId, ...payload }),
        );
      await send({ state: "delta", message: { content: [{ type: "text", text: "Hello" }] } });
      await send({ state: "delta", deltaText: " wide" });
      expect(sessionUpdate).toHaveBeenCalledWith({
        sessionId: "session-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " wide" } },
      });
      await send({
        state: "delta",
        message: { content: [{ type: "text", text: "Hello wide" }] },
      });
      await send({
        state: "final",
        stopReason,
        message: { content: [{ type: "text", text: "Hello wide world" }] },
      });
      await expect(promptPromise).resolves.toEqual({ stopReason: "max_tokens" });
      expect(
        sessionUpdate.mock.calls.flatMap(([notification]) =>
          notification.update.sessionUpdate === "agent_message_chunk"
            ? [notification.update.content]
            : [],
        ),
      ).toEqual([
        { type: "text", text: "Hello" },
        { type: "text", text: " wide" },
        { type: "text", text: " world" },
      ]);
    },
  );

  it("streams the committed remainder when a queued final carries no message", async () => {
    const { chat, active, sessionUpdate } = createPromptScenario({
      request: (method, params) =>
        method === "chat.history" && params?.sessionKey === DEFAULT_SESSION_KEY
          ? {
              sessionId: "session-id",
              messages: [
                {
                  role: "assistant",
                  content: [{ type: "text", text: "BRAVO" }],
                  __openclaw: { runId },
                },
              ],
            }
          : {},
    });
    const { result, runId } = await active();
    await chat(runId, { state: "delta", message: { content: [{ type: "text", text: "BRA" }] } });
    // The live tail was retracted for the transcript; the queued final omits the message.
    await chat(runId, { state: "delta", replace: true, deltaText: "", message: { content: [] } });
    await chat(runId);
    await expect(result).resolves.toEqual({ stopReason: "end_turn" });
    expect(
      sessionUpdate.mock.calls.flatMap(([{ update }]) =>
        update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
          ? [update.content.text]
          : [],
      ),
    ).toEqual(["BRA", "VO"]);
  });
});

describe("acp steered follow-up handoff", () => {
  const textChunks = (sessionUpdate: { mock: { calls: unknown[][] } }, sessionId?: string) =>
    sessionUpdate.mock.calls.flatMap(([notification]) => {
      const record = notification as {
        sessionId?: string;
        update?: { sessionUpdate?: string; content?: { type?: string; text?: string } };
      };
      if (sessionId && record?.sessionId !== sessionId) {
        return [];
      }
      const update = record?.update;
      return update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text"
        ? [update.content.text ?? ""]
        : [];
    });

  it.each(["final-event", "send-ack"] as const)(
    "waits for consuming run reply after steer handoff via %s and ignores unrelated runs",
    async (source) => {
      const h = createPromptScenario({
        send: (params) => ({
          runId: params?.idempotencyKey,
          status: source === "send-ack" ? "ok" : "started",
          ...(source === "send-ack" ? { steerTargetRunId: "run-a" } : {}),
        }),
        request: (method, params) =>
          method === "agent.wait" ? { runId: params?.runId, status: "timeout" } : {},
      });
      const pending = await h.active();
      if (source === "final-event") {
        await h.chat(pending.runId, { state: "final", steerTargetRunId: "run-a" });
      } else {
        // Even if the steered message-free final arrives after the ok ack, prompt stays pending.
        await h.chat(pending.runId, { state: "final", steerTargetRunId: "run-a" });
      }
      await Promise.resolve();
      expect(pending.settlement).not.toHaveBeenCalled();

      // Unrelated run on the same session must be ignored.
      await h.chat("run-unrelated", {
        state: "delta",
        message: { content: [{ type: "text", text: "WRONG" }] },
      });
      await h.chat("run-unrelated", {
        state: "final",
        message: { content: [{ type: "text", text: "WRONG" }] },
      });
      expect(pending.settlement).not.toHaveBeenCalled();
      expect(textChunks(h.sessionUpdate)).toEqual([]);

      // Consuming run A delivers the follow-up reply.
      await h.chat("run-a", {
        state: "delta",
        message: { content: [{ type: "text", text: "Follow-up" }] },
      });
      await h.chat("run-a", {
        state: "final",
        message: { content: [{ type: "text", text: "Follow-up reply" }] },
      });
      await expect(pending.result).resolves.toEqual({ stopReason: "end_turn" });
      expect(textChunks(h.sessionUpdate)).toEqual(["Follow-up", " reply"]);
    },
  );

  it.each(["final-event", "send-ack"] as const)(
    "streams append-only deltas from an already-streaming consuming run after steer handoff via %s",
    async (source) => {
      const h = createPromptScenario({
        send: (params) => ({
          runId: params?.idempotencyKey,
          status: source === "send-ack" ? "ok" : "started",
          ...(source === "send-ack" ? { steerTargetRunId: "run-a" } : {}),
        }),
        request: (method, params) =>
          method === "agent.wait" ? { runId: params?.runId, status: "timeout" } : {},
      });

      // Consuming run A establishes a snapshot and append-only receipt on this connection before B.
      await h.chat("run-a", {
        state: "delta",
        message: { content: [{ type: "text", text: "Hello" }] },
      });
      await h.chat("run-a", {
        state: "delta",
        deltaText: " there",
      });
      expect(textChunks(h.sessionUpdate)).toEqual([]);

      const pending = await h.active();
      if (source === "final-event") {
        await h.chat(pending.runId, { state: "final", steerTargetRunId: "run-a" });
      }
      await Promise.resolve();
      expect(pending.settlement).not.toHaveBeenCalled();

      // Unrelated run on the same session must not leak or disturb run A's baseline.
      await h.chat("run-unrelated", {
        state: "delta",
        message: { content: [{ type: "text", text: "WRONG" }] },
      });
      await h.chat("run-unrelated", { state: "delta", deltaText: "!" });
      await h.chat("run-unrelated", {
        state: "final",
        message: { content: [{ type: "text", text: "WRONG!" }] },
      });
      expect(pending.settlement).not.toHaveBeenCalled();
      expect(textChunks(h.sessionUpdate)).toEqual([]);

      // Append-only deltas from A must reach B before A's final arrives.
      await h.chat("run-a", { state: "delta", deltaText: " reply" });
      expect(pending.settlement).not.toHaveBeenCalled();
      expect(textChunks(h.sessionUpdate)).toEqual(["Hello there reply"]);

      await h.chat("run-a", { state: "delta", deltaText: "!" });
      expect(pending.settlement).not.toHaveBeenCalled();
      expect(textChunks(h.sessionUpdate)).toEqual(["Hello there reply", "!"]);

      await h.chat("run-a", {
        state: "final",
        message: { content: [{ type: "text", text: "Hello there reply! Done." }] },
      });
      await expect(pending.result).resolves.toEqual({ stopReason: "end_turn" });
      expect(textChunks(h.sessionUpdate)).toEqual(["Hello there reply", "!", " Done."]);
    },
  );

  it("scopes connection chat baselines by session, agent, and disconnect lifecycle during handoff", async () => {
    const h = createPromptScenario({
      send: (params) => ({ runId: params?.idempotencyKey, status: "started" }),
      request: (method, params) =>
        method === "agent.wait" ? { runId: params?.runId, status: "timeout" } : {},
    });

    await h.chat("run-a", {
      sessionKey: "agent:main:other",
      state: "delta",
      message: { content: [{ type: "text", text: "Other session" }] },
    });
    await h.chat("run-a", {
      agentId: "other-agent",
      state: "delta",
      message: { content: [{ type: "text", text: "Other agent" }] },
    });

    const pending = await h.active();
    await h.chat(pending.runId, { state: "final", steerTargetRunId: "run-a" });

    // Append-only delta with no matching (sessionKey, agentId) baseline must not reuse foreign scope.
    await h.chat("run-a", { state: "delta", deltaText: " leaked" });
    expect(textChunks(h.sessionUpdate)).toEqual([]);

    await h.chat("run-a", {
      state: "delta",
      message: { content: [{ type: "text", text: "Fresh" }] },
    });
    await h.chat("run-a", { state: "delta", deltaText: " start" });
    expect(textChunks(h.sessionUpdate)).toEqual(["Fresh", " start"]);

    // Disconnect clears connection baselines so an unbaselined delta cannot reuse pre-disconnect text.
    h.agent.handleGatewayDisconnect("1006: closed");
    await h.chat("run-a", { state: "delta", deltaText: " stale" });
    expect(textChunks(h.sessionUpdate)).toEqual(["Fresh", " start"]);

    h.agent.handleGatewayReconnect();
    await h.chat("run-a", {
      state: "delta",
      message: { content: [{ type: "text", text: "Fresh start resumed" }] },
    });
    await h.chat("run-a", { state: "delta", deltaText: "!" });
    expect(textChunks(h.sessionUpdate)).toEqual(["Fresh", " start", " resumed", "!"]);

    await h.chat("run-a", {
      state: "final",
      message: { content: [{ type: "text", text: "Fresh start resumed!" }] },
    });
    await expect(pending.result).resolves.toEqual({ stopReason: "end_turn" });
  });

  it("streams a post-handoff replacement snapshot and append-only tail cleanly after pre-handoff text", async () => {
    let activeRunId = "";
    const h = createPromptScenario({
      send: (params) => ({ runId: params?.idempotencyKey, status: "started" }),
      request: (method, params) => {
        if (method === "agent.wait") {
          return { runId: params?.runId, status: "timeout" };
        }
        if (method === "chat.history") {
          return {
            sessionId: "session-id",
            messages: [
              { role: "user", __openclaw: { idempotencyKey: "run-a:user" } },
              {
                role: "assistant",
                content: [{ type: "text", text: "Earlier turn text" }],
                __openclaw: { id: "msg-1", runId: "run-a" },
              },
              {
                role: "user",
                __openclaw: { idempotencyKey: `${activeRunId}:user`, steerTargetRunId: "run-a" },
              },
              {
                role: "assistant",
                content: [{ type: "text", text: "Follow-up reply." }],
                __openclaw: { id: "msg-2", runId: "run-a" },
              },
            ],
          };
        }
        return {};
      },
    });

    await h.chat("run-a", {
      state: "delta",
      message: { content: [{ type: "text", text: "Earlier turn text" }] },
    });

    const pending = await h.active();
    activeRunId = pending.runId;
    await h.chat(pending.runId, { state: "final", steerTargetRunId: "run-a" });

    await h.chat("run-a", {
      state: "delta",
      replace: true,
      deltaText: "Follow-up",
      message: { content: [{ type: "text", text: "Follow-up" }] },
    });
    await h.chat("run-a", { state: "delta", deltaText: " reply" });
    expect(pending.settlement).not.toHaveBeenCalled();
    expect(textChunks(h.sessionUpdate)).toEqual(["Follow-up", " reply"]);

    await h.chat("run-a", { state: "final" });
    await expect(pending.result).resolves.toEqual({ stopReason: "end_turn" });
    expect(textChunks(h.sessionUpdate)).toEqual(["Follow-up", " reply", "."]);
  });

  it("recovers steered follow-up reply from history scoped after the steered user turn", async () => {
    let activeRunId = "";
    const h = createPromptScenario({
      send: (params) => ({ runId: params?.idempotencyKey, status: "started" }),
      request: (method, params) => {
        if (method === "agent.wait") {
          return { runId: params?.runId, status: "timeout" };
        }
        if (method === "chat.history") {
          return {
            sessionId: "session-id",
            messages: [
              { role: "user", __openclaw: { idempotencyKey: "run-a:user" } },
              {
                role: "assistant",
                content: [{ type: "text", text: "Earlier reply from A" }],
                __openclaw: { id: "msg-1", runId: "run-a" },
              },
              {
                role: "user",
                __openclaw: { idempotencyKey: `${activeRunId}:user`, steerTargetRunId: "run-a" },
              },
              {
                role: "assistant",
                content: [{ type: "text", text: "Reply to follow-up" }],
                __openclaw: { id: "msg-2", runId: "run-a" },
              },
            ],
          };
        }
        return {};
      },
    });
    const pending = await h.active();
    activeRunId = pending.runId;
    await h.chat(pending.runId, { state: "final", steerTargetRunId: "run-a" });
    expect(pending.settlement).not.toHaveBeenCalled();
    // Consuming run A completes with a message-free final.
    await h.chat("run-a", { state: "final" });
    await expect(pending.result).resolves.toEqual({ stopReason: "end_turn" });
    expect(textChunks(h.sessionUpdate)).toEqual(["Reply to follow-up"]);
  });

  it("settles immediately via agent.wait when the consuming run already finished before handoff", async () => {
    let activeRunId = "";
    const h = createPromptScenario({
      send: (params) => {
        activeRunId = typeof params?.idempotencyKey === "string" ? params.idempotencyKey : "";
        return {
          runId: params?.idempotencyKey,
          status: "ok",
          steerTargetRunId: "run-a",
        };
      },
      request: (method, params) => {
        if (method === "agent.wait" && params?.runId === "run-a") {
          return {
            runId: "run-a",
            status: "ok",
            endedAt: 100,
            terminalReply: { disposition: "visible", text: "Already done" },
          };
        }
        if (method === "chat.history") {
          return {
            sessionId: "session-id",
            messages: [
              {
                role: "user",
                __openclaw: { idempotencyKey: `${activeRunId}:user`, steerTargetRunId: "run-a" },
              },
              {
                role: "assistant",
                content: [{ type: "text", text: "Already done" }],
                __openclaw: { id: "msg-done", runId: "run-a" },
              },
            ],
          };
        }
        return {};
      },
    });
    const pending = await h.active();
    await expect(pending.result).resolves.toEqual({ stopReason: "end_turn" });
    expect(textChunks(h.sessionUpdate)).toEqual(["Already done"]);
  });

  it.each([
    ["aborted", "cancelled", "stopped by user"],
    ["error", "end_turn", "provider failed"],
  ] as const)(
    "settles steered follow-up cleanly when consuming run emits %s",
    async (state, stopReason, errorMessage) => {
      const h = createPromptScenario({
        send: (params) => ({ runId: params?.idempotencyKey, status: "started" }),
        request: (method, params) =>
          method === "agent.wait" ? { runId: params?.runId, status: "timeout" } : {},
      });
      const pending = await h.active();
      await h.chat(pending.runId, { state: "final", steerTargetRunId: "run-a" });
      await h.chat("run-a", { state, errorMessage });
      await expect(pending.result).resolves.toEqual({ stopReason });
      expect(textChunks(h.sessionUpdate)).toEqual([`[OpenClaw interruption] ${errorMessage}`]);
    },
  );

  it("cancels a steered prompt cleanly with exact consuming-run abort scope", async () => {
    const h = createPromptScenario({
      send: (params) => ({ runId: params?.idempotencyKey, status: "started" }),
      request: (method, params) =>
        method === "agent.wait" ? { runId: params?.runId, status: "timeout" } : {},
    });
    const pending = await h.active();
    await h.chat(pending.runId, { state: "final", steerTargetRunId: "run-a" });
    await h.agent.cancel({ sessionId: "session-1" });
    await expect(pending.result).resolves.toEqual({ stopReason: "cancelled" });
    expect(h.request.mock.calls.filter(([method]) => method === "chat.abort")).toEqual([
      ["chat.abort", { sessionKey: DEFAULT_SESSION_KEY, runId: "run-a" }],
    ]);
    expect(h.sessionStore.getSession("session-1")?.activeRunId).toBeNull();
  });

  it.each(["final-event", "send-ack"] as const)(
    "delivers consuming-run deltas, tools, and final completion to every matching shared-key ACP prompt via %s",
    async (source) => {
      let primaryRunId = "";
      let steeredPromptCount = 0;
      const scenario = createPromptScenario({
        sessions: ["session-1", "session-2", "session-3"],
        sessionKey: "agent:main:shared",
        send: (params) => {
          steeredPromptCount += 1;
          const isSteeredSendAck = source === "send-ack" && steeredPromptCount === 3;
          return {
            runId: params?.idempotencyKey,
            status: isSteeredSendAck ? "ok" : "started",
            ...(isSteeredSendAck ? { steerTargetRunId: primaryRunId } : {}),
          };
        },
        request: (method, params) =>
          method === "agent.wait" ? { runId: params?.runId, status: "timeout" } : {},
      });

      const primary = await scenario.active("session-1", "first prompt");
      primaryRunId = primary.runId;
      await scenario.chat(primaryRunId, {
        state: "delta",
        message: { content: [{ type: "text", text: "Part 1" }] },
      });

      const unrelated = await scenario.active("session-3", "independent prompt");
      const steered = await scenario.active("session-2", "steered follow-up");
      if (source === "final-event") {
        await scenario.chat(steered.runId, {
          state: "final",
          steerTargetRunId: primaryRunId,
        });
      } else {
        await vi.waitFor(() => {
          expect(
            scenario.request.mock.calls.some(
              ([method, params]) => method === "agent.wait" && params?.runId === primaryRunId,
            ),
          ).toBe(true);
        });
      }
      expect(primary.settlement).not.toHaveBeenCalled();
      expect(steered.settlement).not.toHaveBeenCalled();
      expect(unrelated.settlement).not.toHaveBeenCalled();

      await scenario.event("agent", {
        runId: primaryRunId,
        stream: "tool",
        data: {
          phase: "start",
          name: "read_file",
          toolCallId: "tool-shared-1",
          args: { path: "notes.txt" },
        },
      });
      await scenario.event("agent", {
        runId: primaryRunId,
        stream: "tool",
        data: {
          phase: "result",
          name: "read_file",
          toolCallId: "tool-shared-1",
          result: { ok: true },
        },
      });
      await scenario.chat(primaryRunId, {
        state: "delta",
        deltaText: " part 2",
      });
      expect(primary.settlement).not.toHaveBeenCalled();
      expect(steered.settlement).not.toHaveBeenCalled();
      expect(textChunks(scenario.sessionUpdate, "session-1")).toEqual(["Part 1", " part 2"]);
      expect(textChunks(scenario.sessionUpdate, "session-2")).toEqual(["Part 1 part 2"]);
      expect(textChunks(scenario.sessionUpdate, "session-3")).toEqual([]);

      await scenario.chat(primaryRunId, {
        state: "final",
        message: { content: [{ type: "text", text: "Part 1 part 2!" }] },
      });
      await expect(primary.result).resolves.toEqual({ stopReason: "end_turn" });
      await expect(steered.result).resolves.toEqual({ stopReason: "end_turn" });
      expect(textChunks(scenario.sessionUpdate, "session-1")).toEqual(["Part 1", " part 2", "!"]);
      expect(textChunks(scenario.sessionUpdate, "session-2")).toEqual(["Part 1 part 2", "!"]);
      const toolSessions = scenario.sessionUpdate.mock.calls
        .filter(([payload]) => payload.update.sessionUpdate === "tool_call")
        .map(([payload]) => payload.sessionId);
      expect(toolSessions).toEqual(["session-1", "session-2"]);
      expect(scenario.sessionStore.getSession("session-1")?.activeRunId).toBeNull();
      expect(scenario.sessionStore.getSession("session-2")?.activeRunId).toBeNull();

      // Unrelated session on the same Gateway key stays isolated and settles only on its own run.
      expect(unrelated.settlement).not.toHaveBeenCalled();
      expect(scenario.sessionStore.getSession("session-3")?.activeRunId).toBe(unrelated.runId);
      await scenario.chat(unrelated.runId, {
        state: "final",
        message: { content: [{ type: "text", text: "Unrelated reply" }] },
      });
      await expect(unrelated.result).resolves.toEqual({ stopReason: "end_turn" });
      expect(textChunks(scenario.sessionUpdate, "session-3")).toEqual(["Unrelated reply"]);
    },
  );

  it("settles every matching shared-key ACP prompt when the consuming run aborts", async () => {
    const scenario = createPromptScenario({
      sessions: ["session-1", "session-2"],
      sessionKey: "agent:main:shared",
      send: (params) => ({ runId: params?.idempotencyKey, status: "started" }),
      request: (method, params) =>
        method === "agent.wait" ? { runId: params?.runId, status: "timeout" } : {},
    });
    const primary = await scenario.active("session-1", "first prompt");
    const steered = await scenario.active("session-2", "steered follow-up");
    await scenario.chat(steered.runId, {
      state: "final",
      steerTargetRunId: primary.runId,
    });

    await scenario.chat(primary.runId, {
      state: "aborted",
      errorMessage: "stopped by user",
    });
    await expect(primary.result).resolves.toEqual({ stopReason: "cancelled" });
    await expect(steered.result).resolves.toEqual({ stopReason: "cancelled" });
    expect(textChunks(scenario.sessionUpdate, "session-1")).toEqual([
      "[OpenClaw interruption] stopped by user",
    ]);
    expect(textChunks(scenario.sessionUpdate, "session-2")).toEqual([
      "[OpenClaw interruption] stopped by user",
    ]);
  });

  it("routes shared-run exec approvals to the unique primary owner and fails closed without one", async () => {
    const requestPermission = vi.fn(async (_request: unknown) => ({
      outcome: { outcome: "selected", optionId: "allow-once" },
    }));
    const scenario = createPromptScenario({
      sessions: ["session-1", "session-2", "session-3"],
      sessionKey: "agent:main:shared",
      requestPermission,
      send: (params) => ({ runId: params?.idempotencyKey, status: "started" }),
      request: (method, params) => {
        if (method === "agent.wait") {
          return { runId: params?.runId, status: "timeout" };
        }
        if (method === "exec.approval.get") {
          return { allowedDecisions: ["allow-once", "deny"] };
        }
        return {};
      },
    });
    const primary = await scenario.active("session-1", "primary run");
    const steered = await scenario.active("session-2", "steered into primary");
    await scenario.chat(steered.runId, {
      state: "final",
      steerTargetRunId: primary.runId,
    });

    await scenario.event("exec.approval.requested", {
      id: "approval-shared-primary",
      request: {
        sessionKey: "agent:main:shared",
        runId: primary.runId,
        toolCallId: "tool-exec-1",
        command: "echo ok",
      },
    });
    await vi.waitFor(() => {
      expect(requestPermission).toHaveBeenCalledTimes(1);
    });
    expect(requestPermission.mock.calls[0]?.[0]).toMatchObject({
      sessionId: "session-1",
      toolCall: { toolCallId: "tool-exec-1" },
    });

    await scenario.chat(primary.runId, {
      state: "final",
      message: { content: [{ type: "text", text: "Done" }] },
    });
    await expect(primary.result).resolves.toEqual({ stopReason: "end_turn" });
    await expect(steered.result).resolves.toEqual({ stopReason: "end_turn" });

    // Two steered prompts sharing an external run with no primary owner fail closed.
    const steeredFirst = await scenario.active("session-2", "external steer 1");
    const steeredSecond = await scenario.active("session-3", "external steer 2");
    await scenario.chat(steeredFirst.runId, {
      state: "final",
      steerTargetRunId: "run-external",
    });
    await scenario.chat(steeredSecond.runId, {
      state: "final",
      steerTargetRunId: "run-external",
    });
    await scenario.event("exec.approval.requested", {
      id: "approval-shared-ambiguous",
      request: {
        sessionKey: "agent:main:shared",
        runId: "run-external",
        toolCallId: "tool-exec-2",
        command: "echo ambiguous",
      },
    });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(requestPermission).toHaveBeenCalledTimes(1);

    await scenario.chat("run-external", {
      state: "final",
      message: { content: [{ type: "text", text: "External done" }] },
    });
    await expect(steeredFirst.result).resolves.toEqual({ stopReason: "end_turn" });
    await expect(steeredSecond.result).resolves.toEqual({ stopReason: "end_turn" });
  });

  it.each(["message-free-final", "post-steer-final-message"] as const)(
    "reconciles pre-handoff live text against post-steer reply prefix on %s",
    async (mode) => {
      let activeRunId = "";
      const h = createPromptScenario({
        send: (params) => ({ runId: params?.idempotencyKey, status: "started" }),
        request: (method, params) => {
          if (method === "agent.wait") {
            return { runId: params?.runId, status: "timeout" };
          }
          if (method === "chat.history") {
            return {
              sessionId: "session-id",
              messages: [
                { role: "user", __openclaw: { idempotencyKey: "run-a:user" } },
                {
                  role: "assistant",
                  content: [{ type: "text", text: "Hello there" }],
                  __openclaw: { id: "msg-pre", runId: "run-a" },
                },
                {
                  role: "user",
                  __openclaw: { idempotencyKey: `${activeRunId}:user`, steerTargetRunId: "run-a" },
                },
                {
                  role: "assistant",
                  content: [{ type: "text", text: "reply!" }],
                  __openclaw: { id: "msg-post", runId: "run-a" },
                },
              ],
            };
          }
          return {};
        },
      });

      await h.chat("run-a", {
        state: "delta",
        message: { content: [{ type: "text", text: "Hello there" }] },
      });
      const pending = await h.active();
      activeRunId = pending.runId;
      await h.chat(pending.runId, { state: "final", steerTargetRunId: "run-a" });

      await h.chat("run-a", { state: "delta", deltaText: " reply" });
      expect(textChunks(h.sessionUpdate)).toEqual(["Hello there reply"]);

      await h.chat(
        "run-a",
        mode === "message-free-final"
          ? { state: "final" }
          : { state: "final", message: { content: [{ type: "text", text: "reply!" }] } },
      );
      await expect(pending.result).resolves.toEqual({ stopReason: "end_turn" });
      expect(textChunks(h.sessionUpdate)).toEqual(["Hello there reply", "!"]);
    },
  );

  it("reconciles pre-handoff live text against post-steer history after gateway reconnect", async () => {
    let activeRunId = "";
    let disconnected = false;
    const h = createPromptScenario({
      send: (params) => ({ runId: params?.idempotencyKey, status: "started" }),
      request: (method, params) => {
        if (method === "agent.wait") {
          if (!disconnected) {
            return { runId: params?.runId, status: "timeout" };
          }
          return {
            runId: params?.runId,
            status: "ok",
            terminalReply: { disposition: "visible" },
          };
        }
        if (method === "chat.history") {
          return {
            sessionId: "session-id",
            messages: [
              { role: "user", __openclaw: { idempotencyKey: "run-a:user" } },
              {
                role: "assistant",
                content: [{ type: "text", text: "Hello there" }],
                __openclaw: { id: "msg-pre", runId: "run-a" },
              },
              {
                role: "user",
                __openclaw: { idempotencyKey: `${activeRunId}:user`, steerTargetRunId: "run-a" },
              },
              {
                role: "assistant",
                content: [{ type: "text", text: "reply!" }],
                __openclaw: { id: "msg-post", runId: "run-a" },
              },
            ],
          };
        }
        return {};
      },
    });

    await h.chat("run-a", {
      state: "delta",
      message: { content: [{ type: "text", text: "Hello there" }] },
    });
    const pending = await h.active();
    activeRunId = pending.runId;
    await h.chat(pending.runId, { state: "final", steerTargetRunId: "run-a" });
    await h.chat("run-a", { state: "delta", deltaText: " reply" });
    expect(textChunks(h.sessionUpdate)).toEqual(["Hello there reply"]);

    disconnected = true;
    h.agent.handleGatewayDisconnect("1006: closed");
    h.agent.handleGatewayReconnect();

    await expect(pending.result).resolves.toEqual({ stopReason: "end_turn" });
    expect(textChunks(h.sessionUpdate)).toEqual(["Hello there reply", "!"]);
  });

  it.each(["message-free-final", "reconnect", "replaced-stream-reconnect"] as const)(
    "preserves rewrite protection for genuinely rewritten post-steer history (%s)",
    async (mode) => {
      let activeRunId = "";
      let disconnected = false;
      const h = createPromptScenario({
        send: (params) => ({ runId: params?.idempotencyKey, status: "started" }),
        request: (method, params) => {
          if (method === "agent.wait") {
            if (!disconnected) {
              return { runId: params?.runId, status: "timeout" };
            }
            return {
              runId: params?.runId,
              status: "ok",
              terminalReply: { disposition: "visible" },
            };
          }
          if (method === "chat.history") {
            return {
              sessionId: "session-id",
              messages: [
                { role: "user", __openclaw: { idempotencyKey: "run-a:user" } },
                {
                  role: "assistant",
                  content: [{ type: "text", text: "Hello there" }],
                  __openclaw: { id: "msg-pre", runId: "run-a" },
                },
                {
                  role: "user",
                  __openclaw: { idempotencyKey: `${activeRunId}:user`, steerTargetRunId: "run-a" },
                },
                {
                  role: "assistant",
                  content: [
                    {
                      type: "text",
                      text: mode === "replaced-stream-reconnect" ? "reply!" : "Different answer",
                    },
                  ],
                  __openclaw: { id: "msg-post", runId: "run-a" },
                },
              ],
            };
          }
          return {};
        },
      });

      await h.chat("run-a", {
        state: "delta",
        message: { content: [{ type: "text", text: "Hello there" }] },
      });
      const pending = await h.active();
      activeRunId = pending.runId;
      await h.chat(pending.runId, { state: "final", steerTargetRunId: "run-a" });

      if (mode === "replaced-stream-reconnect") {
        await h.chat("run-a", {
          state: "delta",
          replace: true,
          deltaText: "Hello there reply",
        });
      } else {
        await h.chat("run-a", { state: "delta", deltaText: " reply" });
      }
      expect(textChunks(h.sessionUpdate)).toEqual(["Hello there reply"]);

      if (mode === "message-free-final") {
        await h.chat("run-a", { state: "final" });
        await expect(pending.result).resolves.toEqual({ stopReason: "end_turn" });
        expect(textChunks(h.sessionUpdate)).toEqual(["Hello there reply"]);
        return;
      }

      disconnected = true;
      h.agent.handleGatewayDisconnect("1006: closed");
      h.agent.handleGatewayReconnect();

      await expect(pending.result).rejects.toThrow(
        "Full reply recovery unavailable (reply-rewritten)",
      );
      expect(textChunks(h.sessionUpdate)).toEqual([
        "Hello there reply",
        "[OpenClaw interruption] Full reply recovery unavailable (reply-rewritten). Check the session history.",
      ]);
    },
  );

  it("recovers missed consuming-run tool calls and results on reconnect for a steered prompt", async () => {
    let activeRunId = "";
    let disconnected = false;
    const h = createPromptScenario({
      send: (params) => ({ runId: params?.idempotencyKey, status: "started" }),
      request: (method, params) => {
        if (method === "agent.wait") {
          if (!disconnected) {
            return { runId: params?.runId, status: "timeout" };
          }
          return {
            runId: params?.runId,
            status: "ok",
            terminalReply: { disposition: "visible" },
          };
        }
        if (method === "chat.history" && params?.resumeToolEventsForRun === "run-a") {
          return {
            inFlightRun: {
              runId: "run-a",
              text: "Hello there reply",
              events: [
                {
                  sessionKey: DEFAULT_SESSION_KEY,
                  runId: "run-a",
                  seq: 1,
                  stream: "tool",
                  data: { phase: "start", toolCallId: "offline-steer-tool", name: "read" },
                },
                {
                  sessionKey: DEFAULT_SESSION_KEY,
                  runId: "run-a",
                  seq: 2,
                  stream: "tool",
                  data: {
                    phase: "result",
                    toolCallId: "offline-steer-tool",
                    result: "file contents",
                  },
                },
              ],
            },
          };
        }
        if (method === "chat.history") {
          return {
            sessionId: "session-id",
            messages: [
              { role: "user", __openclaw: { idempotencyKey: "run-a:user" } },
              {
                role: "user",
                __openclaw: { idempotencyKey: `${activeRunId}:user`, steerTargetRunId: "run-a" },
              },
              {
                role: "assistant",
                content: [{ type: "text", text: "Done." }],
                __openclaw: { id: "msg-post", runId: "run-a" },
              },
            ],
          };
        }
        return {};
      },
    });

    const pending = await h.active();
    activeRunId = pending.runId;
    await h.chat(pending.runId, { state: "final", steerTargetRunId: "run-a" });

    disconnected = true;
    h.agent.handleGatewayDisconnect("1006: closed");
    h.agent.handleGatewayReconnect();

    await expect(pending.result).resolves.toEqual({ stopReason: "end_turn" });
    const toolEvents = h.sessionUpdate.mock.calls.flatMap(([{ update }]) =>
      update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update"
        ? [`${update.toolCallId}:${update.status}`]
        : [],
    );
    expect(toolEvents).toEqual(["offline-steer-tool:in_progress", "offline-steer-tool:completed"]);
    expect(textChunks(h.sessionUpdate)).toEqual(["Done."]);
  });
});

describe("acp prompt size hardening", () => {
  it("rejects oversized prompt blocks without leaking active runs", async () => {
    await expectOversizedPromptRejected({
      sessionId: "prompt-limit-oversize",
      text: "a".repeat(2 * 1024 * 1024 + 1),
    });
  });

  it("rejects oversize final messages from cwd prefix without leaking active runs", async () => {
    await expectOversizedPromptRejected({
      sessionId: "prompt-limit-prefix",
      text: "a".repeat(2 * 1024 * 1024),
    });
  });
});
