/** @vitest-environment node */
import { PROTOCOL_VERSION } from "@openclaw/gateway-client/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as remoteIngress from "../app/remote-ingress.ts";
import * as nodes from "../lib/nodes/index.ts";
import { gatewaySuccessFrame } from "../test-helpers/gateway-frames.test-support.ts";
import { buildBrowserGatewayConnectPlan } from "./gateway-connect-plan.ts";
import { useHandshakeHarness } from "./gateway-handshake.test-support.ts";
import { getLatestWebSocket, MockWebSocket, wsInstances } from "./gateway-socket.test-support.ts";
import { GatewayBrowserClient } from "./gateway.ts";

useHandshakeHarness();
const url = "ws://127.0.0.1:18789";
let preconnect: NonNullable<ReturnType<typeof GatewayBrowserClient.preconnect>>;

beforeEach(() => {
  vi.spyOn(nodes, "loadOrCreateDeviceIdentity").mockResolvedValue({
    deviceId: "preconnect-device",
    privateKey: "unused-private-key",
    publicKey: "synthetic-public-key",
  });
  vi.spyOn(nodes, "signDevicePayload").mockResolvedValue("synthetic-signature");
  preconnect = GatewayBrowserClient.preconnect(url)!;
});

afterEach(() => preconnect.client.stop());

function challenge(nonce = "first-challenge") {
  const socket = getLatestWebSocket();
  socket.emitOpen();
  socket.emitConnectChallenge({ nonce, ts: 1_800_000_000_000 });
  return socket;
}

it("opens without auth work and adopts the canonical owner once on the same socket", async () => {
  const socket = challenge();
  socket.emitMessage({ type: "event", event: "sessions.changed", payload: {}, seq: 1 });
  await vi.advanceTimersByTimeAsync(0);
  expect(socket.sent).toEqual([]);
  expect(nodes.loadOrCreateDeviceIdentity).not.toHaveBeenCalled();
  expect(nodes.signDevicePayload).not.toHaveBeenCalled();

  const onHello = vi.fn();
  const onEvent = vi.fn();
  const client = preconnect.adopt({
    url,
    token: "canonical-token",
    instanceId: "owner",
    onHello,
    onEvent,
  });
  expect(client).toBe(preconnect.client);
  await vi.advanceTimersByTimeAsync(0);
  expect(wsInstances).toHaveLength(1);
  expect(socket.sent).toHaveLength(1);
  const connect = JSON.parse(socket.sent[0] ?? "{}");
  expect(connect).toMatchObject({
    method: "connect",
    params: {
      auth: { token: "canonical-token" },
      client: { instanceId: "owner" },
      device: { nonce: "first-challenge" },
    },
  });
  expect(nodes.loadOrCreateDeviceIdentity).toHaveBeenCalledOnce();
  expect(nodes.signDevicePayload).toHaveBeenCalledOnce();
  expect(onHello).not.toHaveBeenCalled();
  expect(onEvent).not.toHaveBeenCalled();
  socket.emitMessage(
    gatewaySuccessFrame(connect.id, { type: "hello-ok", protocol: PROTOCOL_VERSION }),
  );
  await vi.advanceTimersByTimeAsync(0);
  socket.emitMessage({ type: "event", event: "presence", payload: [], seq: 2 });
  expect(onHello).toHaveBeenCalledOnce();
  expect(onEvent).toHaveBeenCalledOnce();
  expect(preconnect.adopt({ url, token: "replacement-token" })).toBeNull();
  expect(nodes.signDevicePayload).toHaveBeenCalledOnce();
});

it.each(["stop", "different URL", "different client", "native authorization"])(
  "cannot authenticate after %s retires the preconnection",
  async (retirement) => {
    const socket = challenge();
    const nativeConnectAuth = vi.fn();
    if (retirement === "stop") {
      preconnect.client.stop();
    }
    expect(
      preconnect.adopt({
        url: retirement === "different URL" ? "ws://other.example" : url,
        clientName: retirement === "different client" ? "openclaw-ios" : undefined,
        nativeConnectAuth: retirement === "native authorization" ? nativeConnectAuth : undefined,
        token: "canonical-token",
      }),
    ).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.sent).toEqual([]);
    expect(socket.readyState).toBe(3);
    expect(nativeConnectAuth).not.toHaveBeenCalled();
    expect(nodes.loadOrCreateDeviceIdentity).not.toHaveBeenCalled();
    expect(nodes.signDevicePayload).not.toHaveBeenCalled();
  },
);

it("retains protocol retry and signs only the replacement socket's challenge", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0);
  const retired = challenge();
  await vi.advanceTimersByTimeAsync(64_999);
  expect(retired.lastClose).toBeNull();
  await vi.advanceTimersByTimeAsync(1);
  expect(retired.lastClose?.reason).toBe("connect timeout");
  await vi.advanceTimersByTimeAsync(800);
  const replacement = challenge("replacement-challenge");
  expect(wsInstances).toHaveLength(2);
  expect(preconnect.adopt({ url, token: "canonical-token" })).toBe(preconnect.client);
  await vi.advanceTimersByTimeAsync(0);
  expect(retired.sent).toEqual([]);
  expect(replacement.sent).toHaveLength(1);
  expect(JSON.parse(replacement.sent[0] ?? "{}")).toMatchObject({
    params: { device: { nonce: "replacement-challenge" } },
  });
  expect(nodes.loadOrCreateDeviceIdentity).toHaveBeenCalledOnce();
  expect(nodes.signDevicePayload).toHaveBeenCalledOnce();
});

it("retires a constructor failure so the application can create its ordinary client", async () => {
  preconnect.client.stop();
  vi.stubGlobal("WebSocket", function BrokenWebSocket() {
    throw new Error("synthetic socket construction failure");
  });
  preconnect = GatewayBrowserClient.preconnect(url)!;
  expect(preconnect.adopt({ url, token: "canonical-token" })).toBeNull();
  vi.stubGlobal("WebSocket", MockWebSocket);
  const onClose = vi.fn();
  const fallback = new GatewayBrowserClient({ url, token: "canonical-token", onClose });
  try {
    fallback.start();
    const socket = challenge();
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.sent).toHaveLength(1);
    expect(nodes.signDevicePayload).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
  } finally {
    fallback.stop();
  }
});

it("leaves remote ingress with its ordinary admission owner", () => {
  preconnect.client.stop();
  vi.spyOn(remoteIngress, "isRemoteControlUiIngress").mockReturnValue(true);
  expect(GatewayBrowserClient.preconnect(url)).toBeUndefined();
  expect(wsInstances).toHaveLength(1);
  expect(nodes.loadOrCreateDeviceIdentity).not.toHaveBeenCalled();
});

it("passes the connection signal to identity loading and abandons it when the connection stops", async () => {
  vi.mocked(nodes.loadOrCreateDeviceIdentity).mockImplementation(
    (signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal?.reason), { once: true });
      }),
  );
  const socket = challenge();
  expect(preconnect.adopt({ url, token: "canonical-token" })).toBe(preconnect.client);
  await vi.advanceTimersByTimeAsync(0);
  expect(nodes.loadOrCreateDeviceIdentity).toHaveBeenCalledOnce();
  const signal = vi.mocked(nodes.loadOrCreateDeviceIdentity).mock.calls[0]?.[0];
  expect(signal).toBeInstanceOf(AbortSignal);
  expect(signal?.aborted).toBe(false);

  preconnect.client.stop();
  await vi.advanceTimersByTimeAsync(0);
  expect(signal?.aborted).toBe(true);
  expect(socket.sent).toEqual([]);
  expect(nodes.signDevicePayload).not.toHaveBeenCalled();
});

describe("buildBrowserGatewayConnectPlan identity loading", () => {
  const plan = (signal: AbortSignal) =>
    buildBrowserGatewayConnectPlan({
      opts: { url, token: "canonical-token" },
      nonce: "plan-challenge",
      challengeTs: 1_800_000_000_000,
      generation: 1,
      serverCapabilities: [],
      signal,
      remoteIngress: false,
      pendingDeviceTokenRetry: false,
    });

  it("forwards its signal and rejects when identity loading fails after abort", async () => {
    const controller = new AbortController();
    const abortError = new DOMException("connection closed", "AbortError");
    vi.mocked(nodes.loadOrCreateDeviceIdentity).mockImplementation(async (signal) => {
      controller.abort(abortError);
      throw signal?.reason;
    });
    await expect(plan(controller.signal)).rejects.toBe(abortError);
    expect(nodes.loadOrCreateDeviceIdentity).toHaveBeenCalledWith(controller.signal);
    expect(nodes.signDevicePayload).not.toHaveBeenCalled();
  });

  it("continues without a device identity when loading fails without abort", async () => {
    const controller = new AbortController();
    vi.mocked(nodes.loadOrCreateDeviceIdentity).mockRejectedValue(
      new Error("synthetic identity failure"),
    );
    const result = await plan(controller.signal);
    expect(nodes.loadOrCreateDeviceIdentity).toHaveBeenCalledWith(controller.signal);
    expect(result.deviceIdentity).toBeNull();
    expect(result.params.device).toBeUndefined();
    expect(nodes.signDevicePayload).not.toHaveBeenCalled();
  });
});
