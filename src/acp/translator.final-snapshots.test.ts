import { describe, expect, it, vi } from "vitest";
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

  it.each([
    ["still running", false],
    ["already finished", true],
  ])(
    "delivers the consuming run's reply to a steered follow-up when it is %s",
    async (_label, finishedBeforeHandoff) => {
      const messages: Record<string, unknown>[] = [];
      let consumingStatus = finishedBeforeHandoff ? "ok" : "timeout";
      const { chat, active, sessionUpdate } = createPromptScenario({
        request: (method, params) =>
          method === "chat.history" && params?.sessionKey === DEFAULT_SESSION_KEY
            ? { sessionId: "session-id", messages }
            : method === "agent.wait" && params?.runId === "run-a"
              ? { status: consumingStatus }
              : {},
      });
      const { result, runId, settlement } = await active();
      const answer = (text: string) => ({
        role: "assistant",
        content: [{ type: "text", text }],
        __openclaw: { runId: "run-a" },
      });
      messages.push(answer("Pre-steer answer"), {
        role: "user",
        content: "hello",
        __openclaw: { idempotencyKey: `${runId}:user`, steerTargetRunId: "run-a" },
      });
      if (finishedBeforeHandoff) {
        messages.push(answer("Steered answer"));
      }
      await chat(runId);
      if (!finishedBeforeHandoff) {
        await nextEventLoopTurn();
        expect(settlement).not.toHaveBeenCalled();
        messages.push(answer("Steered answer"));
        consumingStatus = "ok";
        await chat("run-a", { message: { content: [{ type: "text", text: "ignored" }] } });
      }
      await expect(result).resolves.toEqual({ stopReason: "end_turn" });
      expect(
        sessionUpdate.mock.calls.flatMap(([{ update }]) =>
          update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
            ? [update.content.text]
            : [],
        ),
      ).toEqual(["Steered answer"]);
    },
  );

  it("waits briefly for an ended consuming run to publish its reply", async () => {
    const messages: Record<string, unknown>[] = [];
    let waits = 0;
    const { chat, active, sessionUpdate } = createPromptScenario({
      request: (method, params) => {
        if (method === "chat.history" && params?.sessionKey === DEFAULT_SESSION_KEY) {
          return { sessionId: "session-id", messages };
        }
        if (method !== "agent.wait" || params?.runId !== "run-a") {
          return {};
        }
        if (++waits < 3) {
          return { status: "timeout", endedAt: 1 };
        }
        messages.push({
          role: "assistant",
          content: [{ type: "text", text: "Steered answer" }],
          __openclaw: { runId: "run-a" },
        });
        return { status: "timeout", endedAt: 1, terminalReply: { disposition: "visible" } };
      },
    });
    const { result, runId } = await active();
    messages.push({
      role: "user",
      content: "hello",
      __openclaw: { idempotencyKey: `${runId}:user`, steerTargetRunId: "run-a" },
    });
    await chat(runId);
    await expect(result).resolves.toEqual({ stopReason: "end_turn" });
    expect(
      sessionUpdate.mock.calls.flatMap(([{ update }]) =>
        update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
          ? [update.content.text]
          : [],
      ),
    ).toEqual(["Steered answer"]);
  });

  it("keeps a steered follow-up for reconnect when its history read disconnects", async () => {
    const messages: Record<string, unknown>[] = [];
    let disconnectOnHistory = false;
    let consumingStatus = "timeout";
    const scenario = createPromptScenario({
      request: (method, params) => {
        if (method === "chat.history" && params?.sessionKey === DEFAULT_SESSION_KEY) {
          if (disconnectOnHistory) {
            disconnectOnHistory = false;
            scenario.agent.handleGatewayDisconnect("socket closed");
            throw new Error("gateway closed (1006): socket closed");
          }
          return { sessionId: "session-id", messages };
        }
        return method === "agent.wait" && params?.runId === "run-a"
          ? { status: consumingStatus }
          : {};
      },
    });
    const { chat, active, sessionUpdate } = scenario;
    const { result, runId, settlement } = await active();
    messages.push({
      role: "user",
      content: "hello",
      __openclaw: { idempotencyKey: `${runId}:user`, steerTargetRunId: "run-a" },
    });
    await chat(runId);
    disconnectOnHistory = true;
    await chat("run-a", { message: { content: [{ type: "text", text: "Steered answer" }] } });
    await nextEventLoopTurn();
    expect(settlement).not.toHaveBeenCalled();
    messages.push({
      role: "assistant",
      content: [{ type: "text", text: "Steered answer" }],
      __openclaw: { runId: "run-a" },
    });
    consumingStatus = "ok";
    scenario.agent.handleGatewayReconnect();
    await expect(result).resolves.toEqual({ stopReason: "end_turn" });
    expect(
      sessionUpdate.mock.calls.flatMap(([{ update }]) =>
        update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
          ? [update.content.text]
          : [],
      ),
    ).toEqual(["Steered answer"]);
  });

  it("recovers a steered follow-up from history when the handoff probe fails", async () => {
    const messages: Record<string, unknown>[] = [];
    const { chat, active, sessionUpdate } = createPromptScenario({
      request: (method, params) => {
        if (method === "chat.history" && params?.sessionKey === DEFAULT_SESSION_KEY) {
          return { sessionId: "session-id", messages };
        }
        if (method === "agent.wait" && params?.runId === "run-a") {
          throw new Error("agent.wait timed out");
        }
        return {};
      },
    });
    const { result, runId, settlement } = await active();
    messages.push(
      {
        role: "user",
        content: "hello",
        __openclaw: { idempotencyKey: `${runId}:user`, steerTargetRunId: "run-a" },
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Steered answer" }],
        __openclaw: { runId: "run-a" },
      },
    );
    await chat(runId);
    await vi.waitFor(() => expect(settlement).toHaveBeenCalled(), { timeout: 1_000 });
    await expect(result).resolves.toEqual({ stopReason: "end_turn" });
    expect(
      sessionUpdate.mock.calls.flatMap(([{ update }]) =>
        update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
          ? [update.content.text]
          : [],
      ),
    ).toEqual(["Steered answer"]);
  });

  it("settles a steered follow-up from another ACP session on the consuming run's final", async () => {
    const messages: Record<string, unknown>[] = [];
    const { chat, active, sessionUpdate } = createPromptScenario({
      sessions: ["session-1", "session-2"],
      request: (method, params) =>
        method === "chat.history" && params?.sessionKey === DEFAULT_SESSION_KEY
          ? { sessionId: "session-id", messages }
          : method === "agent.wait"
            ? { status: "timeout" }
            : {},
    });
    const consuming = await active("session-1");
    const followUp = await active("session-2");
    messages.push({
      role: "user",
      content: "hello",
      __openclaw: {
        idempotencyKey: `${followUp.runId}:user`,
        steerTargetRunId: consuming.runId,
      },
    });
    await chat(followUp.runId);
    await nextEventLoopTurn();
    expect(followUp.settlement).not.toHaveBeenCalled();
    messages.push({
      role: "assistant",
      content: [{ type: "text", text: "Steered answer" }],
      __openclaw: { runId: consuming.runId },
    });
    await chat(consuming.runId, {
      message: { content: [{ type: "text", text: "Steered answer" }] },
    });
    await expect(consuming.result).resolves.toEqual({ stopReason: "end_turn" });
    await expect(followUp.result).resolves.toEqual({ stopReason: "end_turn" });
    expect(
      sessionUpdate.mock.calls.flatMap(([{ sessionId, update }]) =>
        update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
          ? [[sessionId, update.content.text]]
          : [],
      ),
    ).toEqual(
      expect.arrayContaining([
        ["session-1", "Steered answer"],
        ["session-2", "Steered answer"],
      ]),
    );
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
