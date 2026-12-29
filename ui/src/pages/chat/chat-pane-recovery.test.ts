/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
import { coordinated } from "../../lib/sessions/session-roster-refresh.test-support.ts";
import { createSessionsListResult } from "../../test-helpers/chat-model.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayRequestError } from "../../test-helpers/gateway-errors.test-support.ts";
import { gatewayEventFrame } from "../../test-helpers/gateway-frames.test-support.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { getChatHistoryLoadState } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { expectRequestCounts, makeChatHost, makeRequestMock } from "./chat-host.test-support.ts";
import "./chat-outbox-readiness.ts";
import { createTestChatPane } from "./chat-pane.test-support.ts";
import { refreshCurrentChatSessionList } from "./chat-session.ts";
import { handlePageGatewayEvent } from "./chat-state-events.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { emitGatewayEvent, renderedTranscript } from "./chat-state.test-support.ts";
import { untimedMessage } from "./chat-thread-fixtures.test-support.ts";
import { admitStoredChatComposerQueueItemResult } from "./composer-queue-persistence.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  try {
    for (const cleanup of cleanups.splice(0).toReversed()) {
      cleanup();
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

function sessionsResult(row: GatewaySessionRow): SessionsListResult {
  return { ...createSessionsListResult({ defaultsModel: null }), sessions: [row] };
}

async function sendAndObserve(ackMs = 7_100, status: "started" | "in_flight" = "started") {
  vi.stubGlobal("sessionStorage", createStorageMock());
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  cleanups.push(() => clock.mockRestore());
  let runId = "";
  const row: GatewaySessionRow = {
    key: "agent:main:current",
    sessionId: "current",
    kind: "direct",
    updatedAt: 1,
    status: "done",
    activeRunIds: [],
    hasActiveRun: false,
  };
  const messages: unknown[] = [];
  const request = makeRequestMock({
    "chat.history": () => ({ messages: [...messages], sessionInfo: row, sessionId: row.sessionId }),
    "sessions.describe": () => ({ session: row }),
    "chat.send": ({ idempotencyKey }: { idempotencyKey: string }) => {
      runId = idempotencyKey;
      now += ackMs;
      return status === "started" ? { runId, status, messageSeq: 1 } : { runId, status };
    },
  });
  const { pane, state } = createTestChatPane({ client: createTestGatewayClient(request) });
  pane.presented = true;
  await loadChatHistory(state, { deferBranches: true });
  state.reconnectResumeSessionId = row.sessionId;
  await state.handleSendChat("Say hello");
  expect(runId).not.toBe("");
  expect(state.chatRunId).toBe(runId);
  state.chatMessage = "Next draft";
  const tick = async (elapsed = 5_000) => {
    now += elapsed;
    await pane.checkQuietRunHistory();
  };

  const chat = (type: "delta" | "final", content: string) =>
    emitGatewayEvent(state, "chat", {
      runId,
      sessionKey: row.key,
      state: type,
      message: { role: "assistant", content },
    });
  const reply = untimedMessage("assistant", "Hello!", { id: "reply", seq: 2, runId });
  const prompt = untimedMessage("user", "Say hello", {
    id: "prompt",
    seq: 1,
    idempotencyKey: runId + ":user",
  });
  return { row, state, pane, messages, runId, request, tick, chat, prompt, reply };
}

it.each(["before first sample", "after first sample", "pending at deadline"] as const)(
  "recovers a saved reply once with the prompt refresh %s",
  async (echo) => {
    const { messages, state, runId, request, tick, chat, row, prompt, reply } =
      await sendAndObserve();
    if (echo !== "before first sample") {
      await tick(400);
    }
    const active = { ...row, status: "running", hasActiveRun: true, activeRunIds: [runId] };
    const history = createDeferred();
    request.mockImplementationOnce(async () => {
      await history.promise;
      return {
        messages: [prompt],
        sessionInfo: active,
        sessionId: row.sessionId,
        inFlightRun: { runId, text: "" },
      };
    });
    emitGatewayEvent(state, "session.message", {
      ...active,
      sessionKey: row.key,
      message: prompt,
      runId,
    });
    const refresh = getChatHistoryLoadState(state);
    expect(refresh.phase).toBe("in-flight");
    if (echo === "pending at deadline") {
      await tick();
      expectRequestCounts(request, { "sessions.describe": 0, "chat.history": 2 });
    }
    history.resolve();
    if (refresh.phase === "in-flight") {
      await refresh.promise;
    }
    expect(state.chatRunId).toBe(runId);
    if (echo === "before first sample") {
      await tick(1_100);
    }
    messages.push(prompt, reply);
    await tick();
    expectRequestCounts(request, { "chat.send": 1, "sessions.describe": 1, "chat.history": 3 });
    const load = getChatHistoryLoadState(state);
    if (load.phase === "in-flight") {
      await load.promise;
    }
    expect(state.chatRunId).toBeNull();
    expect(state.chatMessage).toBe("Next draft");
    const expected = [
      { role: "user", text: "Say hello" },
      { role: "assistant", text: "Hello!" },
    ];
    expect(renderedTranscript(state)).toEqual(expected);
    chat("final", "Hello!");
    chat("final", "NO_REPLY");
    expect(renderedTranscript(state)).toEqual(expected);
  },
);

it.each(["started", "in_flight"] as const)(
  "recovers at the original quiet deadline when the early check after %s sees an active run",
  async (status) => {
    const { state, row, runId, request, messages, tick, prompt, reply } = await sendAndObserve(
      7_100,
      status,
    );
    await tick(1_100);
    request.mockResolvedValueOnce({
      session: { ...row, status: "running", hasActiveRun: true, activeRunIds: [runId] },
    });
    await tick();
    expectRequestCounts(request, { "sessions.describe": 1, "chat.history": 1 });
    messages.push(prompt, reply);
    await tick(20_000);
    expectRequestCounts(request, { "sessions.describe": 1, "chat.history": 1 });
    await tick();
    expectRequestCounts(request, { "chat.send": 1, "sessions.describe": 2, "chat.history": 2 });
    await vi.waitFor(() =>
      expect(renderedTranscript(state)).toEqual([
        { role: "user", text: "Say hello" },
        { role: "assistant", text: "Hello!" },
      ]),
    );
  },
);

it("recovers a saved reply by the original deadline when the early status request stalls", async () => {
  const { state, request, messages, tick, prompt, reply } = await sendAndObserve();
  await tick(1_100);
  const requestedTimeout = createDeferred<number | null | undefined>();
  const status = createDeferred<never>();
  request.mockImplementationOnce((_method, _params, options) => {
    requestedTimeout.resolve(options?.timeoutMs);
    return status.promise;
  });
  const pending = tick();
  expect(await requestedTimeout.promise).toBe(25_000);
  messages.push(prompt, reply);
  await tick(24_999);
  expectRequestCounts(request, { "sessions.describe": 1, "chat.history": 1 });
  await tick(1);
  status.reject(new Error("status timeout"));
  await pending;
  expectRequestCounts(request, { "chat.send": 1, "sessions.describe": 1, "chat.history": 2 });
  const load = getChatHistoryLoadState(state);
  if (load.phase === "in-flight") {
    await load.promise;
  }
  expect(state.chatRunId).toBeNull();
  expect(state.chatMessage).toBe("Next draft");
  expect(renderedTranscript(state)).toEqual([
    { role: "user", text: "Say hello" },
    { role: "assistant", text: "Hello!" },
  ]);
});

it.each(["fast ACK", "live output", "active run"] as const)(
  "keeps normal quiet pacing after %s",
  async (scenario) => {
    const { row, runId, request, tick, chat } = await sendAndObserve(
      scenario === "fast ACK" ? 10 : 7_100,
    );
    await tick(1_100);
    row.activeRunIds = [runId];
    row.hasActiveRun = true;
    row.status = "running";
    if (scenario === "live output") {
      chat("delta", "Still working");
    }
    await tick();
    await tick(20_000);
    const early = scenario === "active run" ? 1 : 0;
    expectRequestCounts(request, { "sessions.describe": early, "chat.history": 1 });
    await tick(10_000);
    expectRequestCounts(request, { "sessions.describe": early + 1, "chat.history": 1 });
  },
);

it.each(["hidden pane", "replacement session", "branch switch", "reconnect"] as const)(
  "drops a pending status read after %s",
  async (change) => {
    const { pane, state, request, tick, row } = await sendAndObserve();
    await tick(1_100);
    const status = createDeferred<{ session: GatewaySessionRow }>();
    request.mockImplementationOnce(() => status.promise);
    const pending = tick();
    await vi.waitFor(() => expectRequestCounts(request, { "sessions.describe": 1 }));
    await tick();
    if (change === "hidden pane") {
      pane.presented = false;
    } else if (change === "replacement session") {
      state.currentSessionId = "other";
    } else if (change === "branch switch") {
      state.chatDisplayedLeafEntryId = "other";
    } else {
      state.connectionEpoch++;
    }
    status.resolve({ session: row });
    await pending;
    expectRequestCounts(request, { "sessions.describe": 1, "chat.history": 1 });
  },
);

function queuedSendFixture() {
  vi.stubGlobal("sessionStorage", createStorageMock());
  const listRefresh = createDeferred<SessionsListResult>();
  const active: GatewaySessionRow = {
    key: "agent:main",
    sessionId: "current",
    kind: "direct",
    updatedAt: 10,
    activeRunIds: ["server-run"],
    hasActiveRun: true,
    status: "running",
  };
  const idle: GatewaySessionRow = {
    ...active,
    updatedAt: 11,
    activeRunIds: [],
    hasActiveRun: false,
    lastRunId: "server-run",
    status: "done",
  };
  const messages: unknown[] = [];
  const request = makeRequestMock({
    "sessions.list": () => listRefresh.promise,
    "chat.history": () => ({ messages, sessionInfo: idle }),
    "chat.send": (params: { message: string; idempotencyKey: string }) => {
      messages.push(
        untimedMessage("user", params.message, {
          id: "queued-user",
          seq: 1,
          idempotencyKey: `${params.idempotencyKey}:user`,
        }),
      );
      return { runId: params.idempotencyKey, status: "started", messageSeq: 1 };
    },
  });
  const { client, sessions, emitEvent, watch, hold, release } = coordinated(request);
  const host = makeChatHost({
    client,
    sessions,
    chatQueue: [
      {
        id: "queued-after-server-run",
        text: "send after idle",
        createdAt: 1,
        sendAttempts: 0,
        sendRunId: "queued-send-run",
        sendState: "waiting-idle",
        sessionKey: "agent:main",
      },
    ],
    sessionsResult: sessionsResult(active),
  });
  const admission = captureChatOutboxAdmission(host, host.sessionKey);
  expect(admitStoredChatComposerQueueItemResult(host, admission, host.chatQueue[0]!)).toBe(
    "admitted",
  );
  const { pane } = createTestChatPane({ client, sessions: host.sessions });
  pane.state = host as unknown as ChatPageHost;
  pane.applySessionsState(host.sessions.state);
  const unsubscribe = host.sessions.subscribe((state) => pane.applySessionsState(state));
  cleanups.push(() => {
    pane.active = false;
    unsubscribe();
  });
  return {
    idle,
    host,
    listRefresh,
    pane,
    emitEvent,
    watch,
    hold,
    release,
    active,
    request,
    calls: (method: string) => request.mock.calls.filter(([name]) => name === method),
  };
}

it("keeps an answer during an inactive placement update until history confirms the run", async () => {
  const { state, row, runId, messages, prompt, reply, chat, request } = await sendAndObserve();
  state.chatMessages = [prompt];
  chat("delta", "Hello!");
  const idle = { ...row, status: undefined, hasActiveRun: false, activeRunIds: [] };
  const expected = [
    { role: "user", text: "Say hello" },
    { role: "assistant", text: "Hello!" },
  ];
  expect(renderedTranscript(state)).toEqual(expected);
  messages.push(prompt, reply);
  Object.assign(row, { lastRunId: runId, status: "done" });
  handlePageGatewayEvent(
    state,
    gatewayEventFrame("sessions.changed", { ...idle, reason: "placement" }),
    () => true,
    { applied: true, row: idle },
  );
  expect(renderedTranscript(state)).toEqual(expected);
  const history = getChatHistoryLoadState(state);
  expect(history.phase).toBe("in-flight");
  if (history.phase === "in-flight") {
    await history.promise;
  }
  expect(state.chatRunId).toBeNull();
  expect(renderedTranscript(state)).toEqual(expected);
  expect(request.mock.calls.some(([method]) => method === "chat.history")).toBe(true);
});

it.each([
  "current",
  "withdrawn reply",
  "changed final",
  "rewrite",
  "tail only",
  "sequential",
  "steered",
])("replaces a provisional reply during the next run: %s", async (part) => {
  const { state, row, runId, prompt, chat } = await sendAndObserve();
  state.chatMessages = [prompt];
  if (part !== "current") {
    state.chatStreamSegments = [{ text: "Hello", ts: 1, runId }];
  }
  if (part === "sequential") {
    state.chatStreamSegments.push({ text: "world", ts: 2, runId });
  }
  chat("delta", part === "current" ? "Hello!" : part === "sequential" ? "" : "Hello world");
  if (part === "steered") {
    state.chatMessages = [
      prompt,
      {
        ...untimedMessage("user", "Steer", { id: "steer", seq: 2, steerTargetRunId: runId }),
        timestamp: 25,
      },
    ];
  }
  const idle = { ...row, lastRunId: runId, status: "done" as const };
  handlePageGatewayEvent(state, gatewayEventFrame("sessions.changed", idle), () => true, {
    applied: true,
    row: idle,
  });
  state.chatRunId = "next";
  state.chatMessages = [
    ...state.chatMessages,
    untimedMessage("user", "Next", { id: "next-input", runId: "next" }),
  ];
  const visible = () => renderedTranscript(state).map(({ text }) => text);
  if (part === "steered") {
    expect(visible()).toEqual(["Say hello", "Hello", "Steer", "world", "Next"]);
    chat("final", "Hello world, done!");
    expect(visible()).toEqual(["Say hello", "Steer", "Hello world, done!", "Next"]);
    expect(state.chatRunId).toBe("next");
    return;
  }
  if (part === "sequential") {
    expect(visible()).toEqual(["Say hello", "Hello", "world", "Next"]);
    chat("final", "Hello world, done!");
    expect(visible()).toEqual(["Say hello", "Hello world, done!", "Next"]);
    expect(state.chatRunId).toBe("next");
    return;
  }
  if (part === "withdrawn reply" || part === "rewrite") {
    const replacement = part === "rewrite" ? "Updated" : "";
    emitGatewayEvent(state, "chat", {
      runId,
      sessionKey: row.key,
      state: "delta",
      replace: true,
      message: { role: "assistant", content: replacement },
    });
    expect(visible()).toEqual(
      replacement ? ["Say hello", "Updated", "Next"] : ["Say hello", "Next"],
    );
  } else if (part === "current") {
    chat("delta", "Hello!!");
    expect(visible()).toEqual(["Say hello", "Hello!!", "Next"]);
  } else {
    chat("delta", "Hello world!");
    expect(visible()).toEqual(["Say hello", "Hello", "world!", "Next"]);
  }
  chat("final", part === "tail only" ? "world!" : "Hello there!");
  expect(state.chatRunId).toBe("next");
  expect(visible()).toEqual(
    part === "tail only"
      ? ["Say hello", "Hello", "world!", "Next"]
      : ["Say hello", "Hello there!", "Next"],
  );
});

it.each([
  "publication",
  "event",
  "late update",
  "segmented update",
  "withdrawal",
  "segmented withdrawal",
  "segmented saved",
  "segmented saved only",
  "segmented saved rewrite",
  "segmented pause",
  "late first delta",
  "next run announced",
  "commentary",
] as const)("recovers the saved first reply after a terminal row %s", async (delivery) => {
  const runId = "run-missed-terminal";
  const active: GatewaySessionRow = {
    key: "agent:main:first-reply",
    sessionId: "first-session",
    kind: "direct",
    updatedAt: 10,
    activeRunIds: [runId],
    hasActiveRun: true,
    status: "running",
  };
  const idle: GatewaySessionRow = {
    ...active,
    updatedAt: 20,
    activeRunIds: [],
    hasActiveRun: false,
    lastRunId: runId,
    status: "done",
  };
  const prompt = { role: "user", content: "Say hello", __openclaw: { id: "prompt", seq: 1 } };
  const segmented = delivery.startsWith("segmented");
  const withdraw = delivery.endsWith("withdrawal") || delivery === "commentary";
  const commentary =
    delivery === "commentary"
      ? [
          {
            ...untimedMessage("assistant", "Checking", { id: "note", seq: 2, runId }),
            stopReason: "toolUse",
          },
        ]
      : [];
  const saved = delivery.startsWith("segmented saved");
  const prefixOnly = delivery === "segmented saved only";
  const mixed = delivery === "segmented saved rewrite";
  const firstPart = saved
    ? [untimedMessage("assistant", "Hello", { id: "first", seq: 2, runId })]
    : [];
  const initial = [prompt, ...commentary, ...firstPart];
  const pause = delivery === "segmented pause" || delivery === "late first delta";
  const partial = segmented ? "Hello world" : "Hello";
  const complete = `${partial}!`;
  const reply = untimedMessage("assistant", saved ? "world!" : complete, {
    id: "reply",
    seq: 1 + initial.length,
    runId,
  });
  const host = makeChatHost({
    sessionKey: active.key,
    currentSessionId: active.sessionId,
    chatRunId: runId,
    chatStream: mixed
      ? "Hello world again"
      : pause
        ? ""
        : delivery === "event"
          ? null
          : delivery === "publication"
            ? complete
            : prefixOnly
              ? "Hello"
              : partial,
    chatStreamSegments: segmented
      ? [
          { text: "Hello", ts: 1, runId, ...(saved ? { persisted: true as const } : {}) },
          ...(mixed ? [{ text: "Hello world", ts: 2, runId }] : []),
        ]
      : [],
    chatMessages: initial,
    sessionsResult: sessionsResult(active),
    requestHandlers: {
      "chat.history": {
        messages: [...initial, reply],
        sessionId: idle.sessionId,
        sessionInfo: idle,
      },
      "sessions.list": sessionsResult(active),
    },
  });
  const { pane } = createTestChatPane({ client: host.client!, sessions: host.sessions });
  pane.state = host as unknown as ChatPageHost;
  pane.applySessionsState(host.sessions.state);
  const unsubscribe = host.sessions.subscribe((state) => pane.applySessionsState(state));
  cleanups.push(unsubscribe);

  if (delivery !== "event") {
    host.sessions.reconcile(idle);
  } else {
    host.sessionsResult = sessionsResult(idle);
    handlePageGatewayEvent(
      pane.state,
      gatewayEventFrame("sessions.changed", { ...idle, reason: "agent.run.ended" }),
      () => true,
      { applied: true, row: idle },
    );
  }

  expect(host).toMatchObject({ chatRunId: null, chatStream: null });
  const visible = () => renderedTranscript(pane.state).map(({ text }) => text);
  const prior = [
    "Say hello",
    ...(commentary.length ? ["Checking"] : []),
    ...(segmented ? ["Hello"] : []),
  ];
  const update = (content: string, replace = false) =>
    emitGatewayEvent(pane.state, "chat", {
      runId,
      sessionKey: active.key,
      state: "delta",
      replace,
      message: { role: "assistant", content },
    });
  if (delivery !== "event" && delivery !== "publication") {
    expect(visible()).toEqual(
      mixed
        ? [...prior, "world", "again"]
        : prefixOnly || pause
          ? prior
          : [...prior, segmented ? "world" : "Hello"],
    );
    if (withdraw) {
      update("", true);
      expect(visible()).toEqual(segmented ? ["Say hello"] : prior);
    }
    if (delivery === "next run announced") {
      host.sessions.reconcile({
        ...active,
        updatedAt: 30,
        activeRunIds: ["next"],
        lastRunId: runId,
      });
    }
    update(complete, mixed);
  }
  if (delivery !== "event") {
    expect(host.chatRunId).toBeNull();
    expect(visible()).toEqual(
      segmented && withdraw ? ["Say hello", complete] : [...prior, segmented ? "world!" : "Hello!"],
    );
  }
  expect(host.request.mock.calls.filter(([method]) => method === "chat.history")).toHaveLength(1);
  const history = getChatHistoryLoadState(host);
  if (history.phase === "in-flight") {
    await history.promise;
  }
  expect(host.chatMessages).toEqual([...initial, reply]);
  pane.applySessionsState(host.sessions.state);
  expect(host.request.mock.calls.filter(([method]) => method === "chat.history")).toHaveLength(1);
});

it("releases a restored queued send when the canonical session state records idle", async () => {
  const { pane, host, listRefresh, idle, request, calls } = queuedSendFixture();
  pane.active = true;
  await vi.waitFor(() =>
    expect(request.mock.calls.map(([method]) => method)).toEqual(["sessions.list"]),
  );

  listRefresh.resolve(sessionsResult(idle));
  await vi.waitFor(() => expect(host.chatQueue).toEqual([]));
  expect(calls("chat.send")).toHaveLength(1);
});

it("keeps a queued send parked after a non-canonical idle publication", async () => {
  const { host, idle, calls } = queuedSendFixture();
  host.sessions.reconcile(idle);
  await Promise.resolve();

  expect(host.sessions.canonicalListRevision).toBe(0);
  expect(host.chatQueue).toHaveLength(1);
  expect([...calls("chat.history"), ...calls("chat.send")]).toEqual([]);
});

function receiveRunlessMessage(state: ChatPageHost, role: "assistant" | "user" = "assistant") {
  state.chatRunId = "server-run";
  handlePageGatewayEvent(
    state,
    gatewayEventFrame("session.message", {
      sessionKey: state.sessionKey,
      messageId: role,
      message: role === "user" ? { role } : { role, model: "gateway-injected" },
    }),
  );
}

function hideRoster() {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  cleanups.push(() => visibility.mockRestore());
  document.dispatchEvent(new Event("visibilitychange"));
  return visibility;
}

function pendingInspection(agentId: string) {
  return gatewayRequestError("UNAVAILABLE", "Agent is preparing its database", {
    retryable: true,
    retryAfterMs: 7_000,
    details: { code: "agent-database-inspection-pending", agentId },
  });
}

it("does not let a waiting note start a future pagination retry", async () => {
  vi.useFakeTimers();
  cleanups.push(() => vi.useRealTimers());
  const { host, listRefresh, idle, calls, request, emitEvent } = queuedSendFixture();
  const page = createDeferred<SessionsListResult>();
  request.mockImplementationOnce(() => page.promise);
  const reading = host.sessions.refresh({ agentId: "main", append: true, offset: 25 });
  emitEvent(gatewayEventFrame("sessions.changed", { sessionKey: idle.key, phase: "message" }));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(calls("sessions.list")).toHaveLength(1);
  page.reject(pendingInspection("main"));
  listRefresh.resolve(sessionsResult(idle));
  await reading;
  await vi.advanceTimersByTimeAsync(6_999);
  expect(calls("sessions.list")).toHaveLength(1);
  expect(calls("chat.send")).toHaveLength(0);
  expect(host.chatQueue).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(calls("sessions.list")).toHaveLength(2);
  expect(host.sessions.canonicalListRevision).toBe(1);
  await vi.waitFor(() => expect(calls("chat.send")).toHaveLength(1));
});

it.each([
  { source: "note", read: "immediate" },
  { source: "note", read: "hidden" },
  { source: "note", read: "settled while hidden" },
  { source: "note", read: "queued before hiding" },
  { source: "note", read: "interrupted while hidden" },
  { source: "note", read: "retry" },
  { source: "user", read: "immediate" },
  { source: "user", read: "retry" },
] as const)(
  "reconciles an idle sidebar row before the primary list responds ($source, $read)",
  async ({ source, read }) => {
    vi.useFakeTimers();
    cleanups.push(() => vi.useRealTimers());
    const { host, active, listRefresh, idle, calls, request, emitEvent, watch, hold, release } =
      queuedSendFixture();
    request.mockResolvedValueOnce(sessionsResult(active));
    await host.sessions.refresh({ agentId: "main", force: true });
    const interrupted = read === "interrupted while hidden";
    const query = {
      source: "sidebar",
      ...(interrupted ? { pageSize: 1 } : {}),
      agentId: "main",
      limit: 2,
      excludeSubagentKeys: true,
    } as const;
    watch(query);
    if (read === "hidden") {
      hold(idle.key);
    }
    const first = createDeferred<SessionsListResult>();
    request.mockImplementationOnce(() => first.promise);
    const reading = host.sessions.refresh({ agentId: "main", force: true });
    const delayed = read === "queued before hiding";
    const initial = createDeferred<SessionsListResult>();
    let sidebar: Promise<void> | undefined;
    if (read === "settled while hidden" || delayed || interrupted) {
      request.mockImplementationOnce(() => initial.promise);
      sidebar = host.sessions.refreshList(query);
    }
    if (read === "retry") {
      request.mockRejectedValueOnce(pendingInspection("main"));
    }
    host.chatRunId = "server-run";
    emitEvent(
      gatewayEventFrame("sessions.changed", {
        sessionKey: idle.key,
        phase: "message",
        ...(source === "user" ? { messageRole: "user" } : {}),
      }),
    );
    listRefresh.resolve(sessionsResult(idle));
    if (sidebar) {
      if (delayed) {
        await vi.advanceTimersByTimeAsync(5_000);
      }
      const visibility = hideRoster();
      initial.resolve(sessionsResult(active));
      await sidebar;
      expect(host.sessions.listSnapshot(query).result?.sessions[0]?.hasActiveRun).toBe(
        interrupted ? undefined : true,
      );
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    }
    await vi.advanceTimersByTimeAsync(5_000);
    if (read === "retry") {
      expect(host.sessions.listSnapshot(query).startupPending).toBe(true);
      await vi.advanceTimersByTimeAsync(7_000);
    }
    if (read === "hidden") {
      hideRoster();
      release(idle.key);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(calls("sessions.list")).toHaveLength(2);
      host.sessions.setBackgroundLists([query]);
      await vi.advanceTimersByTimeAsync(0);
    }
    await vi.dynamicImportSettled();
    expect(host.sessions.listSnapshot(query).result?.sessions[0]?.hasActiveRun).toBe(false);
    expect(host.sessions.canonicalListRevision).toBe(1);
    expect(host.sessions.state.result?.sessions[0]?.hasActiveRun).toBe(false);
    expect(host.chatRunId).not.toBe("server-run");
    expect(calls("chat.send")).toHaveLength(source === "user" || interrupted ? 1 : 0);
    first.resolve(sessionsResult(idle));
    await reading;
    await vi.waitFor(() => expect(calls("chat.send")).toHaveLength(1));
  },
);

it.each([
  { agentId: "main", archivedFilter: "active", trigger: "note", sends: 1 },
  { agentId: "writer", archivedFilter: "active", trigger: "note", sends: 0 },
  { agentId: "main", archivedFilter: "archived", trigger: "note", sends: 0 },
  { agentId: "main", archivedFilter: "active", trigger: "timer", sends: 1 },
] as const)(
  "checks a pending retry against the admitted query ($agentId, $archivedFilter, $trigger)",
  async ({ agentId, archivedFilter, trigger, sends }) => {
    vi.useFakeTimers();
    cleanups.push(() => vi.useRealTimers());
    const { host, pane, idle, listRefresh, calls, request } = queuedSendFixture();
    request.mockRejectedValueOnce(pendingInspection(agentId));
    await host.sessions.refresh({
      agentId,
      archivedFilter,
      force: true,
      ...(trigger === "timer" ? { append: true, offset: 25 } : {}),
    });
    expect(host.sessions.state.startupPending).toBe(true);
    if (trigger === "note") {
      receiveRunlessMessage(pane.state!);
    }
    listRefresh.resolve(sessionsResult(idle));
    await vi.advanceTimersByTimeAsync(7_000);
    await vi.dynamicImportSettled();
    expect(calls("sessions.list").map(([, params]) => params)).toMatchObject([
      { agentId },
      { agentId: "main" },
    ]);
    expect(calls("chat.send")).toHaveLength(sends);
    if (!sends) {
      expect(host.chatQueue).toHaveLength(1);
      await refreshCurrentChatSessionList(pane.state!);
      await vi.waitFor(() => expect(calls("chat.send")).toHaveLength(1));
    }
  },
);

it.each(["archived", "active"] as const)(
  "only resumes for a queued %s request if the note refresh satisfies its query",
  async (filter) => {
    const { host, pane, active, idle, listRefresh, calls, request } = queuedSendFixture();
    const first = createDeferred<SessionsListResult>();
    request.mockImplementationOnce(() => first.promise);
    const reading = host.sessions.refresh({ force: true });
    const queued = refreshCurrentChatSessionList({
      ...pane.state!,
      sessionsArchivedFilter: filter,
    });
    receiveRunlessMessage(pane.state!);
    first.resolve(sessionsResult(active));
    listRefresh.resolve(sessionsResult(idle));
    await Promise.all([reading, queued]);
    await vi.dynamicImportSettled();
    expect(calls("sessions.list")).toHaveLength(2);
    expect(calls("sessions.list")[1]?.[1]).not.toHaveProperty("archived");
    expect(host.sessions.canonicalListRevision).toBe(1);
    if (filter === "archived") {
      expect(calls("chat.send")).toHaveLength(0);
      expect(host.chatQueue).toHaveLength(1);
      await refreshCurrentChatSessionList(pane.state!);
    }
    await vi.waitFor(() => expect(calls("chat.send")).toHaveLength(1));
  },
);

it("retains a matching user read when a note arrives before its idle response", async () => {
  const { pane, host, idle, listRefresh, calls } = queuedSendFixture();
  receiveRunlessMessage(pane.state!, "user");
  expect(calls("sessions.list")).toHaveLength(1);
  receiveRunlessMessage(pane.state!);
  listRefresh.resolve(sessionsResult(idle));
  await vi.dynamicImportSettled();
  expect(host.sessions.state.result?.sessions[0]?.hasActiveRun).toBe(false);
  expect(calls("chat.send")).toHaveLength(1);
  expect(calls("sessions.list")).toHaveLength(1);
});

it.each(["refresh", "hidden refresh", "mutation"] as const)(
  "only carries a pending mutation through a superseded %s read",
  async (kind) => {
    const { host, pane, active, idle, listRefresh, calls, request } = queuedSendFixture();
    const previous = createDeferred<SessionsListResult>();
    request
      .mockResolvedValueOnce(sessionsResult(active))
      .mockImplementationOnce(() => previous.promise);
    const reading = refreshCurrentChatSessionList(pane.state!);
    const queued =
      kind === "mutation"
        ? host.sessions.reconcileMutation()
        : refreshCurrentChatSessionList(pane.state!);
    await reading;
    expect(calls("sessions.list")).toHaveLength(2);
    const replacement = host.sessions.refresh({
      agentId: "main",
      force: true,
      archivedFilter: "archived",
    });
    receiveRunlessMessage(pane.state!);
    if (kind === "hidden refresh") {
      hideRoster();
    }
    previous.resolve(sessionsResult(active));
    if (kind !== "mutation") {
      await queued;
    }
    listRefresh.resolve(sessionsResult(idle));
    if (kind === "mutation") {
      await expect(queued).resolves.toEqual({ status: "refreshed" });
    }
    await replacement;
    await vi.dynamicImportSettled();
    expect(calls("sessions.list")).toHaveLength(3);
    expect(host.sessions.canonicalListRevision).toBe(1);
    expect(calls("chat.send")).toHaveLength(kind === "mutation" ? 1 : 0);
  },
);

it.each([
  "note",
  "note and user",
  "session.message",
  "interrupted note",
  "settled primary",
  "visibility only",
] as const)(
  "resumes a waiting send only with user activity or an independent list read (%s)",
  async (source) => {
    vi.useFakeTimers();
    cleanups.push(() => vi.useRealTimers());
    const { host, pane, listRefresh, idle, calls, emitEvent, request, active } =
      queuedSendFixture();
    const visibilityOnly = source === "visibility only";
    const primary = source === "settled primary" || visibilityOnly;
    if (primary) {
      request.mockResolvedValueOnce(sessionsResult(active));
      void refreshCurrentChatSessionList(pane.state!);
    }
    const update = { sessionKey: idle.key, agentId: "main", phase: "message" };
    if (source === "session.message") {
      receiveRunlessMessage(pane.state!);
    } else if (!visibilityOnly) {
      emitEvent(gatewayEventFrame("sessions.changed", update));
      if (source === "note and user") {
        emitEvent(gatewayEventFrame("sessions.changed", { ...update, messageRole: "user" }));
      }
    }
    const interrupted = source === "interrupted note" || primary;
    if (interrupted) {
      if (source === "interrupted note") {
        await vi.advanceTimersByTimeAsync(5_000);
      }
      expect(calls("sessions.list")).toHaveLength(1);
      const visibility = hideRoster();
      listRefresh.resolve(sessionsResult(idle));
      await vi.advanceTimersByTimeAsync(20_000);
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    } else {
      listRefresh.resolve(sessionsResult(idle));
    }
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.dynamicImportSettled();
    expect(host.sessions.canonicalListRevision).toBe(interrupted ? 2 : 1);
    expect(calls("sessions.list")).toHaveLength(interrupted ? 2 : 1);
    if (source !== "note and user" && !visibilityOnly) {
      expect(calls("chat.send")).toHaveLength(0);
      expect(host.chatQueue).toHaveLength(1);
      await host.sessions.refresh({ force: true });
    }
    await vi.waitFor(() => expect(calls("chat.send")).toHaveLength(1));
  },
);

it("keeps user activity that arrives while a note refresh waits for a previous read", async () => {
  vi.useFakeTimers();
  cleanups.push(() => vi.useRealTimers());
  const { host, active, listRefresh, idle, calls, request, emitEvent } = queuedSendFixture();
  const first = createDeferred<SessionsListResult>();
  request.mockImplementationOnce(() => first.promise);
  const reading = host.sessions.refresh({ force: true });
  const update = { sessionKey: idle.key, agentId: "main", phase: "message" };
  emitEvent(gatewayEventFrame("sessions.changed", update));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(calls("sessions.list")).toHaveLength(1);
  emitEvent(gatewayEventFrame("sessions.changed", { ...update, messageRole: "user" }));
  first.resolve(sessionsResult(active));
  await reading;
  listRefresh.resolve(sessionsResult(idle));
  await vi.advanceTimersByTimeAsync(0);
  await vi.dynamicImportSettled();
  expect(host.sessions.canonicalListRevision).toBe(2);
  expect(calls("sessions.list")).toHaveLength(2);
  expect(calls("chat.send")).toHaveLength(1);
});

it("keeps a queued item through a runless note with a projected idle row", async () => {
  const { host, idle, calls, emitEvent } = queuedSendFixture();
  host.chatRunId = "server-run";
  emitEvent(
    gatewayEventFrame("sessions.changed", {
      sessionKey: idle.key,
      phase: "message",
      session: idle,
    }),
  );
  await vi.dynamicImportSettled();
  expect(host.chatRunId).toBeNull();
  expect(calls("chat.send")).toHaveLength(0);
});

it("resumes a waiting send when a restored page first observes idle", async () => {
  const { listRefresh, idle, calls } = queuedSendFixture();
  globalThis.dispatchEvent(new Event("pagehide"));
  globalThis.dispatchEvent(new Event("pageshow"));
  listRefresh.resolve(sessionsResult(idle));
  await vi.waitFor(() => expect(calls("chat.send")).toHaveLength(1));
});
