import { describe, expect, it } from "vitest";
import { createDeferred, nextEventLoopTurn } from "../../test/helpers/promise.js";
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

  it("keeps a steered follow-up active until the consuming run delivers its delayed reply", async () => {
    const consumingRunId = "run-consuming-a";
    const { chat, active, sessionUpdate } = createPromptScenario({
      send: (params) => ({ runId: params?.idempotencyKey, status: "started" }),
    });
    // Consuming run A starts streaming append-only text before follow-up B is steered into it.
    await chat(consumingRunId, {
      state: "delta",
      message: { content: [{ type: "text", text: "Pre-steer " }] },
    });
    const followUp = await active("session-1", "follow-up B");
    // Gateway finalizes input B with no message and names consuming run A.
    await chat(followUp.runId, { state: "final", steerTargetRunId: consumingRunId });
    await Promise.resolve();
    expect(followUp.settlement).not.toHaveBeenCalled();

    // Consuming run A streams its follow-up answer after input B settled, then finishes.
    await chat(consumingRunId, { state: "delta", replace: true, deltaText: "Follow-up " });
    await chat(consumingRunId, { state: "delta", deltaText: "reply" });
    await chat(consumingRunId, {
      state: "final",
      message: { content: [{ type: "text", text: "Follow-up reply!" }] },
    });

    await expect(followUp.result).resolves.toEqual({ stopReason: "end_turn" });
    expect(
      sessionUpdate.mock.calls.flatMap(([{ update }]) =>
        update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
          ? [update.content.text]
          : [],
      ),
    ).toEqual(["Follow-up", " reply", "!"]);
  });

  it.each(["final-event", "send-ack"] as const)(
    "preserves the consuming run append-only baseline across %s steer handoff",
    async (handoffSource) => {
      const consumingRunId = "run-consuming-append";
      const { chat, active, sessionUpdate } = createPromptScenario({
        send: (params) =>
          handoffSource === "send-ack"
            ? { runId: params?.idempotencyKey, status: "ok", steerTargetRunId: consumingRunId }
            : { runId: params?.idempotencyKey, status: "started" },
      });
      await chat(consumingRunId, {
        state: "delta",
        message: { content: [{ type: "text", text: "Hello " }] },
      });
      const followUp = await active("session-1", "follow-up");
      if (handoffSource === "final-event") {
        await chat(followUp.runId, { state: "final", steerTargetRunId: consumingRunId });
      }
      await Promise.resolve();
      expect(followUp.settlement).not.toHaveBeenCalled();

      // Append-only deltaText carries no message object and relies on the connection baseline.
      await chat(consumingRunId, { state: "delta", deltaText: "world" });
      await chat(consumingRunId, {
        state: "final",
        message: { content: [{ type: "text", text: "Hello world!" }] },
      });

      await expect(followUp.result).resolves.toEqual({ stopReason: "end_turn" });
      expect(
        sessionUpdate.mock.calls.flatMap(([{ update }]) =>
          update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
            ? [update.content.text]
            : [],
        ),
      ).toEqual(["Hello world", "!"]);
    },
  );

  it.each(["message-free-final", "reconnect-recovery", "reconnect-rewritten"] as const)(
    "aligns steered pre-handoff live text with post-steer history (%s)",
    async (mode) => {
      const consumingRunId = "run-consuming-history";
      let steerRunId = "";
      let consumingCompleted = false;
      const { agent, chat, active, sessionUpdate } = createPromptScenario({
        send: (params) => ({ runId: params?.idempotencyKey, status: "started" }),
        request: (method, params) => {
          if (method === "agent.wait") {
            expect(params?.runId).toBe(consumingRunId);
            return consumingCompleted
              ? { status: "ok", terminalReply: { disposition: "visible" } }
              : { status: "timeout" };
          }
          if (method === "chat.history" && params?.limit === 200) {
            return {
              sessionId: "session-id",
              messages: [
                {
                  role: "assistant",
                  content: [{ type: "text", text: "Hello " }],
                  __openclaw: { runId: consumingRunId },
                },
                {
                  role: "user",
                  content: [{ type: "text", text: "follow-up" }],
                  __openclaw: { idempotencyKey: `${steerRunId}:user` },
                },
                {
                  role: "assistant",
                  content: [
                    {
                      type: "text",
                      text: mode === "reconnect-rewritten" ? "Completely different" : "world!",
                    },
                  ],
                  __openclaw: { runId: consumingRunId },
                },
              ],
            };
          }
          return {};
        },
      });
      await chat(consumingRunId, {
        state: "delta",
        message: { content: [{ type: "text", text: "Hello " }] },
      });
      const followUp = await active("session-1", "follow-up");
      steerRunId = followUp.runId;
      await chat(followUp.runId, { state: "final", steerTargetRunId: consumingRunId });
      await chat(consumingRunId, { state: "delta", deltaText: "world" });

      if (mode === "message-free-final") {
        await chat(consumingRunId, { state: "final" });
        await expect(followUp.result).resolves.toEqual({ stopReason: "end_turn" });
      } else {
        consumingCompleted = true;
        agent.handleGatewayDisconnect("socket closed");
        agent.handleGatewayReconnect();
        if (mode === "reconnect-rewritten") {
          await expect(followUp.result).rejects.toThrow(/reply-rewritten/);
        } else {
          await expect(followUp.result).resolves.toEqual({ stopReason: "end_turn" });
        }
      }

      const chunks = sessionUpdate.mock.calls.flatMap(([{ update }]) =>
        update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
          ? [update.content.text]
          : [],
      );
      if (mode === "reconnect-rewritten") {
        expect(chunks).toEqual([
          "Hello world",
          "[OpenClaw interruption] Full reply recovery unavailable (reply-rewritten). Check the session history.",
        ]);
      } else {
        expect(chunks).toEqual(["Hello world", "!"]);
      }
    },
  );

  it("discovers steer handoff via agent.wait after disconnecting before the steer final", async () => {
    const consumingRunId = "run-consuming-offline";
    let steerRunId = "";
    const waited: unknown[] = [];
    const { agent, active, sessionUpdate } = createPromptScenario({
      send: (params) => ({ runId: params?.idempotencyKey, status: "started" }),
      request: (method, params) => {
        if (method === "agent.wait") {
          waited.push(params?.runId);
          if (params?.runId === steerRunId) {
            return { status: "ok", steerTargetRunId: consumingRunId };
          }
          return { status: "ok", terminalReply: { disposition: "visible" } };
        }
        if (method === "chat.history" && params?.limit === 200) {
          return {
            sessionId: "session-id",
            messages: [
              {
                role: "user",
                content: [{ type: "text", text: "follow-up" }],
                __openclaw: { idempotencyKey: `${steerRunId}:user` },
              },
              {
                role: "assistant",
                content: [{ type: "text", text: "Recovered offline steer reply" }],
                __openclaw: { runId: consumingRunId },
              },
            ],
          };
        }
        return {};
      },
    });
    const followUp = await active("session-1", "follow-up");
    steerRunId = followUp.runId;
    agent.handleGatewayDisconnect("socket closed");
    agent.handleGatewayReconnect();

    await expect(followUp.result).resolves.toEqual({ stopReason: "end_turn" });
    expect(waited).toEqual([steerRunId, consumingRunId]);
    expect(
      sessionUpdate.mock.calls.flatMap(([{ update }]) =>
        update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
          ? [update.content.text]
          : [],
      ),
    ).toEqual(["Recovered offline steer reply"]);
  });

  it("fans out consuming-run events across shared ACP sessions, isolates unrelated runs, and aborts the consuming run", async () => {
    const { agent, chat, event, active, request, sessionUpdate } = createPromptScenario({
      sessions: ["session-1", "session-2", "session-3"],
      send: (params) => ({ runId: params?.idempotencyKey, status: "started" }),
    });
    const primary = await active("session-1", "initial A");
    const steered = await active("session-2", "follow-up B");
    const unrelated = await active("session-3", "other C");

    await chat(primary.runId, {
      state: "delta",
      message: { content: [{ type: "text", text: "Part 1. " }] },
    });
    await chat(steered.runId, { state: "final", steerTargetRunId: primary.runId });
    await event("agent", {
      runId: primary.runId,
      stream: "tool",
      data: { phase: "start", name: "read", toolCallId: "tool-a" },
    });
    await chat(primary.runId, { state: "delta", deltaText: "Part 2." });
    await chat(primary.runId, {
      state: "final",
      message: { content: [{ type: "text", text: "Part 1. Part 2." }] },
    });

    await expect(primary.result).resolves.toEqual({ stopReason: "end_turn" });
    await expect(steered.result).resolves.toEqual({ stopReason: "end_turn" });
    expect(unrelated.settlement).not.toHaveBeenCalled();

    const updatesFor = (sessionId: string) =>
      sessionUpdate.mock.calls
        .filter(([call]) => call.sessionId === sessionId)
        .map(([{ update }]) =>
          update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
            ? `text:${update.content.text}`
            : update.sessionUpdate === "tool_call"
              ? `tool:${update.toolCallId}`
              : update.sessionUpdate,
        );
    expect(updatesFor("session-1")).toContain("tool:tool-a");
    expect(updatesFor("session-1")).toContain("text: Part 2.");
    expect(updatesFor("session-2")).toContain("tool:tool-a");
    expect(updatesFor("session-2")).toContain("text:Part 1. Part 2.");
    expect(updatesFor("session-3")).toEqual([]);

    // Steer session-2 into unrelated C, then cancel session-2 and verify chat.abort targets C.
    const steeredToC = await active("session-2", "follow-up into C");
    await chat(steeredToC.runId, { state: "final", steerTargetRunId: unrelated.runId });
    await agent.cancel({ sessionId: "session-2" });
    await expect(steeredToC.result).resolves.toEqual({ stopReason: "cancelled" });
    expect(request).toHaveBeenCalledWith("chat.abort", {
      sessionKey: DEFAULT_SESSION_KEY,
      runId: unrelated.runId,
    });
    await chat(unrelated.runId, { state: "aborted" });
    await expect(unrelated.result).resolves.toEqual({ stopReason: "cancelled" });
  });

  it("recovers the consuming run reply when the consuming run finished before the steer final arrived", async () => {
    const consumingRunId = "run-consuming-already-done";
    let steerRunId = "";
    const { chat, active, sessionUpdate } = createPromptScenario({
      send: (params) => ({ runId: params?.idempotencyKey, status: "started" }),
      request: (method, params) => {
        if (method === "agent.wait") {
          expect(params?.runId).toBe(consumingRunId);
          return { status: "ok", terminalReply: { disposition: "visible" } };
        }
        if (method === "chat.history" && params?.limit === 200) {
          return {
            sessionId: "session-id",
            messages: [
              {
                role: "assistant",
                content: [{ type: "text", text: "Initial turn A." }],
                __openclaw: { runId: consumingRunId },
              },
              {
                role: "user",
                content: [{ type: "text", text: "follow-up B" }],
                __openclaw: { idempotencyKey: `${steerRunId}:user` },
              },
              {
                role: "assistant",
                content: [{ type: "text", text: "Steered reply from already-finished run A." }],
                __openclaw: { runId: consumingRunId },
              },
            ],
          };
        }
        return {};
      },
    });
    const followUp = await active("session-1", "follow-up B");
    steerRunId = followUp.runId;
    await chat(followUp.runId, { state: "final", steerTargetRunId: consumingRunId });
    await expect(followUp.result).resolves.toEqual({ stopReason: "end_turn" });
    expect(
      sessionUpdate.mock.calls.flatMap(([{ update }]) =>
        update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
          ? [update.content.text]
          : [],
      ),
    ).toEqual(["Steered reply from already-finished run A."]);
  });

  it("streams the missing tail from a combined multi-turn final after a turn-reset steered delta", async () => {
    const consumingRunId = "run-consuming-multi-turn";
    const { chat, active, sessionUpdate } = createPromptScenario({
      send: (params) => ({ runId: params?.idempotencyKey, status: "started" }),
    });
    await chat(consumingRunId, {
      state: "delta",
      message: { content: [{ type: "text", text: "Initial turn A." }] },
    });
    const followUp = await active("session-1", "follow-up B");
    await chat(followUp.runId, { state: "final", steerTargetRunId: consumingRunId });
    await chat(consumingRunId, {
      state: "delta",
      replace: true,
      deltaText: "Steered reply: ",
      message: { content: [{ type: "text", text: "Steered reply: " }] },
    });
    await chat(consumingRunId, {
      state: "final",
      message: {
        content: [{ type: "text", text: "Initial turn A.\n\nSteered reply: PELICAN." }],
      },
    });

    await expect(followUp.result).resolves.toEqual({ stopReason: "end_turn" });
    expect(
      sessionUpdate.mock.calls.flatMap(([{ update }]) =>
        update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
          ? [update.content.text]
          : [],
      ),
    ).toEqual(["Steered reply:", " PELICAN."]);
  });
});

describe("acp side results", () => {
  it.each([
    { text: "323", isError: false, expected: "323" },
    {
      text: "The side question could not be answered.",
      isError: true,
      expected: "[OpenClaw interruption] The side question could not be answered.",
    },
  ])("delivers the side result before end_turn (isError=$isError)", async (answer) => {
    const delivery = createDeferred();
    const h = createPromptScenario({ sessionKey: "main" });
    const { result, runId, settlement } = await h.active("session-1", "What is 17 * 19?");
    h.sessionUpdate.mockImplementation(async ({ update }) => {
      if (update.sessionUpdate === "agent_message_chunk") {
        await delivery.promise;
      }
    });
    const { expected, ...payload } = { sessionKey: DEFAULT_SESSION_KEY, kind: "btw", ...answer };
    await h.event("chat.side_result", { ...payload, runId: "a-different-run", text: "unrelated" });
    const side = h.event("chat.side_result", { ...payload, runId });
    try {
      await h.chat(runId, { sessionKey: DEFAULT_SESSION_KEY });
      await nextEventLoopTurn();
      expect(
        h.sessionUpdate.mock.calls.flatMap(([{ update }]) =>
          update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
            ? [update.content.text]
            : [],
        ),
      ).toEqual([expected]);
      expect(settlement).not.toHaveBeenCalled();
    } finally {
      delivery.resolve();
      await side;
    }
    await expect(result).resolves.toEqual({ stopReason: "end_turn" });
    expect(h.sessionStore.getSession("session-1")?.activeRunId).toBeNull();
  });

  it("rejects the prompt when its side answer cannot be delivered", async () => {
    const h = createPromptScenario();
    const { result, runId } = await h.active();
    const rejected = expect(result).rejects.toThrow("connection closed");
    h.sessionUpdate.mockRejectedValueOnce(new Error("connection closed"));
    await h.event("chat.side_result", { kind: "btw", runId, text: "323", isError: false });
    await rejected;
    await h.chat(runId);
    expect(h.sessionStore.getSession("session-1")?.activeRunId).toBeNull();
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
