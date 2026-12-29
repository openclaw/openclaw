/* @vitest-environment jsdom */
/* @vitest-environment-options {"url":"http://127.0.0.1:18789/chat/main/current"} */
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { EarlyGateway } from "../../api/gateway-boot.ts";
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
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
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
