import { setImmediate as nextEventLoopTurn } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import {
  activate,
  controlOptions,
  createControlFixture,
  type ControlOwner,
} from "./client-control-fixture.test-support.js";
import {
  closeTalkClientGatewayControlSession,
  createTalkClientGatewayControlOwner,
} from "./client-gateway-control.js";
import { sessionTarget, controlContext } from "./client-gateway-control.test-support.js";
import { cleanupTalkConnection } from "./session-registry.js";

describe("Talk client Gateway control teardown", () => {
  it.each([false, true])(
    "recovers complete text but not a continuing turn (continuation: %s)",
    async (continuation) => {
      const text = continuation
        ? "I am still checking the details."
        : "The complete report includes these details. ".repeat(220);
      const appendConsultAnswer = vi.fn(async () => undefined);
      const { owner } = createControlFixture({
        voiceSessionId: "voice-answer",
        connId: "conn-answer",
        appendConsultAnswer,
      });
      await activate(owner);
      const message = Object.assign(
        makeAgentAssistantMessage({ content: [{ type: "text", text }] }),
        { endTurn: continuation ? false : undefined },
      );
      const prepare = owner.prepareClientConsultTranscript({ runId: "consult", sessionId: "chat" });
      const prepared = prepare(message, text);
      if (!continuation) {
        expect(prepared).toHaveProperty("display", false);
        owner.recordClientTranscript(text);
      }
      await owner.close();
      if (continuation) {
        expect(appendConsultAnswer).not.toHaveBeenCalled();
        expect(prepare(message, text)).toHaveProperty("display", false);
        const final = prepare(
          makeAgentAssistantMessage({ content: [{ type: "text", text: "The complete answer." }] }),
          "The complete answer.",
        );
        expect(final).not.toHaveProperty("display", false);
        expect(final.content).toEqual([{ type: "text", text: "The complete answer." }]);
      } else {
        expect(appendConsultAnswer).toHaveBeenCalledExactlyOnceWith({
          runId: "consult",
          sessionId: "chat",
          message,
        });
      }
    },
  );
  it("preserves ambiguous identical consult answers after one spoken transcript", async () => {
    const recovered: string[] = [];
    const { owner } = createControlFixture({
      voiceSessionId: "voice-identical",
      connId: "conn-identical",
      appendConsultAnswer: async ({ runId }) => {
        recovered.push(runId);
      },
    });
    await activate(owner);
    const text = "The requested file was saved.";
    for (const runId of ["first", "second"]) {
      const prepare = owner.prepareClientConsultTranscript({ runId, sessionId: "chat" });
      expect(
        prepare(makeAgentAssistantMessage({ content: [{ type: "text", text }] }), text),
      ).toHaveProperty("display", false);
    }
    owner.recordClientTranscript(text);
    await owner.close();
    expect(recovered).toEqual(["first", "second"]);
  });
  it.each(["close", "disconnect", "provider-close"] as const)(
    "detaches accepted tool-call consults on %s without aborting them",
    async (ending) => {
      const result = createDeferred<{ text: string }>();
      const started = createDeferred();
      let acceptedSignal: AbortSignal | undefined;
      const runToolAgentConsult = vi.fn(async (_args: unknown, signal: AbortSignal) => {
        acceptedSignal = signal;
        started.resolve();
        signal.addEventListener(
          "abort",
          () => result.reject(new DOMException("aborted", "AbortError")),
          { once: true },
        );
        return await result.promise;
      });
      const { owner, bridge, closeProvider, closeLogicalSession } = createControlFixture({
        voiceSessionId: `voice-tool-detach-${ending}`,
        connId: `conn-tool-detach-${ending}`,
        runToolAgentConsult,
        runAgentConsult: runToolAgentConsult,
      });
      owner.control.bindBridge(bridge);
      await activate(owner, closeProvider);
      owner.control.onToolCall?.({
        itemId: `item-${ending}`,
        callId: `call-${ending}`,
        name: "openclaw_agent_consult",
        args: { question: "keep running after hangup" },
      });
      try {
        await started.promise;
        if (ending === "close") {
          await owner.close();
        } else if (ending === "disconnect") {
          cleanupTalkConnection(`conn-tool-detach-${ending}`, { warn: vi.fn() });
          await vi.waitFor(() => expect(closeLogicalSession).toHaveBeenCalledOnce());
        } else {
          owner.control.onClose?.("error");
          await vi.waitFor(() => expect(closeLogicalSession).toHaveBeenCalledOnce());
        }
        expect(acceptedSignal?.aborted).toBe(false);
        expect(closeLogicalSession).toHaveBeenCalledOnce();
        if (ending !== "provider-close") {
          expect(closeProvider).toHaveBeenCalledOnce();
        }
        result.resolve({ text: "finished after hangup" });
        await nextEventLoopTurn();
        expect(bridge.submitToolResult).not.toHaveBeenCalled();
      } finally {
        result.resolve({ text: "test cleanup" });
        await owner.close();
      }
    },
  );

  it("detaches accepted provider consultations without extending admission", async () => {
    const result = createDeferred<{ text: string }>();
    const started = createDeferred();
    const providerController = new AbortController();
    let acceptedSignal: AbortSignal | undefined;
    const runAgentConsult = vi.fn(async (_args: unknown, signal: AbortSignal) => {
      acceptedSignal = signal;
      started.resolve();
      return await result.promise;
    });
    const { owner } = createControlFixture({
      voiceSessionId: "voice-delegation-detach",
      connId: "conn-delegation-detach",
      runToolAgentConsult: runAgentConsult,
      runAgentConsult,
    });
    await activate(owner);
    const accepted = owner.runAgentConsult({
      prompt: "accepted task",
      signal: providerController.signal,
    });
    try {
      await started.promise;
      await owner.close();
      expect(acceptedSignal?.aborted).toBe(false);
      await expect(owner.runAgentConsult({ prompt: "late task" })).rejects.toThrow("closed");
      expect(runAgentConsult).toHaveBeenCalledOnce();
      providerController.abort(new Error("provider cancelled accepted work"));
      expect(acceptedSignal?.aborted).toBe(true);
      result.resolve({ text: "accepted task finished" });
      await expect(accepted).resolves.toEqual({ text: "accepted task finished" });
    } finally {
      result.resolve({ text: "test cleanup" });
      await accepted;
      await owner.close();
    }
  });

  it.each([
    { transition: "disconnect", rejectProvider: false },
    { transition: "disconnect", rejectProvider: true },
    { transition: "close", rejectProvider: false },
    { transition: "replacement", rejectProvider: false },
  ] as const)(
    "joins $transition teardown (provider rejects: $rejectProvider)",
    async ({ transition, rejectProvider }) => {
      const providerGate = createEnteredGate();
      const writeStarted = createDeferred();
      const finishWrite = createDeferred();
      const failure = new Error("provider close failed");
      const closeProvider = vi.fn(async () => {
        await providerGate.hold();
        if (rejectProvider) {
          throw failure;
        }
      });
      const ownerWarn = vi.fn();
      const log = { warn: vi.fn() };
      const common = controlOptions({
        voiceSessionId: "voice-disconnect",
        connId: "conn-disconnect",
        context: controlContext(ownerWarn),
      });
      const owner = createTalkClientGatewayControlOwner({
        ...common,
        flushTranscript: async () => {
          writeStarted.resolve();
          if (transition !== "disconnect") {
            await finishWrite.promise;
          }
        },
      });
      await activate(owner, closeProvider);
      let replacement: ControlOwner | undefined;
      if (transition === "replacement") {
        replacement = createTalkClientGatewayControlOwner(common);
        await activate(replacement);
      } else if (transition === "close") {
        void owner.close();
      }
      if (transition !== "disconnect") {
        await providerGate.entered;
      }
      cleanupTalkConnection(common.connId, log);
      await providerGate.entered;
      let drained = false;
      const draining = drainGlobalSingletonLifecycleState("restart").then(() => {
        drained = true;
      });
      try {
        expect(() => owner.assertOpen()).toThrow("closed");
        await expect(owner.runAgentConsult({ prompt: "late task" })).rejects.toThrow("closed");
        await nextEventLoopTurn();
        expect(drained).toBe(false);
        if (transition === "disconnect") {
          expect(common.closeLogicalSession).not.toHaveBeenCalled();
        }
        providerGate.release();
        await writeStarted.promise;
        if (transition !== "disconnect") {
          await nextEventLoopTurn();
          expect(drained).toBe(false);
          finishWrite.resolve();
        }
        await draining;
        expect(common.closeLogicalSession).toHaveBeenCalledOnce();
        expect(common.runToolAgentConsult).not.toHaveBeenCalled();
        expect(closeProvider).toHaveBeenCalledOnce();
        if (rejectProvider) {
          expect(ownerWarn).toHaveBeenCalledWith(
            "talk disconnected Gateway control close failed: provider close failed",
          );
          await expect(owner.close()).rejects.toBe(failure);
        } else {
          expect(ownerWarn).not.toHaveBeenCalled();
        }
        expect(log.warn).not.toHaveBeenCalled();
        cleanupTalkConnection(common.connId, log);
        await nextEventLoopTurn();
        expect(closeProvider).toHaveBeenCalledOnce();
        await expect(
          closeTalkClientGatewayControlSession({
            voiceSessionId: common.voiceSessionId,
            sessionKey: sessionTarget.sessionKey,
            connId: common.connId,
          }),
        ).resolves.toBe(false);
      } finally {
        providerGate.release();
        finishWrite.resolve();
        await Promise.allSettled([owner.close(), replacement?.close(), draining]);
      }
    },
  );

  it("replaces only the physical transport while preserving the logical owner and run", async () => {
    const consult = createDeferred<{ text: string }>();
    const runStarted = createDeferred();
    let runSignal: AbortSignal | undefined;
    const runAgentConsult = vi.fn(async (_args: unknown, signal: AbortSignal) => {
      runSignal = signal;
      runStarted.resolve();
      return await consult.promise;
    });
    const {
      owner: first,
      bridge: firstBridge,
      closeProvider: closeFirst,
      options: common,
      appendTranscript,
      closeLogicalSession,
    } = createControlFixture({
      voiceSessionId: "voice-replacement",
      connId: "conn-replacement",
      runToolAgentConsult: runAgentConsult,
      runAgentConsult,
    });
    const secondBridge = { ...firstBridge, submitToolResult: vi.fn() };
    const closeSecond = vi.fn(async () => undefined);
    first.control.bindBridge(firstBridge);
    await activate(first, closeFirst);
    first.control.onTranscript?.("user", "first transport", true);
    first.control.onToolCall?.({
      itemId: "item-replacement",
      callId: "call-replacement",
      name: "openclaw_agent_consult",
      args: { question: "keep running" },
    });
    await runStarted.promise;

    const second = createTalkClientGatewayControlOwner(common);
    second.control.bindBridge(secondBridge);
    await activate(second, closeSecond);
    await vi.waitFor(() => expect(closeFirst).toHaveBeenCalledOnce());
    expect(() => first.control.bindControl?.({ sendUserMessage: vi.fn() })).toThrow("closed");
    first.control.onClose?.("completed");
    first.control.onTranscript?.("user", "stale transport", true);
    second.control.onTranscript?.("user", "second transport", true);

    expect(runSignal?.aborted).toBe(false);
    expect(closeLogicalSession).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(appendTranscript).toHaveBeenCalledTimes(2));
    const entryIds = appendTranscript.mock.calls.map(([entry]) => entry.entryId);
    expect(entryIds).toEqual([
      expect.stringMatching(/^gateway-[0-9a-f-]+-1$/),
      expect.stringMatching(/^gateway-[0-9a-f-]+-1$/),
    ]);
    expect(entryIds[0]).not.toBe(entryIds[1]);

    consult.resolve({ text: "done" });
    await vi.waitFor(() => expect(closeFirst).toHaveBeenCalledOnce());
    expect(firstBridge.submitToolResult).not.toHaveBeenCalled();
    await second.close();
    expect(() => second.control.bindBridge(secondBridge)).toThrow("closed");
    expect(closeSecond).toHaveBeenCalledOnce();
    expect(closeLogicalSession).toHaveBeenCalledOnce();
  });
});
