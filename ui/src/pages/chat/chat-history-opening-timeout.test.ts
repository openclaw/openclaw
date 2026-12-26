// @vitest-environment node
import { expect, it, vi } from "vitest";
import { useHandshakeHarness } from "../../api/gateway-handshake.test-support.ts";
import { getLatestWebSocket, wsInstances } from "../../api/gateway-socket.test-support.ts";
import { preloadSessionMessageSubscriptions } from "../../lib/sessions/session-scoped-operations.ts";
import { gatewaySuccessFrame } from "../../test-helpers/gateway-frames.test-support.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { chatHistoryRequests, getChatHistoryLoadState } from "./chat-history-state.ts";
import { syncSelectedSessionMessageSubscription as sync } from "./chat-history-subscription.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { setChatHistoryCursor } from "./session-message-cache.ts";

let requestId = 0;
const createClient = useHandshakeHarness({ randomUUID: () => `opening-${++requestId}` });
const method = "sessions.messages.subscribe";
const key = "agent:main:selected";

it.each(["late", "slow hello", "saved cursor", "lost", "both lost", "replaced", "dead"])(
  "keeps opening history scoped after slow connect: %s",
  async (scenario) => {
    await preloadSessionMessageSubscriptions();
    vi.spyOn(performance, "now").mockImplementation(Date.now);
    const client = createClient({ clientName: "openclaw-control-ui" });
    client.start();
    const state = makeChatHost({ client, sessionKey: key, chatMessage: "draft", hello: null });
    state.connected = false;
    const pipelined = scenario === "saved cursor";
    const cursor = pipelined ? "saved" : undefined;
    setChatHistoryCursor(state, cursor);
    const pending = sync(state, { beforeHello: true, initialHistory: true });
    const ws = getLatestWebSocket();
    const subscriptions = () =>
      ws.sent.map((data) => JSON.parse(data)).filter((frame) => frame.method === method);
    await vi.advanceTimersByTimeAsync(29_227);
    ws.emitOpen();
    await vi.advanceTimersByTimeAsync(20_975);
    const capabilities = pipelined ? ["chat-cursor-subscribe-pipeline-v1"] : [];
    ws.emitConnectChallenge({ nonce: "opening", ts: Date.now(), capabilities });
    await client.connectSent;
    if (scenario === "slow hello" || pipelined) {
      await vi.advanceTimersByTimeAsync(50_000);
      expect(subscriptions()).toHaveLength(pipelined ? 1 : 0);
      expect(subscriptions()[0]?.params.initialHistory.cursor).toBe(cursor);
      expect(ws.lastClose).toBeNull();
    }
    const hello = gatewayHelloForMethods([method], []);
    const policy = { tickIntervalMs: 30_000 };
    ws.emitMessage(gatewaySuccessFrame(JSON.parse(ws.sent[0]!).id, { ...hello, policy }));
    state.connected = true;
    const admittedAt = Date.now();
    expect(sync(state)).toBe(pending);
    await vi.advanceTimersByTimeAsync(0);
    expect(subscriptions()).toHaveLength(1);
    const first = subscriptions()[0];
    expect(first.params.initialHistory).toBeDefined();
    const result = { ok: true, payload: { messages: [{ role: "assistant", content: "fresh" }] } };
    const respond = (id: string) =>
      ws.emitMessage(gatewaySuccessFrame(id, { key, initialHistory: result }));
    if (scenario === "dead") {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ws.lastClose?.code).toBe(4000);
      return;
    }
    const tick = () => ws.emitMessage({ type: "event", event: "tick" });
    const heartbeat = setInterval(tick, 5_000);
    await vi.advanceTimersByTimeAsync(30_977);
    expect(ws.lastClose).toBeNull();
    expect(getChatHistoryLoadState(state).phase).not.toBe("failed");
    expect(subscriptions()).toHaveLength(1);
    if (scenario === "replaced") {
      state.sessionKey = "agent:main:other";
      respond(first.id);
      await vi.advanceTimersByTimeAsync(0);
      const release = JSON.parse(ws.sent.at(-1)!);
      expect(release.method).toBe("sessions.messages.unsubscribe");
      ws.emitMessage(gatewaySuccessFrame(release.id, {}));
      await expect(pending).resolves.toBe(false);
      expect(chatHistoryRequests(state).initialHistory).toBeUndefined();
    } else {
      if (scenario === "lost" || scenario === "both lost") {
        await vi.advanceTimersByTimeAsync(15_000);
        expect(subscriptions()).toHaveLength(2);
        expect(subscriptions()[1].id).not.toBe(first.id);
        expect(subscriptions()[1].params.initialHistory).toEqual(first.params.initialHistory);
        ws.emitMessage(gatewaySuccessFrame(first.id, { key }));
      }
      if (scenario === "both lost") {
        await vi.advanceTimersByTimeAsync(admittedAt + 59_999 - Date.now());
        expect(getChatHistoryLoadState(state).phase).not.toBe("failed");
        await vi.advanceTimersByTimeAsync(1);
        expect(getChatHistoryLoadState(state)).toMatchObject({ phase: "failed", retryable: true });
        await expect(pending).resolves.toBe(false);
        respond(subscriptions()[1].id);
        expect(chatHistoryRequests(state).initialHistory).toBeUndefined();
        expect(subscriptions()).toHaveLength(2);
        const retry = sync(state, { force: true });
        await vi.advanceTimersByTimeAsync(0);
        expect(subscriptions()).toHaveLength(3);
        expect(subscriptions()[2].params).toEqual(subscriptions()[1].params);
        respond(subscriptions()[2].id);
        await expect(retry).resolves.toBe(true);
      } else {
        respond(subscriptions().at(-1).id);
        await expect(pending).resolves.toBe(true);
        expect(chatHistoryRequests(state).initialHistory?.result).toEqual(result);
      }
    }
    clearInterval(heartbeat);
    expect(state.chatMessage).toBe("draft");
    expect(ws.lastClose).toBeNull();
    expect(wsInstances).toHaveLength(1);
  },
);
