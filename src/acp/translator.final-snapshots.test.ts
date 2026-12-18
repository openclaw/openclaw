import { describe, expect, it, vi } from "vitest";
import { GatewayClientRequestError } from "../../packages/gateway-client/src/request-error.js";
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

  const steeredUserRow = (runId: string, steerTargetRunId = "run-a") => ({
    role: "user",
    content: "hello",
    __openclaw: { idempotencyKey: `${runId}:user`, steerTargetRunId },
  });
  const consumingAnswer = (text: string, runId = "run-a") => ({
    role: "assistant",
    content: [{ type: "text", text }],
    __openclaw: { runId },
  });
  const textChunks = (sessionUpdate: ReturnType<typeof createPromptScenario>["sessionUpdate"]) =>
    sessionUpdate.mock.calls.flatMap(([{ sessionId, update }]) =>
      update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
        ? [`${sessionId}:${update.content.text}`]
        : [],
    );

  it("settles a steered follow-up only when the consuming run's wait returns", async () => {
    const messages: Record<string, unknown>[] = [];
    const consumingWait = createDeferred<Record<string, unknown>>();
    const { chat, active, sessionUpdate } = createPromptScenario({
      request: (method, params) =>
        method === "chat.history" && params?.sessionKey === DEFAULT_SESSION_KEY
          ? { sessionId: "session-id", messages }
          : method === "agent.wait" && params?.runId === "run-a"
            ? consumingWait.promise
            : {},
    });
    const { result, runId, settlement } = await active();
    messages.push(consumingAnswer("Pre-steer answer"), steeredUserRow(runId));
    await chat(runId);
    messages.push(consumingAnswer("Steered answer"));
    await chat("run-a", { message: { content: [{ type: "text", text: "ignored" }] } });
    await nextEventLoopTurn();
    expect(settlement).not.toHaveBeenCalled();
    consumingWait.resolve({ status: "ok" });
    await expect(result).resolves.toEqual({ stopReason: "end_turn" });
    expect(textChunks(sessionUpdate)).toEqual(["session-1:Steered answer"]);
  });

  it("settles at once when the consuming run already finished", async () => {
    const messages: Record<string, unknown>[] = [];
    const { chat, active, sessionUpdate } = createPromptScenario({
      request: (method, params) =>
        method === "chat.history" && params?.sessionKey === DEFAULT_SESSION_KEY
          ? { sessionId: "session-id", messages }
          : method === "agent.wait"
            ? { status: "ok" }
            : {},
    });
    const { result, runId } = await active();
    messages.push(steeredUserRow(runId), consumingAnswer("Steered answer"));
    await chat(runId);
    await expect(result).resolves.toEqual({ stopReason: "end_turn" });
    expect(textChunks(sessionUpdate)).toEqual(["session-1:Steered answer"]);
  });

  it("waits again when the consuming run's wait times out before it ends", async () => {
    const messages: Record<string, unknown>[] = [];
    let waits = 0;
    const { chat, active, sessionUpdate } = createPromptScenario({
      request: (method, params) => {
        if (method === "chat.history" && params?.sessionKey === DEFAULT_SESSION_KEY) {
          return { sessionId: "session-id", messages };
        }
        if (method !== "agent.wait") {
          return {};
        }
        if (++waits < 3) {
          return { status: "timeout" };
        }
        messages.push(consumingAnswer("Steered answer"));
        return { status: "ok" };
      },
    });
    const { result, runId } = await active();
    messages.push(steeredUserRow(runId));
    await chat(runId);
    await expect(result).resolves.toEqual({ stopReason: "end_turn" });
    expect(waits).toBe(3);
    expect(textChunks(sessionUpdate)).toEqual(["session-1:Steered answer"]);
  });

  it("resumes waiting for the consuming run after a Gateway reconnect", async () => {
    const messages: Record<string, unknown>[] = [];
    const waits: ReturnType<typeof createDeferred<Record<string, unknown>>>[] = [];
    const h = createPromptScenario({
      request: (method, params) => {
        if (method === "chat.history" && params?.sessionKey === DEFAULT_SESSION_KEY) {
          return { sessionId: "session-id", messages };
        }
        if (method === "agent.wait" && params?.runId === "run-a") {
          if (params.timeoutMs === 0) {
            return { status: "timeout" };
          }
          const wait = createDeferred<Record<string, unknown>>();
          waits.push(wait);
          return wait.promise;
        }
        return {};
      },
    });
    const { result, runId, settlement } = await h.active();
    messages.push(steeredUserRow(runId));
    await h.chat(runId);
    await nextEventLoopTurn();
    h.agent.handleGatewayDisconnect("closed");
    waits[0]?.reject(new Error("gateway closed (1006): closed"));
    await nextEventLoopTurn();
    h.agent.handleGatewayReconnect();
    await vi.waitFor(() => expect(waits).toHaveLength(2));
    expect(settlement).not.toHaveBeenCalled();
    messages.push(consumingAnswer("Steered answer"));
    waits[1]?.resolve({ status: "ok" });
    await expect(result).resolves.toEqual({ stopReason: "end_turn" });
    expect(textChunks(h.sessionUpdate)).toEqual(["session-1:Steered answer"]);
  });

  it("ends a steered follow-up visibly when the consuming run's wait fails", async () => {
    const messages: Record<string, unknown>[] = [];
    const { chat, active, sessionUpdate } = createPromptScenario({
      request: (method, params) => {
        if (method === "chat.history" && params?.sessionKey === DEFAULT_SESSION_KEY) {
          return { sessionId: "session-id", messages };
        }
        if (method === "agent.wait") {
          throw new Error("agent run was not found");
        }
        return {};
      },
    });
    const { result, runId } = await active();
    messages.push(steeredUserRow(runId));
    await chat(runId);
    await expect(result).resolves.toEqual({ stopReason: "end_turn" });
    expect(textChunks(sessionUpdate)).toEqual([
      "session-1:[OpenClaw interruption] Full reply recovery unavailable (wait-failed). Check the session history.",
    ]);
  });

  const runChangedRefusal = () =>
    new GatewayClientRequestError({
      code: "UNAVAILABLE",
      message: "session run changed while reading history; reload the conversation",
      retryable: true,
      retryAfterMs: 1,
    });

  it.each([
    [1, "end_turn", ["session-1:Steered answer"]],
    [
      2,
      "max_tokens",
      [
        "session-1:[OpenClaw interruption] Full reply recovery unavailable (history-request-failed). Check the session history.",
      ],
    ],
  ])(
    "honors the Gateway's retryable history refusal once (%i refusals)",
    async (refusals, stopReason, chunks) => {
      const messages: Record<string, unknown>[] = [];
      let refused = 0;
      const { chat, active, sessionUpdate } = createPromptScenario({
        request: (method, params) => {
          if (method === "chat.history" && params?.sessionKey === DEFAULT_SESSION_KEY) {
            if (refused < refusals) {
              refused++;
              throw runChangedRefusal();
            }
            return { sessionId: "session-id", messages };
          }
          return method === "agent.wait" ? { status: "ok" } : {};
        },
      });
      const { result, runId } = await active();
      messages.push(steeredUserRow(runId), consumingAnswer("Steered answer"));
      await chat(runId, { stopReason: stopReason === "max_tokens" ? "length" : undefined });
      await expect(result).resolves.toEqual({ stopReason });
      expect(textChunks(sessionUpdate)).toEqual(chunks);
    },
  );

  it("leaves a steer lookup interrupted by a disconnect to reconnect recovery", async () => {
    const messages: Record<string, unknown>[] = [];
    let interrupted = false;
    const h = createPromptScenario({
      request: (method, params) => {
        if (method === "chat.history" && params?.sessionKey === DEFAULT_SESSION_KEY) {
          if (!interrupted) {
            interrupted = true;
            h.agent.handleGatewayDisconnect("closed");
            throw new Error("gateway closed (1006): closed");
          }
          return { sessionId: "session-id", messages };
        }
        return method === "agent.wait" ? { status: "ok" } : {};
      },
    });
    const { result, runId, settlement } = await h.active();
    messages.push(steeredUserRow(runId), consumingAnswer("Steered answer"));
    await h.chat(runId);
    await nextEventLoopTurn();
    expect(settlement).not.toHaveBeenCalled();
    h.agent.handleGatewayReconnect();
    await expect(result).resolves.toEqual({ stopReason: "end_turn" });
    expect(textChunks(h.sessionUpdate)).toEqual(["session-1:Steered answer"]);
  });

  it("ends visibly when a follow started by reconnect recovery fails its wait", async () => {
    const messages: Record<string, unknown>[] = [];
    let followUpRunId = "";
    const h = createPromptScenario({
      request: (method, params) => {
        if (method === "chat.history" && params?.sessionKey === DEFAULT_SESSION_KEY) {
          return { sessionId: "session-id", messages };
        }
        if (method === "agent.wait" && params?.runId === followUpRunId) {
          return { status: "ok" };
        }
        if (method === "agent.wait" && params?.runId === "run-a") {
          throw new Error("agent run was not found");
        }
        return {};
      },
    });
    const { result, runId } = await h.active();
    followUpRunId = runId;
    messages.push(steeredUserRow(runId));
    h.agent.handleGatewayDisconnect("closed");
    h.agent.handleGatewayReconnect();
    await expect(result).resolves.toEqual({ stopReason: "end_turn" });
    expect(textChunks(h.sessionUpdate)).toEqual([
      "session-1:[OpenClaw interruption] Full reply recovery unavailable (wait-failed). Check the session history.",
    ]);
  });

  it("cancels a steered follow-up while the consuming run is still active", async () => {
    const messages: Record<string, unknown>[] = [];
    const h = createPromptScenario({
      request: (method, params) =>
        method === "chat.history" && params?.sessionKey === DEFAULT_SESSION_KEY
          ? { sessionId: "session-id", messages }
          : method === "agent.wait"
            ? new Promise<never>(() => {})
            : {},
    });
    const { result, runId } = await h.active();
    messages.push(steeredUserRow(runId));
    await h.chat(runId);
    await nextEventLoopTurn();
    await h.agent.cancel({ sessionId: "session-1" });
    await expect(result).resolves.toEqual({ stopReason: "cancelled" });
  });

  it("settles a steered follow-up from another ACP session through its own wait", async () => {
    const messages: Record<string, unknown>[] = [];
    const consumingWait = createDeferred<Record<string, unknown>>();
    const { chat, active, sessionUpdate } = createPromptScenario({
      sessions: ["session-1", "session-2"],
      request: (method, params) =>
        method === "chat.history" && params?.sessionKey === DEFAULT_SESSION_KEY
          ? { sessionId: "session-id", messages }
          : method === "agent.wait"
            ? consumingWait.promise
            : {},
    });
    const consuming = await active("session-1");
    const followUp = await active("session-2");
    messages.push(steeredUserRow(followUp.runId, consuming.runId));
    await chat(followUp.runId);
    messages.push(consumingAnswer("Steered answer", consuming.runId));
    await chat(consuming.runId, {
      message: { content: [{ type: "text", text: "Steered answer" }] },
    });
    await expect(consuming.result).resolves.toEqual({ stopReason: "end_turn" });
    await nextEventLoopTurn();
    expect(followUp.settlement).not.toHaveBeenCalled();
    consumingWait.resolve({ status: "ok" });
    await expect(followUp.result).resolves.toEqual({ stopReason: "end_turn" });
    expect(textChunks(sessionUpdate)).toEqual(
      expect.arrayContaining(["session-1:Steered answer", "session-2:Steered answer"]),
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
