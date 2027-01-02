/* @vitest-environment jsdom */
/* @vitest-environment-options {"url":"http://127.0.0.1:18789/chat/main/current"} */
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { EarlyGateway, takeEarlyGatewaySubscription } from "../../api/gateway-boot.ts";
import {
  getLatestWebSocket,
  MockWebSocket,
  useNodeFakeTimers,
  wsInstances,
} from "../../api/gateway-socket.test-support.ts";
import { makeBootRoster } from "../../app/bootstrap.test-support.ts";
import { createGatewayCredentials } from "../../app/gateway-store.credentials.ts";
import { createApplicationGateway } from "../../app/gateway-store.ts";
import { loadSettings } from "../../app/settings.ts";
import { extractText } from "../../lib/chat/message-extract.ts";
import {
  createGatewayHarness,
  createTestSessionCapability,
  sessionsResult,
} from "../../lib/sessions/session-capability.test-support.ts";
import {
  gatewayErrorFrame,
  gatewaySuccessFrame,
} from "../../test-helpers/gateway-frames.test-support.ts";
import { sessionMutationGatewayHello } from "../../test-helpers/gateway-methods.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { chatHistoryRequestParams } from "./chat-history-request-params.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { getChatHistoryLoadState } from "./chat-history-state.ts";
import { makeRequestMock, requestCalls } from "./chat-host.test-support.ts";
import { createTestChatPane, getPaneTestRuntime } from "./chat-pane.test-support.ts";
import { untimedMessage } from "./chat-thread-fixtures.test-support.ts";
import { resetThreadPresentation } from "./components/chat-thread-interactions.ts";

beforeEach(() => {
  const style = document.documentElement.getAttribute("style");
  onTestFinished(() => {
    if (style === null) {
      document.documentElement.removeAttribute("style");
    } else {
      document.documentElement.setAttribute("style", style);
    }
  });
  useNodeFakeTimers();
  wsInstances.length = 0;
  vi.stubGlobal("WebSocket", MockWebSocket);
  let requestId = 0;
  vi.stubGlobal("crypto", { randomUUID: () => `early-pane-${++requestId}` });
});

afterEach(() => {
  resetThreadPresentation();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  "before drain",
  "busy",
  "after drain",
  "after reply",
  "late claim",
  "rejected",
  "timeout",
])("scopes unclaimed history to the opening pane (%s)", async (when) => {
  const key = "agent:main:current";
  const other = "agent:main:other";
  const initialHistory = { limit: 80 };
  const options = { url: "ws://example.test" };
  const href = location.href;
  onTestFinished(() => history.replaceState(null, "", href));
  const early = new EarlyGateway(options, key, initialHistory, href);
  const { client } = early;
  onTestFinished(() => client.stop());
  const socket = getLatestWebSocket();
  const frames = (method: string) =>
    socket.sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.method === method);
  const subscribe = () => frames("sessions.messages.subscribe");
  const unsubscribe = () => frames("sessions.messages.unsubscribe");
  socket.emitOpen();
  socket.emitConnectChallenge({ nonce: "opening", ts: Date.now() });
  await client.connectSent;
  socket.emitMessage(gatewaySuccessFrame(frames("connect")[0].id, sessionMutationGatewayHello()));
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(0);
  const opening = subscribe()[0];
  expect(opening.params).toMatchObject({ key, initialHistory });
  expect(early.adopt(options)).toBe(client);
  const { gateway } = createGatewayHarness(client);
  const sessions = createTestSessionCapability(gateway);
  const { pane } = createTestChatPane({ client, sessions });
  pane.sessionKey = key;
  const acquire = sessions.subscribeMessages.bind(sessions);
  const hold = Promise.withResolvers<void>();
  vi.spyOn(sessions, "subscribeMessages").mockImplementation(async (...args) => {
    await hold.promise;
    return acquire(...args);
  });
  getPaneTestRuntime(pane).start();
  history.replaceState(null, "", "/chat/main/other");
  const beforeDrain = when === "before drain" || when === "busy";
  if (beforeDrain) {
    pane.disconnectedCallback();
  }
  const peer = acquire(other, { initialHistory });
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(0);
  const request = subscribe().find((frame) => frame.params.key === other);
  socket.emitMessage(gatewaySuccessFrame(request.id, { key: other }));
  const reader = await peer;
  const reply = gatewaySuccessFrame(opening.id, {
    key,
    initialHistory: { ok: true, payload: { messages: ["unclaimed"] } },
  });
  if (when === "late claim") {
    await vi.advanceTimersByTimeAsync(11_000);
    const claimed = acquire(key, { initialHistory });
    socket.emitMessage(reply);
    expect((await claimed).initialHistory).toEqual({
      ok: true,
      payload: { messages: ["unclaimed"] },
    });
    expect(subscribe()).toHaveLength(2);
  } else if (when === "after reply") {
    socket.emitMessage(reply);
    await vi.advanceTimersByTimeAsync(0);
  }
  if (!beforeDrain) {
    pane.disconnectedCallback();
  }
  if (when === "timeout") {
    await vi.advanceTimersByTimeAsync(15_000);
    socket.emitMessage({ type: "event", event: "tick" });
    await vi.advanceTimersByTimeAsync(15_000);
  } else if (when === "rejected") {
    socket.emitMessage(
      gatewayErrorFrame(opening.id, { code: "INVALID_REQUEST", message: "denied" }),
    );
  } else if (beforeDrain || when === "after drain") {
    socket.emitMessage(reply);
  }
  hold.resolve();
  await vi.advanceTimersByTimeAsync(0);
  if (when === "rejected" || when === "late claim") {
    expect(unsubscribe()).toHaveLength(0);
  } else {
    expect(unsubscribe()).toMatchObject([
      { params: { key, subscriptionId: opening.params.subscriptionId } },
    ]);
    if (when === "busy") {
      socket.emitMessage(
        gatewayErrorFrame(unsubscribe()[0].id, {
          code: "UNAVAILABLE",
          message: "busy",
          retryable: true,
          retryAfterMs: 20,
        }),
      );
      await vi.advanceTimersByTimeAsync(20);
      expect(unsubscribe()).toHaveLength(2);
      expect(unsubscribe()[1].params).toEqual(unsubscribe()[0].params);
    }
    socket.emitMessage(gatewaySuccessFrame(unsubscribe().at(-1).id, {}));
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(takeEarlyGatewaySubscription(client, key, { initialHistory }, () => true)).toBeUndefined();
  if (when !== "late claim") {
    const reopened = acquire(key);
    await vi.advanceTimersByTimeAsync(0);
    expect(subscribe()).toHaveLength(3);
    const fresh = subscribe()[2];
    expect(fresh.params.key).toBe(key);
    expect(fresh.params.subscriptionId).not.toBe(opening.params.subscriptionId);
    socket.emitMessage(gatewaySuccessFrame(fresh.id, { key }));
    expect(await reopened).not.toHaveProperty("initialHistory");
  }
  expect(socket.lastClose).toBeNull();
  expect(wsInstances).toHaveLength(1);
  expect(reader.key).toBe(other);
});

it("keeps the buffered final once and pipelines the cursor on token reconnect", async () => {
  const key = "agent:main:current";
  const runId = "boot-stream-run";
  const row = {
    key,
    sessionId: "boot-session",
    kind: "direct" as const,
    updatedAt: 1,
    hasActiveRun: true,
    activeRunIds: [runId],
    status: "running" as const,
  };
  const cursor = "saved-cursor";
  const history: ChatHistoryResult = {
    messages: [untimedMessage("user", "Initial question", { id: "boot-question", seq: 1 })],
    sessionId: row.sessionId,
    sessionInfo: row,
    deltaCursor: cursor,
    inFlightRun: { runId, text: "", startedAt: 1 },
  };
  const hello = sessionMutationGatewayHello();
  const request = makeRequestMock({
    connect: { ...hello, auth: { ...hello.auth, method: "token", recoveryScope: "account" } },
    "users.self": { profile: { id: "account", emails: [] } },
    "agents.list": makeBootRoster(),
    "sessions.list": sessionsResult([row], 1),
    "sessions.describe": { session: row },
    "sessions.subscribe": { subscribed: true },
    "sessions.messages.subscribe": (params: {
      key: string;
      initialHistory?: unknown;
      includeApprovals?: boolean;
    }) => ({
      key: params.key,
      ...(params.initialHistory ? { initialHistory: { ok: true, payload: history } } : {}),
      ...(params.includeApprovals ? { approvalReplay: { sessionKey: key, approvals: [] } } : {}),
    }),
    "chat.metadata": { commands: [] },
    "models.authStatus": { ts: 1, providers: [] },
    "sessions.branches.list": { branches: [] },
    "question.list": { questions: [] },
    "session.suggestions.list": { suggestions: [] },
  });
  const {
    sessionKey: _key,
    agentId: _agent,
    ...initialHistory
  } = chatHistoryRequestParams("chat.startup", key, undefined, undefined, [], undefined, true);
  const options = { url: "ws://127.0.0.1:18789", token: "synthetic-token" };
  const early = new EarlyGateway(options, key, initialHistory, window.location.href);
  const socket = getLatestWebSocket();
  const send = socket.send.bind(socket);
  vi.spyOn(socket, "send").mockImplementation((data: string) => {
    send(data);
    const frame = JSON.parse(data) as { id: string; method: string; params?: unknown };
    void Promise.resolve(request(frame.method, frame.params)).then((payload) => {
      socket.emitMessage({ type: "res", id: frame.id, ok: true, payload });
    });
  });
  socket.emitOpen();
  socket.emitConnectChallenge({ nonce: "boot-pane", ts: 1_800_000_000_000 });
  await vi.advanceTimersByTimeAsync(0);

  const payload = { sessionKey: key, runId };
  socket.emitMessage({
    type: "event",
    event: "chat",
    seq: 1,
    payload: {
      ...payload,
      state: "delta",
      seq: 1,
      message: { role: "assistant", content: [{ type: "text", text: "Buffered" }] },
    },
  });
  socket.emitMessage({
    type: "event",
    event: "chat",
    seq: 2,
    payload: { ...payload, state: "delta", seq: 2, deltaText: " answer." },
  });
  socket.emitMessage({
    type: "event",
    event: "chat",
    seq: 3,
    payload: {
      ...payload,
      state: "final",
      seq: 3,
      message: untimedMessage("assistant", [{ type: "text", text: "Buffered answer." }], {
        id: "boot-answer",
        runId,
      }),
    },
  });

  const { pane, emitGatewayEvent } = createTestChatPane({ client: early.client });
  pane.sessionKey = key;
  pane.connectedClient = null;
  const { url: gatewayUrl, token } = options;
  const settings = { ...loadSettings(), gatewayUrl, token, sessionKey: key };
  const earlyGateway = { transport: early, credentials: createGatewayCredentials(true) };
  const gateway = createApplicationGateway(settings, "", "", { earlyGateway });
  onTestFinished(() => gateway.stop());
  onTestFinished(gateway.subscribeEvents((event) => emitGatewayEvent(event.event, event.payload)));
  gateway.start();
  expect(gateway.snapshot.client).toBe(early.client);
  getPaneTestRuntime(pane).start();
  await vi.advanceTimersByTimeAsync(0);
  await vi.dynamicImportSettled();
  await waitForSolid(() => {
    expect(getChatHistoryLoadState(pane.state).phase).toBe("committed");
    expect(pane.state.chatMessages.map((message) => extractText(message))).toEqual([
      "Initial question",
      "Buffered answer.",
    ]);
    expect(pane.state.chatRunId).toBeNull();
    expect(pane.state.chatStream).toBeNull();
  });
  expect(requestCalls(request, "chat.startup")).toHaveLength(0);
  expect(requestCalls(request, "chat.history")).toHaveLength(0);
  expect(
    requestCalls(request, "sessions.messages.subscribe").filter(
      ([, params]) => (params as { initialHistory?: unknown }).initialHistory !== undefined,
    ),
  ).toHaveLength(1);
  expect(wsInstances).toHaveLength(1);
  expect(pane.state.chatHistoryCursor?.cursor).toBe("saved-cursor");
  onTestFinished(gateway.subscribe((snapshot) => pane.applyGatewaySnapshot(snapshot)));
  socket.emitClose(1006, "disconnected");
  await vi.advanceTimersByTimeAsync(2_000);
  for (const replace of [false, true]) {
    if (replace) {
      expect(Object.keys(localStorage)).not.toContainEqual(expect.stringMatching(/bootRecord/));
      gateway.connect({ sessionKey: key });
    }
    expect(gateway.snapshot.client === early.client).toBe(!replace);
    expect(gateway.snapshot.client?.offlineRecoveryScope).toBe("account");
    expect(wsInstances).toHaveLength(replace ? 3 : 2);
    const retry = getLatestWebSocket();
    retry.emitOpen();
    const capabilities = ["chat-cursor-subscribe-pipeline-v1"];
    retry.emitConnectChallenge({ nonce: "retry", ts: Date.now(), capabilities });
    await vi.advanceTimersByTimeAsync(0);
    expect(retry.sent.map((frame) => JSON.parse(frame))).toMatchObject([
      { method: "connect", params: { auth: { token: options.token } } },
      { method: "sessions.messages.subscribe", params: { key, initialHistory: { cursor } } },
    ]);
  }
});
