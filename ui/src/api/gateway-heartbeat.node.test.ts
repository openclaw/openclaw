/** @vitest-environment node */
import { getGatewaySessionMessageSubscriptionCoordinator } from "@openclaw/gateway-client/browser";
import { assert, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { missingScopeErrorShape } from "../../../packages/gateway-protocol/src/schema/error-codes.js";
import { downloadBrowserDocument } from "../components/browser/browser-client.ts";
import { requestDevicePairJoinSetup } from "../lib/device-pair-setup.ts";
import { requestSessionPatch } from "../lib/sessions/session-requests.ts";
import { bindUiTimeouts, resolveUiRequestTimeoutMs } from "../lib/ui-timeouts.ts";
import { waitForChatResult } from "../pages/chat/talk/shared.ts";
import {
  gatewayErrorFrame,
  gatewaySuccessFrame,
} from "../test-helpers/gateway-frames.test-support.ts";
import { startConnect, useHandshakeHarness } from "./gateway-handshake.test-support.ts";
import {
  getLatestWebSocket,
  HealthRespondingWebSocket,
  type MockWebSocket,
  wsInstances,
} from "./gateway-socket.test-support.ts";
import type { GatewayBrowserClient } from "./gateway.ts";

const createClient = useHandshakeHarness();
beforeEach(() => {
  vi.stubGlobal("document", {
    documentElement: { getAttribute: () => null },
    visibilityState: "visible",
  });
});
async function connect(
  client: GatewayBrowserClient,
  tickIntervalMs = 30_000,
  capabilities?: string[],
  methods = ["health"],
) {
  const { ws, connectFrame } = await startConnect(client, "heartbeat-challenge");
  ws.emitMessage(
    gatewaySuccessFrame(connectFrame.id, {
      type: "hello-ok",
      protocol: 4,
      auth: { role: "operator", scopes: [] },
      features: { methods, capabilities },
      policy: { tickIntervalMs },
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  return ws;
}

function probes(ws: MockWebSocket): { id: string; method: string; params: unknown }[] {
  return ws.sent
    .map((frame) => JSON.parse(frame))
    .filter((frame) => frame.method === "health" || frame.method === "health.ping");
}

describe("GatewayBrowserClient heartbeat recovery", () => {
  it.each([
    ["complete", 11, 2400, 0],
    ["retained cancel", 11, 2400, 0],
    ["stall", 4, 6000, 26000],
    ["cancel", 4, 6000, 26000],
    ["unconfirmed", 3, 6000, 20000],
    ["absolute", 9, 6000, 60000],
    ["expiry with ticks", 19, 3000, 60000],
    ["late parts after cancel", 2, 500, 60000],
    ["late parts after timeout", 2, 500, 60000],
    ["late final fragment after cancel", 2, 500, 60000],
    ["late final fragment after timeout", 2, 500, 60000],
    ["late reply after cancel", 2, 500, 60500],
    ["late reply after timeout", 2, 500, 60500],
  ] as const)("bounds subscription progress: %s", async (scenario, count, interval, deadline) => {
    const cap = "session-reply-parts-v1";
    const onRequestTiming = vi.fn();
    const client = createClient({ clientName: "openclaw-control-ui", onRequestTiming });
    const ws = await connect(client, 30_000, scenario === "unconfirmed" ? [] : [cap]);
    const received = vi.fn();
    const abort = new AbortController();
    const late = scenario.startsWith("late");
    const tick = { type: "event", event: "tick" };
    const timeoutMs = scenario === "expiry with ticks" ? 30_000 : late ? 1000 : undefined;
    const retainSentResultOnAbort = scenario === "retained cancel";
    const options = { signal: abort.signal, timeoutMs, retainSentResultOnAbort };
    const request = client.request("sessions.messages.subscribe", { key: "main" }, options);
    const pending = request.then(received, () => {});
    const { id } = JSON.parse(ws.sent.at(-1)!);
    const payload = "x".repeat(scenario.startsWith("late final") ? 9000 : 87_300);
    const text = JSON.stringify(gatewaySuccessFrame(id, payload));
    for (let i = 0; i < count; i++) {
      await vi.advanceTimersByTimeAsync(interval);
      expect(received).not.toHaveBeenCalled();
      expect(ws.lastClose).toBeNull();
      const offset = scenario === "stall" ? 0 : i * 8192;
      const part = [cap, id, offset, text.length, text.slice(offset, offset + 8192)];
      ws.emitMessage(scenario === "expiry with ticks" ? tick : part);
      if (late && !i) {
        void client.request("chat.send", {}).catch(() => {});
      }
      if (scenario.endsWith("cancel") && !i) {
        abort.abort();
      }
    }
    if (late) {
      await expect(request).rejects.toThrow();
      ws.emitMessage(scenario.startsWith("late reply") ? gatewaySuccessFrame(id, payload) : tick);
    }
    if (scenario === "expiry with ticks") {
      await expect(request).rejects.toMatchObject({ code: "CLIENT_TIMEOUT", requestSent: true });
      expect(ws.sent).toHaveLength(2);
    }
    if (deadline) {
      await vi.advanceTimersByTimeAsync(deadline - count * interval - 1);
      expect(ws.lastClose).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      const reason = deadline >= 60000 ? "gateway first reply" : "inbound silence probe";
      expect(ws.lastClose).toEqual({ code: 4000, reason: `${reason} timeout` });
      await vi.advanceTimersByTimeAsync(1);
      expect(wsInstances).toHaveLength(2);
      await pending;
      expect(received).not.toHaveBeenCalled();
    } else {
      await pending;
      expect(received).toHaveBeenCalledExactlyOnceWith(payload);
    }
    expect(onRequestTiming.mock.calls.filter(([timing]) => timing.id === id)).toHaveLength(1);
    expect(JSON.parse(ws.sent[0]!).params.caps).toContain(cap);
  });

  it("pings immediately, confirms silence, and keeps pinging without an advertisement after reconnect", async () => {
    const client = createClient();
    const ws = await connect(client, 30_000, [], ["health", "health.ping"]);
    client.checkInboundSilence(true);
    expect(probes(ws)).toEqual([{ type: "req", id: expect.any(String), method: "health.ping" }]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(probes(ws).map((p) => p.method)).toEqual(["health.ping", "health.ping"]);
    expect(probes(ws)[1]!.id).not.toBe(probes(ws)[0]!.id);
    ws.emitMessage({ type: "res", id: probes(ws)[1]!.id, ok: true });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(ws.lastClose).toBeNull();
    client.stop();
    const replacement = await connect(client);
    client.checkInboundSilence(true);
    expect(probes(replacement)).toEqual([
      { type: "req", id: expect.any(String), method: "health.ping" },
    ]);
  });

  const unknownPing = { code: "INVALID_REQUEST", message: "unknown method: health.ping" };
  const missingAdmin = missingScopeErrorShape({
    missingScope: "operator.admin",
    requiredScopes: ["operator.admin"],
  });
  it.each([
    { methods: ["health"], error: unknownPing },
    { methods: ["health", "health.ping"], error: unknownPing },
    { methods: ["health"], error: missingAdmin },
    { methods: ["health"], error: unknownPing, history: true },
    { methods: ["health"], error: missingAdmin, history: true },
  ])(
    "reports incompatible versions for $error.code on ping (methods: $methods, history: $history)",
    async ({ methods, error, history }) => {
      const onClose = vi.fn();
      const client = createClient({
        onClose,
        clientName: history ? "openclaw-control-ui" : undefined,
      });
      const ws = await connect(client, 30_000, [], methods);
      if (history) {
        void client
          .request("chat.history", { sessionKey: "main" }, { timeoutMs: 60_000 })
          .catch(() => {});
        await advanceWithTicks(ws, 45_000);
      } else {
        client.checkInboundSilence(true);
      }
      expect(probes(ws).map((p) => p.method)).toEqual(["health.ping"]);
      ws.emitMessage(gatewayErrorFrame(probes(ws)[0]!.id, error));
      await vi.advanceTimersByTimeAsync(0);
      expect(onClose).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          error: expect.objectContaining({
            details: expect.objectContaining({ code: "PROTOCOL_MISMATCH" }),
          }),
          willRetry: false,
        }),
      );
      expect(client.connected).toBe(false);
      client.checkInboundSilence(true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(probes(ws).map((p) => p.method)).toEqual(["health.ping"]);
      expect(wsInstances).toHaveLength(1);
      const replacement = await connect(client, 30_000, [], ["health", "health.ping"]);
      client.checkInboundSilence(true);
      expect(probes(replacement).map((p) => p.method)).toEqual(["health.ping"]);
    },
  );

  it.each([
    { code: "INVALID_REQUEST", message: "unknown method: health" },
    { code: "FORBIDDEN", message: "unknown method: health.ping" },
    { code: "UNAVAILABLE", message: "busy" },
    missingScopeErrorShape({ missingScope: "operator.read", requiredScopes: ["operator.read"] }),
    { ...missingAdmin, details: undefined },
    { ...missingAdmin, code: "UNAVAILABLE" },
    { ...missingAdmin, details: { code: "ACCESS_DENIED", missingScope: "operator.admin" } },
  ])("keeps the connection and the next ping after $code: $message", async (error) => {
    const client = createClient();
    const ws = await connect(client, 30_000, [], ["health", "health.ping"]);
    client.checkInboundSilence(true);
    ws.emitMessage(gatewayErrorFrame(probes(ws)[0]!.id, error));
    await vi.advanceTimersByTimeAsync(0);
    expect(probes(ws)).toHaveLength(1);
    expect(ws.lastClose).toBeNull();
    client.checkInboundSilence(true);
    expect(probes(ws).map((p) => p.method)).toEqual(["health.ping", "health.ping"]);
  });

  it.each([true, false])(
    "keeps an idle socket open when its silence probe answers (ok=%s)",
    async (ok) => {
      const client = createClient();
      const ws = await connect(client);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(probes(ws)).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(probes(ws)).toHaveLength(1);
      const probe = probes(ws)[0];
      assert(probe);
      expect(probe).toEqual({ type: "req", id: expect.any(String), method: "health.ping" });
      ws.emitMessage({ type: "res", id: probe.id, ok, payload: {} });
      await vi.advanceTimersByTimeAsync(59_999);
      expect(ws.lastClose).toBeNull();
      expect(probes(ws)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(probes(ws)).toHaveLength(2);
      expect(wsInstances).toHaveLength(1);
    },
  );

  it.each([0, 60_000, 65_000])(
    "keeps the probe schedule when wall time moves back at %i ms",
    async (at) => {
      const client = createClient();
      const ws = await connect(client);
      await vi.advanceTimersByTimeAsync(at);
      vi.setSystemTime(Date.now() - 3_600_000);
      await vi.advanceTimersByTimeAsync(65_000 - at);
      expect(probes(ws)).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(ws.lastClose).toBeNull();
      expect(client.needsWakeReconnect).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(ws.lastClose?.code).toBe(4000);
    },
  );

  it("keeps wake recovery when only wall time advances", async () => {
    const client = createClient();
    const ws = await connect(client);
    vi.setSystemTime(Date.now() + 3_600_000);
    expect(client.needsWakeReconnect).toBe(true);
    client.checkInboundSilence();
    expect(probes(ws)).toHaveLength(1);
  });

  it("recognizes a stale opening after a backward clock step", async () => {
    const client = createClient();
    client.start();
    vi.setSystemTime(Date.now() - 3_600_000);
    await vi.advanceTimersByTimeAsync(7_999);
    expect(client.needsReachabilityReconnect).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(client.needsReachabilityReconnect).toBe(true);
  });

  it("treats an immediate reconnect as a fresh opening that can go stale", async () => {
    const client = createClient();
    await connect(client);
    client.reconnectNow("wake");
    await vi.advanceTimersByTimeAsync(7_999);
    expect(client.needsReachabilityReconnect).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(client.needsReachabilityReconnect).toBe(true);
  });

  it("retires a silent connection and schedules reconnect without a native close event", async () => {
    const onClose = vi.fn();
    const onReconnectScheduled = vi.fn();
    const client = createClient({
      onClose,
      onReconnectScheduled,
    });
    const ws = await connect(client);
    expect(client.connected).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probes(ws)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(ws.lastClose).toBeNull();
    expect(probes(ws)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(probes(ws)).toHaveLength(2);
    expect(ws.lastClose).toBeNull();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ws.lastClose).toEqual({ code: 4000, reason: "inbound silence probe timeout" });
    expect(client.connected).toBe(false);
    expect(client.hello).toBeNull();
    expect(onClose).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        code: 4000,
        reason: "inbound silence probe timeout",
        willRetry: true,
      }),
    );
    expect(onReconnectScheduled).toHaveBeenCalledExactlyOnceWith(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(wsInstances).toHaveLength(2);
    wsInstances[1]!.emitClose(1006, "lost connection");
    await vi.advanceTimersByTimeAsync(799);
    expect(wsInstances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(201);
    expect(wsInstances).toHaveLength(3);
  });

  it.each([
    { type: "event", event: "tick", seq: 1, payload: {} },
    { type: "res", id: "unrelated-response", ok: true, payload: {} },
  ])("retires the silence probe on any current inbound frame: $type", async (frame) => {
    const client = createClient();
    const ws = await connect(client);
    await vi.advanceTimersByTimeAsync(62_500);
    expect(probes(ws)).toHaveLength(1);
    ws.emitMessage(frame);
    await vi.advanceTimersByTimeAsync(12_500);
    expect(probes(ws)).toHaveLength(1);
    expect(ws.lastClose).toBeNull();
    await vi.advanceTimersByTimeAsync(47_999);
    expect(probes(ws)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(probes(ws)).toHaveLength(2);
  });

  it("keeps a slow socket through one lost probe and allows for its measured round trip", async () => {
    const client = createClient();
    const ws = await connect(client);
    client.checkInboundSilence(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(probes(ws)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(4_500);
    ws.emitMessage({ type: "res", id: probes(ws)[1]!.id, ok: true, payload: {} });
    await vi.advanceTimersByTimeAsync(0);
    client.checkInboundSilence(true);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(probes(ws)).toHaveLength(4);
    ws.emitMessage({ type: "res", id: probes(ws)[2]!.id, ok: true, payload: {} });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(ws.lastClose).toBeNull();
    expect(client.connected).toBe(true);
  });

  it("starts probing after an unanswered send and confirms silence after its request times out", async () => {
    const client = createClient();
    const ws = await connect(client);
    await vi.advanceTimersByTimeAsync(5_001);
    const request = client
      .request("sessions.list", {}, { timeoutMs: 10_000 })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(probes(ws)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(probes(ws)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await request).toMatchObject({ code: "CLIENT_TIMEOUT", requestSent: true });
    expect(probes(ws)).toHaveLength(2);
    expect(ws.lastClose).toBeNull();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ws.lastClose).toEqual({ code: 4000, reason: "inbound silence probe timeout" });
  });

  it.each([false, true])(
    "bounds the first unanswered request through ticks and local timeout (later replies: %s)",
    async (laterReplies) => {
      const client = createClient();
      const ws = await connect(client);
      await vi.advanceTimersByTimeAsync(275);
      const original = client
        .request("chat.send", { idempotencyKey: "one-tap" }, { timeoutMs: 1_000 })
        .catch((error: unknown) => error);
      for (let i = 1; i <= 19; i++) {
        await vi.advanceTimersByTimeAsync(3_000);
        ws.emitMessage({ type: "event", event: i % 2 ? "tick" : "presence", seq: i });
        if (laterReplies) {
          const other = client.request("sessions.list", {});
          ws.emitMessage(gatewaySuccessFrame(JSON.parse(ws.sent.at(-1)!).id, {}));
          await other;
        }
      }
      expect(await original).toMatchObject({ code: "CLIENT_TIMEOUT", requestSent: true });
      await vi.advanceTimersByTimeAsync(2_999);
      expect(ws.lastClose).toBeNull();
      expect(probes(ws)).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(ws.lastClose).toEqual({ code: 4000, reason: "gateway first reply timeout" });
      await vi.advanceTimersByTimeAsync(1);
      expect(wsInstances).toHaveLength(2);
    },
  );

  it("applies the browser request deadline to a stalled session subscription", async () => {
    onTestFinished(bindUiTimeouts((key) => (key === "ui.gateway.request" ? 420 : undefined)));
    const client = createClient();
    const ws = await connect(client);
    const coordinator = getGatewaySessionMessageSubscriptionCoordinator(client);
    let failure: unknown;
    void coordinator.acquire("main").catch((error: unknown) => {
      failure = error;
    });
    expect(JSON.parse(ws.sent.at(-1)!).method).toBe("sessions.messages.subscribe");
    await vi.advanceTimersByTimeAsync(419);
    expect(failure).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(failure).toMatchObject({ code: "CLIENT_TIMEOUT", requestSent: true });
  });

  it("times a pipelined subscription from the send, without probing during the handshake", async () => {
    const client = createClient();
    client.start();
    const ws = getLatestWebSocket();
    ws.emitOpen();
    ws.emitConnectChallenge({
      nonce: "cursor",
      ts: Date.now(),
      capabilities: ["chat-cursor-subscribe-pipeline-v1"],
    });
    await client.connectSent;
    const connectFrame = JSON.parse(ws.sent.at(-1)!);
    const pending = client
      .request(
        "sessions.messages.subscribe",
        { key: "main", initialHistory: { cursor: "history" } },
        { timeoutMs: null },
      )
      .catch(() => undefined);
    expect(JSON.parse(ws.sent.at(-1)!).method).toBe("sessions.messages.subscribe");
    await vi.advanceTimersByTimeAsync(8_000);
    expect(probes(ws)).toHaveLength(0);
    expect(ws.lastClose).toBeNull();
    ws.emitMessage(
      gatewaySuccessFrame(connectFrame.id, {
        type: "hello-ok",
        protocol: 4,
        auth: { role: "operator", scopes: [] },
      }),
    );
    await vi.advanceTimersByTimeAsync(51_999);
    expect(ws.lastClose).toBeNull();
    expect(probes(ws)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.lastClose).toEqual({ code: 4000, reason: "gateway first reply timeout" });
    await pending;
  });

  it.each([20_503, 20_654])(
    "keeps the socket through a slow healthy gap (%i ms after hello)",
    async (arrival) => {
      const client = createClient();
      const ws = await connect(client);
      await vi.advanceTimersByTimeAsync(151);
      const send = client.request("chat.send", { idempotencyKey: "one-tap" }, { timeoutMs: null });
      const id = JSON.parse(ws.sent.at(-1)!).id;
      await vi.advanceTimersByTimeAsync(5_849);
      expect(probes(ws)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(probes(ws)).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(arrival - 11_000);
      ws.emitMessage({ type: "event", event: "presence", payload: {} });
      await vi.advanceTimersByTimeAsync(45);
      ws.emitMessage({ type: "res", id, ok: true, payload: { status: "started" } });
      await expect(send).resolves.toMatchObject({ status: "started" });
      await vi.advanceTimersByTimeAsync(60_010);
      expect(ws.lastClose).toBeNull();
      expect(wsInstances).toHaveLength(1);
      expect(probes(ws)).toHaveLength(2);
    },
  );

  it.each([0, -3_600_000])(
    "retains the next request's original deadline when an older reply clears the probe (shift %i)",
    async (shift) => {
      const client = createClient();
      const ws = await connect(client);
      const older = client.request("sessions.list", {});
      const olderId = JSON.parse(ws.sent.at(-1)!).id;
      await vi.advanceTimersByTimeAsync(5_250);
      expect(probes(ws)).toHaveLength(1);
      const newer = client.request("chat.send", {}, { timeoutMs: null }).catch(() => undefined);
      vi.setSystemTime(Date.now() + shift);
      await vi.advanceTimersByTimeAsync(3_000);
      ws.emitMessage({ type: "res", id: olderId, ok: true, payload: {} });
      await older;
      await vi.advanceTimersByTimeAsync(56_999);
      expect(probes(ws)).toHaveLength(1);
      expect(ws.lastClose).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(ws.lastClose).toEqual({ code: 4000, reason: "gateway first reply timeout" });
      await newer;
    },
  );

  it.each(["accepted", "error", "late response"] as const)(
    "counts a matching %s as the first reply even when no final result is pending locally",
    async (kind) => {
      const client = createClient();
      const ws = await connect(client);
      const accepted = vi.fn();
      const request = client
        .request(
          "agent",
          {},
          {
            expectFinal: true,
            timeoutMs: kind === "late response" ? 300 : null,
            onAccepted: accepted,
          },
        )
        .catch((error: unknown) => error);
      const id = JSON.parse(ws.sent.at(-1)!).id;
      await vi.advanceTimersByTimeAsync(7_000);
      expect(probes(ws)).toHaveLength(1);
      ws.emitMessage(
        kind === "error"
          ? { type: "res", id, ok: false, error: { code: "UNAVAILABLE", message: "busy" } }
          : { type: "res", id, ok: true, payload: { status: "accepted" } },
      );
      await vi.advanceTimersByTimeAsync(55_000);
      expect(ws.lastClose).toBeNull();
      expect(probes(ws)).toHaveLength(1);
      if (kind === "accepted") {
        expect(accepted).toHaveBeenCalledOnce();
        ws.emitMessage({ type: "res", id, ok: true, payload: { status: "done" } });
        expect(await request).toMatchObject({ status: "done" });
      } else {
        expect(await request).toMatchObject({
          code: kind === "error" ? "UNAVAILABLE" : "CLIENT_TIMEOUT",
        });
      }
    },
  );

  it.each([false, true])(
    "preserves the final login wait with a generic RPC deadline (receipts=%s)",
    async (receipts) => {
      onTestFinished(bindUiTimeouts((key) => (key === "ui.gateway.request" ? 30_000 : undefined)));
      const client = createClient();
      const ws = await connect(client, 30_000, receipts ? ["long-operation-receipts-v1"] : []);
      const result = client
        .request("web.login.wait", { channel: "whatsapp", timeoutMs: 180_000 })
        .catch((error: unknown) => error);
      const id = JSON.parse(ws.sent.at(-1)!).id;
      if (receipts) {
        ws.emitMessage({ type: "res", id, ok: true, payload: { status: "accepted" } });
      }
      for (let seq = 1; seq <= 8; seq++) {
        await vi.advanceTimersByTimeAsync(4_000);
        ws.emitMessage({ type: "event", event: "tick", seq });
      }
      ws.emitMessage({ type: "res", id, ok: true, payload: { connected: true } });
      expect(await result).toEqual({ connected: true });
      expect(ws.lastClose).toBeNull();
    },
  );

  it.each([
    ["ollama.pull.start", { provider: "ollama", model: "local", pullId: "op" }, null],
    ["worktrees.restore", { id: "work" }, 310_000],
    ["sessions.companion.ask", { sessionKey: "demo", question: "Are we ready?" }, 310_000],
    ["wizard.next", { sessionId: "setup" }, null],
    ["web.login.wait", { channel: "whatsapp", timeoutMs: 180_000 }, undefined],
    ["openclaw.setup.verify", {}, 150_000],
    ["openclaw.setup.welcome.start", { sessionKey: "demo" }, null],
    ["openclaw.chat", { message: "Hello" }, 190_000],
    ["openclaw.setup.activate", { provider: "local" }, null],
    ["openclaw.setup.auto", {}, null],
    [
      "sessions.dispatch",
      { key: "demo", target: { kind: "profile", profileId: "demo" } },
      undefined,
    ],
    ["sessions.move", { key: "demo", target: { kind: "gateway" } }, undefined],
    ["sessions.reclaim", { key: "demo" }, null],
    ["sessions.compact", { key: "agent:main:main" }, undefined],
    ["skills.install", { name: "example", installId: "local" }, undefined],
    ["plugins.install", { spec: "example" }, undefined],
    ["browser.request", { target: "host", method: "POST", path: "/dashboard" }, 150_000],
    [
      "browser.dashboard.request",
      { method: "POST", path: "/dashboard", body: { resume: true } },
      150_000,
    ],
    ["talk.session.close", { sessionId: "demo" }, null],
    ["agent.wait", { runId: "demo", timeoutMs: 120_000 }, undefined],
    ["question.waitAnswer", { id: "demo" }, undefined],
    ["exec.approval.waitDecision", { id: "demo" }, undefined],
    ["plugin.approval.waitDecision", { id: "demo" }, undefined],
    ["device.scopes.waitUpgrade", { requestId: "demo" }, null],
    [
      "terminal.upload",
      { sessionId: "demo", name: "example.txt", contentBase64: "YQ==" },
      undefined,
    ],
    ["update.report", { action: "submit", attemptId: "demo", previewDigest: "test" }, 105_000],
    ["agents.avatar.generate", { agentId: "main", prompt: "A lighthouse" }, 100_000],
    ["projects.add", { gitUrl: "https://example.test/team/demo.git" }, null],
    ["browser.request", { method: "POST", path: "/download" }, 150_000],
    ["browser.dashboard.request", { method: "POST", path: "/download" }, 150_000],
  ] as const)(
    "waits for the final %s result with or without negotiated receipts",
    async (method, params, timeoutMs) => {
      for (const supported of [false, true]) {
        const client = createClient();
        const ws = await connect(client, 30_000, supported ? ["long-operation-receipts-v1"] : []);
        const finished = vi.fn();
        const result = client.request(method, params, { timeoutMs }).then(
          (value) => {
            finished();
            return value;
          },
          (error: unknown) => error,
        );
        const id = JSON.parse(ws.sent.at(-1)!).id;
        if (supported) {
          ws.emitMessage({ type: "res", id, ok: true, payload: { status: "accepted" } });
        }
        for (let seq = 1; seq <= 16; seq++) {
          await vi.advanceTimersByTimeAsync(4_000);
          ws.emitMessage({
            type: "event",
            event: method === "ollama.pull.start" ? "plugin.ollama.pull.progress" : "tick",
            seq,
            payload: { pullId: "op" },
          });
        }
        if (method === "sessions.companion.ask") {
          await vi.advanceTimersByTimeAsync(11_000);
        }
        expect(ws.lastClose).toBeNull();
        expect(finished).not.toHaveBeenCalled();
        ws.emitMessage({ type: "res", id, ok: true, payload: { done: true } });
        expect(await result).toEqual({ done: true });
        client.stop();
      }
    },
  );

  describe.each(["agent.wait", "browser.request"])(
    "UI long-operation receipts for %s",
    (method) => {
      it.each(["legacy", "accepted", "missing", "missing with override"])("%s", async (receipt) => {
        const talk = method === "agent.wait";
        const key = talk ? "ui.talk.chat-reply" : "ui.browser.document-download";
        const override = receipt === "missing with override" ? 90_000 : undefined;
        onTestFinished(bindUiTimeouts((name) => (name === key ? override : undefined)));
        const client = createClient();
        const ws = await connect(
          client,
          30_000,
          receipt === "legacy" ? [] : ["long-operation-receipts-v1"],
        );
        const runId = "run-1";
        const sessionKey = "agent:main:demo";
        const url = "https://assets.example.test/report";
        const operation = talk
          ? waitForChatResult({
              client,
              runId,
              sessionKey,
              ...resolveUiRequestTimeoutMs("ui.talk.chat-reply", 120_000),
            })
          : downloadBrowserDocument(client, "tab-a", url, new AbortController().signal);
        const result = operation.catch((error: unknown) => error);
        if (talk) {
          ws.emitMessage({
            type: "event",
            event: "chat",
            payload: { runId, sessionKey, state: "final" },
          });
        }
        await vi.advanceTimersByTimeAsync(0);
        const { id, method: sentMethod, params } = JSON.parse(ws.sent.at(-1)!);
        expect(sentMethod).toBe(method);
        expect(params).toEqual(
          talk
            ? { runId, timeoutMs: override ?? 120_000 }
            : {
                method: "POST",
                path: "/download",
                body: {
                  targetId: "tab-a",
                  currentDocument: true,
                  expectedUrl: url,
                  timeoutMs: override ?? 120_000,
                },
                timeoutMs: override === undefined ? 150_000 : 120_000,
              },
        );
        if (receipt === "accepted") {
          ws.emitMessage(gatewaySuccessFrame(id, { status: "accepted" }));
        }
        const deadline = override === undefined ? 60_000 : talk ? 90_000 : 120_000;
        for (let elapsed = 3_000; elapsed < deadline; elapsed += 3_000) {
          await vi.advanceTimersByTimeAsync(3_000);
          ws.emitMessage({ type: "event", event: "tick" });
        }
        await vi.advanceTimersByTimeAsync(2_999);
        expect(ws.lastClose).toBeNull();
        await vi.advanceTimersByTimeAsync(1);
        if (receipt === "missing" || receipt === "missing with override") {
          expect(ws.lastClose).toEqual({ code: 4000, reason: "gateway first reply timeout" });
          await vi.advanceTimersByTimeAsync(1);
          expect(wsInstances).toHaveLength(2);
          await result;
          return;
        }
        await vi.advanceTimersByTimeAsync(1_000);
        expect(ws.lastClose).toBeNull();
        ws.emitMessage(
          gatewaySuccessFrame(
            id,
            talk
              ? {
                  runId,
                  status: "ok",
                  terminalReply: { disposition: "visible", text: "Complete." },
                }
              : { download: { path: "/managed/report.pdf", suggestedFilename: "Report.pdf" } },
          ),
        );
        await vi.advanceTimersByTimeAsync(500);
        expect(await result).toEqual(
          talk ? "Complete." : { path: "/managed/report.pdf", filename: "Report.pdf" },
        );
      });
    },
  );

  it("delivers an error after a long operation's acceptance", async () => {
    const client = createClient();
    const ws = await connect(client, 30_000, ["long-operation-receipts-v1"]);
    const onAccepted = vi.fn();
    const pending = client.request(
      "sessions.companion.ask",
      { sessionKey: "demo", question: "Are we ready?" },
      { timeoutMs: 310_000, onAccepted },
    );
    const id = JSON.parse(ws.sent.at(-1)!).id;
    ws.emitMessage({ type: "res", id, ok: true, payload: { status: "accepted" } });
    for (let seq = 1; seq <= 3; seq++) {
      await vi.advanceTimersByTimeAsync(25_000);
      ws.emitMessage({ type: "event", event: "tick", seq });
    }
    expect(onAccepted).toHaveBeenCalledOnce();
    expect(ws.lastClose).toBeNull();
    ws.emitMessage(gatewayErrorFrame(id, { code: "UNAVAILABLE", message: "No answer" }));
    await expect(pending).rejects.toMatchObject({ code: "UNAVAILABLE", message: "No answer" });
  });

  it.each([
    ["worktrees.restore", { id: "work" }, true],
    ["sessions.companion.ask", { sessionKey: "demo", question: "Are we ready?" }, true],
    ["agents.avatar.generate", { agentId: "main", prompt: "A lighthouse" }, true],
    ["projects.add", { gitUrl: "https://example.test/team/demo.git" }, true],
    ["projects.add", { path: "demo" }, false],
    ["update.report", { action: "preview" }, false],
    ["sessions.compact", { key: "agent:main:main", maxLines: 20 }, false],
    ["ollama.pull.start", { provider: "llmman", model: "local" }, true],
    ["browser.request", { method: "POST", path: "/download" }, true],
    ["browser.request", { method: "GET", path: "/tabs" }, false],
    ["browser.request", { method: "GET", path: "/dashboard" }, false],
    ["browser.dashboard.request", { method: "DELETE", path: "/dashboard" }, false],
    ["talk.session.close", { sessionId: "demo", discard: true }, false],
    ["agent.wait", { runId: "demo" }, false],
    ["agent.wait", { runId: "demo", timeoutMs: 30_000 }, false],
    ["question.waitAnswer", { id: "demo", timeoutMs: 5_000 }, false],
    ["talk.session.close", { sessionId: "demo", disposition: "detach" }, false],
    ["chat.send", { message: "Hello" }, false],
  ] as const)(
    "still bounds an unanswered %s request %j (negotiated: %s)",
    async (method, params, negotiated) => {
      const client = createClient();
      const ws = await connect(client, 30_000, negotiated ? ["long-operation-receipts-v1"] : []);
      const pending = client.request(method, params, { timeoutMs: null }).catch(() => undefined);
      for (let i = 0; i < 14; i++) {
        await vi.advanceTimersByTimeAsync(4_000);
        ws.emitMessage({ type: "event", event: "tick" });
      }
      await vi.advanceTimersByTimeAsync(3_999);
      expect(ws.lastClose).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(ws.lastClose).toEqual({ code: 4000, reason: "gateway first reply timeout" });
      await pending;
    },
  );

  it("bounds a detached command without a caller budget when the Gateway supports receipts", async () => {
    const client = createClient();
    const ws = await connect(client, 30_000, ["long-operation-receipts-v1"]);
    const pending = client
      .request("chat.send", {}, { detachedCommand: true })
      .catch(() => undefined);
    for (let seq = 1; seq <= 5; seq++) {
      await vi.advanceTimersByTimeAsync(10_000);
      ws.emitMessage({ type: "event", event: "tick", seq });
    }
    await vi.advanceTimersByTimeAsync(9_999);
    expect(ws.lastClose).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.lastClose).toEqual({ code: 4000, reason: "gateway first reply timeout" });
    await pending;
  });

  it.each([undefined, 90_000])(
    "uses the first-reply watchdog for a built-in archive budget but honors an explicit %s ms budget",
    async (configured) => {
      onTestFinished(
        bindUiTimeouts((key) => (key === "ui.sessions.archive" ? configured : undefined)),
      );
      const client = createClient();
      const ws = await connect(client);
      const pending = requestSessionPatch(client, "agent:main:demo", { archived: true }).catch(
        () => undefined,
      );
      expect(JSON.parse(ws.sent.at(-1)!)).toMatchObject({ method: "sessions.patch" });
      const deadline = configured ?? 60_000;
      for (let elapsed = 10_000; elapsed < deadline; elapsed += 10_000) {
        await vi.advanceTimersByTimeAsync(10_000);
        ws.emitMessage({ type: "event", event: "tick" });
      }
      await vi.advanceTimersByTimeAsync(9_999);
      expect(ws.lastClose).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(ws.lastClose).toEqual({ code: 4000, reason: "gateway first reply timeout" });
      await pending;
    },
  );

  it.each([
    ["device.pair.setupCode", undefined],
    ["device.pair.setupCode", 30_000],
    ["talk.catalog", undefined],
    ["talk.catalog", 10_000],
  ] as const)(
    "separates the short watchdog from %s's built-in budget (configured: %s)",
    async (method, override) => {
      const key = method === "talk.catalog" ? "ui.talk.catalog" : "ui.devices.pair-setup";
      onTestFinished(
        bindUiTimeouts((name) =>
          name === key ? override : name === "ui.gateway.first-reply" ? 1_000 : undefined,
        ),
      );
      const client = createClient();
      const ws = await connect(client);
      const pending = (
        method === "talk.catalog" ? client.request(method, {}) : requestDevicePairJoinSetup(client)
      ).catch(() => undefined);
      expect(JSON.parse(ws.sent.at(-1)!)).toEqual({
        type: "req",
        id: expect.any(String),
        method,
        params: method === "talk.catalog" ? {} : { includeQr: false, joinUrl: true },
      });
      const deadline = override ?? 1_000;
      let remaining = deadline;
      while (remaining > 5_000) {
        await vi.advanceTimersByTimeAsync(5_000);
        ws.emitMessage({ type: "event", event: "tick" });
        remaining -= 5_000;
      }
      await vi.advanceTimersByTimeAsync(remaining - 1);
      expect(ws.lastClose).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(ws.lastClose).toEqual({ code: 4000, reason: "gateway first reply timeout" });
      await pending;
    },
  );

  it.each(["sessions.title.prepare", "session.discussion.open"])(
    "lets %s finish a long title without postponing a later request’s shorter watchdog",
    async (method) => {
      const client = createClient();
      const ws = await connect(client);
      onTestFinished(
        bindUiTimeouts((key) =>
          key === "session-title" ? 70_000 : key === "ui.gateway.first-reply" ? 2_000 : undefined,
        ),
      );
      const title = client
        .request(
          method,
          {},
          method === "sessions.title.prepare" ? { timeoutMs: 75_000 } : undefined,
        )
        .catch(() => undefined);
      for (let tick = 0; tick < 21; tick++) {
        await vi.advanceTimersByTimeAsync(3_000);
        ws.emitMessage({ type: "event", event: "tick" });
      }
      expect(ws.lastClose).toBeNull();
      const other = client.request("sessions.list").catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(ws.lastClose).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(ws.lastClose).toEqual({ code: 4000, reason: "gateway first reply timeout" });
      await Promise.all([title, other]);
    },
  );

  async function advanceWithTicks(ws: MockWebSocket, ms: number) {
    for (let elapsed = 4_000; elapsed <= ms; elapsed += 4_000) {
      await vi.advanceTimersByTimeAsync(4_000);
      ws.emitMessage({ type: "event", event: "tick" });
    }
    await vi.advanceTimersByTimeAsync(ms % 4_000);
  }

  const builtInHistory = { timeoutMs: 30_000, defaultTimeout: true } as const;
  it.each([
    [40_000, { timeoutMs: 30_000 }, 40_000, "healthy"],
    [40_000, { timeoutMs: 30_000 }, 40_000, "one-way"],
    [90_000, { timeoutMs: 30_000 }, 90_000, "healthy"],
    [10_000, { timeoutMs: 5_000 }, 10_000, "healthy"],
    [500, { timeoutMs: 250 }, 500, "healthy"],
    [undefined, builtInHistory, 60_000, "healthy"],
    [30_000, builtInHistory, 30_000, "healthy"],
    [10_000, builtInHistory, 10_000, "healthy"],
    [10_000, builtInHistory, 10_000, "one-way"],
    [10_000, { timeoutMs: 30_000 }, 30_000, "healthy"],
    [10_000, { timeoutMs: 30_000 }, 30_000, "one-way"],
    [10_000, { timeoutMs: 0 }, 10_000, "unsent"],
    [10_000, { timeoutMs: null }, 10_000, "unbounded"],
    [10_000, { ...builtInHistory, background: true }, 10_000, "background"],
    [10_000, builtInHistory, 10_000, "nonhistory"],
  ] as const)(
    "first reply %s, request %j: at %i ms the connection is %s",
    async (watchdog, options, deadline, outcome) => {
      onTestFinished(
        bindUiTimeouts((key) => (key === "ui.gateway.first-reply" ? watchdog : undefined)),
      );
      const onEvent = vi.fn();
      const client = createClient({ clientName: "openclaw-control-ui", onEvent });
      const ws = await connect(client);
      const sessionKey = "main";
      const runId = "answer";
      const send = client.request("chat.send", { sessionKey, idempotencyKey: runId });
      ws.emitMessage(
        gatewaySuccessFrame(JSON.parse(ws.sent.at(-1)!).id, { runId, status: "started" }),
      );
      await send;
      const method = outcome === "nonhistory" ? "sessions.list" : "chat.history";
      const failed = vi.fn();
      void client.request(method, { sessionKey }, options).catch(failed);
      const rpc = options.timeoutMs;
      const beforeProbe = Math.max(0, deadline - 15_000);
      if (beforeProbe > 0) {
        await advanceWithTicks(ws, beforeProbe - 1);
        expect(probes(ws)).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1);
      } else {
        await vi.advanceTimersByTimeAsync(0);
      }
      const shouldProbe = outcome === "healthy" || outcome === "one-way";
      const sentProbes = probes(ws);
      expect.soft(sentProbes.map((p) => p.method)).toEqual(shouldProbe ? ["health.ping"] : []);
      await advanceWithTicks(ws, deadline - beforeProbe - 1);
      const rpcTimeout = expect.objectContaining({
        code: "CLIENT_TIMEOUT",
        requestSent: outcome !== "unsent",
        timeoutMs: rpc,
      });
      if (rpc !== null && rpc < deadline) {
        expect(failed).toHaveBeenCalledWith(rpcTimeout);
      } else {
        expect(failed).not.toHaveBeenCalled();
      }
      expect(ws.lastClose).toBeNull();
      if (outcome === "healthy" && sentProbes[0]) {
        ws.emitMessage(gatewaySuccessFrame(sentProbes[0].id, {}));
      }
      await vi.advanceTimersByTimeAsync(1);
      if (outcome === "one-way" || outcome === "unbounded" || outcome === "nonhistory") {
        expect(ws.lastClose).toEqual({ code: 4000, reason: "gateway first reply timeout" });
        return;
      }
      expect(ws.lastClose).toBeNull();
      if (rpc !== null && rpc > deadline) {
        await advanceWithTicks(ws, rpc - deadline - 1);
        expect(failed).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(failed).toHaveBeenCalledWith(rpcTimeout);
      expect(probes(ws)).toHaveLength(shouldProbe ? 1 : 0);
      expect(ws.lastClose).toBeNull();
      expect(wsInstances).toHaveLength(1);
      const payload = {
        sessionKey,
        runId,
        seq: 1,
        state: "delta",
        message: { role: "assistant", content: "still here" },
      };
      ws.emitMessage({ type: "event", event: "chat", payload });
      expect(onEvent).toHaveBeenLastCalledWith(expect.objectContaining({ payload }));
    },
  );

  it("keeps the shared history probe alive for later watchdogs after the first read succeeds", async () => {
    onTestFinished(
      bindUiTimeouts((key) => (key === "ui.gateway.first-reply" ? 40_000 : undefined)),
    );
    const client = createClient({ clientName: "openclaw-control-ui" });
    const ws = await connect(client);
    await vi.advanceTimersByTimeAsync(100);
    const first = client.request("chat.history", { sessionKey: "main" }, { timeoutMs: 40_000 });
    const firstId = JSON.parse(ws.sent.at(-1)!).id;
    await vi.advanceTimersByTimeAsync(400);
    const second = client
      .request("chat.history", { sessionKey: "other" }, { timeoutMs: 30_000 })
      .catch((error: unknown) => error);
    await advanceWithTicks(ws, 25_500);
    expect(probes(ws)).toHaveLength(1);
    ws.emitMessage(gatewaySuccessFrame(firstId, { messages: [] }));
    await first;
    await advanceWithTicks(ws, 14_300);
    expect(await second).toMatchObject({ code: "CLIENT_TIMEOUT" });
    ws.emitMessage(gatewaySuccessFrame(probes(ws)[0]!.id, {}));
    await vi.advanceTimersByTimeAsync(200);
    expect(ws.lastClose).toBeNull();
  });

  it.each(["responsive", "one-way", "hidden", "retry stalls"])(
    "checks a stalled history read without dropping live chat (%s)",
    async (connection) => {
      if (connection === "responsive") {
        vi.stubGlobal("WebSocket", HealthRespondingWebSocket);
      }
      const onEvent = vi.fn();
      const client = createClient({ clientName: "openclaw-control-ui", onEvent });
      const ws = await connect(client);
      const sessionKey = "main";
      const runId = "answer";
      const send = client.request("chat.send", { sessionKey, idempotencyKey: runId });
      ws.emitMessage(
        gatewaySuccessFrame(JSON.parse(ws.sent.at(-1)!).id, { runId, status: "started" }),
      );
      await send;
      await vi.advanceTimersByTimeAsync(21_000);
      const history = (timeoutMs: number) =>
        client
          .request("chat.history", { sessionKey }, { timeoutMs })
          .catch((error: unknown) => error);
      const original = history(30_000);
      const delta = (seq: number) => {
        const payload = {
          sessionKey,
          runId,
          seq,
          state: "delta",
          message: { role: "assistant", content: "x".repeat(seq) },
        };
        ws.emitMessage({ type: "event", event: "chat", payload });
        expect(onEvent).toHaveBeenLastCalledWith(expect.objectContaining({ payload }));
      };
      await advanceWithTicks(ws, 26_500);
      delta(1);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(await original).toMatchObject({ code: "CLIENT_TIMEOUT" });
      const retry = history(60_000);
      const retryId = JSON.parse(ws.sent.at(-1)!).id;
      const probesAtRetry = probes(ws).length;
      if (connection === "hidden") {
        vi.stubGlobal("document", { visibilityState: "hidden" });
      }
      await advanceWithTicks(ws, 14_500);
      const probe = probes(ws)[probesAtRetry];
      await advanceWithTicks(ws, 11_000);
      if (connection === "retry stalls") {
        assert(probe);
        expect(probe.method).toBe("health.ping");
        ws.emitMessage(gatewaySuccessFrame(probe.id, {}));
      }
      await advanceWithTicks(ws, 3_999);
      expect(ws.lastClose).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      if (connection === "one-way") {
        expect(ws.lastClose).toEqual({ code: 4000, reason: "gateway first reply timeout" });
      } else {
        expect(ws.lastClose).toBeNull();
        delta(2);
        if (connection === "retry stalls") {
          await advanceWithTicks(ws, 30_499);
          expect(ws.lastClose).toBeNull();
          await vi.advanceTimersByTimeAsync(1);
          expect(ws.lastClose?.reason).toBe("gateway first reply timeout");
          return;
        }
        ws.emitMessage(gatewaySuccessFrame(retryId, { messages: [] }));
        expect(await retry).toEqual({ messages: [] });
        expect(probes(ws).slice(probesAtRetry)).toHaveLength(connection === "hidden" ? 0 : 1);
      }
    },
  );

  it("checks overlapping pages once and keeps the next send deadline", async () => {
    const client = createClient({ clientName: "openclaw-control-ui" });
    const ws = await connect(client);
    const earlier = client.request("sessions.list", {}, { timeoutMs: null }).catch(() => undefined);
    const earlierId = JSON.parse(ws.sent.at(-1)!).id;
    const page = (sessionKey: string, signal: AbortSignal) =>
      client
        .request("chat.history", { sessionKey, cursor: "older" }, { signal })
        .catch((error: unknown) => error);
    const controller = new AbortController();
    const canceled = page("main", controller.signal);
    controller.abort();
    expect(await canceled).toBeInstanceOf(Error);
    const pending = page("side", new AbortController().signal);
    const settled = vi.fn();
    void pending.then(settled);
    await vi.advanceTimersByTimeAsync(500);
    const send = client
      .request("chat.send", {}, { timeoutMs: null })
      .catch((error: unknown) => error);
    await advanceWithTicks(ws, 52_500);
    expect(probes(ws)).toHaveLength(1);
    const [probe] = probes(ws);
    assert(probe);
    ws.emitMessage(gatewaySuccessFrame(probe.id, {}));
    await advanceWithTicks(ws, 6_999);
    ws.emitMessage(gatewaySuccessFrame(earlierId, { sessions: [] }));
    expect(await earlier).toEqual({ sessions: [] });
    await vi.advanceTimersByTimeAsync(500);
    expect(probes(ws)).toHaveLength(1);
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ code: "CLIENT_TIMEOUT" }));
    expect(ws.lastClose).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.lastClose).toEqual({ code: 4000, reason: "gateway first reply timeout" });
    expect(await send).toMatchObject({
      message: "gateway closed (4000): gateway first reply timeout",
    });
  });

  it("keeps the connection when only a background request goes unanswered", async () => {
    const client = createClient();
    const ws = await connect(client);
    const pending = client
      .request("openclawId.status", {}, { background: true, timeoutMs: 30_000 })
      .catch((error: unknown) => error);
    for (let seq = 1; seq <= 30; seq++) {
      await vi.advanceTimersByTimeAsync(3_000);
      ws.emitMessage({ type: "event", event: "tick", seq });
    }
    expect(await pending).toMatchObject({ code: "CLIENT_TIMEOUT" });
    expect(ws.lastClose).toBeNull();
  });

  it("does not give an unanswered health probe a first-reply deadline", async () => {
    const client = createClient();
    const ws = await connect(client);
    client.checkInboundSilence(true);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(probes(ws)).toHaveLength(2);
    for (let i = 0; i < 12; i++) {
      ws.emitMessage({ type: "event", event: "tick" });
      await vi.advanceTimersByTimeAsync(6_000);
    }
    expect(ws.lastClose).toBeNull();
    expect(probes(ws)).toHaveLength(2);
  });

  it("cannot clear the replacement's deadline with a response on the old socket", async () => {
    const client = createClient();
    const old = await connect(client);
    const retired = client.request("sessions.list", {}).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(2_000);
    old.emitClose(1006, "lost");
    await retired;
    await vi.advanceTimersByTimeAsync(1_000);
    const ws = await connect(client);
    const pending = client.request("chat.send", {}, { timeoutMs: null }).catch(() => undefined);
    const id = JSON.parse(ws.sent.at(-1)!).id;
    await vi.advanceTimersByTimeAsync(7_000);
    old.emitMessage({ type: "res", id, ok: true, payload: {} });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(probes(ws)).toHaveLength(2);
    ws.emitMessage({ type: "event", event: "tick" });
    await vi.advanceTimersByTimeAsync(49_999);
    expect(ws.lastClose).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.lastClose).toEqual({ code: 4000, reason: "gateway first reply timeout" });
    await pending;
    client.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not move the silence trigger to a later application request", async () => {
    const client = createClient();
    const ws = await connect(client);
    const first = client.request("chat.send", {}, { timeoutMs: null }).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(4_000);
    const second = client.request("sessions.list", {}, { timeoutMs: null }).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(probes(ws)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(ws.lastClose).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.lastClose).toEqual({ code: 4000, reason: "inbound silence probe timeout" });
    await Promise.all([first, second]);
  });

  it("does not probe early after a sent request is answered quickly", async () => {
    const client = createClient();
    const ws = await connect(client);
    await vi.advanceTimersByTimeAsync(5_000);
    const request = client.request("sessions.list", {}, { timeoutMs: 10_000 });
    const frame = JSON.parse(ws.sent.at(-1)!) as { id: string };
    await vi.advanceTimersByTimeAsync(1_000);
    ws.emitMessage({ type: "res", id: frame.id, ok: true, payload: {} });
    await expect(request).resolves.toEqual({});
    await vi.advanceTimersByTimeAsync(59_000);
    expect(probes(ws)).toEqual([]);
    expect(ws.lastClose).toBeNull();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(probes(ws)).toHaveLength(1);
  });

  it("does not probe a hidden document or reconnect when it hides during a probe", async () => {
    const visibility = document;
    Object.defineProperty(visibility, "visibilityState", { value: "hidden", writable: true });
    const client = createClient();
    const ws = await connect(client);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(probes(ws)).toEqual([]);
    expect(ws.lastClose).toBeNull();
    Object.defineProperty(visibility, "visibilityState", { value: "visible" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(probes(ws)).toHaveLength(1);
    Object.defineProperty(visibility, "visibilityState", { value: "hidden" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probes(ws)).toHaveLength(1);
    expect(ws.lastClose).toBeNull();
  });

  it("cleans up an in-flight silence probe on stop and ignores its late response", async () => {
    const client = createClient();
    const ws = await connect(client);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probes(ws)).toHaveLength(1);
    const probe = probes(ws)[0];
    assert(probe);
    client.stop();
    ws.emitMessage({ type: "res", id: probe.id, ok: true, payload: {} });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ws.lastClose).toEqual({ code: undefined, reason: undefined });
    expect(wsInstances).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retires a closed socket's probe before the replacement connection is ready", async () => {
    const client = createClient();
    const ws = await connect(client);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probes(ws)).toHaveLength(1);
    const probe = probes(ws)[0];
    assert(probe);
    ws.emitClose(1006, "lost connection");
    await vi.advanceTimersByTimeAsync(1_000);
    const replacement = await connect(client);
    ws.emitMessage({ type: "res", id: probe.id, ok: true, payload: {} });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(replacement.lastClose).toBeNull();
    expect(probes(replacement)).toEqual([]);
    expect(wsInstances).toHaveLength(2);
  });

  it("preserves a live transport through delayed application heartbeats and still detects a stale tab", async () => {
    const client = createClient();
    const ws = await connect(client, 1_000);
    const request = client.request("wizard.next", {}, { timeoutMs: null });
    void request.catch(() => undefined);
    const requestFrame = JSON.parse(ws.sent.at(-1) ?? "{}") as { id?: string };

    await vi.advanceTimersByTimeAsync(1_999);
    expect(ws.lastClose).toBeNull();
    expect(client.needsWakeReconnect).toBe(false);
    await vi.advanceTimersByTimeAsync(501);

    expect(ws.lastClose).toBeNull();
    expect(client.needsWakeReconnect).toBe(true);
    for (let round = 0; round < 3; round += 1) {
      await vi.advanceTimersByTimeAsync(round === 0 ? 2_500 : 5_000);
      expect(probes(ws)).toHaveLength(round + 1);
      ws.emitMessage({ type: "res", id: probes(ws).at(-1)!.id, ok: true, payload: {} });
    }
    expect(ws.lastClose).toBeNull();
    expect(wsInstances).toHaveLength(1);
    ws.emitMessage({ type: "event", event: "tick", seq: 1, payload: {} });
    expect(client.needsWakeReconnect).toBe(false);
    ws.emitMessage({ type: "res", id: requestFrame.id, ok: true, payload: { done: true } });
    await expect(request).resolves.toEqual({ done: true });
  });

  it("keeps an in-flight upgrade through tab wake while the Gateway is stalled", async () => {
    const client = createClient();
    client.start();
    const ws = getLatestWebSocket();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(client.needsWakeReconnect).toBe(false);

    ws.emitClose(1006, "");
    expect(client.needsWakeReconnect).toBe(true);
  });

  it.each([Number.MAX_SAFE_INTEGER, 2 ** 32 + 1])(
    "clamps the advertised heartbeat %d when deciding whether a tab is stale",
    async (advertisedTickIntervalMs) => {
      const client = createClient();

      const ws = await connect(client, advertisedTickIntervalMs);
      await vi.advanceTimersByTimeAsync(0);

      vi.setSystemTime(Date.now() + 4_294_967_293);
      expect(ws.lastClose).toBeNull();
      expect(client.needsWakeReconnect).toBe(false);
      vi.setSystemTime(Date.now() + 1);
      expect(client.needsWakeReconnect).toBe(true);
    },
  );

  it("keeps a healthy heartbeat and explicitly unbounded request alive", async () => {
    const client = createClient();
    const ws = await connect(client, 1_000);
    const request = client.request("wizard.next", {}, { timeoutMs: null });
    const requestFrame = JSON.parse(ws.sent.at(-1) ?? "{}") as { id?: string };

    for (let seq = 1; seq <= 4; seq += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      ws.emitMessage({ type: "event", event: "tick", seq, payload: {} });
    }

    expect(ws.lastClose).toBeNull();
    ws.emitMessage({ type: "res", id: requestFrame.id, ok: true, payload: { done: true } });
    await expect(request).resolves.toEqual({ done: true });
    client.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ws.lastClose).toEqual({ code: undefined, reason: undefined });
    expect(vi.getTimerCount()).toBe(0);
  });
});
