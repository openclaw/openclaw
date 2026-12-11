/** @vitest-environment node */
import { assert, beforeEach, describe, expect, it, vi } from "vitest";
import { startConnect, useHandshakeHarness } from "./gateway-handshake.test-support.ts";
import { readSlowCompressionHint } from "./gateway-slow-compression.ts";
import {
  getLatestWebSocket,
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
async function connect(client: GatewayBrowserClient, tickIntervalMs = 30_000) {
  const { ws, connectFrame } = await startConnect(client, "heartbeat-challenge");
  ws.emitMessage({
    type: "res",
    id: connectFrame.id,
    ok: true,
    payload: {
      type: "hello-ok",
      protocol: 4,
      auth: { role: "operator", scopes: [] },
      features: { methods: ["health"] },
      policy: { tickIntervalMs },
    },
  });
  await vi.advanceTimersByTimeAsync(0);
  return ws;
}

it("pipelines startup history subscription but holds mutations until hello", async () => {
  vi.stubGlobal("location", new URL("https://example.test/chat?startupHistoryPipeline=1"));
  const client = createClient();
  const { ws } = await startConnect(client, "startup-subscription-challenge");
  const subscribe = client.request("sessions.messages.subscribe", {
    key: "main",
    initialHistory: { limit: 80 },
  });
  const mutation = client.request("chat.send", { sessionKey: "main" });
  void subscribe.catch(() => undefined);
  void mutation.catch(() => undefined);
  const methods = ws.sent.map((data) => JSON.parse(data).method);
  expect(methods).toEqual(["connect", "sessions.messages.subscribe"]);
});

function probes(ws: MockWebSocket): { id: string; method: string; params: unknown }[] {
  return ws.sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.method === "health");
}

it.each(["unknown", "fast", "slow"])("sizes the first snapshot on the %s path", async (path) => {
  const client = createClient();
  const ws = await connect(client, 120_000);
  const respond = (method: string) => {
    const frame = ws.sent
      .map((data) => JSON.parse(data))
      .findLast((item) => item.method === method);
    ws.emitMessage({ type: "res", id: frame.id, ok: true, payload: {} });
  };
  if (path !== "unknown") {
    const clock = vi.spyOn(performance, "now").mockReturnValue(100);
    const health = client.request("health");
    clock.mockReturnValue(path === "fast" ? 200 : 3_200);
    respond("health");
    await health;
    clock.mockRestore();
  }
  let settled = false;
  const request = client
    .request(
      "sessions.messages.subscribe",
      {
        key: "main",
        initialHistory: { limit: 80 },
      },
      { timeoutMs: 30_000 },
    )
    .then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
  for (let i = 0; i < 6; i += 1) {
    await vi.advanceTimersByTimeAsync(5_000);
    ws.emitMessage({ type: "event", event: "tick", payload: {} });
  }
  expect(settled).toBe(path === "fast");
  if (!settled) {
    respond("sessions.messages.subscribe");
  }
  await request;
});

it.each(["chat.send", "chat.history", "health"])(
  "persists a slow %s response before a fresh client opens its first socket",
  async (method) => {
    const url = "wss://example.test/ws";
    const clock = vi.spyOn(performance, "now").mockReturnValue(100);
    const client = createClient({ url });
    const ws = await connect(client);
    const response = client.request(method, {});
    const id = JSON.parse(ws.sent.at(-1)!).id;
    clock.mockReturnValue(3_301);
    ws.emitMessage({ type: "res", id, ok: true, payload: {} });
    // The write must precede promise continuations and survive immediate reload.
    expect(readSlowCompressionHint(url, Date.now())).toBe(true);
    await response;
    client.stop();
    const fresh = createClient({ url });
    expect(fresh.pipelineStartupHistory).toBe(true);
    expect(createClient({ url: "wss://other.example.test/ws" }).pipelineStartupHistory).toBe(false);
    const { ws: freshSocket } = await startConnect(fresh, "slow-reload");
    void fresh
      .request("sessions.messages.subscribe", { key: "main", initialHistory: { limit: 80 } })
      .catch(() => undefined);
    void fresh.request("chat.send", { sessionKey: "main" }).catch(() => undefined);
    expect(freshSocket.sent.map((data) => JSON.parse(data).method)).toEqual([
      "connect",
      "sessions.messages.subscribe",
    ]);
    expect(new URL(getLatestWebSocket().url).searchParams.get("slowCompression")).toBe("1");
  },
);

describe("GatewayBrowserClient heartbeat recovery", () => {
  it("keeps a slow but live connection when the first probe is lost", async () => {
    const client = createClient();
    const ws = await connect(client);
    client.checkInboundSilence(true);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(probes(ws)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(12_670);
    expect(ws.lastClose).toBeNull();
    ws.emitMessage({ type: "res", id: probes(ws)[1]!.id, ok: true, payload: {} });
    expect(client.connected).toBe(true);
    expect(wsInstances).toHaveLength(1);
  });

  it("holds a new history read behind both probe windows until a frame arrives", async () => {
    const client = createClient();
    const ws = await connect(client);
    client.checkInboundSilence(true);
    const read = client.request("chat.history", { sessionKey: "main" });
    const history = () =>
      ws.sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.method === "chat.history");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(probes(ws)).toHaveLength(2);
    expect(history()).toHaveLength(0);
    ws.emitMessage({ type: "res", id: probes(ws)[1]!.id, ok: true, payload: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(history()).toHaveLength(1);
    ws.emitMessage({ type: "res", id: history()[0].id, ok: true, payload: {} });
    await read;
  });

  it("keeps the fast probe window after an idle gap and a prompt bulk response", async () => {
    const client = createClient();
    const ws = await connect(client);
    await vi.advanceTimersByTimeAsync(8_000);
    const read = client.request("chat.history", {});
    const id = JSON.parse(ws.sent.at(-1)!).id;
    ws.emitMessage({ type: "res", id, ok: true, payload: "x".repeat(8192) });
    await read;
    client.checkInboundSilence(true);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(ws.lastClose?.reason).toBe("inbound silence probe timeout");
  });

  it("caps silence after a slow health response at 55 seconds from probe start", async () => {
    const client = createClient();
    const clock = vi.spyOn(performance, "now").mockReturnValue(100);
    try {
      const ws = await connect(client);
      client.checkInboundSilence(true);
      await vi.advanceTimersByTimeAsync(9_000);
      clock.mockReturnValue(9_100);
      ws.emitMessage({ type: "res", id: probes(ws)[0]!.id, ok: true, payload: {} });
      client.checkInboundSilence(true);
      await vi.advanceTimersByTimeAsync(24_999);
      expect(probes(ws)).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(probes(ws)).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(ws.lastClose).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(ws.lastClose?.reason).toBe("inbound silence probe timeout");
    } finally {
      clock.mockRestore();
    }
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
      expect(probe.params).toEqual({ probe: false, livenessOnly: true });
      ws.emitMessage({ type: "res", id: probe.id, ok, payload: {} });
      await vi.advanceTimersByTimeAsync(59_999);
      expect(ws.lastClose).toBeNull();
      expect(probes(ws)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(probes(ws)).toHaveLength(2);
      expect(wsInstances).toHaveLength(1);
    },
  );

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
    await vi.advanceTimersByTimeAsync(14_999);
    expect(ws.lastClose).toBeNull();
    expect(probes(ws)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.lastClose).toBeNull();
    expect(probes(ws)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(30_000);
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
    // The immediate replacement spends no backoff attempt; a failing one backs off as usual.
    wsInstances[1]!.emitClose(1006, "lost connection");
    await vi.advanceTimersByTimeAsync(799);
    expect(wsInstances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(201);
    expect(wsInstances).toHaveLength(3);
  });

  it.each([
    { type: "event", event: "tick", seq: 1, payload: {} },
    { type: "res", id: "unrelated-response", ok: true, payload: {} },
  ])("accepts other inbound traffic during the probe: $type", async (frame) => {
    const client = createClient();
    const ws = await connect(client);
    await vi.advanceTimersByTimeAsync(75_000);
    expect(probes(ws)).toHaveLength(2);
    ws.emitMessage(frame);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(ws.lastClose).toBeNull();
    expect(probes(ws)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(probes(ws)).toHaveLength(3);
  });

  it("probes five seconds after an unanswered send and reconnects within fifty-one seconds", async () => {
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
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await request).toMatchObject({ code: "CLIENT_TIMEOUT", requestSent: true });
    expect(ws.lastClose).toBeNull();
    expect(probes(ws)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ws.lastClose).toEqual({ code: 4000, reason: "inbound silence probe timeout" });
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
    expect(client.needsWakeReconnect).toBe(false);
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
    // A stalled Gateway main thread has not answered the HTTP upgrade yet.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(client.needsWakeReconnect).toBe(false);

    ws.emitClose(1006, "");
    // Waiting out reconnect backoff is a valid wake reason.
    expect(client.needsWakeReconnect).toBe(true);
  });

  it.each([Number.MAX_SAFE_INTEGER, 2 ** 32 + 1])(
    "clamps the advertised heartbeat %d before probing an idle socket",
    async (advertisedTickIntervalMs) => {
      const client = createClient();

      const ws = await connect(client, advertisedTickIntervalMs);
      await vi.advanceTimersByTimeAsync(0);

      vi.setSystemTime(Date.now() + 4_294_967_293);
      client.checkInboundSilence();
      expect(probes(ws)).toHaveLength(0);
      vi.setSystemTime(Date.now() + 1);
      client.checkInboundSilence();
      expect(probes(ws)).toHaveLength(1);
      expect(ws.lastClose).toBeNull();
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
