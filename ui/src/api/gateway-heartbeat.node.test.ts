/** @vitest-environment node */
import { assert, beforeEach, describe, expect, it, vi } from "vitest";
import { startConnect, useHandshakeHarness } from "./gateway-handshake.test-support.ts";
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

function probes(ws: MockWebSocket): { id: string; method: string; params: unknown }[] {
  return ws.sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.method === "health");
}

describe("GatewayBrowserClient heartbeat recovery", () => {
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
      expect(probe.params).toEqual({ probe: false });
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
  ])("keeps probing when unrelated inbound traffic arrives: $type", async (frame) => {
    const client = createClient();
    const ws = await connect(client);
    await vi.advanceTimersByTimeAsync(62_500);
    expect(probes(ws)).toHaveLength(1);
    ws.emitMessage(frame);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(probes(ws)).toHaveLength(2);
    expect(ws.lastClose).toBeNull();
    ws.emitMessage({ type: "res", id: "not-a-probe", ok: true, payload: {} });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ws.lastClose).toEqual({ code: 4000, reason: "inbound silence probe timeout" });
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
    expect(wsInstances).toHaveLength(1);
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

  it("recovers an unanswered send even while gateway events keep arriving", async () => {
    const client = createClient();
    const ws = await connect(client);
    const list = client.request("sessions.list", {});
    const listId = JSON.parse(ws.sent.at(-1)!).id;
    const send = client
      .request(
        "chat.send",
        { sessionKey: "main", message: "hello", idempotencyKey: "once" },
        { timeoutMs: 10_000 },
      )
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(500);
    ws.emitMessage({ type: "res", id: listId, ok: true, payload: {} });
    await list;
    for (let seq = 1; seq <= 15; seq++) {
      await vi.advanceTimersByTimeAsync(2_000);
      ws.emitMessage({ type: "event", event: "tick", seq, payload: {} });
    }
    expect(await send).toMatchObject({ code: "CLIENT_TIMEOUT", requestSent: true });
    expect(probes(ws)).toHaveLength(2);
    expect(ws.lastClose).toEqual({ code: 4000, reason: "inbound silence probe timeout" });
    expect(wsInstances).toHaveLength(2);
  });

  it("retires a probe on a fresh round trip, not a delayed reply to the original send", async () => {
    const client = createClient();
    const ws = await connect(client);
    const send = client.request("chat.send", {
      sessionKey: "main",
      message: "hello",
      idempotencyKey: "once",
    });
    const sendId = JSON.parse(ws.sent.at(-1)!).id;
    await vi.advanceTimersByTimeAsync(7_000);
    expect(probes(ws)).toHaveLength(1);
    ws.emitMessage({ type: "res", id: sendId, ok: true, payload: {} });
    await send;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(probes(ws)).toHaveLength(2);

    const list = client.request("sessions.list", {});
    ws.emitMessage({ type: "res", id: JSON.parse(ws.sent.at(-1)!).id, ok: true, payload: {} });
    await list;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(ws.lastClose).toBeNull();
    expect(wsInstances).toHaveLength(1);
  });

  it("keeps probing when a post-probe reply leaves a newer send unanswered", async () => {
    const client = createClient();
    const ws = await connect(client);
    client.checkInboundSilence(true);
    const list = client.request("sessions.list", {});
    const listId = JSON.parse(ws.sent.at(-1)!).id;
    const send = client
      .request("chat.send", { sessionKey: "main", message: "hello", idempotencyKey: "once" })
      .catch((error: unknown) => error);
    ws.emitMessage({ type: "res", id: listId, ok: true, payload: {} });
    await list;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(probes(ws)).toHaveLength(2);
    expect(ws.lastClose).toEqual({ code: 4000, reason: "inbound silence probe timeout" });
    await send;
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
    // A stalled Gateway main thread has not answered the HTTP upgrade yet.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(client.needsWakeReconnect).toBe(false);

    ws.emitClose(1006, "");
    // Waiting out reconnect backoff is a valid wake reason.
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
