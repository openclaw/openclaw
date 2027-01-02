/** @vitest-environment node */
import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
import { assert, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { missingScopeErrorShape } from "../../../packages/gateway-protocol/src/schema/error-codes.js";
import * as harness from "../lib/sessions/session-capability.test-support.ts";
import { getGatewaySessionMessageSubscriptionCoordinator as coordinator } from "../lib/sessions/session-message-subscriptions.runtime.ts";
import { preloadSessionMessageSubscriptions } from "../lib/sessions/session-scoped-operations.ts";
import {
  gatewayErrorFrame,
  gatewaySuccessFrame,
} from "../test-helpers/gateway-frames.test-support.ts";
import { holdReconnectReply } from "../test-helpers/reconnect-reply.ts";
import { EarlyGateway } from "./gateway-boot.ts";
import { startConnect, useHandshakeHarness } from "./gateway-handshake.test-support.ts";
import { setGatewayRequestTracer } from "./gateway-request-trace.ts";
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
  helloDelayMs = 0,
  opening?: { ws: MockWebSocket; connectFrame: { id: string } },
) {
  const { ws, connectFrame } = opening ?? (await startConnect(client, "heartbeat-challenge"));
  await vi.advanceTimersByTimeAsync(helloDelayMs);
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

const webchat = { clientName: "openclaw-control-ui" } as const;
const cap = "session-reply-parts-v1";
const subscribeMethod = "sessions.messages.subscribe";
const openingHistory = { initialHistory: { limit: 20 } };
const asError = (error: unknown) => error;
const sentTimeout = { code: "CLIENT_TIMEOUT", requestSent: true };

async function openChat(client: GatewayBrowserClient, delay?: number, ping = 0) {
  const ws = await connect(client, 30_000, delay === undefined ? [] : [cap], undefined, delay);
  if (ping) {
    await vi.advanceTimersByTimeAsync(18_000 + ping);
    ws.emitMessage(gatewaySuccessFrame(probes(ws)[0]!.id, {}));
    await vi.advanceTimersByTimeAsync(Math.ceil(ping / 1000) * 1000 - ping);
  }
  return ws;
}

async function expectReplacement(
  ws: MockWebSocket,
  reason = "inbound silence probe timeout",
  sockets = 2,
) {
  expect(ws.lastClose).toBeNull();
  await vi.advanceTimersByTimeAsync(1);
  expect(ws.lastClose).toEqual({ code: 4000, reason });
  await vi.advanceTimersByTimeAsync(1);
  expect(wsInstances).toHaveLength(sockets);
}

async function expectReplyTimeout(ws: MockWebSocket, rpc: Promise<unknown>, timeoutMs = 60_000) {
  const settled = vi.fn();
  void rpc.then(settled, settled);
  await vi.advanceTimersByTimeAsync(0);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(settled).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ ...sentTimeout, timeoutMs }),
  );
  expect(ws.lastClose).toBeNull();
}

function startChat(client: GatewayBrowserClient, method = "chat.send") {
  const send = { sessionKey: "main", message: "test", idempotencyKey: "single" };
  return method === "chat.send"
    ? client.request(method, send, { timeoutMs: 300_000, resentOnReconnect: true }).catch(asError)
    : coordinator(client).acquire("main", openingHistory).catch(asError);
}

describe("GatewayBrowserClient heartbeat recovery", () => {
  const wakes = ["before", "before-dial", "zero", "early", "before-sleep-dial", "sleep"];
  it.each([
    ...["open", "queued", "pipelined"].flatMap((m) => ["fast", "slow", "ping"].map((p) => [m, p])),
    ["pipelined", "warm"],
    ["adopted", "fast"],
    ...["cursor", "adopted", "adopted-pong", "adopted-mixed", "mixed"].map((m) => [m, "slow"]),
    ...wakes.map((mode) => [`wake-${mode}`, "slow"]),
    ...["ping", "measured", "wake-before", "wake-zero", "wake-early"].map((m) => [m, "send"]),
  ])("bounds %s opening (%s)", async (admission, link) => {
    const options = { ...webchat, onRequestTiming: vi.fn(), url: "wss://example.test" };
    vi.stubGlobal("location", window.location);
    vi.stubGlobal("document", Object.assign(new EventTarget(), document));
    const adopted = admission.startsWith("adopted");
    const boot = adopted && new EarlyGateway(options, "main", { limit: 20 }, location.href);
    const client = boot ? boot.client : createClient(options);
    const late = admission === "cursor";
    const cursor = admission === "pipelined" || late;
    const startup = cursor || admission === "queued" ? { beforeHello: true as const } : undefined;
    const send = link === "send";
    const helloMs = late ? 10_040 : link === "slow" || send ? 2_400 : 30;
    await preloadSessionMessageSubscriptions();
    const initial = { phase: startup ? "reconnecting" : "connected" } as const;
    const { gateway, publish } = harness.createGatewayHarness(client, undefined, { initial });
    const { subscribeMessages: subscribe } = harness.createTestSessionCapability(gateway);
    const opening = startup ? await beginPipeline(client) : undefined;
    const pingMs = admission === "ping" ? 4_951 : admission === "measured" ? 8_000 : 0;
    const ws = opening?.ws ?? (await openChat(client, pingMs ? undefined : helloMs, pingMs));
    expect(boot && boot.adopt(options)).toBe(adopted && client);
    vi.setSystemTime(Date.now() + (admission.includes("sleep") ? 16_000 : 0));
    const wakeBefore = admission.startsWith("wake-before");
    if (wakeBefore) {
      client.checkInboundSilence(true);
      await vi.advanceTimersByTimeAsync(admission === "wake-before" ? 1 : 500);
    }
    const dial = wsInstances.at(-1)!;
    const query = cursor ? { initialHistory: { cursor: "history" } } : openingHistory;
    const started = Date.now();
    const timing = () => expect(options.onRequestTiming);
    const history = send ? startChat(client) : subscribe("main", query, startup).catch(asError);
    if (opening) {
      await vi.advanceTimersByTimeAsync(link === "warm" ? 5_000 : helloMs);
      expect(ws.sent).toHaveLength(cursor ? 2 : 1);
      await connect(client, 30_000, [cap], undefined, 0, opening);
      holdReconnectReply(client);
      publish(true);
    }
    const { id, method, params } = JSON.parse(ws.sent.at(-1)!);
    expect(method).toBe(send ? "chat.send" : subscribeMethod);
    expect(params.initialHistory).toEqual(send ? undefined : query.initialHistory);
    const wake = admission.startsWith("wake");
    await vi.advanceTimersByTimeAsync(admission === "wake-early" ? 999 : wake || late ? 0 : 6_000);
    if ((wake && !wakeBefore) || (cursor && link === "ping")) {
      expect(probes(ws)).toHaveLength(0);
      client.checkInboundSilence(true);
    }
    if (admission.endsWith("dial")) {
      expect(dial).not.toBe(ws);
      dial.emitMessage({ type: "event", event: "tick" });
      await vi.advanceTimersByTimeAsync(500);
      expect(ws.lastClose).toBeNull();
    }
    if (send || link === "warm") {
      await vi.advanceTimersByTimeAsync(27_280 - (Date.now() - started));
      expect(ws.lastClose).toBeNull();
      if (admission === "measured") {
        ws.emitMessage({ type: "event", event: "tick" });
      }
      await vi.advanceTimersByTimeAsync(admission === "measured" ? 8_720 : send ? 5_719 : 6_720);
      const initialHistory = { ok: true, payload: { messages: [] } };
      const reply = send ? { status: "started" } : { key: "main", agentId: null, initialHistory };
      ws.emitMessage(gatewaySuccessFrame(id, reply));
      expect(await history).toEqual(reply);
      await vi.advanceTimersByTimeAsync(30_000);
    } else if (link === "fast") {
      const ping = probes(ws)[0];
      ws.emitMessage(ping ? gatewaySuccessFrame(ping.id, {}) : { type: "event", event: "tick" });
      setTimeout(() => ws.emitMessage({ type: "event", event: "tick" }), 15_000);
      await vi.advanceTimersByTimeAsync(23_999);
      timing().not.toHaveBeenCalledWith(expect.objectContaining({ id }));
      await vi.advanceTimersByTimeAsync(1);
      timing().toHaveBeenCalledWith(
        expect.objectContaining({ id, ok: false, errorCode: "CLIENT_TIMEOUT" }),
      );
      expect(await history).toBeInstanceOf(GatewayProtocolRequestTimeoutError);
      expect(await history).toMatchObject({ ...sentTimeout, timeoutMs: 30_000 });
      await vi.advanceTimersByTimeAsync(0);
      const releases = () =>
        ws.sent
          .map((raw) => JSON.parse(raw))
          .filter((frame) => frame.method === "sessions.messages.unsubscribe");
      const original = { params: { key: "main", subscriptionId: params.subscriptionId } };
      expect(releases()).toMatchObject([original]);
      ws.emitMessage(
        gatewayErrorFrame(releases()[0].id, {
          code: "UNAVAILABLE",
          message: "busy",
          retryable: true,
          retryAfterMs: 20,
        }),
      );
      await vi.advanceTimersByTimeAsync(20);
      expect(releases()).toMatchObject([original, original]);
      ws.emitMessage(gatewaySuccessFrame(releases()[1].id, {}));
      await advanceWithTicks(ws, 30_000);
      expect(ws.lastClose).toBeNull();
    } else {
      if (link === "ping" || admission === "adopted-pong" || admission.endsWith("mixed")) {
        await vi.advanceTimersByTimeAsync(link === "ping" ? 2_400 : 0);
        ws.emitMessage(gatewaySuccessFrame(probes(ws)[0]!.id, {}));
      }
      const list = (late || admission.endsWith("mixed")) && client.request("sessions.list", {});
      const startupId = list && JSON.parse(ws.sent.at(-1)!).id;
      const totalMs = (late ? 35_540 : wake ? 36_500 : 36_000) + (startup && !cursor ? helloMs : 0);
      await vi.advanceTimersByTimeAsync(totalMs - 5_500 - (Date.now() - started));
      expect(ws.lastClose).toBeNull();
      if (late) {
        expect([Date.now() - started, probes(ws).length]).toEqual([30_040, 2]);
      }
      const initialHistory = { ok: true, payload: { messages: ["x".repeat(87_300)] } };
      const text = JSON.stringify(gatewaySuccessFrame(id, { key: "main", initialHistory }));
      for (let offset = 0; offset < text.length; offset += 8192) {
        await vi.advanceTimersByTimeAsync(500);
        ws.emitMessage([cap, id, offset, text.length, text.slice(offset, offset + 8192)]);
      }
      expect(await history).toMatchObject({ key: "main", initialHistory });
      timing().toHaveBeenCalledWith(expect.objectContaining({ id, ok: true, durationMs: totalMs }));
      void (list && ws.emitMessage(gatewaySuccessFrame(startupId, {})));
      await list;
      await vi.advanceTimersByTimeAsync(25_000);
    }
    expect(ws.sent.filter((raw) => JSON.parse(raw).method === method)).toHaveLength(1);
    expect(ws.lastClose).toBeNull();
    expect(wsInstances.filter((s) => send || s.lastClose?.reason !== "wake check")).toHaveLength(1);
    const owner = coordinator(client);
    publish(false, null);
    await expect(owner.acquire("main")).rejects.toThrow("replaced Gateway connection");
    client.stop();
  });

  it.each(
    [8_000, 13_000].flatMap((rtt) =>
      (["scoped", "explicit", "ceiling"] as const).map((mode) => [rtt, mode] as const),
    ),
  )("honors %s ms probe timing for %s initial history", async (rtt, mode) => {
    vi.stubGlobal("document", Object.assign(new EventTarget(), document));
    const onRequestTiming = vi.fn();
    const client = createClient({ ...webchat, onRequestTiming });
    const ws = await openChat(client, 30);
    const prepare = client.request("sessions.list", { limit: 50 });
    const listId = JSON.parse(ws.sent.at(-1)!).id;
    await vi.advanceTimersByTimeAsync(5_000);
    const ping = probes(ws)[0]!;
    expect(ping.method).toBe("health.ping");
    await vi.advanceTimersByTimeAsync(rtt);
    ws.emitMessage(gatewaySuccessFrame(ping.id, {}));
    ws.emitMessage(gatewaySuccessFrame(listId, {}));
    await prepare;
    expect(onRequestTiming).toHaveBeenCalledWith(
      expect.objectContaining({ id: ping.id, ok: true, durationMs: rtt }),
    );

    await preloadSessionMessageSubscriptions();
    const { gateway } = harness.createGatewayHarness(client);
    const sessions = harness.createTestSessionCapability(gateway);
    const settled = vi.fn();
    const opening =
      mode !== "explicit"
        ? sessions.subscribeMessages("main", openingHistory)
        : client.request(
            subscribeMethod,
            { key: "main", ...openingHistory },
            { timeoutMs: 30_000, initialHistoryResponseWindow: true },
          );
    void opening.then(settled, settled);
    await vi.advanceTimersByTimeAsync(0);
    const { id, method } = JSON.parse(ws.sent.at(-1)!);
    expect(method).toBe(subscribeMethod);
    await vi.advanceTimersByTimeAsync(30_000);
    if (mode === "explicit") {
      await expect(opening).rejects.toMatchObject({ ...sentTimeout, timeoutMs: 30_000 });
      expect(onRequestTiming).toHaveBeenCalledWith(
        expect.objectContaining({ id, errorCode: "CLIENT_TIMEOUT", durationMs: 30_000 }),
      );
      client.stop();
      return;
    }
    expect(settled).not.toHaveBeenCalled();
    if (mode === "ceiling") {
      await vi.advanceTimersByTimeAsync(5_000);
      ws.emitMessage({ type: "event", event: "tick" });
      await vi.advanceTimersByTimeAsync(15_000);
      ws.emitMessage({ type: "event", event: "tick" });
      await vi.advanceTimersByTimeAsync(9_999);
      await expectReplyTimeout(ws, opening);
      client.stop();
      return;
    }
    await vi.advanceTimersByTimeAsync(15_000);
    expect(ws.lastClose).toBeNull();
    const initialHistory = { ok: true, payload: { messages: ["x".repeat(87_300)] } };
    const text = JSON.stringify(gatewaySuccessFrame(id, { key: "main", initialHistory }));
    for (let offset = 0; offset < text.length; offset += 8192) {
      if (offset) {
        await vi.advanceTimersByTimeAsync(500);
      }
      ws.emitMessage([cap, id, offset, text.length, text.slice(offset, offset + 8192)]);
    }
    expect(await opening).toMatchObject({ key: "main", initialHistory });
    expect(onRequestTiming).toHaveBeenCalledWith(
      expect.objectContaining({ id, ok: true, durationMs: 50_000 }),
    );
    expect(ws.lastClose).toBeNull();
    client.stop();
  });

  it.each(["before sleep", "on return", "during wake", "on switch", "on short return"])(
    "recovers a silent chat opened %s",
    async (when) => {
      const client = createClient(webchat);
      const ws = await openChat(client, 30, 100);
      const open = (key: string) => coordinator(client).acquire(key, openingHistory).catch(asError);
      const first = when === "on switch" && open("agent:main:first");
      const sleep = () =>
        vi.setSystemTime(Date.now() + (when === "on short return" ? 4_000 : 20_000));
      if (when !== "before sleep") {
        sleep();
      }
      if (when === "during wake") {
        client.checkInboundSilence(true);
        await vi.advanceTimersByTimeAsync(500);
      }
      const opening = open(first ? "agent:main:next" : "main");
      await vi.advanceTimersByTimeAsync(1);
      expect(ws.sent.filter((frame) => JSON.parse(frame).method === subscribeMethod)).toHaveLength(
        first ? 2 : 1,
      );
      let list: Promise<unknown> | undefined;
      if (when === "before sleep") {
        sleep();
      }
      if (when !== "during wake") {
        client.checkInboundSilence(true);
        list = client.request("sessions.list", { limit: 1 }).catch(asError);
        await vi.advanceTimersByTimeAsync(500);
      }
      const dial = wsInstances[1];
      assert.isDefined(dial);
      dial.emitConnectChallenge("wake");
      await vi.advanceTimersByTimeAsync(501);
      expect(ws.lastClose).toEqual({ code: 4000, reason: "inbound silence probe timeout" });
      expect(wsInstances).toHaveLength(3);
      await Promise.all([first, opening, list]);
      client.stop();
    },
  );

  it.each(["before", "after"])(
    "keeps the reply window for an approval sent %s wake",
    async (when) => {
      const client = createClient(webchat);
      const ws = await openChat(client, 30, 100);
      const early = when === "before";
      const pending = startChat(client, early ? "chat.send" : subscribeMethod);
      const method = "exec.approval.resolve";
      const approve = () =>
        client.request(method, { id: "example", decision: "deny" }).catch(asError);
      await vi.advanceTimersByTimeAsync(early ? 15_000 : 0);
      const approval = early ? approve() : undefined;
      Object.assign(document, { visibilityState: "hidden" });
      await vi.advanceTimersByTimeAsync(early ? 19_000 : 26_000);
      Object.assign(document, { visibilityState: "visible" });
      client.checkInboundSilence(true);
      const result = approval ?? approve();
      const sent = ws.sent
        .map((frame) => JSON.parse(frame))
        .filter((frame) => frame.method === method);
      expect(sent).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(early ? 2_000 : 10_000);
      expect(ws.lastClose).toBeNull();
      ws.emitMessage(gatewaySuccessFrame(sent[0].id, { ok: true }));
      expect(await result).toEqual({ ok: true });
      if (!early) {
        expect(await pending).toMatchObject(sentTimeout);
      }
      client.stop();
      await pending;
    },
  );

  it("starts a short opening-history budget when the queued request is sent", async () => {
    const client = createClient({ ...webchat, chatTimeouts: { idleMs: 33_000, historyMs: 500 } });
    const opening = await beginPipeline(client);
    const result = startChat(client, subscribeMethod);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(opening.ws.sent).toHaveLength(1);
    const ws = await connect(client, 30_000, [cap], undefined, 0, opening);
    const { method, id } = JSON.parse(ws.sent.at(-1)!);
    expect(method).toBe(subscribeMethod);
    await vi.advanceTimersByTimeAsync(499);
    const reply = { key: "main", initialHistory: { ok: true, payload: { messages: [] } } };
    ws.emitMessage(gatewaySuccessFrame(id, reply));
    expect(await result).toMatchObject(reply);
    expect(ws.lastClose).toBeNull();
  });

  it.each([false, true])(
    "preserves a queued shorter override before hello (dispatch: %s)",
    async (dispatch) => {
      const client = createClient({
        ...webchat,
        chatTimeouts: { idleMs: 33_000, historyMs: 90_000 },
      });
      const opening = await beginPipeline(client);
      const result = client
        .request(
          subscribeMethod,
          { key: "main", ...openingHistory },
          { timeoutMs: 500, initialHistoryResponseWindow: true },
        )
        .catch(asError);
      await vi.advanceTimersByTimeAsync(dispatch ? 499 : 500);
      expect(opening.ws.sent).toHaveLength(1);
      if (dispatch) {
        const ws = await connect(client, 30_000, [cap], undefined, 0, opening);
        const { id } = JSON.parse(ws.sent.at(-1)!);
        await vi.advanceTimersByTimeAsync(499);
        const reply = { key: "main", initialHistory: { ok: true, payload: { messages: [] } } };
        ws.emitMessage(gatewaySuccessFrame(id, reply));
        expect(await result).toEqual(reply);
      } else {
        expect(await result).toMatchObject({
          code: "CLIENT_TIMEOUT",
          timeoutMs: 500,
          requestSent: false,
        });
      }
      client.stop();
    },
  );

  it.each([true, false])(
    "leaves time for an idle probe under a two-second budget (responsive: %s)",
    async (responsive) => {
      const client = createClient({
        ...webchat,
        chatTimeouts: { idleMs: 2_000, historyMs: 30_000 },
      });
      const ws = await openChat(client, 30);
      await vi.advanceTimersByTimeAsync(1_000);
      const [probe] = probes(ws);
      expect(probe?.method).toBe("health.ping");
      await vi.advanceTimersByTimeAsync(30);
      if (responsive) {
        ws.emitMessage(gatewaySuccessFrame(probe!.id, {}));
        await vi.advanceTimersByTimeAsync(970);
        expect(ws.lastClose).toBeNull();
      } else {
        await vi.advanceTimersByTimeAsync(969);
        await expectReplacement(ws);
      }
    },
  );

  it.each([
    [1_000, 500],
    [5_000, 4_000],
  ])("bounds history configured while queued through a %i ms handshake", async (wait, end) => {
    const chatTimeouts = { idleMs: 33_000, historyMs: 30_000 };
    const client = createClient({ ...webchat, chatTimeouts });
    const opening = await beginPipeline(client);
    const settled = vi.fn();
    void startChat(client, subscribeMethod).then(settled);
    await vi.advanceTimersByTimeAsync(wait);
    expect(opening.ws.sent).toHaveLength(1);
    chatTimeouts.historyMs = 500;
    await connect(client, 30_000, [cap], undefined, 0, opening);
    await vi.advanceTimersByTimeAsync(end - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...sentTimeout, timeoutMs: end }),
    );
  });

  it.each([21_000, 50_000])(
    "applies an idle budget of %i ms during an unanswered probe",
    async (idleMs) => {
      const chatTimeouts = { idleMs: 33_000, historyMs: 30_000 };
      const ws = await openChat(createClient({ ...webchat, chatTimeouts }), 30);
      await vi.advanceTimersByTimeAsync(19_000);
      expect(probes(ws)).toHaveLength(1);
      chatTimeouts.idleMs = idleMs;
      await vi.advanceTimersByTimeAsync(idleMs - 19_001);
      await expectReplacement(ws);
    },
  );

  it.each([undefined, 12_000, 50_000])(
    "replaces a silent idle socket at the bootstrap deadline (%s)",
    async (idleMs) => {
      const client = createClient({
        ...webchat,
        chatTimeouts: idleMs ? { idleMs, historyMs: 30_000 } : undefined,
      });
      const ws = await openChat(client, 30);
      await vi.advanceTimersByTimeAsync((idleMs ?? 33_000) - 1);
      expect(probes(ws)).toHaveLength(2);
      await expectReplacement(ws);
    },
  );

  it.each([
    [undefined, undefined, 30_000],
    [12_000, undefined, 12_000],
    [90_000, undefined, 90_000],
    [90_000, 12_000, 12_000],
    [12_000, 30_000, 30_000],
  ] as const)(
    "expires a stalled history at its own deadline (setting %s, override %s)",
    async (historyMs, timeoutMs, expected) => {
      const end = vi.fn();
      setGatewayRequestTracer({
        request: (method) =>
          method === subscribeMethod ? { traceparent: "history", end } : undefined,
        captureChatSend: () => undefined,
        chatReply: () => {},
      });
      onTestFinished(() => setGatewayRequestTracer(undefined));
      const client = createClient({
        ...webchat,
        chatTimeouts: historyMs ? { idleMs: 33_000, historyMs } : undefined,
      });
      const ws = await openChat(client, 30);
      const settled = vi.fn();
      const result =
        timeoutMs === undefined
          ? coordinator(client).acquire("main", openingHistory)
          : client.request(
              subscribeMethod,
              { key: "main", ...openingHistory },
              { timeoutMs, initialHistoryResponseWindow: true },
            );
      void result.then(settled, settled);
      await advanceWithTicks(ws, expected - 1);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ ...sentTimeout, timeoutMs: expected }),
      );
      expect(end).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ ok: false, errorCode: "CLIENT_TIMEOUT", durationMs: expected }),
      );
      expect(ws.lastClose).toBeNull();
    },
  );

  it.each(["configured history", "history override", "send"])(
    "keeps a silent socket through the active %s budget",
    async (operation) => {
      const send = operation === "send";
      const client = createClient({
        ...webchat,
        chatTimeouts: {
          idleMs: 12_000,
          historyMs: operation === "configured history" ? 90_000 : 30_000,
        },
      });
      const ws = await openChat(client, 30);
      const request = send
        ? client.request(
            "chat.send",
            { sessionKey: "main", idempotencyKey: "one" },
            { timeoutMs: 50_000 },
          )
        : operation === "configured history"
          ? coordinator(client).acquire("main", openingHistory)
          : client.request(
              subscribeMethod,
              { key: "main", ...openingHistory },
              { timeoutMs: 90_000, initialHistoryResponseWindow: true },
            );
      const result = request.catch(asError);
      await vi.advanceTimersByTimeAsync(0);
      const { id, method } = JSON.parse(ws.sent.at(-1)!);
      expect(method).toBe(send ? "chat.send" : subscribeMethod);
      await vi.advanceTimersByTimeAsync(send ? 49_999 : 89_999);
      expect(ws.lastClose).toBeNull();
      expect(probes(ws)).toHaveLength(2);
      const reply = send
        ? { runId: "one", status: "started" }
        : { key: "main", initialHistory: { ok: true, payload: { messages: [] } } };
      ws.emitMessage(gatewaySuccessFrame(id, reply));
      expect(await result).toMatchObject(reply);
    },
  );

  it.each(["concurrent", "pipelined"])(
    "preserves the %s history budget across a send",
    async (mode) => {
      const chatTimeouts = { idleMs: 33_000, historyMs: 90_000 };
      const client = createClient({ ...webchat, chatTimeouts });
      const opening = mode === "pipelined" ? await beginPipeline(client) : undefined;
      const ws = opening?.ws ?? (await openChat(client, 30));
      const cursor = { key: "main", initialHistory: { cursor: "history" } };
      const history = opening
        ? client.request(subscribeMethod, cursor, { initialHistoryResponseWindow: true })
        : startChat(client, subscribeMethod);
      await vi.advanceTimersByTimeAsync(0);
      const { id, method } = JSON.parse(ws.sent.at(-1)!);
      expect(method).toBe(subscribeMethod);
      if (opening) {
        await connect(client, 30_000, [cap], undefined, 10_000, opening);
        await vi.advanceTimersByTimeAsync(30_000);
      }
      const send = startChat(client);
      const sendId = JSON.parse(ws.sent.at(-1)!).id;
      await vi.advanceTimersByTimeAsync(59_999);
      if (!opening) {
        await expectReplyTimeout(ws, send);
        await vi.advanceTimersByTimeAsync(29_999);
      }
      expect(ws.lastClose).toBeNull();
      const reply = { key: "main", initialHistory: { ok: true, payload: { messages: [] } } };
      ws.emitMessage(gatewaySuccessFrame(id, reply));
      expect(await history).toMatchObject(reply);
      if (opening) {
        ws.emitMessage(gatewaySuccessFrame(sendId, { runId: "single" }));
        expect(await send).toEqual({ runId: "single" });
      }
      expect(wsInstances).toHaveLength(1);
    },
  );

  it("lets a later send use its shorter timeout on a silent socket", async () => {
    const client = createClient(webchat);
    const ws = await openChat(client, 30);
    const first = startChat(client);
    const firstId = JSON.parse(ws.sent.at(-1)!).id;
    await vi.advanceTimersByTimeAsync(25_000);
    const later = client
      .request("chat.send", { sessionKey: "later", idempotencyKey: "later" }, { timeoutMs: 30_000 })
      .catch(asError);
    const laterId = JSON.parse(ws.sent.at(-1)!).id;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(ws.lastClose).toBeNull();
    ws.emitMessage(gatewaySuccessFrame(laterId, { runId: "later" }));
    ws.emitMessage(gatewaySuccessFrame(firstId, { runId: "single" }));
    expect(await later).toEqual({ runId: "later" });
    expect(await first).toEqual({ runId: "single" });
  });

  it("stops protecting a cancelled send while another request is pending", async () => {
    const client = createClient(webchat);
    const ws = await openChat(client, 30);
    const abort = new AbortController();
    const send = client
      .request(
        "chat.send",
        { sessionKey: "main", idempotencyKey: "one" },
        { timeoutMs: 50_000, signal: abort.signal },
      )
      .catch(asError);
    await vi.advanceTimersByTimeAsync(10_000);
    const other = client.request("sessions.list", {}, { timeoutMs: null }).catch(asError);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(ws.lastClose).toBeNull();
    abort.abort();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ws.lastClose).toEqual({ code: 4000, reason: "inbound silence probe timeout" });
    await Promise.all([send, other]);
  });

  it.each([
    ["default", undefined, 30_000],
    ["shorter", 12_000, 12_000],
    ["longer", 90_000, 90_000],
    ["two parts, shorter", 12_000, 12_000, true],
    ["two parts, equal", 12_000, 12_000, true, 12_000],
    ["two parts, default", undefined, 30_000, true],
    ["two parts, longer", 90_000, 90_000, true],
    ["two parts, configured", undefined, 90_000, true, 90_000],
    ["owner default", undefined, 30_000, true],
    ["owner configured", undefined, 12_000, true, 12_000],
  ] as const)(
    "honors the opening budget during history progress (%s)",
    async (name, timeoutMs, budget, twoParts?: boolean, configured?: number) => {
      const client = createClient(
        configured
          ? { ...webchat, chatTimeouts: { idleMs: 33_000, historyMs: configured } }
          : webchat,
      );
      const ws = await openChat(client, 30, 100);
      const owner = name.startsWith("owner");
      const started = Date.now();
      let settledAt: number | undefined;
      const request = owner
        ? coordinator(client).acquire("main", openingHistory)
        : client.request(
            subscribeMethod,
            { key: "main", ...openingHistory },
            { timeoutMs, initialHistoryResponseWindow: true },
          );
      const opening = request.catch(asError).finally(() => {
        settledAt = Date.now() - started;
      });
      await vi.advanceTimersByTimeAsync(0);
      const { id } = JSON.parse(ws.sent.at(-1)!);
      const reply = {
        key: "main",
        initialHistory: {
          ok: true,
          payload: { messages: ["x".repeat(twoParts ? 9_000 : 25_000)] },
        },
      };
      const text = JSON.stringify(gatewaySuccessFrame(id, reply));
      await advanceWithTicks(ws, budget - (twoParts ? 250 : 5_000));
      for (let offset = 0; offset < text.length; offset += 8192) {
        if (offset) {
          await vi.advanceTimersByTimeAsync(2_000);
        }
        expect(ws.lastClose).toBeNull();
        ws.emitMessage([cap, id, offset, text.length, text.slice(offset, offset + 8192)]);
      }
      if (timeoutMs !== undefined) {
        expect(settledAt).toBe(budget);
        expect(await opening).toMatchObject({ ...sentTimeout, timeoutMs });
      } else {
        expect(await opening).toEqual(owner ? { ...reply, agentId: null } : reply);
      }
    },
  );

  it.each(["complete", "stalled", "delayed cleanup"])(
    "bounds slow multipart history past 60 seconds (%s)",
    async (mode) => {
      const client = createClient(webchat);
      const ws = await openChat(client, 30, 8_000);
      const settled = vi.fn();
      const opening = coordinator(client)
        .acquire("main", {
          ...openingHistory,
          releaseOnTimeout: mode === "delayed cleanup" ? (run) => run() : undefined,
        })
        .then(settled, settled);
      await vi.advanceTimersByTimeAsync(0);
      const { id, params } = JSON.parse(ws.sent.at(-1)!);
      const initialHistory = { ok: true, payload: { messages: ["x".repeat(17_000)] } };
      const text = JSON.stringify(gatewaySuccessFrame(id, { key: "main", initialHistory }));
      const part = (offset: number) =>
        ws.emitMessage([cap, id, offset, text.length, text.slice(offset, offset + 8192)]);
      await vi.advanceTimersByTimeAsync(45_000);
      part(0);
      await vi.advanceTimersByTimeAsync(8_000);
      part(8192);
      await vi.advanceTimersByTimeAsync(8_000);
      expect(ws.lastClose).toBeNull();
      if (mode === "complete") {
        part(16_384);
        await opening;
        expect(settled).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ initialHistory }),
        );
      } else {
        await advanceWithTicks(ws, 178_999);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await opening;
        expect(settled).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ ...sentTimeout, timeoutMs: 240_000 }),
        );
        if (mode === "delayed cleanup") {
          const cleanup = JSON.parse(ws.sent.at(-1)!);
          expect(cleanup).toMatchObject({
            method: "sessions.messages.unsubscribe",
            params: { key: "main", subscriptionId: params.subscriptionId },
          });
          await advanceWithTicks(ws, 8_000);
          expect(ws.lastClose).toBeNull();
          ws.emitMessage(gatewaySuccessFrame(cleanup.id, {}));
          await advanceWithTicks(ws, 52_001);
          expect(ws.lastClose).toBeNull();
          expect(wsInstances).toHaveLength(1);
        }
      }
      client.stop();
    },
  );

  const multipart = [
    "confirmation",
    "refocus",
    "quiet gap",
    "fast stall",
    "recheck",
    "progress",
    "ping",
    "pair",
    "late wake",
  ];
  it.each(multipart)("bounds multipart history after %s", async (mode) => {
    const client = createClient(webchat);
    const recheck = mode === "recheck";
    const stall = mode === "fast stall" || recheck;
    const continuous = mode === "progress" || mode === "ping";
    const pair = mode === "pair";
    const fast = stall || mode === "ping" || pair;
    const rtt = mode === "progress" ? 0 : fast ? 100 : mode === "late wake" ? 2_400 : 8_000;
    const ws = recheck ? await openChat(client, 2_400) : await openChat(client, 30, rtt);
    const before = probes(ws).length;
    const start = Date.now();
    const until = (ms: number) => vi.advanceTimersByTimeAsync(start + ms - Date.now());
    let settledAt: number | undefined;
    const opening = startChat(client, subscribeMethod).then((result) => {
      settledAt = Date.now() - start;
      return result;
    });
    await until(0);
    const { id, method } = JSON.parse(ws.sent.at(-1)!);
    expect(method).toBe(subscribeMethod);
    const reply = {
      key: "main",
      initialHistory: {
        ok: true,
        payload: { messages: ["x".repeat(stall || continuous ? 26_000 : pair ? 17_000 : 9_000)] },
      },
    };
    const text = JSON.stringify(gatewaySuccessFrame(id, reply));
    const part = (offset: number) =>
      ws.emitMessage([cap, id, offset, text.length, text.slice(offset, offset + 8192)]);
    if (mode === "late wake") {
      await until(13_500);
      vi.setSystemTime(Date.now() + 16_000);
      client.checkInboundSilence(true);
      await until(34_300);
      wsInstances[1]?.emitConnectChallenge("wake");
      await until(45_000);
      expect(ws.lastClose).toBeNull();
      part(0);
      await until(49_000);
      part(8192);
      expect(await opening).toMatchObject(reply);
    } else if (continuous || pair) {
      const times = pair ? [28_000, 29_000, 30_500] : [23_000, 25_500, 28_000, 30_500];
      for (const [i, at] of times.entries()) {
        await until(at);
        part(i * 8192);
        if (mode === "ping" && i === 2) {
          client.checkInboundSilence(true);
          await until(28_100);
          ws.emitMessage(gatewaySuccessFrame(probes(ws).at(-1)!.id, {}));
        }
      }
      expect(await opening).toMatchObject(reply);
    } else if (stall) {
      if (recheck) {
        await until(5_100);
        ws.emitMessage(gatewaySuccessFrame(probes(ws)[0]!.id, {}));
      }
      for (const [i, at] of [32_000, 32_100, 34_200].entries()) {
        await until(at);
        part(i * 8192);
      }
      await until(35_000);
      expect(settledAt).toBe(35_000);
      expect(await opening).toMatchObject({ ...sentTimeout, timeoutMs: 30_000 });
    } else {
      const refocus = mode === "refocus";
      if (mode !== "confirmation") {
        await until(10_000);
        part(0);
      }
      if (mode !== "quiet gap") {
        if (refocus) {
          client.checkInboundSilence(true);
        }
        await until(refocus ? 10_100 : 17_100);
        const ping = probes(ws)[before + 1];
        assert.isDefined(ping);
        ws.emitMessage(gatewaySuccessFrame(ping.id, {}));
        await until(25_000);
        ws.emitMessage({ type: "event", event: "tick" });
      }
      if (mode === "confirmation") {
        await until(45_000);
        part(0);
      }
      await until(49_000);
      part(8192);
      expect(await opening).toMatchObject({ key: "main", initialHistory: { ok: true } });
    }
    expect(ws.lastClose).toBeNull();
    client.stop();
  });

  const joins = [-2, -1, 4_000, 4_999, 5_001, 17_000, 17_001].flatMap((at) =>
    [0, 8_000].flatMap((ping) => ["chat.send", subscribeMethod].map((m) => [m, ping, at] as const)),
  );
  it.each(joins)("admits %s once with ping %i at %i ms", async (method, pingMs, at) => {
    const client = createClient(webchat);
    const ws = await openChat(client, 2_400, pingMs);
    const before = probes(ws).length;
    const earlier = client.request("sessions.list", {}, { timeoutMs: 60_000 }).catch(() => {});
    void (at === -1 && client.checkInboundSilence(true));
    await vi.advanceTimersByTimeAsync(at < 0 ? at + 2 : at);
    expect(probes(ws).length - before).toBe(at === -1 ? 1 : at < 5_000 ? 0 : at < 17_000 ? 1 : 2);
    const first = startChat(client, method);
    void (at === -2 && client.checkInboundSilence(true));
    await vi.advanceTimersByTimeAsync(12_000);
    const second = startChat(client, method === "chat.send" ? subscribeMethod : "chat.send");
    const normal = at === 17_001 ? 21_998 : 20_999;
    const measured = (at < 0 ? 36_000 - (at + 2) : 41_000 - at) - 12_001;
    await vi.advanceTimersByTimeAsync(
      pingMs && at < 17_000 && method !== "chat.send" ? measured : normal,
    );
    expect(probes(ws)).toHaveLength(before + 2);
    await expectReplacement(ws);
    await Promise.all([earlier, first, second]);
  });

  it.each(["ping", "send", "approval", "probing"])("resumes before %s", async (next) => {
    const client = createClient(webchat);
    const ws = await openChat(client, 2_400, 8_000);
    const earlier = client.request("sessions.list", {});
    const result = startChat(client, "chat.send");
    const [id, chatId] = ws.sent.slice(-2).map((raw) => JSON.parse(raw).id);
    await vi.advanceTimersByTimeAsync(24_000);
    ws.emitMessage(gatewaySuccessFrame(id, {}));
    expect(await earlier).toEqual({});
    const approval = next === "approval" || next === "probing";
    void (next === "probing" && client.checkInboundSilence(true));
    const method = approval ? subscribeMethod : "sessions.list";
    const params = approval ? { key: "main", includeApprovals: true } : {};
    const read = () => client.request(method, params, approval ? { timeoutMs: 60_000 } : undefined);
    const later = next === "send" ? startChat(client, "chat.send") : read();
    const laterId = JSON.parse(ws.sent.at(-1)!).id;
    await vi.advanceTimersByTimeAsync(approval ? 34_000 : next === "send" ? 32_999 : 21_000);
    if (next !== "send") {
      expect(ws.lastClose).toBeNull();
      ws.emitMessage(gatewaySuccessFrame(probes(ws).at(-1)!.id, {}));
      await vi.advanceTimersByTimeAsync(approval ? 1000 : 0);
      ws.emitMessage(gatewaySuccessFrame(chatId, { status: "started" }));
      ws.emitMessage(gatewaySuccessFrame(laterId, {}));
      expect(await result).toEqual({ status: "started" });
    } else {
      await expectReplacement(ws);
    }
    await Promise.all([result, later]);
  });

  it.each([
    ...["idle", subscribeMethod].map((m) => [m, 30, 0, 33_000] as const),
    ["idle", 30, 8_000, 32_999],
    ...["chat.send", "unflagged", "plain"].map((m) => [m, 30, 0, 20_000] as const),
    ...["sessions.list", "plain"].map((m) => [m, 2_400, 0, 20_000] as const),
    ...["chat.send", subscribeMethod].map((m) => [m, 2_400, 0, 33_000] as const),
    ["chat.send", 30, 8_000, 33_999, "timeout"],
    ["active send", 30, 0, 33_000],
    ["active send", 30, 8_000, 33_000],
    [subscribeMethod, 30, 8_000, 33_000, "timeout12"],
    [subscribeMethod, 30, 8_000, 33_999, "abort"],
  ] as const)(
    "replaces a blackholed %s socket (hello %i ms, ping %i ms) at %i ms [case %#]",
    async (scenario, delay, pingMs, deadline, early?: "abort" | "timeout" | "timeout12") => {
      const active = scenario === "active send";
      const method = active
        ? "chat.send"
        : scenario === "plain" || scenario === "unflagged"
          ? subscribeMethod
          : scenario;
      const onRequestTiming = vi.fn();
      const client = createClient({ ...webchat, onRequestTiming });
      const ws = await openChat(client, delay, pingMs);
      const before = probes(ws).length;
      await vi.advanceTimersByTimeAsync(pingMs ? 1 : 0);
      const send = method === "chat.send";
      const initialHistoryResponseWindow = scenario === subscribeMethod;
      const scope = { key: "main", ...(scenario === "plain" ? {} : openingHistory) };
      const params = send ? { idempotencyKey: "one-tap" } : method === subscribeMethod ? scope : {};
      const timeoutMs = early === "timeout12" ? 12_000 : early ? 3_000 : send ? 300_000 : 30_000;
      const abort = early === "abort" ? new AbortController() : undefined;
      const options = { timeoutMs, signal: abort?.signal, initialHistoryResponseWindow };
      const pending = active
        ? startChat(client)
        : method !== "idle" && client.request(method, params, options).catch(asError);
      abort?.abort();
      await vi.advanceTimersByTimeAsync(deadline - 1);
      expect(probes(ws)).toHaveLength(before + 2);
      if (early) {
        const errorCode = abort ? "CLIENT_ABORTED" : "CLIENT_TIMEOUT";
        const expected = { method, durationMs: abort ? 0 : timeoutMs, errorCode };
        expect(onRequestTiming).toHaveBeenCalledWith(expect.objectContaining(expected));
        expect(await pending).toMatchObject(abort ? expect.any(Error) : sentTimeout);
      }
      await expectReplacement(ws);
      const replacement = await connect(client);
      expect(client.connected).toBe(true);
      expect(replacement).not.toBe(ws);
      expect(replacement.sent.map((raw) => JSON.parse(raw).method)).toEqual(["connect"]);
      await pending;
      const calls = ws.sent.map((raw) => JSON.parse(raw).method).filter((m) => m !== "health.ping");
      expect(calls).toEqual(method === "idle" ? ["connect"] : ["connect", method]);
      client.stop();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("gives a delayed heartbeat the configured reply check before replacing the socket", async () => {
    const client = createClient({
      ...webchat,
      chatTimeouts: { idleMs: 33_000, historyMs: 30_000, replyProbeMs: 24_250 },
    });
    const ws = await openChat(client, 0);
    const send = startChat(client);
    await vi.advanceTimersByTimeAsync(20_000);
    ws.emitMessage({ type: "event", event: "tick" });
    await vi.advanceTimersByTimeAsync(24_000);
    ws.emitMessage({ type: "event", event: "presence", payload: { presence: [] } });
    await vi.advanceTimersByTimeAsync(15_999);
    const before = probes(ws).length;
    await expectReplyTimeout(ws, send);
    expect(probes(ws)).toHaveLength(before + 1);
    const ping = probes(ws)[before]!;
    await vi.advanceTimersByTimeAsync(1_000);
    ws.emitMessage({ type: "event", event: "tick" });
    await vi.advanceTimersByTimeAsync(23_249);
    expect(ws.lastClose).toBeNull();
    ws.emitMessage(gatewaySuccessFrame(ping.id, {}));
    await vi.advanceTimersByTimeAsync(1_001);
    expect(ws.lastClose).toBeNull();
    expect(wsInstances).toHaveLength(1);
  });

  it.each(["before", "after"])("correlates a wake ping sent %s the reply check", async (when) => {
    const client = createClient(webchat);
    const ws = await openChat(client, 0);
    const waiting = client.request("sessions.list", {}, { timeoutMs: null }).catch(asError);
    await advanceWithTicks(ws, 58_000);
    if (when === "before") {
      client.checkInboundSilence(true);
    }
    await vi.advanceTimersByTimeAsync(1_999);
    await expectReplyTimeout(ws, waiting);
    await vi.advanceTimersByTimeAsync(1_000);
    if (when === "after") {
      client.checkInboundSilence(true);
    }
    const checks = probes(ws);
    expect(checks).toHaveLength(2);
    const wake = checks[when === "before" ? 0 : 1]!;
    ws.emitMessage(gatewaySuccessFrame(wake.id, {}));
    await advanceWithTicks(ws, 13_999);
    if (when === "before") {
      await expectReplacement(ws, "gateway first reply timeout");
    } else {
      await vi.advanceTimersByTimeAsync(1);
      expect(ws.lastClose).toBeNull();
      expect(wsInstances).toHaveLength(1);
    }
  });

  it("keeps a newer check when a ping outlives a late application reply", async () => {
    const client = createClient(webchat);
    const ws = await openChat(client, 0);
    const first = startChat(client);
    const firstId = JSON.parse(ws.sent.at(-1)!).id;
    await advanceWithTicks(ws, 4_000);
    const second = client.request("sessions.list", {}, { timeoutMs: null }).catch(asError);
    await advanceWithTicks(ws, 55_999);
    await expectReplyTimeout(ws, first);
    const old = probes(ws).at(-1)!;
    ws.emitMessage(gatewaySuccessFrame(firstId, { status: "started" }));
    await advanceWithTicks(ws, 3_999);
    await expectReplyTimeout(ws, second);
    expect(probes(ws).at(-1)!.id).not.toBe(old.id);
    ws.emitMessage(gatewaySuccessFrame(old.id, {}));
    await advanceWithTicks(ws, 14_999);
    await expectReplacement(ws, "gateway first reply timeout");
  });

  const replyProbeOutcomes = [
    "unanswered",
    "resumed",
    "short hide",
    "acknowledged",
    "streaming",
    "late",
    "late after resume",
    "rejected ping",
    6_250,
    24_250,
  ];
  it.each(replyProbeOutcomes)(
    "checks the return path through continuing ticks (%s retry)",
    async (outcome) => {
      const override = typeof outcome === "number" ? outcome : undefined;
      const chatTimeouts = { idleMs: 120_000, historyMs: 30_000, replyProbeMs: override };
      const onRequestTiming = vi.fn();
      const client = createClient({ ...webchat, chatTimeouts, onRequestTiming });
      const ws = await openChat(client, 0);
      const regular = override === 24_250;
      const tick = () => ws.emitMessage({ type: "event", event: "tick" });
      const ticks = regular ? setInterval(tick, 30_000) : undefined;
      if (regular) {
        await vi.advanceTimersByTimeAsync(16_000);
      }
      const first = startChat(client);
      const originalId = JSON.parse(ws.sent.at(-1)!).id;
      if (regular) {
        await vi.advanceTimersByTimeAsync(59_999);
      } else {
        await advanceWithTicks(ws, 59_999);
      }
      const earlierPings = probes(ws).length;
      await expectReplyTimeout(ws, first);
      const retry = startChat(client);
      const { id, params } = JSON.parse(ws.sent.at(-1)!);
      const resumedWithoutAck = outcome === "resumed" || outcome === "short hide";
      const resumed = resumedWithoutAck || outcome === "late after resume";
      if (resumed) {
        Object.assign(document, { visibilityState: "hidden" });
        await advanceWithTicks(ws, outcome === "short hide" ? 4_000 : 20_000);
        Object.assign(document, { visibilityState: "visible" });
        const oldPing = probes(ws).at(-1)!;
        client.checkInboundSilence();
        expect(probes(ws).at(-1)!.id).not.toBe(oldPing.id);
        ws.emitMessage(gatewaySuccessFrame(oldPing.id, {}));
      }
      expect(probes(ws).length - earlierPings).toBe(resumed ? 2 : 1);
      const activePing = probes(ws).at(-1)!;
      chatTimeouts.replyProbeMs = 1_000;
      if (regular) {
        await vi.advanceTimersByTimeAsync(24_249);
      } else {
        await advanceWithTicks(ws, (override ?? 15_000) - 1);
      }
      clearInterval(ticks);
      if (!regular) {
        expect(probes(ws).at(-1)?.id).toBe(activePing.id);
      }
      if (outcome === "streaming") {
        const scope = { sessionKey: params.sessionKey, runId: params.idempotencyKey };
        const payload = { ...scope, state: "delta", seq: 1, deltaText: "x", replace: true };
        ws.emitMessage({ type: "event", event: "chat", payload });
      } else if (outcome === "late" || outcome === "late after resume") {
        ws.emitMessage(gatewaySuccessFrame(originalId, { status: "started" }));
      } else if (outcome === "rejected ping") {
        ws.emitMessage({
          type: "res",
          id: activePing.id,
          ok: false,
          error: { code: "UNAVAILABLE", message: "busy" },
        });
      }
      if (!override && outcome !== "unanswered" && !resumedWithoutAck) {
        if (outcome !== "acknowledged") {
          await advanceWithTicks(ws, 4_000);
        }
        ws.emitMessage(gatewaySuccessFrame(id, { status: "started" }));
        expect(await retry).toEqual({ status: "started" });
        await advanceWithTicks(ws, 16_000);
        expect(ws.lastClose).toBeNull();
      } else {
        await expectReplacement(ws, "gateway first reply timeout");
        expect(onRequestTiming).toHaveBeenCalledWith(
          expect.objectContaining({
            id: activePing.id,
            method: "health.ping",
            durationMs: override ?? 15_000,
          }),
        );
        expect(await retry).toMatchObject({
          message: "gateway closed (4000): gateway first reply timeout",
        });
      }
      client.stop();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([
    ["chat.send", { sessionKey: "first", message: "Hello", idempotencyKey: "first" }, 300_000],
    ["chat.history", { sessionKey: "first" }, null],
    ["sessions.describe", { key: "first" }, 25_000],
    [subscribeMethod, { key: "first" }, null],
  ] as const)(
    "expires only the unanswered %s while a later send and history share the socket",
    async (method, params, timeoutMs) => {
      const onRequestTiming = vi.fn();
      const client = createClient({ ...webchat, onRequestTiming });
      const ws = await openChat(client, 0);
      const waiting = client.request(method, params, { timeoutMs }).catch(asError);
      const first = JSON.parse(ws.sent.at(-1)!);
      await advanceWithTicks(ws, 15_000);
      const later = startChat(client);
      const laterId = JSON.parse(ws.sent.at(-1)!).id;
      await advanceWithTicks(ws, 30_000);
      const history = startChat(client, subscribeMethod);
      await vi.advanceTimersByTimeAsync(0);
      const { id } = JSON.parse(ws.sent.at(-1)!);
      const reply = {
        key: "main",
        initialHistory: { ok: true, payload: { messages: ["x".repeat(87_300)] } },
      };
      const text = JSON.stringify(gatewaySuccessFrame(id, reply));
      for (let offset = 0; offset < text.length; offset += 8192) {
        ws.emitMessage([cap, id, offset, text.length, text.slice(offset, offset + 8192)]);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(ws.lastClose).toBeNull();
      }
      expect(await waiting).toMatchObject({
        ...sentTimeout,
        method,
        timeoutMs: timeoutMs === 25_000 ? 25_000 : 60_000,
      });
      expect(await history).toMatchObject(reply);
      ws.emitMessage(gatewaySuccessFrame(first.id, {}));
      ws.emitMessage(gatewaySuccessFrame(laterId, { status: "started" }));
      expect(await later).toEqual({ status: "started" });
      expect(onRequestTiming.mock.calls.filter(([t]) => t.id === first.id)).toHaveLength(1);
      expect(wsInstances).toHaveLength(1);
      client.stop();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([
    ["complete", 11, 2400, 0],
    ["retained cancel", 11, 2400, 0],
    ["stall", 4, 6000, 26000],
    ["prior ping", 1, 6000, 47000],
    ["cancel", 4, 6000, 57000],
    ["unconfirmed", 3, 6000, 20000],
    ["absolute", 9, 6000, 69000],
    ["expiry with ticks", 19, 3000, 60000],
    ["late parts after cancel", 2, 500, 60000],
    ["late parts after timeout", 2, 500, 60000],
    ["late final fragment after cancel", 2, 500, 60000],
    ["late final fragment after timeout", 2, 500, 60000],
    ["late reply after cancel", 2, 500, 60500],
    ["late reply after timeout", 2, 500, 60500],
  ] as const)("bounds subscription progress: %s", async (scenario, count, interval, deadline) => {
    const onRequestTiming = vi.fn();
    const client = createClient({ clientName: "openclaw-control-ui", onRequestTiming });
    const delay = scenario === "stall" || scenario === "absolute" ? 2_400 : 0;
    const ping = scenario === "prior ping" ? 8_000 : 0;
    const ws = await openChat(client, scenario === "unconfirmed" ? undefined : delay, ping);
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
      await vi.advanceTimersByTimeAsync(3_001);
      expect(ws.lastClose).toBeNull();
      expect(received).not.toHaveBeenCalled();
    } else if (deadline) {
      await vi.advanceTimersByTimeAsync(deadline - count * interval - 1);
      expect(ws.lastClose).toBeNull();
      if (deadline >= 60_000) {
        const before = probes(ws).length;
        await vi.advanceTimersByTimeAsync(1);
        expect(ws.lastClose).toBeNull();
        expect(probes(ws)).toHaveLength(before + 1);
        const silenceDeadline = late ? 62_000 : 74_000;
        await vi.advanceTimersByTimeAsync(silenceDeadline - deadline - 1);
      }
      await expectReplacement(ws);
      await pending;
      expect(received).not.toHaveBeenCalled();
    } else {
      await pending;
      expect(received).toHaveBeenCalledExactlyOnceWith(payload);
    }
    expect(onRequestTiming.mock.calls.filter(([timing]) => timing.id === id)).toHaveLength(1);
    expect(JSON.parse(ws.sent[0]!).params.caps).toContain(cap);
  });

  it.each([
    ["history", 12_000, null, 0, 11, 0],
    ["history with fast ticks", 12_000, null, 0, 11, 1_000],
    ["bare with ticks", undefined, 90_000, 0, 11, 3_000],
    ["bare advancing", undefined, null, 0, 11],
    ["history advancing", undefined, null, 0, 11],
    ["bare stalled", undefined, null, 69_000, 9],
    ["bare recent", undefined, null, 74_000, 10],
    ["bare", 12_000, null, 60_000],
    ["unconfigured history", undefined, null, 60_000],
    ["invalid history budget", -1, null, 60_000],
    ["explicit timeout", 12_000, 80_000, 80_000],
    ["short history", 12_000, null, 18_000],
    ["long history", 90_000, undefined, 96_000],
    ["late parts", 12_000, null, 18_000],
    ["hidden tab", 12_000, null, 18_000],
  ] as const)(
    "bounds direct subscription: %s",
    async (name, historyMs, timeoutMs, end, count?: number, tick = 1_000) => {
      const chatTimeouts = historyMs && { idleMs: count ? 33_000 : 4_000, historyMs };
      const onRequestTiming = vi.fn();
      const client = createClient({ ...webchat, onRequestTiming, chatTimeouts });
      const ws = await connect(client, tick === 1_000 ? tick : 30_000, [cap]);
      const params = { key: "main", ...(name.startsWith("bare") ? {} : openingHistory) };
      const result = client.request(subscribeMethod, params, { timeoutMs }).catch(asError);
      const { id } = JSON.parse(ws.sent.at(-1)!);
      const timings = () => onRequestTiming.mock.calls.filter(([t]) => t.id === id);
      const payload = "x".repeat(count ? 87_300 : name === "late parts" ? 25_000 : 18_000);
      const text = JSON.stringify(gatewaySuccessFrame(id, payload));
      const part = (offset: number) =>
        ws.emitMessage([cap, id, offset, text.length, text.slice(offset, offset + 8192)]);
      const gap = count ? (name === "bare recent" ? 5_900 : 6_000) : 3_000;
      const offsets = count ? Array.from({ length: count }, (_, i) => i * 8192) : [0, 8192, 8192];
      const pulse = () => ws.emitMessage({ type: "event", event: "tick" });
      const ticks = tick ? setInterval(pulse, tick) : undefined;
      for (const offset of offsets) {
        await vi.advanceTimersByTimeAsync(gap);
        expect(timings()).toHaveLength(0);
        part(offset);
      }
      if (end) {
        await vi.advanceTimersByTimeAsync(end - gap * offsets.length - 1);
        expect(timings()).toHaveLength(0);
      }
      clearInterval(ticks);
      expect(ws.lastClose).toBeNull();
      if (!end) {
        expect(await result).toBe(payload);
      } else if (timeoutMs || name.startsWith("bare") || !historyMs || historyMs < 0) {
        await expectReplyTimeout(ws, result, timeoutMs ?? 60_000);
      } else {
        const other = client.request("sessions.list", {}).catch(asError);
        const otherId = JSON.parse(ws.sent.at(-1)!).id;
        if (name === "hidden tab") {
          Object.assign(document, { visibilityState: "hidden" });
          await vi.advanceTimersByTimeAsync(1_001);
          expect(timings()[0]?.[0].durationMs).toBe(end);
          part(16_384);
          Object.assign(document, { visibilityState: "visible" });
        } else if (name === "late parts") {
          vi.setSystemTime(Date.now() + 2);
          part(16_384);
          part(24_576);
        } else {
          await vi.advanceTimersByTimeAsync(1);
        }
        const error = { ...sentTimeout, method: subscribeMethod, timeoutMs: historyMs };
        expect(await result).toMatchObject(error);
        ws.emitMessage(gatewaySuccessFrame(otherId, { sessions: [] }));
        expect(await other).toEqual({ sessions: [] });
        await advanceWithTicks(ws, 60_000);
        expect(ws.lastClose).toBeNull();
        expect(wsInstances).toHaveLength(1);
      }
      expect(timings()).toHaveLength(1);
      expect(JSON.parse(ws.sent[0]!).params.caps).toContain(cap);
    },
  );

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
      expect(ws.lastClose).toBeNull();
      expect(probes(ws)[0]?.method).toBe("health.ping");
      const viewer = laterReplies && client.request("sessions.viewers.set", { sessionKeys: [] });
      ws.emitMessage(gatewaySuccessFrame(JSON.parse(ws.sent.at(-1)!).id, {}));
      await viewer;
      await advanceWithTicks(ws, 16_000);
      expect(ws.lastClose).toBeNull();
      expect(wsInstances).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(1);
    },
  );

  async function beginPipeline(client: GatewayBrowserClient) {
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
    return { ws, connectFrame };
  }

  it("times a pipelined subscription from the send, without probing during the handshake", async () => {
    const client = createClient();
    const { ws, connectFrame } = await beginPipeline(client);
    const pending = client
      .request(
        "sessions.messages.subscribe",
        { key: "main", initialHistory: { cursor: "history" } },
        { timeoutMs: null },
      )
      .catch(asError);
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
    await expectMissedReplyProbe(ws, pending);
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
      const newer = client.request("chat.send", {}, { timeoutMs: null }).catch(asError);
      vi.setSystemTime(Date.now() + shift);
      await vi.advanceTimersByTimeAsync(3_000);
      ws.emitMessage({ type: "res", id: olderId, ok: true, payload: {} });
      await older;
      await vi.advanceTimersByTimeAsync(56_999);
      expect(probes(ws)).toHaveLength(1);
      expect(ws.lastClose).toBeNull();
      await expectMissedReplyProbe(ws, newer);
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
    ["environments.adoptSuggestedProfile", { id: "demo" }, null],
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

  it("keeps the silence probe running when discarded subscription parts do not advance", async () => {
    const client = createClient(webchat);
    const ws = await openChat(client, 0);
    const read = client
      .request(subscribeMethod, { key: "main" }, { timeoutMs: 1_000 })
      .catch(asError);
    const { id } = JSON.parse(ws.sent.at(-1)!);
    const text = JSON.stringify(gatewaySuccessFrame(id, "x".repeat(18_000)));
    const first = [cap, id, 0, text.length, text.slice(0, 8192)];
    ws.emitMessage(first);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await read).toMatchObject(sentTimeout);
    expect(probes(ws)).toHaveLength(2);
    ws.emitMessage(first);
    ws.emitMessage([cap, id, 8192, text.length + 1, text.slice(8192, 16_384)]);
    ws.emitMessage([cap, "untracked", 0, text.length, text.slice(0, 8192)]);
    await vi.advanceTimersByTimeAsync(9_999);
    await expectReplacement(ws);
  });

  it("keeps an accepted operation open when an expired subscription sends a late part", async () => {
    const client = createClient(webchat);
    const ws = await connect(client, 30_000, [cap, "long-operation-receipts-v1"]);
    const read = client
      .request(subscribeMethod, { key: "main" }, { timeoutMs: 1_000 })
      .catch(asError);
    const id = JSON.parse(ws.sent.at(-1)!).id;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await read).toMatchObject(sentTimeout);
    const pending = client
      .request(
        "sessions.companion.ask",
        { sessionKey: "main", question: "Ready?" },
        { timeoutMs: 310_000 },
      )
      .catch(asError);
    const operation = JSON.parse(ws.sent.at(-1)!).id;
    ws.emitMessage(gatewaySuccessFrame(operation, { status: "accepted" }));
    const text = JSON.stringify(gatewaySuccessFrame(id, "x".repeat(9_000)));
    ws.emitMessage([cap, id, 0, text.length, text.slice(0, 8192)]);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(ws.lastClose).toBeNull();
    ws.emitMessage(gatewaySuccessFrame(operation, { done: true }));
    expect(await pending).toEqual({ done: true });
  });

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
      const pending = client.request(method, params, { timeoutMs: null }).catch(asError);
      for (let i = 0; i < 14; i++) {
        await vi.advanceTimersByTimeAsync(4_000);
        ws.emitMessage({ type: "event", event: "tick" });
      }
      await vi.advanceTimersByTimeAsync(3_999);
      await expectReplyTimeout(ws, pending);
    },
  );

  it("bounds even a detached command when the Gateway supports receipts", async () => {
    const client = createClient();
    const ws = await connect(client, 30_000, ["long-operation-receipts-v1"]);
    const pending = client
      .request("chat.send", {}, { timeoutMs: 300_000, detachedCommand: true })
      .catch(asError);
    for (let seq = 1; seq <= 5; seq++) {
      await vi.advanceTimersByTimeAsync(10_000);
      ws.emitMessage({ type: "event", event: "tick", seq });
    }
    await vi.advanceTimersByTimeAsync(9_999);
    await expectReplyTimeout(ws, pending);
  });

  async function expectMissedReplyProbe(
    ws: MockWebSocket,
    request?: Promise<unknown>,
    sockets = 2,
  ) {
    const previous = probes(ws).length;
    if (request) {
      await expectReplyTimeout(ws, request);
    } else {
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(ws.lastClose).toBeNull();
    expect(probes(ws)).toHaveLength(previous + 1);
    if (request) {
      await vi.advanceTimersByTimeAsync(14_999);
    } else {
      await advanceWithTicks(ws, 14_999);
    }
    await expectReplacement(ws, "gateway first reply timeout", sockets);
  }

  async function beforeSilentDeadline(ws: MockWebSocket, remaining: number) {
    await advanceWithTicks(ws, remaining - 15_000);
    ws.emitMessage({ type: "event", event: "tick" });
    await vi.advanceTimersByTimeAsync(14_999);
  }

  async function advanceWithTicks(ws: MockWebSocket, ms: number) {
    for (let elapsed = 4_000; elapsed <= ms; elapsed += 4_000) {
      await vi.advanceTimersByTimeAsync(4_000);
      ws.emitMessage({ type: "event", event: "tick" });
    }
    await vi.advanceTimersByTimeAsync(ms % 4_000);
  }

  it.each([
    ["narration", "acknowledged", "browser"],
    ...["unsubscribe", "sidebar"].flatMap((path) =>
      ["acknowledged", "unanswered", "rejected", "other request", "replacement"].map((outcome) => [
        path,
        outcome,
        "browser",
      ]),
    ),
    ...["legacy", "ios", "android", "native-auth"].flatMap((host) =>
      ["unsubscribe", "sidebar"].flatMap((path) =>
        ["acknowledged", "unanswered"].map((outcome) => [path, outcome, host]),
      ),
    ),
  ])(
    "settles only acknowledged opening-history cleanup (%s, %s, %s)",
    async (path, outcome, host) => {
      vi.stubGlobal("document", Object.assign(new EventTarget(), document));
      if (host === "ios" || host === "android") {
        Object.assign(window, {
          __OPENCLAW_NATIVE_EMBED__: { platform: host, formFactor: "phone" },
        });
      }
      await preloadSessionMessageSubscriptions();
      const client = createClient({
        ...(host === "legacy" ? {} : webchat),
        nativeConnectAuth:
          host === "native-auth"
            ? async ({ nonce, signedAt }) => ({
                client: { id: "openclaw-macos", mode: "ui", platform: "darwin", version: "test" },
                scopes: ["operator.read"],
                auth: { deviceToken: "native-device-token" },
                device: {
                  id: "native-device",
                  publicKey: "test",
                  signature: "test",
                  nonce,
                  signedAt,
                },
              })
            : undefined,
      });
      const ws = await openChat(client, host === "browser" ? 30 : undefined);
      expect(client.managesInitialHistoryTimeout).toBe(host === "browser");
      const { gateway } = harness.createGatewayHarness(client);
      const { subscribeMessages } = harness.createTestSessionCapability(gateway);
      if (path === "sidebar") {
        const sidebar = subscribeMessages("main", { mode: "narration" });
        await vi.advanceTimersByTimeAsync(0);
        ws.emitMessage(gatewaySuccessFrame(JSON.parse(ws.sent.at(-1)!).id, { key: "main" }));
        await sidebar;
      }
      const started = Date.now();
      const query = path === "narration" ? { mode: "narration" as const } : openingHistory;
      const history = subscribeMessages("main", query).catch(asError);
      await vi.advanceTimersByTimeAsync(0);
      const opening = JSON.parse(ws.sent.at(-1)!);
      expect(opening).toMatchObject({ method: subscribeMethod, params: query });
      await advanceWithTicks(ws, 4_000);
      const other =
        outcome === "other request" &&
        client.request("sessions.list", {}, { timeoutMs: null }).catch(asError);
      await advanceWithTicks(ws, 26_000);
      expect(await history).toMatchObject({ ...sentTimeout, timeoutMs: 30_000 });
      const cleanup = JSON.parse(ws.sent.at(-1)!);
      expect(cleanup).toMatchObject({
        method: path === "sidebar" ? subscribeMethod : "sessions.messages.unsubscribe",
        params: {
          key: "main",
          subscriptionId: opening.params.subscriptionId,
          ...(path === "sidebar" ? { mode: "narration" } : {}),
        },
      });
      expect(cleanup.params.initialHistory).toBeUndefined();
      if (outcome === "replacement") {
        await advanceWithTicks(ws, 1_000);
        const replacement = client
          .request(subscribeMethod, opening.params, {
            initialHistoryResponseWindow: true,
            timeoutMs: 1_000,
          })
          .catch(asError);
        await advanceWithTicks(ws, 1_000);
        expect(await replacement).toMatchObject({ ...sentTimeout, timeoutMs: 1_000 });
      }
      if (outcome !== "unanswered") {
        ws.emitMessage(
          outcome === "rejected"
            ? gatewayErrorFrame(cleanup.id, { code: "UNAVAILABLE", message: "busy" })
            : gatewaySuccessFrame(cleanup.id, { key: "main" }),
        );
      }
      const deadline =
        outcome === "other request" ? 64_000 : outcome === "replacement" ? 91_000 : 60_000;
      await beforeSilentDeadline(ws, deadline - (Date.now() - started));
      expect(ws.lastClose).toBeNull();
      if (outcome === "acknowledged") {
        await advanceWithTicks(ws, 16_001);
        expect(ws.lastClose).toBeNull();
      } else {
        await expectMissedReplyProbe(ws);
        await other;
      }
    },
  );

  it.each([
    ...["unsubscribe", "sidebar"].flatMap((path) =>
      ["retry", "readmission"].map((recovery) => [path, recovery, "acknowledged"]),
    ),
    ...["retry", "readmission"].flatMap((recovery) =>
      [
        "unanswered",
        "rejected",
        "active cleanup",
        "active history",
        "settles later",
        "replacement",
        "other request",
      ].map((outcome) => ["sidebar", recovery, outcome]),
    ),
  ])("settles expired cleanup after %s %s (%s)", async (path, recovery, outcome) => {
    const onRequestTiming = vi.fn();
    const client = createClient({
      ...webchat,
      chatTimeouts: { idleMs: 33_000, historyMs: 12_000 },
      onRequestTiming,
    });
    const ws = await openChat(client, 30);
    const subscriptions = coordinator(client);
    if (path === "sidebar") {
      const sidebar = subscriptions.acquire("main", { agentId: "main", mode: "narration" });
      ws.emitMessage(gatewaySuccessFrame(JSON.parse(ws.sent.at(-1)!).id, { key: "main" }));
      await sidebar;
    }
    let retry: (() => Promise<void>) | undefined;
    const started = Date.now();
    const history = subscriptions
      .acquire("main", {
        ...openingHistory,
        agentId: "main",
        releaseOnTimeout: (cleanup) => {
          retry = cleanup;
          return cleanup();
        },
      })
      .catch(asError);
    await vi.advanceTimersByTimeAsync(0);
    const opening = JSON.parse(ws.sent.at(-1)!);
    expect(opening).toMatchObject({ method: subscribeMethod, params: openingHistory });
    await advanceWithTicks(ws, 12_000);
    expect(await history).toMatchObject({ ...sentTimeout, timeoutMs: 12_000 });
    const cleanup = JSON.parse(ws.sent.at(-1)!);
    expect(cleanup).toMatchObject({
      method: path === "sidebar" ? subscribeMethod : "sessions.messages.unsubscribe",
      params: { key: "main", agentId: "main", subscriptionId: opening.params.subscriptionId },
    });
    expect(cleanup.params.initialHistory).toBeUndefined();
    await advanceWithTicks(ws, 1_000);
    const active = outcome.startsWith("active") || outcome === "settles later";
    let other =
      (active || outcome === "other request") &&
      client
        .request(
          outcome === "other request"
            ? "sessions.list"
            : outcome === "active history"
              ? subscribeMethod
              : cleanup.method,
          outcome === "active history" ? opening.params : cleanup.params,
          outcome === "active history"
            ? { initialHistoryResponseWindow: true, timeoutMs: 30_000 }
            : { timeoutMs: outcome === "settles later" ? 30_000 : null },
        )
        .catch(asError);
    await advanceWithTicks(ws, 29_000);
    expect(onRequestTiming).toHaveBeenCalledWith(
      expect.objectContaining({ id: cleanup.id, ok: false, errorCode: "CLIENT_TIMEOUT" }),
    );
    assert(retry);
    const recovered = (
      recovery === "retry"
        ? retry()
        : subscriptions.acquire("main", { agentId: "main", ...openingHistory })
    ).catch(asError);
    await vi.advanceTimersByTimeAsync(0);
    const confirming = JSON.parse(ws.sent.at(-1)!);
    expect(confirming.id).not.toBe(cleanup.id);
    expect(confirming).toMatchObject({
      method: recovery === "retry" ? cleanup.method : subscribeMethod,
      params: { key: "main", agentId: "main", subscriptionId: opening.params.subscriptionId },
    });
    expect(confirming.params.initialHistory).toEqual(
      recovery === "retry" ? undefined : openingHistory.initialHistory,
    );
    if (outcome === "replacement") {
      await advanceWithTicks(ws, 1_000);
      other = client.request(cleanup.method, cleanup.params, { timeoutMs: 1_000 }).catch(asError);
      await advanceWithTicks(ws, 1_000);
      expect(await other).toMatchObject({ ...sentTimeout, timeoutMs: 1_000 });
    } else if (outcome === "settles later") {
      await advanceWithTicks(ws, 2_000);
      expect(await other).toMatchObject({ ...sentTimeout, timeoutMs: 30_000 });
    }
    if (outcome !== "unanswered") {
      ws.emitMessage(
        outcome === "rejected"
          ? gatewayErrorFrame(confirming.id, { code: "INVALID_REQUEST", message: "rejected" })
          : gatewaySuccessFrame(confirming.id, {
              key: "main",
              ...(recovery === "readmission"
                ? { initialHistory: { ok: true, payload: { messages: [] } } }
                : {}),
            }),
      );
      const result = await recovered;
      if (outcome === "rejected") {
        expect(result).toMatchObject({ code: "INVALID_REQUEST" });
      } else if (recovery === "readmission") {
        expect(result).toMatchObject({
          initialHistory: { ok: true, payload: { messages: [] } },
        });
      }
    }
    const deadline =
      outcome === "unanswered" || outcome === "rejected"
        ? 60_000
        : outcome === "replacement"
          ? 103_000
          : active || outcome === "other request"
            ? 73_000
            : 76_000;
    await beforeSilentDeadline(ws, deadline - (Date.now() - started));
    expect(ws.lastClose).toBeNull();
    if (outcome === "active history") {
      expect(await other).toMatchObject({ ...sentTimeout, timeoutMs: 30_000 });
    }
    if (outcome === "acknowledged") {
      await advanceWithTicks(ws, 16_001);
      expect(ws.lastClose).toBeNull();
    } else {
      await expectMissedReplyProbe(ws);
      await other;
      await recovered;
    }
  });

  it.each([
    ["sessions.messages.unsubscribe", "key"],
    ["sessions.messages.unsubscribe", "agentId"],
    ["sessions.messages.unsubscribe", "subscriptionId"],
    [subscribeMethod, "key"],
    [subscribeMethod, "agentId"],
    [subscribeMethod, "subscriptionId"],
  ])("keeps opening-history deadlines for mismatched cleanup (%s, %s)", async (method, field) => {
    const client = createClient(webchat);
    const ws = await openChat(client, 30);
    const identity = { key: "main", agentId: "main", subscriptionId: "opening" };
    const history = client
      .request(
        subscribeMethod,
        { ...identity, ...openingHistory },
        {
          initialHistoryResponseWindow: true,
          timeoutMs: 1_000,
        },
      )
      .catch(asError);
    await advanceWithTicks(ws, 1_000);
    expect(await history).toMatchObject({ ...sentTimeout, timeoutMs: 1_000 });
    const cleanup = client.request(method, { ...identity, [field]: "other", mode: "narration" });
    ws.emitMessage(gatewaySuccessFrame(JSON.parse(ws.sent.at(-1)!).id, {}));
    await cleanup;
    await beforeSilentDeadline(ws, 59_000);
    await expectMissedReplyProbe(ws);
  });

  it.each([
    [false, true],
    [false, false],
    [true, true],
    [true, false],
    [false, false, true],
    [false, true, true],
  ])(
    "probes a timed-out session status during a live reply (canceled wake: %s, responsive: %s) [case %#]",
    async (wake, responsive, textDeltas = false) => {
      const onEvent = vi.fn();
      const client = createClient({ ...webchat, onEvent });
      const ws = await connect(client);
      const status = client
        .request("sessions.describe", { key: "main" }, { timeoutMs: 25_000 })
        .catch(asError);
      const delta = (seq: number) => {
        const payload = {
          sessionKey: "main",
          runId: "answer",
          seq,
          state: "delta",
          ...(textDeltas && { deltaText: "x" }),
          message: { role: "assistant", content: "x".repeat(seq) },
        };
        ws.emitMessage({ type: "event", event: "chat", payload });
        expect(onEvent).toHaveBeenLastCalledWith(expect.objectContaining({ payload }));
      };
      let seq = 0;
      const streamUntil = async (last: number) => {
        while (seq < last) {
          await vi.advanceTimersByTimeAsync(3_000);
          delta(++seq);
        }
      };
      await streamUntil(9);
      expect(await status).toMatchObject(sentTimeout);
      if (wake) {
        client.checkInboundSilence(true);
        const [ping] = probes(ws);
        assert(ping?.method === "health.ping");
        await streamUntil(10);
        ws.emitMessage(gatewaySuccessFrame(ping.id, {}));
      }
      await streamUntil(14);
      expect(probes(ws)).toHaveLength(wake ? 1 : 0);
      await streamUntil(15);
      const late = probes(ws)[wake ? 1 : 0];
      assert(late?.method === "health.ping", "expected the 45-second status ping");
      if (responsive) {
        ws.emitMessage(gatewaySuccessFrame(late.id, {}));
      }
      await streamUntil(21);
      expect(ws.lastClose).toBeNull();
      expect(probes(ws)).toHaveLength((wake ? 2 : 1) + (responsive ? 0 : 1));
      if (!responsive) {
        await streamUntil(24);
        await vi.advanceTimersByTimeAsync(2_999);
        await expectReplacement(ws, "gateway first reply timeout");
      }
    },
  );

  it.each([
    ["recording", "assistant"],
    ["recording", "history"],
    ["recording", "status"],
    ["agent.wait", "assistant"],
  ] as const)("recovers an unanswered %s during sibling %s traffic", async (operation, traffic) => {
    const client = createClient(webchat);
    const ws = await openChat(client, 0);
    const waiting =
      operation === "agent.wait"
        ? client.request("agent.wait", { runId: "waiting", timeoutMs: 30_000 }, { timeoutMs: null })
        : client.request(
            "chat.send",
            {
              sessionKey: "agent:main:voice",
              idempotencyKey: "recording",
              message: "",
              attachments: [{ type: "native-audio", mimeType: "audio/wav", content: "UklGRg==" }],
            },
            { timeoutMs: null, retainSentResultOnAbort: true },
          );
    const result = waiting.catch(asError);
    const sessionKey = "agent:main:other";
    if (traffic === "assistant") {
      for (let seq = 1; seq <= 19; seq++) {
        await vi.advanceTimersByTimeAsync(3_000);
        ws.emitMessage({
          type: "event",
          event: "chat",
          payload: {
            sessionKey,
            runId: "reply",
            state: "delta",
            seq,
            deltaText: "x",
            replace: seq === 1,
          },
        });
      }
      await vi.advanceTimersByTimeAsync(2_999);
    } else {
      await advanceWithTicks(ws, 45_000);
      if (traffic === "status") {
        const status = client.request("sessions.describe", { key: sessionKey });
        ws.emitMessage(gatewaySuccessFrame(JSON.parse(ws.sent.at(-1)!).id, { session: null }));
        await status;
      } else {
        void client.request(subscribeMethod, { key: sessionKey, ...openingHistory }).catch(asError);
        const { id } = JSON.parse(ws.sent.at(-1)!);
        const text = JSON.stringify(
          gatewaySuccessFrame(id, {
            key: sessionKey,
            initialHistory: { ok: true, payload: { messages: ["x".repeat(40_000)] } },
          }),
        );
        for (let offset = 0; offset < 3 * 8192; offset += 8192) {
          ws.emitMessage([cap, id, offset, text.length, text.slice(offset, offset + 8192)]);
          await vi.advanceTimersByTimeAsync(4_000);
        }
      }
      await advanceWithTicks(ws, traffic === "history" ? 2_999 : 14_999);
    }
    await expectReplyTimeout(ws, result);
  });

  it.each([12_000, 120_000])(
    "keeps the send deadline after a separate status reply with a %i ms idle timeout",
    async (idleMs) => {
      const client = createClient({ ...webchat, chatTimeouts: { idleMs, historyMs: 30_000 } });
      const ws = await connect(client);
      const send = client
        .request(
          "chat.send",
          { sessionKey: "main", message: "Hello", idempotencyKey: "one" },
          { timeoutMs: 300_000 },
        )
        .catch(asError);
      await advanceWithTicks(ws, 45_000);
      const status = client.request("sessions.describe", { key: "main" });
      ws.emitMessage(gatewaySuccessFrame(JSON.parse(ws.sent.at(-1)!).id, { session: null }));
      await status;
      await advanceWithTicks(ws, 14_999);
      await expectReplyTimeout(ws, send);
    },
  );

  it.each([null, 70_000, 95_000])(
    "keeps matching text within the send budget (%s)",
    async (timeoutMs) => {
      const client = createClient(webchat);
      const ws = await connect(client);
      const sessionKey = "agent:main:notes";
      const runId = "answer";
      const send = client
        .request(
          "chat.send",
          { sessionKey, message: "Hello", idempotencyKey: runId },
          { timeoutMs },
        )
        .catch(asError);
      await advanceWithTicks(ws, 45_000);
      ws.emitMessage({
        type: "event",
        event: "chat",
        payload: { sessionKey, runId, state: "delta", seq: 1, deltaText: "x", replace: true },
      });
      await advanceWithTicks(ws, (timeoutMs ?? 60_000) - 45_001);
      await expectReplyTimeout(ws, send, timeoutMs ?? 60_000);
    },
  );

  it("checks an older timed-out status behind a newer history request", async () => {
    vi.stubGlobal("WebSocket", HealthRespondingWebSocket);
    const client = createClient(webchat);
    const ws = await connect(client);
    const status = client
      .request("sessions.describe", { key: "main" }, { timeoutMs: 25_000 })
      .catch(asError);
    await advanceWithTicks(ws, 10_000);
    const history = client
      .request("chat.history", { sessionKey: "main" }, { timeoutMs: 60_000 })
      .catch(asError);
    const { id } = JSON.parse(ws.sent.at(-1)!);
    await advanceWithTicks(ws, 35_000);
    expect(await status).toMatchObject(sentTimeout);
    expect(probes(ws).map((ping) => ping.method)).toEqual(["health.ping"]);
    await advanceWithTicks(ws, 15_000);
    expect(ws.lastClose).toBeNull();
    ws.emitMessage(gatewaySuccessFrame(id, { messages: [] }));
    expect(await history).toEqual({ messages: [] });
  });

  it.each([
    ["newer", 29_000],
    ["earlier", 24_000],
    ["rejected", 29_000],
    ["pending at the late check", 44_000],
  ] as const)(
    "only retires an expired session status deadline after a newer successful ping (%s)",
    async (mode, pingAt) => {
      const client = createClient(webchat);
      const ws = await connect(client);
      const sentAt = Date.now();
      const status = client
        .request("sessions.describe", { key: "main" }, { timeoutMs: 25_000 })
        .catch(asError);
      await advanceWithTicks(ws, 4_000);
      const send = client.request("chat.send", {}, { timeoutMs: null }).catch(asError);
      await advanceWithTicks(ws, pingAt - 4_000);
      client.checkInboundSilence(true);
      const [ping] = probes(ws);
      assert(ping?.method === "health.ping");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await status).toMatchObject({ ...sentTimeout, timeoutMs: 25_000 });
      ws.emitMessage(
        mode === "rejected"
          ? gatewayErrorFrame(ping.id, { code: "UNAVAILABLE", message: "busy" })
          : gatewaySuccessFrame(ping.id, {}),
      );
      const deadline = mode === "earlier" || mode === "rejected" ? 60_000 : 64_000;
      await beforeSilentDeadline(ws, deadline - (Date.now() - sentAt));
      expect(probes(ws)).toHaveLength(mode === "earlier" ? 2 : 1);
      await expectMissedReplyProbe(ws);
      await send;
    },
  );

  it.each(["responsive", "one-way", "hidden", "resumed", "retry stalls"])(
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
      const resumed = connection === "resumed";
      if (resumed) {
        Object.assign(document, { visibilityState: "hidden" });
        await advanceWithTicks(ws, 4_000);
        Object.assign(document, { visibilityState: "visible" });
        client.checkInboundSilence();
        const fresh = probes(ws)[probesAtRetry + 1]!;
        expect(fresh.id).not.toBe(probe?.id);
        ws.emitMessage(gatewaySuccessFrame(fresh.id, {}));
      }
      await advanceWithTicks(ws, resumed ? 7_000 : 11_000);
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
          await beforeSilentDeadline(ws, 30_500);
          expect(ws.lastClose).toBeNull();
          await expectMissedReplyProbe(ws);
          return;
        }
        if (resumed) {
          await advanceWithTicks(ws, 15_000);
          expect(ws.lastClose).toBeNull();
        }
        ws.emitMessage(gatewaySuccessFrame(retryId, { messages: [] }));
        expect(await retry).toEqual({ messages: [] });
        expect(probes(ws).slice(probesAtRetry)).toHaveLength(
          connection === "hidden" ? 0 : resumed ? 2 : 1,
        );
      }
    },
  );

  it("does not replace the socket for a history check canceled during its probe", async () => {
    const client = createClient(webchat);
    const ws = await openChat(client, 0);
    const controller = new AbortController();
    const read = client.request("chat.history", {}, { signal: controller.signal });
    await advanceWithTicks(ws, 46_000);
    expect(probes(ws)).toHaveLength(1);
    controller.abort();
    await expect(read).rejects.toThrow(/abort/i);
    await advanceWithTicks(ws, 30_000);
    expect(ws.lastClose).toBeNull();
    expect(vi.getTimerCount()).toBe(1);
  });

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
    await expectReplyTimeout(ws, send);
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
    const pending = client.request("chat.send", {}, { timeoutMs: null }).catch(asError);
    const id = JSON.parse(ws.sent.at(-1)!).id;
    await vi.advanceTimersByTimeAsync(7_000);
    old.emitMessage({ type: "res", id, ok: true, payload: {} });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(probes(ws)).toHaveLength(2);
    ws.emitMessage({ type: "event", event: "tick" });
    await vi.advanceTimersByTimeAsync(49_999);
    expect(ws.lastClose).toBeNull();
    await expectMissedReplyProbe(ws, pending, 3);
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
