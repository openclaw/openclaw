/** @vitest-environment node */
import { webcrypto } from "node:crypto";
import {
  GATEWAY_CLIENT_CAPS,
  MIN_CLIENT_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
} from "@openclaw/gateway-client/browser";
import { describe, expect, it, vi } from "vitest";
import * as nodes from "../lib/nodes/index.ts";
import * as connectPlanOwner from "./gateway-connect-plan.ts";
import { startConnect, useHandshakeHarness } from "./gateway-handshake.test-support.ts";
import { getLatestWebSocket, MockWebSocket, wsInstances } from "./gateway-socket.test-support.ts";
import type {
  GatewayBrowserClient,
  GatewayBrowserClientOptions,
  GatewayHelloOk,
} from "./gateway.ts";

const createClient = useHandshakeHarness();

const CONTROL_UI_OPERATOR_SCOPES = [
  "operator.admin",
  "operator.read",
  "operator.write",
  "operator.approvals",
  "operator.questions",
  "operator.pairing",
] as const;

const nativeConnectAuth: NonNullable<GatewayBrowserClientOptions["nativeConnectAuth"]> = async ({
  nonce,
  signedAt,
}) => ({
  client: {
    id: "openclaw-ios",
    version: "test",
    mode: "ui",
    platform: "iOS",
  },
  scopes: ["operator.read", "operator.write"],
  auth: {},
  expectedHelloAuth: {
    method: "tailscale",
    recoveryScope: "tailscale-account-a",
  },
  device: {
    id: "native-device",
    publicKey: "synthetic-public-key",
    signature: "synthetic-signature",
    nonce,
    signedAt,
  },
});

async function acceptConnect(
  { ws, connectFrame }: Awaited<ReturnType<typeof startConnect>>,
  auth: { role: string; scopes: string[] },
) {
  ws.emitMessage({
    type: "res",
    id: connectFrame.id,
    ok: true,
    payload: { type: "hello-ok", protocol: PROTOCOL_VERSION, auth },
  });
  await vi.advanceTimersByTimeAsync(0);
}

function emitNativeHello(
  ws: MockWebSocket,
  id: string,
  auth: Partial<NonNullable<GatewayHelloOk["auth"]>>,
  bootId?: string,
) {
  ws.emitMessage({
    type: "res",
    id,
    ok: true,
    payload: {
      type: "hello-ok",
      protocol: PROTOCOL_VERSION,
      ...(bootId ? { server: { bootId } } : {}),
      auth: { role: "operator", scopes: [], ...auth },
    },
  });
}

describe("GatewayBrowserClient shared-auth handshake", () => {
  let client: GatewayBrowserClient;

  it.each([
    ["access-record-inactive", false],
    ["profile-invalidated", false],
    ["policy-check-failed", false],
    ["future-cause", false],
    ["policy-unavailable", true],
    ["plugin-lifetime-retired", true],
  ] as const)(
    "handles post-hello access close %s without a reconnect loop",
    async (cause, retry) => {
      vi.spyOn(Math, "random").mockReturnValue(0);
      const onClose = vi.fn();
      const connection = await startConnect(createClient({ onClose }));
      await acceptConnect(connection, { role: "operator", scopes: ["operator.read"] });
      connection.ws.emitClose(
        4001,
        `Gateway access stopped [access-cause=${cause}]; synthetic guidance`,
      );
      expect(onClose).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 4001,
          willRetry: retry,
          error: expect.objectContaining({
            details: {
              code: "OPERATOR_ACCESS_DENIED",
              accessCause: cause === "future-cause" ? "policy-check-failed" : cause,
            },
          }),
        }),
      );
      await vi.advanceTimersByTimeAsync(29_999);
      expect(wsInstances).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(wsInstances).toHaveLength(retry ? 2 : 1);
    },
  );

  it.each([
    { code: "PROTOCOL_MISMATCH" },
    { minProtocol: PROTOCOL_VERSION + 1, maxProtocol: PROTOCOL_VERSION + 2 },
    { minProtocol: 1, maxProtocol: MIN_CLIENT_PROTOCOL_VERSION - 1 },
    { expectedProtocol: PROTOCOL_VERSION + 1 },
  ])("does not auto-reconnect on an incompatible protocol: %j", async (details) => {
    const { ws: ws1, connectFrame: connect } = await startConnect(
      createClient({ token: "shared-auth-token" }),
    );

    ws1.emitMessage({
      type: "res",
      id: connect.id,
      ok: false,
      error: {
        code: "INVALID_REQUEST",
        message: "Versions differ",
        details,
      },
    });
    await vi.waitFor(() => expect(ws1.readyState).toBe(3), { interval: 1, timeout: 50 });
    ws1.emitClose(4008, "connect failed");

    await vi.advanceTimersByTimeAsync(30_000);
    expect(wsInstances).toHaveLength(1);
  });

  it("releases cached view work after connect is sent, before hello", async () => {
    client = createClient({ url: "ws://scopes.example.test" });
    client.start();
    const ws = getLatestWebSocket();
    const dispatch = vi.fn(() => {
      expect(JSON.parse(ws.sent.at(-1) ?? "{}").method).toBe("connect");
      expect(client?.hello).toBeNull();
    });
    const dispatched = client.initialConnectSent.then(dispatch);
    ws.emitOpen();
    await vi.advanceTimersByTimeAsync(0);
    expect(dispatch).not.toHaveBeenCalled();
    ws.emitConnectChallenge({ nonce: "handshake-challenge", ts: 1_800_000_000_000 });
    await dispatched;
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("does not strand cached view work when the connection stops before dispatch", async () => {
    client = createClient({ url: "ws://scopes.example.test" });
    client.start();
    const dispatch = vi.fn();
    void client.initialConnectSent.then(dispatch);
    client.stop();
    await client.initialConnectSent;
    expect(dispatch).toHaveBeenCalledOnce();
    expect(getLatestWebSocket().sent).toEqual([]);
  });

  it("publishes negotiated scopes without a device token and retires them on disconnect", async () => {
    client = createClient({ url: "ws://scopes.example.test" });
    const { ws, connectFrame } = await startConnect(client);
    const auth = { role: "operator", scopes: ["operator.sessions.read"] };
    await acceptConnect({ ws, connectFrame }, auth);
    expect(client.auth).toEqual(auth);
    ws.emitClose(1006, "disconnected");
    expect(client.auth).toBeNull();
    await vi.advanceTimersByTimeAsync(1_000);
    const next = await startConnect(client);
    await acceptConnect(next, { role: "operator", scopes: ["operator.admin"] });
    expect(client.auth?.scopes).toEqual(["operator.admin"]);
    client.stop();
    expect(client.auth).toBeNull();
  });

  it.each(["rejected", "expired"])(
    "waits on the exact pairing request and stops reconnecting when %s",
    async (decision) => {
      vi.stubGlobal("crypto", webcrypto);
      const key = Buffer.alloc(32).toString("base64url");
      vi.spyOn(nodes, "loadOrCreateDeviceIdentity").mockResolvedValue({
        deviceId: "waiting-browser",
        privateKey: key,
        publicKey: key,
      });
      vi.spyOn(nodes, "signDevicePayload").mockResolvedValue("signature");
      const onClose = vi.fn();
      client = createClient({ url: "ws://pairing.example.test", onClose });
      const { ws, connectFrame } = await startConnect(client);
      const deviceId = connectFrame.params.device?.id;
      expect(deviceId).toBe("waiting-browser");
      ws.emitMessage({
        type: "res",
        id: connectFrame.id,
        ok: false,
        error: {
          code: "NOT_PAIRED",
          message: "pairing required",
          details: {
            code: "PAIRING_REQUIRED",
            requestId: "request-first",
            deviceId,
            waitForResolution: true,
            pauseReconnect: false,
          },
        },
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ws.readyState).toBe(1);
      expect(wsInstances).toHaveLength(1);
      expect(onClose).toHaveBeenLastCalledWith(expect.objectContaining({ willRetry: true }));

      const resolve = (requestId: string, resolvedDeviceId = deviceId) =>
        ws.emitMessage({
          type: "event",
          event: "device.pair.resolved",
          payload: { requestId, deviceId: resolvedDeviceId, decision, ts: Date.now() },
        });
      resolve("another-request");
      resolve("request-first", "another-device");
      expect(ws.readyState).toBe(1);
      resolve("request-first");
      expect(ws.readyState).toBe(3);
      ws.emitClose(1008, `pairing ${decision}`);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(wsInstances).toHaveLength(1);
      expect(client.needsWakeReconnect).toBe(false);
      expect(client.needsReachabilityReconnect).toBe(false);
      expect(onClose).toHaveBeenLastCalledWith(
        expect.objectContaining({
          willRetry: false,
          error: expect.objectContaining({
            details: expect.objectContaining({
              code: decision === "rejected" ? "PAIRING_REJECTED" : "PAIRING_EXPIRED",
            }),
          }),
        }),
      );

      client.stop();
      await startConnect(client);
      expect(wsInstances).toHaveLength(2);
    },
  );

  it("requests full control ui operator scopes with explicit shared auth", async () => {
    client = createClient({
      url: "ws://127.0.0.1:18789",
      token: "shared-auth-token",
      clientBuildId: "build-a",
      includeSessionMessageBodies: true,
    });

    const { connectFrame } = await startConnect(client);

    expect(connectFrame.method).toBe("connect");
    expect(connectFrame.params?.minProtocol).toBe(MIN_CLIENT_PROTOCOL_VERSION);
    expect(connectFrame.params?.maxProtocol).toBe(PROTOCOL_VERSION);
    expect(connectFrame.params?.client.buildId).toBe("build-a");
    expect(connectFrame.params?.includeSessionMessageBodies).toBe(true);
    expect(connectFrame.params?.caps).toEqual([
      GATEWAY_CLIENT_CAPS.AGENT_KIND,
      GATEWAY_CLIENT_CAPS.APPROVALS,
      GATEWAY_CLIENT_CAPS.TERMINAL_OFFSET_SEQ,
      GATEWAY_CLIENT_CAPS.TERMINAL_SESSION_METADATA,
      GATEWAY_CLIENT_CAPS.TERMINAL_UPLOAD_PATH_STYLE,
      GATEWAY_CLIENT_CAPS.TOOL_EVENTS,
      GATEWAY_CLIENT_CAPS.CHAT_ONLY_ASSISTANT_TEXT,
      GATEWAY_CLIENT_CAPS.CHAT_QUEUE_STATUS,
      GATEWAY_CLIENT_CAPS.HELLO_HEALTH_ON_DEMAND,
      GATEWAY_CLIENT_CAPS.HEALTH_SUMMARY,
      GATEWAY_CLIENT_CAPS.HELLO_PRESENCE_SELF,
      GATEWAY_CLIENT_CAPS.SESSION_SCOPED_EVENTS,
      GATEWAY_CLIENT_CAPS.PERSONAL_SESSION_PINS,
      GATEWAY_CLIENT_CAPS.PRESENCE_DELTAS,
      GATEWAY_CLIENT_CAPS.SESSION_SEARCH_MATCH_LINES,
      GATEWAY_CLIENT_CAPS.SESSION_ROW_DELTAS,
      GATEWAY_CLIENT_CAPS.SESSION_EVENT_FIELD_REFS,
      GATEWAY_CLIENT_CAPS.ROSTER_MESSAGE_BODIES_OPTIONAL,
      GATEWAY_CLIENT_CAPS.INLINE_WIDGETS,
      GATEWAY_CLIENT_CAPS.MODEL_SELECTION_POLICY,
      GATEWAY_CLIENT_CAPS.MODEL_WAIT_STATUS,
      GATEWAY_CLIENT_CAPS.QUESTION_FORM_MESSAGE,
      GATEWAY_CLIENT_CAPS.UI_AGENT_GITHUB_SETTINGS,
      GATEWAY_CLIENT_CAPS.UI_COMMANDS,
      GATEWAY_CLIENT_CAPS.ULTRAFAST,
      GATEWAY_CLIENT_CAPS.USAGE_REFRESHING,
    ]);
    expect(connectFrame.params?.scopes).toEqual([...CONTROL_UI_OPERATOR_SCOPES]);
  });

  it.each(["ios", "android"])(
    "does not offer agent UI commands from native %s",
    async (platform) => {
      Object.assign(window, {
        __OPENCLAW_NATIVE_EMBED__: { platform, formFactor: "phone" },
      });
      const { connectFrame } = await startConnect(createClient({ token: "shared-auth-token" }));

      expect(connectFrame.params.caps).not.toContain(GATEWAY_CLIENT_CAPS.UI_COMMANDS);
      expect(connectFrame.params.caps).not.toContain(GATEWAY_CLIENT_CAPS.UI_AGENT_GITHUB_SETTINGS);
    },
  );

  it("requests search match lines but not browser roster deltas with native auth", async () => {
    client = createClient({
      url: "ws://127.0.0.1:18789",
      includeSessionMessageBodies: true,
      nativeConnectAuth: async ({ nonce, signedAt }) => ({
        client: { id: "openclaw-macos", mode: "ui", platform: "darwin", version: "test" },
        scopes: ["operator.read"],
        auth: { deviceToken: "native-device-token" },
        device: { id: "native-device", publicKey: "test", signature: "test", nonce, signedAt },
      }),
    });
    const { connectFrame } = await startConnect(client);
    expect(connectFrame.params.caps).toContain(GATEWAY_CLIENT_CAPS.SESSION_SEARCH_MATCH_LINES);
    expect(connectFrame.params.caps).not.toContain(GATEWAY_CLIENT_CAPS.SESSION_ROW_DELTAS);
    expect(connectFrame.params.caps).not.toContain(GATEWAY_CLIENT_CAPS.SESSION_EVENT_FIELD_REFS);
    expect(connectFrame.params.caps).not.toContain(
      GATEWAY_CLIENT_CAPS.ROSTER_MESSAGE_BODIES_OPTIONAL,
    );
    expect(connectFrame.params).not.toHaveProperty("includeSessionMessageBodies");
    expect(connectFrame.params.client.id).toBe("openclaw-macos");
    expect(connectFrame.params.auth).toEqual({ deviceToken: "native-device-token" });
  });

  it.each([
    { retryAfterMs: 500, draw: 0.25, delayMs: 525 },
    { retryAfterMs: 500, draw: 0.75, delayMs: 575 },
    { retryAfterMs: 90_000, draw: 0.5, delayMs: 2_200 },
  ])("spreads bounded startup retries across tabs: %j", async ({ retryAfterMs, draw, delayMs }) => {
    vi.spyOn(Math, "random").mockReturnValue(draw);
    const onClose = vi.fn();
    const onReconnectScheduled = vi.fn();
    client = createClient({
      url: "ws://127.0.0.1:18789",
      token: "shared-auth-token",
      onClose,
      onReconnectScheduled,
    });
    const { ws, connectFrame } = await startConnect(client);
    const error = {
      code: "UNAVAILABLE",
      message: "gateway starting; retry shortly",
      details: { reason: "startup-sidecars" },
      retryable: true,
      retryAfterMs,
    };
    ws.emitMessage({ type: "res", id: connectFrame.id, ok: false, error });
    await vi.advanceTimersByTimeAsync(0);
    expect(ws.lastClose).toEqual({ code: 4013, reason: "gateway starting" });
    ws.emitClose(4013, "gateway starting");
    expect(onClose).toHaveBeenCalledWith({
      code: 4013,
      reason: "gateway starting",
      error,
      willRetry: true,
    });
    expect(onReconnectScheduled).toHaveBeenCalledExactlyOnceWith(delayMs);
    expect(wsInstances).toHaveLength(1);
    expect(client.needsWakeReconnect).toBe(false);
    expect(client.needsReachabilityReconnect).toBe(false);
    await vi.advanceTimersByTimeAsync(delayMs - 1);
    expect(wsInstances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(wsInstances).toHaveLength(2);
  });

  describe("native personal-auth admission", () => {
    it("does not let a retired device grant clear a successor's personal admission", async () => {
      const held = Promise.withResolvers<void>();
      const oldPlanReady = Promise.withResolvers<void>();
      const buildPlan = connectPlanOwner.buildBrowserGatewayConnectPlan;
      let firstPlan = true;
      vi.spyOn(connectPlanOwner, "buildBrowserGatewayConnectPlan").mockImplementation(
        async (input) => {
          const plan = await buildPlan(input);
          if (firstPlan) {
            firstPlan = false;
            oldPlanReady.resolve();
            await held.promise;
          }
          return plan;
        },
      );
      let firstChallenge = true;
      client = createClient({
        nativeConnectAuth: async (challenge) => {
          const reply = await nativeConnectAuth(challenge);
          if (firstChallenge) {
            firstChallenge = false;
            return {
              ...reply,
              auth: { deviceToken: "retired-device-grant" },
              expectedHelloAuth: undefined,
            };
          }
          return reply;
        },
      });
      client.start();
      const first = getLatestWebSocket();
      first.emitOpen();
      first.emitConnectChallenge({ nonce: "old-socket", ts: 1_800_000_000_000 });
      await vi.advanceTimersByTimeAsync(0);
      await oldPlanReady.promise;
      first.emitClose(1006, "replaced");
      await vi.advanceTimersByTimeAsync(1_000);
      const { ws, connectFrame } = await startConnect(client);
      held.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(first.sent).toEqual([]);
      const listener = vi.fn();
      const remove = client.addEventListener(listener);
      const blockedRequest = client.request("gateway.info").catch(() => undefined);
      await Promise.resolve();
      expect(ws.sent.map((raw) => JSON.parse(raw).method)).toEqual(["connect"]);
      ws.emitMessage({ type: "event", event: "chat", payload: { state: "delta" }, seq: 1 });
      expect(listener).not.toHaveBeenCalled();
      emitNativeHello(ws, connectFrame.id, {
        method: "tailscale",
        recoveryScope: "tailscale-account-a",
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(client.connected).toBe(true);
      expect(client.recoveryScope).toBe("tailscale-account-a");
      await blockedRequest;
      remove();
    });

    it.each([
      ["token", "tailscale-account-a", undefined, undefined],
      ["tailscale", "tailscale-account-b", undefined, undefined],
      ["tailscale", "tailscale-account-a", "gateway-boot-a", undefined],
      ["tailscale", "tailscale-account-a", "gateway-boot-a", "cloned-gateway-boot"],
    ] as const)(
      "rejects native hello auth %s / scope %s / expected boot %s / returned boot %s before publication",
      async (method, recoveryScope, expectedGatewayId, bootId) => {
        const onHello = vi.fn();
        const onEvent = vi.fn();
        const onListenerEvent = vi.fn();
        const onRecoveryScopeChange = vi.fn();
        const onClose = vi.fn();
        client = createClient({
          url: "ws://127.0.0.1:18789",
          nativeConnectAuth: async (challenge) => ({
            ...(await nativeConnectAuth(challenge)),
            expectedGatewayId,
          }),
          onHello,
          onEvent,
          onRecoveryScopeChange,
          onClose,
        });
        const { ws, connectFrame } = await startConnect(client);
        const removeListener = client.addEventListener(onListenerEvent);
        const earlyRequest = client.request("gateway.info").catch(() => undefined);
        const earlyCatalog = client.request("talk.catalog", {}).catch(() => undefined);
        ws.emitMessage({ type: "event", event: "chat", payload: { state: "delta" }, seq: 1 });
        expect(ws.sent.map((frame) => JSON.parse(frame).method)).toEqual(["connect"]);
        expect(onEvent).not.toHaveBeenCalled();
        expect(onListenerEvent).not.toHaveBeenCalled();

        emitNativeHello(ws, connectFrame.id, { method, recoveryScope }, bootId);
        await Promise.resolve();
        await Promise.resolve();

        expect(onHello).not.toHaveBeenCalled();
        expect(onRecoveryScopeChange).not.toHaveBeenCalled();
        expect(onEvent).not.toHaveBeenCalled();
        expect(onListenerEvent).not.toHaveBeenCalled();
        expect(client.recoveryScope).toBe("");
        expect(client.recoveryScopeReady).toBe(false);
        expect(client.connected).toBe(false);
        expect(client.hello).toBeNull();
        expect(client.auth).toBeNull();
        expect(ws.lastClose).toEqual({ code: 4008, reason: "connect failed" });
        ws.emitClose(4008, "connect failed");
        await Promise.all([earlyRequest, earlyCatalog]);
        removeListener();
        expect(onClose).toHaveBeenCalledWith(expect.objectContaining({ willRetry: false }));
      },
    );

    it.each([undefined, "gateway-boot-a"])(
      "admits the expected personal identity and optional boot %s",
      async (expectedGatewayId) => {
        const onHello = vi.fn();
        const onEvent = vi.fn();
        const onListenerEvent = vi.fn();
        client = createClient({
          url: "ws://127.0.0.1:18789",
          nativeConnectAuth: async (challenge) => ({
            ...(await nativeConnectAuth(challenge)),
            expectedGatewayId,
          }),
          onHello,
          onEvent,
        });
        const { ws, connectFrame } = await startConnect(client);
        const removeListener = client.addEventListener(onListenerEvent);
        const earlyRequest = client.request("gateway.info").catch(() => undefined);
        ws.emitMessage({ type: "event", event: "chat", payload: { state: "delta" }, seq: 1 });
        expect(ws.sent.map((frame) => JSON.parse(frame).method)).toEqual(["connect"]);
        expect(onEvent).not.toHaveBeenCalled();
        expect(onListenerEvent).not.toHaveBeenCalled();

        expect(client.connected).toBe(false);
        emitNativeHello(
          ws,
          connectFrame.id,
          {
            method: "tailscale",
            recoveryScope: "tailscale-account-a",
          },
          expectedGatewayId,
        );
        await Promise.resolve();
        await Promise.resolve();

        expect(onHello).toHaveBeenCalledOnce();
        expect(client.recoveryScope).toBe("tailscale-account-a");
        ws.emitMessage({ type: "event", event: "chat", payload: { state: "delta" }, seq: 2 });
        expect(onEvent).toHaveBeenCalledOnce();
        expect(onListenerEvent).toHaveBeenCalledOnce();

        const request = client.request("gateway.info");
        const requestFrame = JSON.parse(ws.sent.at(-1) ?? "{}") as { id?: string; method?: string };
        expect(requestFrame.method).toBe("gateway.info");
        ws.emitMessage({ type: "res", id: requestFrame.id, ok: true, payload: { ready: true } });
        await expect(request).resolves.toEqual({ ready: true });
        removeListener();
        await earlyRequest;
      },
    );
  });
});
