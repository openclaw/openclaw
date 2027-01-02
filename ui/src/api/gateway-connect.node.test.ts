/** @vitest-environment node */
import { webcrypto } from "node:crypto";
import {
  GATEWAY_CLIENT_CAPS,
  MIN_CLIENT_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
} from "@openclaw/gateway-client/browser";
import { describe, expect, it, vi } from "vitest";
import * as nodes from "../lib/nodes/index.ts";
import { gatewayRunStart } from "../lib/session-run-state.ts";
import { resetWorkingProgress, resolveWorkingProgress } from "../pages/chat/chat-progress.ts";
import {
  gatewayErrorFrame,
  gatewayEventFrame,
  gatewaySuccessFrame,
} from "../test-helpers/gateway-frames.test-support.ts";
import {
  challengeConnect,
  startConnect,
  useHandshakeHarness,
} from "./gateway-handshake.test-support.ts";
import { getLatestWebSocket, wsInstances } from "./gateway-socket.test-support.ts";
import type { GatewayBrowserClient } from "./gateway.ts";

const createClient = useHandshakeHarness();

const CONTROL_UI_OPERATOR_SCOPES = [
  "operator.admin",
  "operator.read",
  "operator.write",
  "operator.approvals",
  "operator.questions",
  "operator.pairing",
] as const;

async function acceptConnect(
  { ws, connectFrame }: Awaited<ReturnType<typeof startConnect>>,
  auth: { role: string; scopes: string[] },
) {
  ws.emitMessage(
    gatewaySuccessFrame(connectFrame.id, { type: "hello-ok", protocol: PROTOCOL_VERSION, auth }),
  );
  await vi.advanceTimersByTimeAsync(0);
}

describe("GatewayBrowserClient shared-auth handshake", () => {
  let client: GatewayBrowserClient;

  it.each([-120_000, 120_000])(
    "translates Gateway starts with a %i ms browser offset",
    async (offset) => {
      const challenge = 1_800_000_000_000;
      vi.setSystemTime(challenge + offset);
      client = createClient();
      await startConnect(client);
      expect(client.toBrowserTimestamp(challenge - 75_000)).toBe(Date.now() - 75_000);
    },
  );

  it("keeps the recovered working clock until the reconnect challenge updates the offset", async ({
    onTestFinished,
  }) => {
    onTestFinished(resetWorkingProgress);
    const challenge = 1_800_000_000_000;
    vi.setSystemTime(challenge + 120_000);
    client = createClient();
    const first = await startConnect(client);
    await acceptConnect(first, { role: "operator", scopes: [] });
    const row = {
      key: "agent:main:reconnect",
      kind: "direct" as const,
      hasActiveRun: true,
      activeRunIds: ["live"],
      activeRunStart: { runId: "live", startedAt: challenge - 75_000 },
    };
    const elapsed = () => {
      const start = gatewayRunStart(row.key, null, row, { client });
      return (
        Date.now() - resolveWorkingProgress(row.key, null, null, [], [], [], null, start).startedAt
      );
    };
    const before = elapsed();
    first.ws.emitClose(1006, "disconnected");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(getLatestWebSocket()).not.toBe(first.ws);
    const connecting = elapsed();
    const next = await challengeConnect(client, "reconnected");
    await acceptConnect(next, { role: "operator", scopes: [] });
    expect(client.toBrowserTimestamp(challenge)).toBe(Date.now());
    expect([before, connecting, elapsed()]).toEqual([75_000, 77_000, 77_000]);
  });

  it("publishes a cold hello and releases held requests while catalog code is still loading", async () => {
    const loading = Promise.withResolvers<void>();
    vi.doMock("./gateway-hello-feature-catalog.ts", async (original) => {
      await loading.promise;
      return original();
    });
    try {
      const onHello = vi.fn(() => getLatestWebSocket().sent.length);
      client = createClient({ onHello });
      const first = await startConnect(client);
      const held = client.request("sessions.list").catch(() => undefined);
      first.ws.emitMessage(
        gatewaySuccessFrame(first.connectFrame.id, {
          type: "hello-ok",
          protocol: PROTOCOL_VERSION,
          features: { methods: ["sessions.list"], events: [], catalogRevision: "a".repeat(43) },
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(onHello).toHaveReturnedWith(1);
      expect(first.ws.sent.map((frame) => JSON.parse(frame).method)).toEqual([
        "connect",
        "sessions.list",
      ]);
      first.ws.emitClose(1006, "disconnected");
      await held;
      await vi.advanceTimersByTimeAsync(2_000);
      const legacy = await challengeConnect(client, "legacy-while-loading");
      await acceptConnect(legacy, { role: "operator", scopes: [] });
      expect(onHello).toHaveBeenCalledTimes(2);
      loading.resolve();
      await vi.dynamicImportSettled();
      legacy.ws.emitClose(1006, "disconnected");
      await vi.advanceTimersByTimeAsync(2_000);
      const next = await challengeConnect(client, "after-legacy");
      expect(
        next.connectFrame.params.caps?.filter((cap) => cap.startsWith("hello-feature-catalog-v1")),
      ).toEqual(["hello-feature-catalog-v1"]);
    } finally {
      loading.resolve();
      vi.doUnmock("./gateway-hello-feature-catalog.ts");
    }
  });

  it("retries an unusable compact hello without negotiation after the catalog import failed", async () => {
    // mock-isolation: The catalog import itself must fail before any exports are available.
    vi.doMock("./gateway-hello-feature-catalog.ts", () => {
      throw new Error("catalog chunk unavailable");
    });
    try {
      const onHello = vi.fn();
      client = createClient({ onHello });
      const first = await startConnect(client);
      const cap = "hello-feature-catalog-v1";
      expect(first.connectFrame.params.caps).toContain(cap);
      await vi.dynamicImportSettled();
      first.ws.emitMessage(
        gatewaySuccessFrame(first.connectFrame.id, {
          type: "hello-ok",
          protocol: PROTOCOL_VERSION,
          features: {
            methods: [],
            events: [],
            catalogRevision: "a".repeat(43),
            catalogUnchanged: true,
          },
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(onHello).not.toHaveBeenCalled();
      first.ws.emitClose(4008, "connect failed");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(wsInstances).toHaveLength(2);
      const next = await challengeConnect(client, "full-retry");
      expect(next.connectFrame.params.caps?.filter((value) => value.startsWith(cap))).toEqual([]);
      await acceptConnect(next, { role: "operator", scopes: ["operator.read"] });
      expect(onHello).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock("./gateway-hello-feature-catalog.ts");
    }
  });

  it("retires live hello before native cancellation starts a replacement", async () => {
    const observed = vi.fn();
    client = createClient({
      onConnecting: () => observed(client.hello, client.auth),
      nativeConnectAuth: async ({ nonce, signedAt, signal }) => {
        signal?.addEventListener("abort", () => client.start(), { once: true });
        return {
          client: { id: "openclaw-macos", mode: "ui", platform: "darwin", version: "test" },
          scopes: ["operator.read"],
          auth: { deviceToken: "native-device-token" },
          device: { id: "native-device", publicKey: "test", signature: "test", nonce, signedAt },
        };
      },
    });
    const first = await startConnect(client);
    await acceptConnect(first, { role: "operator", scopes: ["operator.read"] });
    expect(client.auth).not.toBeNull();
    first.ws.emitClose(1006, "disconnected");
    expect(observed).toHaveBeenCalledTimes(2);
    expect(observed).toHaveBeenLastCalledWith(null, null);
  });

  it("restores a compact catalog before onHello and retries a bad acknowledgment without opting in", async () => {
    const cap = "hello-feature-catalog-v1";
    const revision = "a".repeat(43);
    const features = { methods: ["chat.history"], events: ["chat"], catalogRevision: revision };
    const onHello = vi.fn();
    const onClose = vi.fn();
    client = createClient({ onHello, onClose });
    type Connection = Awaited<ReturnType<typeof startConnect>>;
    const auth = { role: "operator", scopes: ["operator.read"] };
    const reply = async (
      connection: Connection,
      catalog: NonNullable<GatewayBrowserClient["hello"]>["features"],
      maxPayload: number,
    ) => {
      connection.ws.emitMessage(
        gatewaySuccessFrame(connection.connectFrame.id, {
          type: "hello-ok",
          protocol: PROTOCOL_VERSION,
          auth,
          features: catalog,
          snapshot: { authMode: "token" },
          policy: { maxPayload },
        }),
      );
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(0);
    };
    const reconnect = async (nonce: string) => {
      await vi.advanceTimersByTimeAsync(2_000);
      return challengeConnect(client, nonce);
    };
    await import("./gateway-hello-feature-catalog.ts");
    const first = await startConnect(client);
    expect(first.connectFrame.params.caps).toContain(cap);
    await reply(first, features, 100);
    first.ws.emitClose(1006, "disconnected");

    const compact = {
      methods: [],
      events: [],
      catalogUnchanged: true as const,
      catalogRevision: revision,
    };
    const second = await reconnect("catalog-match");
    expect(second.connectFrame.params.caps).toContain(`${cap}:${revision}`);
    await reply(second, compact, 200);
    expect(onHello).toHaveBeenLastCalledWith(
      expect.objectContaining({
        features,
        auth,
        snapshot: { authMode: "token" },
        policy: { maxPayload: 200 },
      }),
    );
    expect(client.hello?.features).toEqual(features);
    second.ws.emitClose(1006, "disconnected");

    const third = await reconnect("catalog-mismatch");
    expect(third.connectFrame.params.caps).toContain(`${cap}:${revision}`);
    await reply(third, { ...compact, catalogRevision: "b".repeat(43) }, 300);
    expect(onHello).toHaveBeenCalledTimes(2);
    expect(client.hello).toBeNull();
    expect(third.ws.readyState).toBe(3);
    third.ws.emitClose(4008, "connect failed");
    expect(onClose).toHaveBeenLastCalledWith(expect.objectContaining({ willRetry: true }));

    const fourth = await reconnect("catalog-legacy-fallback");
    expect(fourth.connectFrame.params.caps?.filter((item) => item.startsWith(cap))).toEqual([]);
    const legacy = { methods: ["sessions.list"], events: ["tick"] };
    await reply(fourth, legacy, 400);
    expect(onHello).toHaveBeenCalledTimes(3);
    expect(client.hello?.features).toEqual(legacy);
    fourth.ws.emitClose(1006, "disconnected");
    const fifth = await reconnect("catalog-remains-disabled");
    expect(fifth.connectFrame.params.caps?.filter((item) => item.startsWith(cap))).toEqual([]);
    await reply(fifth, compact, 500);
    expect(fifth.ws.readyState).toBe(3);
    fifth.ws.emitClose(4008, "Gateway omitted an unrequested hello catalog");
    expect(onClose).toHaveBeenLastCalledWith(expect.objectContaining({ willRetry: false }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(wsInstances).toHaveLength(5);
  });

  it("finishes a slow Control UI handshake on the original socket", async () => {
    const onHello = vi.fn();
    client = createClient({ clientName: "openclaw-control-ui", onHello });
    client.start();
    const ws = getLatestWebSocket();
    await vi.advanceTimersByTimeAsync(62_250);
    expect(ws.lastClose).toBeNull();
    ws.emitOpen();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(ws.lastClose).toBeNull();
    ws.emitConnectChallenge({ nonce: "slow", ts: Date.now() });
    await client.connectSent;
    expect(ws.sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(ws.lastClose).toBeNull();
    ws.emitMessage(
      gatewaySuccessFrame(JSON.parse(ws.sent[0]!).id, {
        type: "hello-ok",
        protocol: PROTOCOL_VERSION,
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(onHello).toHaveBeenCalledOnce();
    expect(wsInstances).toHaveLength(1);
  });

  it.each([
    { clientName: "openclaw-control-ui", native: false, deadline: 65_000 },
    { clientName: "openclaw-ios", native: false, deadline: 30_000 },
    { clientName: "openclaw-control-ui", native: true, deadline: 30_000 },
  ] as const)(
    "bounds the challenge wait for $clientName with native auth $native",
    async ({ clientName, native, deadline }) => {
      client = createClient({ clientName, nativeConnectAuth: native ? vi.fn() : undefined });
      client.start();
      const ws = getLatestWebSocket();
      ws.emitOpen();
      await vi.advanceTimersByTimeAsync(deadline - 1);
      expect(ws.lastClose).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(ws.lastClose?.reason).toBe("connect challenge timeout");
    },
  );

  it("reconnects quickly after hello, then backs off until another hello", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    client = createClient();
    const first = await startConnect(client);
    const auth = { role: "operator", scopes: ["operator.read"] };
    await acceptConnect(first, auth);
    first.ws.emitClose(1006, "connection lost");
    await vi.advanceTimersByTimeAsync(49);
    expect(wsInstances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(wsInstances).toHaveLength(2);
    for (const delay of [800, 1_360]) {
      const { ws } = await challengeConnect(client, `interrupted-${delay}`);
      ws.emitClose(1006, "handshake interrupted");
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(getLatestWebSocket()).toBe(ws);
      await vi.advanceTimersByTimeAsync(1);
      expect(getLatestWebSocket()).not.toBe(ws);
    }
    const recovered = await challengeConnect(client, "recovered");
    await acceptConnect(recovered, auth);
    recovered.ws.emitClose(1006, "connection lost");
    await vi.advanceTimersByTimeAsync(49);
    expect(wsInstances).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(wsInstances).toHaveLength(5);
  });

  it("retries after an error-only opening when native close throws", async () => {
    const onClose = vi.fn();
    const onReconnectScheduled = vi.fn();
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    client = createClient({ clientName: "openclaw-control-ui", onClose, onReconnectScheduled });
    client.start();
    const ws = getLatestWebSocket();
    const close = vi.spyOn(ws, "close").mockImplementationOnce(() => {
      throw new Error("native close failed");
    });
    for (const handler of ws.handlers.error) {
      handler();
    }

    try {
      await vi.advanceTimersByTimeAsync(65_000);
    } finally {
      close.mockRestore();
    }
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onReconnectScheduled).toHaveBeenCalledExactlyOnceWith(800);
    await vi.advanceTimersByTimeAsync(799);
    expect(wsInstances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(wsInstances).toHaveLength(2);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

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

    ws1.emitMessage(
      gatewayErrorFrame(connect.id, {
        code: "INVALID_REQUEST",
        message: "Versions differ",
        details,
      }),
    );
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

  it.each(["rejected", "expired", "silent"])(
    "waits on the exact pairing request and handles a %s waiter",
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
      ws.emitMessage(
        gatewayErrorFrame(connectFrame.id, {
          code: "NOT_PAIRED",
          message: "pairing required",
          details: {
            code: "PAIRING_REQUIRED",
            requestId: "request-first",
            deviceId,
            waitForResolution: true,
            ...(decision !== "expired" ? { tickIntervalMs: 30_000 } : {}),
            pauseReconnect: false,
          },
        }),
      );
      await vi.advanceTimersByTimeAsync(30_000);
      if (decision !== "expired") {
        ws.emitMessage({ type: "event", event: "tick", payload: { ts: Date.now() } });
      }
      client.checkInboundSilence(true);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(ws.readyState).toBe(1);
      expect(wsInstances).toHaveLength(1);
      expect(onClose).toHaveBeenLastCalledWith(expect.objectContaining({ willRetry: true }));

      if (decision === "silent") {
        await vi.advanceTimersByTimeAsync(31_000);
        expect(wsInstances).toHaveLength(2);
        client.stop();
        return;
      }

      const resolve = (requestId: string, resolvedDeviceId = deviceId) =>
        ws.emitMessage(
          gatewayEventFrame("device.pair.resolved", {
            requestId,
            deviceId: resolvedDeviceId,
            decision,
            ts: Date.now(),
          }),
        );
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
      GATEWAY_CLIENT_CAPS.APPROVAL_REVIEW_EVIDENCE,
      GATEWAY_CLIENT_CAPS.TEMPLATE_GREETING_PENDING,
      GATEWAY_CLIENT_CAPS.TEMPLATE_SCRIPTS,
      GATEWAY_CLIENT_CAPS.TERMINAL_OFFSET_SEQ,
      GATEWAY_CLIENT_CAPS.TERMINAL_SESSION_METADATA,
      GATEWAY_CLIENT_CAPS.TERMINAL_UPLOAD_PATH_STYLE,
      GATEWAY_CLIENT_CAPS.TOOL_EVENTS,
      GATEWAY_CLIENT_CAPS.COMPACT_TOOL_EVENTS,
      "google-live-interactions-webrtc",
      GATEWAY_CLIENT_CAPS.CHAT_ONLY_ASSISTANT_TEXT,
      GATEWAY_CLIENT_CAPS.CHAT_QUEUE_STATUS,
      "chat-history-compact-delta-v1",
      GATEWAY_CLIENT_CAPS.HELLO_HEALTH_ON_DEMAND,
      GATEWAY_CLIENT_CAPS.HEALTH_SUMMARY,
      GATEWAY_CLIENT_CAPS.HELLO_PRESENCE_SELF,
      GATEWAY_CLIENT_CAPS.SECRET_STORE_OWNER,
      GATEWAY_CLIENT_CAPS.SESSION_SCOPED_EVENTS,
      GATEWAY_CLIENT_CAPS.SESSION_FILE_STAT_RETRY,
      GATEWAY_CLIENT_CAPS.SESSION_EDITOR_ATTACHMENT_WARNINGS,
      GATEWAY_CLIENT_CAPS.SESSION_EDITOR_INLINE_VIDEO,
      GATEWAY_CLIENT_CAPS.PERSONAL_SESSION_PINS,
      GATEWAY_CLIENT_CAPS.PRESENCE_DELTAS,
      GATEWAY_CLIENT_CAPS.SESSION_SEARCH_MATCH_LINES,
      GATEWAY_CLIENT_CAPS.SESSION_ROW_DELTAS,
      GATEWAY_CLIENT_CAPS.SESSION_EVENT_FIELD_REFS,
      GATEWAY_CLIENT_CAPS.ROSTER_MESSAGE_BODIES_OPTIONAL,
      GATEWAY_CLIENT_CAPS.INLINE_WIDGETS,
      GATEWAY_CLIENT_CAPS.INVITE_PENDING_PROFILES,
      GATEWAY_CLIENT_CAPS.MODEL_LISTING_TTL,
      GATEWAY_CLIENT_CAPS.MODEL_SELECTION_POLICY,
      GATEWAY_CLIENT_CAPS.MODEL_WAIT_STATUS,
      GATEWAY_CLIENT_CAPS.LONG_OPERATION_RECEIPTS,
      GATEWAY_CLIENT_CAPS.OPTIONAL_AUTH_ACCOUNT_NAME,
      GATEWAY_CLIENT_CAPS.QUESTION_FORM_MESSAGE,
      GATEWAY_CLIENT_CAPS.QUESTION_REQUESTER_SESSION,
      GATEWAY_CLIENT_CAPS.UI_AGENT_GITHUB_SETTINGS,
      GATEWAY_CLIENT_CAPS.UI_COMMANDS,
      GATEWAY_CLIENT_CAPS.ULTRAFAST,
      GATEWAY_CLIENT_CAPS.UPDATE_HOST_INSTALL,
      GATEWAY_CLIENT_CAPS.USAGE_REFRESHING,
      GATEWAY_CLIENT_CAPS.HELLO_FEATURE_CATALOG,
    ]);
    expect(connectFrame.params?.scopes).toEqual([...CONTROL_UI_OPERATOR_SCOPES]);
  });

  it("still receives full tool events from a Gateway that ignores the compact opt-in", async () => {
    const onEvent = vi.fn();
    const connection = await startConnect(createClient({ onEvent }));
    expect(connection.connectFrame.params.caps).toContain(GATEWAY_CLIENT_CAPS.COMPACT_TOOL_EVENTS);
    await acceptConnect(connection, { role: "operator", scopes: ["operator.read"] });
    const frame = {
      type: "event",
      event: "agent",
      seq: 1,
      payload: {
        sessionKey: "agent:main:main",
        stream: "tool",
        data: { phase: "update", partialResult: { text: "full output" } },
      },
    };
    connection.ws.emitMessage(frame);
    expect(onEvent).toHaveBeenCalledWith(frame);
  });

  it("does not advertise compact progress from browser-copilot", async () => {
    const { connectFrame } = await startConnect(
      createClient({ clientName: "openclaw-browser-copilot" }),
    );
    expect(connectFrame.params.client.id).toBe("openclaw-browser-copilot");
    expect(connectFrame.params.caps).not.toContain(GATEWAY_CLIENT_CAPS.COMPACT_TOOL_EVENTS);
  });

  it("keeps compact events but omits inline video in a native dashboard", async () => {
    Object.assign(window, { __OPENCLAW_NATIVE_WEB_CHROME__: true });
    const { connectFrame } = await startConnect(createClient());
    expect(connectFrame.params.caps).toContain(GATEWAY_CLIENT_CAPS.COMPACT_TOOL_EVENTS);
    expect(connectFrame.params.caps).not.toContain(GATEWAY_CLIENT_CAPS.SESSION_EDITOR_INLINE_VIDEO);
  });

  it.each(["ios", "android"])(
    "does not advertise browser-only capabilities from native %s",
    async (platform) => {
      Object.assign(window, {
        __OPENCLAW_NATIVE_EMBED__: { platform, formFactor: "phone" },
      });
      const { connectFrame } = await startConnect(createClient({ token: "shared-auth-token" }));

      expect(connectFrame.params.caps).not.toContain(GATEWAY_CLIENT_CAPS.COMPACT_TOOL_EVENTS);
      expect(connectFrame.params.caps).not.toContain(
        GATEWAY_CLIENT_CAPS.SESSION_EDITOR_INLINE_VIDEO,
      );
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
    expect(connectFrame.params.caps).toContain(GATEWAY_CLIENT_CAPS.UPDATE_HOST_INSTALL);
    expect(connectFrame.params.caps).not.toContain(GATEWAY_CLIENT_CAPS.COMPACT_TOOL_EVENTS);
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
});
