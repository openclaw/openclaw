import { beforeEach, describe, expect, it, vi } from "vitest";
import { createQaBusState } from "./bus-state.js";
import { createQaBusWaiterStore } from "./bus-waiters.js";
import {
  createQaStateBackedTransportAdapter,
  waitForQaTransportAccountReady,
  waitForQaTransportOutboundSequence,
} from "./qa-transport.js";

type State = ReturnType<typeof createQaBusState>;
let state: State;
beforeEach(() => {
  state = createQaBusState();
});
function inbound(text: string, accountId = "default", id = "alice") {
  return state.addInboundMessage({
    accountId,
    conversation: { id, kind: "direct" },
    senderId: id,
    text,
  });
}
function outbound(
  bus: State,
  text: string,
  overrides: Partial<Parameters<State["addOutboundMessage"]>[0]> = {},
) {
  return bus.addOutboundMessage({ accountId: "default", to: "dm:alice", text, ...overrides });
}
function edit(bus: State, messageId: string, text: string) {
  return bus.editMessage({ accountId: "default", messageId, text });
}

function createAdapter(
  bus: State,
  overrides: Partial<Parameters<typeof createQaStateBackedTransportAdapter>[1]> = {},
) {
  return createQaStateBackedTransportAdapter(bus, {
    id: "live",
    label: "Live",
    accountId: "sut",
    requiredPluginIds: [],
    supportedActions: [],
    sendInbound: async (input) => bus.addInboundMessage(input),
    createGatewayConfig: () => ({}),
    waitReady: async () => undefined,
    buildAgentDelivery: ({ target }) => ({
      channel: "live",
      to: target,
      replyChannel: "live",
      replyTo: target,
    }),
    handleAction: async () => undefined,
    createReportNotes: () => [],
    ...overrides,
  });
}

function waitForSequence(
  bus: State,
  input: Partial<Parameters<typeof waitForQaTransportOutboundSequence>[0]["input"]> = {},
) {
  return waitForQaTransportOutboundSequence({
    accountId: "default",
    input: {
      conversationId: "alice",
      finalSettleMs: 0,
      finalTextIncludes: "final marker",
      minimumPreviewEvents: 1,
      timeoutMs: 25,
      ...input,
    },
    readEvents: () => bus.getSnapshot().events,
  });
}

describe("waitForQaTransportAccountReady", () => {
  it("keeps channel-status probes inside the readiness deadline", async () => {
    const call = vi.fn().mockResolvedValue({ channelAccounts: {} });

    await expect(
      waitForQaTransportAccountReady({
        accountId: "sut",
        channel: "slack",
        gateway: { call },
        pollIntervalMs: Number.MAX_SAFE_INTEGER,
        timeoutMs: 5,
      }),
    ).rejects.toThrow("timed out after 5ms waiting for slack ready");

    expect(call).toHaveBeenCalledWith(
      "channels.status",
      { probe: false, timeoutMs: expect.any(Number) },
      { timeoutMs: expect.any(Number) },
    );
    const [, probe, request] = call.mock.calls[0] ?? [];
    expect(probe.timeoutMs).toBeLessThanOrEqual(5);
    expect(request.timeoutMs).toBeLessThanOrEqual(5);
  });
});

describe("createQaStateBackedTransportAdapter", () => {
  describe("outbound deadline", () => {
    const match = {
      conversation: { id: "alice", kind: "direct" as const },
      textIncludes: "Identity",
      sinceIndex: 1,
      timeoutMs: 70,
    };
    beforeEach(() => {
      vi.useFakeTimers();
      outbound(state, "Identity", { accountId: "sut" });
      return () => {
        vi.useRealTimers();
      };
    });

    it.each([
      { configured: undefined, explicit: undefined, expected: 15_000 },
      { configured: 70, explicit: undefined, expected: 70 },
      { configured: 18_000, explicit: undefined, expected: 18_000 },
      { configured: 70, explicit: 200, expected: 200 },
      { configured: 70, explicit: 0, expected: 0 },
    ])(
      "uses the transport budget, not the bus default (configured $configured, explicit $explicit)",
      async ({ configured, explicit, expected }) => {
        vi.stubEnv(
          "OPENCLAW_TIMEOUTS",
          JSON.stringify({
            "plugin.qa-lab.bus.wait": 30,
            "plugin.qa-lab.transport-condition": configured,
          }),
        );
        try {
          const started = Date.now();
          const pending = createAdapter(state).waitForOutbound({ ...match, timeoutMs: explicit });
          const result = pending.catch((error: unknown) => error);
          await vi.runAllTimersAsync();
          expect(Date.now() - started).toBe(expected);
          expect(await result).toMatchObject({
            message: expect.stringContaining(`timed out after ${expected}ms`),
          });
        } finally {
          vi.unstubAllEnvs();
        }
      },
    );

    it("finds a repeat published during send before the wait starts", async () => {
      const adapter = createAdapter(state, {
        sendInbound: async (input) => {
          const receipt = state.addInboundMessage(input);
          outbound(state, "Identity", { accountId: "sut", replyToId: receipt.id });
          return receipt;
        },
      });
      const receipt = await adapter.sendInbound({
        conversation: match.conversation,
        senderId: "alice",
        text: "/whoami",
      });
      await expect(adapter.waitForOutbound(match)).resolves.toMatchObject({
        replyToId: receipt.id,
      });
      expect(vi.getTimerCount()).toBe(0);
    });

    it("observes a fresh repeat in the last interval, ignoring earlier rows and other routes", async () => {
      const pending = createAdapter(state).waitForOutbound(match);
      await vi.advanceTimersByTimeAsync(10);
      outbound(state, "Identity", { accountId: "sut", to: "dm:bob" });
      await vi.advanceTimersByTimeAsync(59);
      const reply = outbound(state, "Identity", { accountId: "sut", timestamp: 1 });
      const result = expect(pending).resolves.toEqual(reply);
      await vi.advanceTimersByTimeAsync(1);
      await result;
    });

    it("uses publication time even when a pending long poll consumes the remaining budget", async () => {
      const longPoll = state.waitForCursorAdvance(1, 200, () => {
        vi.setSystemTime(Date.now() + 2);
        return true;
      });
      const pending = createAdapter(state).waitForOutbound(match);
      await vi.advanceTimersByTimeAsync(69);
      const reply = outbound(state, "Identity", { accountId: "sut" });
      await longPoll;
      await expect(pending).resolves.toEqual(reply);
    });

    it("times out without a publication and stops checking the bus", async () => {
      const read = vi.fn(state.getSnapshot);
      const store = createQaBusWaiterStore(read);
      const pending = createAdapter({ ...state, waitForMatch: store.waitForMatch }).waitForOutbound(
        match,
      );
      const result = expect(pending).rejects.toThrow("timed out after 70ms");
      await vi.advanceTimersByTimeAsync(70);
      await result;
      read.mockClear();
      store.settle();
      expect(read).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("cancels on bus reset", async () => {
      const pending = createAdapter(state).waitForOutbound(match);
      state.reset();
      await expect(pending).rejects.toThrow("qa-bus reset");
      expect(vi.getTimerCount()).toBe(0);
    });

    it("rejects a backdated publication when the timeout callback is delayed", async () => {
      const pending = createAdapter(state).waitForOutbound(match);
      const result = expect(pending).rejects.toThrow("timed out after 70ms");
      await vi.advanceTimersByTimeAsync(1);
      vi.setSystemTime(Date.now() + 70);
      outbound(state, "Identity", { accountId: "sut", timestamp: 1 });
      await vi.advanceTimersByTimeAsync(70);
      await result;
    });

    it("checks health while the bus stays quiet", async () => {
      const assertTransportHealthy = vi.fn();
      const pending = createAdapter(state, { assertTransportHealthy }).waitForOutbound({
        ...match,
        timeoutMs: 200,
      });
      const result = expect(pending).rejects.toThrow("transport stopped");
      assertTransportHealthy.mockImplementation(() => {
        throw new Error("transport stopped");
      });
      await vi.advanceTimersByTimeAsync(100);
      await result;
      expect(vi.getTimerCount()).toBe(0);
    });

    it("propagates transport failure instead of accepting a matching publication", async () => {
      const assertTransportHealthy = vi.fn();
      const pending = createAdapter(state, { assertTransportHealthy }).waitForOutbound(match);
      const result = expect(pending).rejects.toThrow("transport stopped");
      await vi.advanceTimersByTimeAsync(10);
      assertTransportHealthy.mockImplementation(() => {
        throw new Error("transport stopped");
      });
      outbound(state, "Identity", { accountId: "sut" });
      await vi.advanceTimersByTimeAsync(60);
      await result;
    });
  });

  it("runs transport reset before clearing shared state", async () => {
    inbound("hello");
    const resetTransport = vi.fn(() => {
      expect(state.getSnapshot().messages).toHaveLength(1);
    });
    const artifacts = [{ kind: "channel-driver-smoke" as const, path: "readiness.json" }];
    const captureArtifacts = vi.fn(async () => ({ artifacts }));
    const createRuntimePreloads = vi.fn(() => ["file:///qa-preload.mjs"]);
    const adapter = createAdapter(state, {
      prepareFlow: vi.fn(),
      resetTransport,
      captureArtifacts,
      createRuntimePreloads,
    });

    await adapter.reset();

    expect(resetTransport).toHaveBeenCalledOnce();
    expect(adapter.prepareFlow).toBeTypeOf("function");
    await expect(adapter.captureArtifacts?.({ outputDir: "/qa-output" })).resolves.toEqual({
      artifacts,
    });
    expect(captureArtifacts).toHaveBeenCalledWith({ outputDir: "/qa-output" });
    expect(adapter.createRuntimePreloads?.()).toEqual(["file:///qa-preload.mjs"]);
    expect(createRuntimePreloads).toHaveBeenCalledOnce();
    expect(state.getSnapshot().messages).toHaveLength(0);
  });

  it("adds redacted transport and bus-kind evidence to outbound timeouts", async () => {
    state.addInboundMessage(
      {
        accountId: "sut",
        conversation: { id: "private-chat-id", kind: "group" },
        senderId: "private-sender-id",
        text: "private message content",
      },
      "private-native-message-id",
    );
    const adapter = createAdapter(state, {
      describeTransportState: () =>
        "telegram observer polls=3; updates=2; filtered=1; matched=1; update kinds=[message]; terminal error=none",
    });

    const error = await adapter
      .waitForOutboundSequence?.({ finalTextIncludes: "missing final", timeoutMs: 5 })
      .catch((caught: unknown) => caught);
    const message = String(error);

    expect(message).toContain(
      "telegram observer polls=3; updates=2; filtered=1; matched=1; update kinds=[message]; terminal error=none",
    );
    expect(message).toContain("final bus-event kinds=[inbound-message]");
    expect(message).not.toMatch(
      /private-chat-id|private-sender-id|private message content|private-native-message-id/u,
    );
  });
});

describe("waitForQaTransportOutboundSequence", () => {
  it("returns preview and final edit events for one threaded message", async () => {
    state.createThread({ conversationId: "qa-room", createdBy: "alice", title: "QA thread" });
    const preview = outbound(state, "preview", {
      senderId: "openclaw",
      threadId: "42",
      to: "thread:qa-room/42",
    });
    edit(state, preview.id, "final marker");

    await expect(
      waitForSequence(state, { conversationId: "qa-room", threadId: "42", timeoutMs: 100 }),
    ).resolves.toMatchObject({
      events: [{ kind: "sent" }, { kind: "edited" }],
      final: { text: "final marker", threadId: "42" },
    });
  });

  it.each([
    { description: "before the final marker", failureBeforeFinal: true },
    { description: "after the final marker", failureBeforeFinal: false },
  ])("rejects an owned-account failure reply $description", async ({ failureBeforeFinal }) => {
    const preview = outbound(state, "owned preview");
    const addFailure = () =>
      outbound(state, "⚠️ agent failed before reply: provider rejected this request", {
        isError: true,
      });

    if (failureBeforeFinal) {
      addFailure();
    }
    edit(state, preview.id, "final marker");
    if (!failureBeforeFinal) {
      addFailure();
    }

    await expect(waitForSequence(state)).rejects.toThrow("provider rejected this request");
  });

  it("ignores stale, foreign-account, and inbound failure replies", async () => {
    outbound(state, "⚠️ agent failed before reply: stale failure", { isError: true });
    const sinceCursor = state.getSnapshot().cursor;

    outbound(state, "⚠️ agent failed before reply: foreign account failure", {
      accountId: "other",
      isError: true,
    });
    const received = inbound("⚠️ agent failed before reply: inbound failure");
    edit(state, received.id, "⚠️ agent failed before reply: edited inbound failure");
    const preview = outbound(state, "owned preview");
    edit(state, preview.id, "final marker");

    await expect(waitForSequence(state, { sinceCursor })).resolves.toMatchObject({
      events: [{ kind: "sent" }, { kind: "edited" }],
      final: { accountId: "default", direction: "outbound", id: preview.id },
    });
  });

  it("does not accept a matching preview that is deleted during final settling", async () => {
    const preview = outbound(state, "preview", { senderId: "openclaw" });
    edit(state, preview.id, "final marker");
    setTimeout(() => {
      state.deleteMessage({ accountId: "default", messageId: preview.id });
    }, 5);

    await expect(waitForSequence(state, { finalSettleMs: 20, timeoutMs: 50 })).rejects.toThrow(
      "timed out after 50ms",
    );
  });

  it("does not count an already-final send as a preview", async () => {
    outbound(state, "stale preview", { senderId: "openclaw" });
    const sinceCursor = state.getSnapshot().cursor;
    const final = outbound(state, "final marker", { senderId: "openclaw" });
    edit(state, final.id, "final marker");

    await expect(waitForSequence(state, { sinceCursor, timeoutMs: 20 })).rejects.toThrow(
      "timed out after 20ms",
    );
  });

  it("ignores foreign-account and inbound edit events when proving a final reply", async () => {
    const expected = outbound(state, "owned preview");
    edit(state, expected.id, "final marker");

    const foreign = outbound(state, "foreign preview", { accountId: "other" });
    state.editMessage({ accountId: "other", messageId: foreign.id, text: "final marker" });

    const received = inbound("inbound original");
    edit(state, received.id, "inbound preview");
    edit(state, received.id, "final marker");

    await expect(waitForSequence(state, { timeoutMs: 50 })).resolves.toMatchObject({
      events: [{ kind: "sent" }, { kind: "edited" }],
      final: { accountId: "default", direction: "outbound", id: expected.id },
    });
  });
});
