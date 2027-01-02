import { expectDefined } from "@openclaw/normalization-core";
/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { gatewayRunStart } from "../../lib/session-run-state.ts";
import { createApplicationContextProvider } from "../../test-helpers/application-context.ts";
import { sessionListResult } from "../../test-helpers/chat-model.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { sessionMutationGatewayHello } from "../../test-helpers/gateway-methods.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { handleChatGatewayEvent } from "./chat-gateway.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeRequestMock } from "./chat-host.test-support.ts";
import { createRefreshChatPane } from "./chat-pane-history.test-support.ts";
import { reconcilePendingInputPage } from "./chat-pending-inputs.ts";
import { clearWorkingProgress } from "./chat-progress.ts";
import { enqueueChatMessage, updateQueuedMessage } from "./chat-queue.ts";
import { sendQueuedChatMessage } from "./chat-send-delivery.ts";
import { nativeMessage, pendingText } from "./chat-thread-fixtures.test-support.ts";
import { renderChatPropsInto } from "./chat-view.test-helpers.ts";
import { resetChatComposerState } from "./components/chat-composer.tsx";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";
import { reconcileChatRunLifecycle } from "./run-lifecycle.ts";

function sessionsResult(rows: GatewaySessionRow[]): SessionsListResult {
  return sessionListResult(1, rows);
}

beforeEach(installTranscriptDomMocks);
afterEach(() => {
  resetChatComposerState();
  resetTranscriptTestDom();
  vi.restoreAllMocks();
});

function workingTimer(
  starts: Array<number | null | undefined>,
  offset = 0,
  beforeAck?: () => Promise<void>,
) {
  const clock = vi.spyOn(Date, "now").mockReturnValue(100_000 + offset);
  const sessionInfo: GatewaySessionRow = {
    key: "agent:main:main",
    kind: "direct",
    status: "running",
    hasActiveRun: true,
    activeRunIds: ["live"],
    startedAt: 25_000,
    activeRunStart: { runId: "live", startedAt: 25_000 },
  };
  const history: { messages: unknown[]; inputReceipts?: unknown[] } = { messages: [] };
  const client = createTestGatewayClient(
    makeRequestMock({
      "chat.history": () => {
        const startedAt = starts.shift();
        const inFlightRun = startedAt === null ? undefined : { runId: "live", text: "", startedAt };
        return { sessionInfo, ...history, inFlightRun };
      },
      "chat.send": async ({ idempotencyKey }: { idempotencyKey: string }) => {
        await beforeAck?.();
        return { runId: idempotencyKey, status: "started", messageSeq: 1 };
      },
    }),
  );
  client.toBrowserTimestamp = (ts) => ts + offset;
  const { pane, state, context } = createRefreshChatPane(client);
  state.sessionKey = sessionInfo.key;
  state.sessionsResult = sessionsResult([sessionInfo]);
  const container = createApplicationContextProvider(context);
  const render = async (elapsed: string) => {
    pane.render();
    renderChatPropsInto(container, expectDefined(pane.chatProps, "chat props"), context);
    await waitForSolid(() => {
      expect(container.querySelector(".chat-working-indicator__elapsed")?.textContent).toBe(
        elapsed,
      );
    });
  };
  return { state, render, clock, sessionInfo, client, history };
}

it.each([-120_000, 120_000])(
  "recovers row and snapshot timing with a %i ms browser offset",
  async (offset) => {
    const { state, render } = workingTimer([null, 70_000, undefined], offset);
    for (const elapsed of ["1m 15s", "30s", "30s"]) {
      await loadChatHistory(state);
      await render(elapsed);
    }
  },
);

it("recovers 43s from an owned row without a snapshot at -110s browser skew", async () => {
  const { state, render, clock, sessionInfo } = workingTimer([null], -110_000);
  clock.mockReturnValue(200_000);
  sessionInfo.activeRunStart = { runId: "live", startedAt: 267_000 };
  await loadChatHistory(state);
  await render("43s");
});

it.each([
  { startedAt: 90_000, elapsed: "30s" },
  { startedAt: 110_000, elapsed: "10s" },
])("corrects a queued replacement's estimate to $startedAt", async ({ startedAt, elapsed }) => {
  const { state, render, clock, sessionInfo } = workingTimer([undefined, undefined]);
  sessionInfo.status = "queued";
  Reflect.deleteProperty(sessionInfo, "activeRunStart");
  expect(sessionInfo.startedAt).toBe(25_000);
  state.sessionsResult = sessionsResult([sessionInfo]);
  handleChatGatewayEvent(state, {
    sessionKey: state.sessionKey,
    runId: "live",
    state: "delta",
    message: { role: "assistant", content: [{ type: "text", text: "" }] },
  });
  expect(state.chatStreamStartedAt).toBe(100_000);
  clock.mockReturnValue(105_000);
  await loadChatHistory(state);
  expect(state.chatStreamStartedAt).toBe(100_000);
  await render("5s");

  clock.mockReturnValue(120_000);
  sessionInfo.status = "running";
  sessionInfo.activeRunStart = { runId: "live", startedAt };
  await loadChatHistory(state);
  expect(state.chatStreamStartedAt).toBe(startedAt);
  await render(elapsed);
});

it("keeps the owned timer when only the legacy row start changes", async () => {
  const { state, render, sessionInfo } = workingTimer([]);
  await render("1m 15s");
  state.sessionsResult = sessionsResult([{ ...sessionInfo, startedAt: 95_000 }]);
  await render("1m 15s");
});

it("keeps the local request clock when the first render follows acknowledgment and a later row", async () => {
  const { state, render, clock, sessionInfo } = workingTimer([]);
  state.sessionsResult = sessionsResult([
    { key: state.sessionKey, kind: "direct", sessionId: "current" },
  ]);
  state.currentSessionId = "current";
  state.hello = sessionMutationGatewayHello(["operator.write"]);
  clock.mockReturnValue(25_000);
  await state.handleSendChat("Say hello");
  const runId = expectDefined(state.chatRunId, "acknowledged run");
  expect(state.chatQueue).toHaveLength(0);
  expect(state.chatStreamStartedAt).toBe(25_000);
  clock.mockReturnValue(100_000);
  state.sessionsResult = sessionsResult([
    {
      ...sessionInfo,
      activeRunIds: [runId],
      startedAt: 95_000,
      activeRunStart: { runId, startedAt: 95_000 },
    },
  ]);
  await render("1m 15s");
});

function sendTimer(beforeAck?: () => Promise<void>) {
  const timer = workingTimer([], 0, beforeAck);
  const { state } = timer;
  state.sessionsResult = sessionsResult([
    { key: state.sessionKey, kind: "direct", sessionId: "current" },
  ]);
  state.currentSessionId = "current";
  state.hello = sessionMutationGatewayHello(["operator.write"]);
  return timer;
}

it("keeps the follow-up wait when chat.send acknowledges a mixed-case thread before the first receipt", async () => {
  const { state, render, clock, sessionInfo, client } = sendTimer();
  const key = "agent:main:main:thread:$Ab";
  const request = vi.spyOn(client, "request");
  state.sessionKey = key;
  sessionInfo.key = key;
  state.sessionsResult = sessionsResult([{ key, kind: "direct", sessionId: "current" }]);
  state.chatRunId = "live";
  state.chatStreamStartedAt = 25_000;
  const runId = "followup";
  clock.mockReturnValue(38_000);
  const item = expectDefined(enqueueChatMessage(state, "Follow up"), "queued follow-up");
  updateQueuedMessage(state, item.id, (queued) => ({
    ...queued,
    queueMode: "followup",
    sendRunId: runId,
    sessionKey: key.toLowerCase(),
    routingSessionKey: key,
  }));
  clock.mockReturnValue(98_000);
  await sendQueuedChatMessage(state, item.id, { storageMode: "memory", allowActiveRunSend: true });
  await vi.waitFor(() => expect(state.chatQueue).toHaveLength(0));
  expect(request.mock.calls.find(([method]) => method === "chat.send")?.[1]).toMatchObject({
    sessionKey: key,
  });
  expect(state.chatRunId).toBe("live");
  expect(gatewayRunStart("other", runId, undefined, state)).toBeUndefined();
  clock.mockReturnValue(100_000);
  await render("1m 15s");

  state.chatRunId = null;
  state.chatStreamStartedAt = null;
  state.sessionsResult = sessionsResult([
    { ...sessionInfo, activeRunIds: [runId], activeRunStart: { runId, startedAt: 98_000 } },
  ]);
  await render("1m 2s");
});

it.each([
  ["agent:main:main:thread:$Ab", "1m 2s"],
  ["agent:main:main:thread:$aB", "2s"],
])(
  "recovers only the visible thread's wait when history confirms %s before retry",
  async (routingSessionKey, elapsed) => {
    const { state, render, clock, sessionInfo, history } = workingTimer([98_000]);
    const key = "agent:main:main:thread:$Ab";
    sessionInfo.key = key;
    sessionInfo.sessionId = "current";
    sessionInfo.activeRunStart = { runId: "live", startedAt: 98_000 };
    state.sessionKey = key;
    state.currentSessionId = "current";
    state.sessionsResult = sessionsResult([sessionInfo]);
    clock.mockReturnValue(38_000);
    const item = expectDefined(enqueueChatMessage(state, "Follow up"), "queued follow-up");
    updateQueuedMessage(state, item.id, (queued) => ({
      ...queued,
      sessionKey: key.toLowerCase(),
      routingSessionKey,
      sessionId: "current",
      queueMode: "followup",
      waitingForInjection: true,
      sendState: "waiting-reconnect",
      sendRunId: "live",
      sendAttempts: 1,
    }));
    clock.mockReturnValue(100_000);
    history.inputReceipts = [{ runId: "live", state: "consumed", consumedByEventId: "input" }];
    await loadChatHistory(state);
    expect(state.chatQueue).toHaveLength(0);
    await render(elapsed);
  },
);

it("keeps a queued follow-up's elapsed time through acknowledgment and a later row", async () => {
  const gate = Promise.withResolvers<void>();
  const beforeAck = vi.fn(() => gate.promise);
  const { state, render, clock, sessionInfo } = sendTimer(beforeAck);
  clock.mockReturnValue(38_000);
  const item = expectDefined(enqueueChatMessage(state, "Follow up"), "queued follow-up");
  const { createdAt } = item;
  clock.mockReturnValue(createdAt + 60_000);
  const delivery = sendQueuedChatMessage(state, item.id, { storageMode: "memory" });
  let runId: string;
  try {
    await vi.waitFor(() => expect(beforeAck).toHaveBeenCalledTimes(1));
    expect(state.chatQueue).toMatchObject([
      { createdAt, sendState: "sending", sendRunId: expect.any(String) },
    ]);
    runId = expectDefined(state.chatQueue[0]?.sendRunId, "pending follow-up run");
    clock.mockReturnValue(createdAt + 62_000);
    await render("1m 2s");
  } finally {
    gate.resolve();
    await delivery;
  }

  await vi.waitFor(() => expect(state.chatQueue).toHaveLength(0));
  expect(state.chatRunId).toBe(runId);
  await render("1m 2s");
  state.sessionsResult = sessionsResult([
    {
      ...sessionInfo,
      activeRunIds: [runId],
      activeRunStart: { runId, startedAt: createdAt + 60_000 },
    },
  ]);
  await render("1m 2s");
});

it.each([
  "row",
  "snapshot",
  "receipt",
  "canonical",
  "pending",
  "sending",
  "queue row",
  "steer",
  "cancelled",
])("times a retained follow-up on first render with %s", async (source) => {
  const { state, render, sessionInfo, history, clock } = workingTimer([98_000]);
  const followup = source === "pending" || source === "sending";
  for (const sendRunId of ["other", "live"]) {
    clock.mockReturnValue(sendRunId === "live" ? 38_000 : 1_000);
    const retrying = source === "sending" && sendRunId === "live";
    const item = expectDefined(enqueueChatMessage(state, "Follow up"), "queued follow-up");
    updateQueuedMessage(state, item.id, (queued) => ({
      ...queued,
      sendState: retrying ? "sending" : "waiting-reconnect",
      sendRunId,
      ...(source === "steer" ? { queueMode: "steer" as const } : {}),
      ...(followup ? { queueMode: "followup" as const, waitingForInjection: true } : {}),
      sendAttempts: retrying ? 2 : 1,
    }));
  }
  expect(state.chatQueue.map((item) => item.sendRunId)).toEqual(["other", "live"]);
  if (followup || source === "queue row" || source === "steer" || source === "cancelled") {
    clock.mockReturnValue(80_000);
    state.sessionsResult = sessionsResult([
      {
        ...sessionInfo,
        activeRunIds: ["other"],
        activeRunStart: { runId: "other", startedAt: 1_000 },
      },
    ]);
    if (source === "queue row") {
      const input = pendingText("Follow up", 80_000, { runId: "live" });
      reconcilePendingInputPage(state, { items: [{ ...input, queued: true }], total: 1 });
    } else {
      reconcilePendingInputPage(
        state,
        undefined,
        [{ runId: "live", state: "pending", queued: true }],
        ["live"],
        "other",
      );
    }
    expect(state.chatQueue.map((item) => item.sendRunId)).toEqual(["other"]);
    expect(state.chatSnapshotStart).toBeUndefined();
    if (source === "cancelled") {
      reconcilePendingInputPage(state, undefined, [
        { runId: "live", state: "pending", cancelled: true },
      ]);
    }
    if (followup) {
      reconcilePendingInputPage(state, undefined, [
        { runId: "live", state: "consumed", consumedByEventId: "input" },
      ]);
      reconcileChatRunLifecycle(state, { runId: "other", outcome: "done" });
    }
    clearWorkingProgress(state.sessionKey);
    expect(gatewayRunStart(state.sessionKey, "live", undefined, {}, 98_000)?.startedAt).toBe(
      98_000,
    );
    expect(
      gatewayRunStart(`${state.sessionKey}:other`, "live", undefined, state, 98_000)?.startedAt,
    ).toBe(98_000);
  }
  clock.mockReturnValue(100_000);
  sessionInfo.activeRunStart = { runId: "live", startedAt: 98_000 };
  state.sessionsResult = sessionsResult([sessionInfo]);
  if (source === "receipt") {
    history.inputReceipts = [{ runId: "live", state: "consumed", consumedByEventId: "input" }];
  } else if (source === "canonical") {
    history.messages = [
      {
        role: "user",
        content: "Follow up",
        __openclaw: { id: "input", seq: 1, idempotencyKey: "live:user" },
      },
    ];
  }
  if (source !== "row") {
    await loadChatHistory(state);
    if (source !== "snapshot") {
      expect(state.chatQueue.map((item) => item.sendRunId)).toEqual(["other"]);
    }
  } else {
    expect(state.chatRunId).toBeNull();
  }
  await render(source === "cancelled" || source === "steer" ? "2s" : "1m 2s");
});

it.each(["row", "snapshot"])(
  "keeps %s timing when reconnect repeats the same start",
  async (source) => {
    const { state, render, client, clock } = workingTimer(
      source === "snapshot" ? [25_000, 25_000, 70_000] : [25_000, 70_000],
    );
    if (source === "snapshot") {
      await loadChatHistory(state);
    }
    await render("1m 15s");
    clock.mockReturnValue(102_000);
    client.toBrowserTimestamp = (ts) => ts + 3_000;
    await loadChatHistory(state);
    await render("1m 17s");
    expect(state.chatStreamStartedAt).toBe(25_000);
    await loadChatHistory(state);
    await render("29s");
  },
);

it.each([
  { name: "no snapshot", starts: [null], elapsed: ["1m 15s"] },
  { name: "no snapshot start", starts: [undefined], elapsed: ["1m 15s"] },
  { name: "an invalid snapshot start", starts: [0], elapsed: ["1m 15s"] },
  { name: "a later missing start", starts: [70_000, undefined], elapsed: ["30s", "30s"] },
  {
    name: "a later exact start",
    starts: [undefined, 70_000, undefined],
    elapsed: ["1m 15s", "30s", "30s"],
  },
])("keeps the working timer after reload with $name", async ({ starts, elapsed }) => {
  const remaining = [...starts];
  const { state, render } = workingTimer(remaining);
  for (const value of elapsed) {
    await loadChatHistory(state);
    await render(value);
  }
  expect(remaining).toHaveLength(0);
});

it("replaces a live delta's local estimate with the matching session start", async () => {
  const { state, render } = workingTimer([undefined]);
  handleChatGatewayEvent(state, {
    sessionKey: state.sessionKey,
    runId: "live",
    state: "delta",
    message: { role: "assistant", content: [{ type: "text", text: "" }] },
  });
  expect(state.chatStreamStartedAt).toBe(100_000);
  await loadChatHistory(state);
  expect(state.chatStreamStartedAt).toBe(25_000);
  await render("1m 15s");
});

it("keeps an interrupt's own start while the session still lists the old run", async () => {
  const { state, render, clock } = workingTimer([]);
  const original = nativeMessage("user", "Original", 25_000, { runId: "live" });
  state.chatMessages = [original];
  state.chatRunId = "live";
  state.chatStreamStartedAt = 25_000;
  await render("1m 15s");
  state.chatStream = "Still replying";
  state.chatQueue = [
    {
      id: "send",
      text: "Try again",
      queueMode: "interrupt",
      createdAt: 95_000,
      sendState: "sending",
      sendAttempts: 1,
      pendingRunId: "new",
    },
  ];
  await render("5s");
  clock.mockReturnValue(102_000);
  state.chatMessages = [
    original,
    { role: "assistant", content: "Still replying", timestamp: 90_000 },
    nativeMessage("user", "Try again", 95_000, { runId: "new" }),
  ];
  state.chatStream = "";
  state.chatRunId = "new";
  state.chatStreamStartedAt = 95_000;
  state.chatQueue = [];
  await render("7s");
});

describe.each([false, true])("chat run activity (recovery ready: %s)", (recoveryScopeReady) => {
  it.each([
    {
      name: "does not make a completed parent wait merely because children are active",
      selectedKey: "agent:main:main",
      parentActive: false,
      expectWorking: false,
    },
    {
      name: "shows activity on the visible child itself",
      selectedKey: "agent:main:subagent:attachment-fix",
      parentActive: false,
      expectWorking: true,
    },
    {
      name: "shows activity while the parent has its own live turn",
      selectedKey: "agent:main:main",
      parentActive: true,
      expectWorking: true,
    },
  ])("$name", async ({ selectedKey, parentActive, expectWorking }) => {
    const parentKey = "agent:main:main";
    const childKey = "agent:main:subagent:attachment-fix";
    const parent = {
      key: parentKey,
      kind: "direct",
      updatedAt: 2,
      status: parentActive ? "running" : "done",
      hasActiveRun: parentActive,
      activeRunIds: parentActive ? ["parent-run"] : [],
      hasActiveSubagentRun: true,
      startedAt: 1_000,
      endedAt: parentActive ? undefined : 2_000,
      yieldWaitReasons: parentActive ? undefined : ["children"],
      childSessions: [childKey],
    } satisfies GatewaySessionRow;
    const child = {
      key: childKey,
      kind: "direct",
      updatedAt: 3,
      status: "running",
      hasActiveRun: true,
      activeRunIds: ["child-run"],
      subagentRunState: "active",
      spawnedBy: parentKey,
      parentSessionKey: parentKey,
      startedAt: 1,
    } satisfies GatewaySessionRow;
    const client = {
      request: async () => ({}),
      recoveryScopeReady,
    } as unknown as GatewayBrowserClient;
    const { pane, state, context } = createRefreshChatPane(client);
    context.gateway.snapshot.hello = sessionMutationGatewayHello(["operator.write"]);
    state.sessionKey = selectedKey;
    state.sessionsResult = sessionsResult([parent, child]);
    pane.render();

    const container = createApplicationContextProvider(context);
    let renderTime = performance.now();
    const renderClock = vi.spyOn(performance, "now").mockImplementation(() => (renderTime += 20));
    renderChatPropsInto(container, expectDefined(pane.chatProps, "chat props"), context);
    renderClock.mockRestore();

    await waitForSolid(() => {
      expect(container.querySelector(".chat-thread-inner")).not.toBeNull();
      expect(container.querySelector(".chat-conversation-loading")).toBeNull();
      expect(pane.chatProps?.canAbort).toBe(true);
      expect(
        container.querySelector(
          ".chat-working-indicator:not(.chat-working-indicator--subagents) .chat-reading-indicator",
        ) !== null,
      ).toBe(expectWorking);
      expect(container.querySelector(".chat-working-indicator--subagents")).toBeNull();
    });
  });
});

describe("composer run status", () => {
  it.each(["editable", "view-only subagent", "read-only shared"] as const)(
    "keeps %s child counts and the request timer through roster hydration and settlement",
    async (access) => {
      vi.spyOn(Date, "now").mockReturnValue(66_500);
      const parent: GatewaySessionRow = {
        key: access === "view-only subagent" ? "agent:main:subagent:parent" : "agent:main:parent",
        kind: "direct",
        ...(access === "read-only shared"
          ? { visibility: "read-only" as const, sharingRole: "viewer" as const }
          : {}),
        hasActiveRun: false,
        hasActiveSubagentRun: true,
        startedAt: 1_000,
        endedAt: 2_500,
        yieldWaitReasons: ["children"],
      };
      const child: GatewaySessionRow = {
        key: "agent:main:subagent:backend",
        kind: "direct",
        spawnedBy: parent.key,
        label: "Backend implementation",
        hasActiveRun: true,
        startedAt: 5_000,
      };
      const { pane, state, context } = createRefreshChatPane();
      state.sessionKey = parent.key;
      state.sessionsResult = sessionsResult([parent]);
      pane.render();
      const container = createApplicationContextProvider(context);
      const onOpenSubagents = vi.fn();
      const draw = async (children: GatewaySessionRow[], hydrated = true) => {
        renderChatPropsInto(
          container,
          {
            ...expectDefined(pane.chatProps, "chat props"),
            selectedSession: parent,
            messages: [
              { role: "user", content: "Implement the backend.", timestamp: 1_500 },
              {
                role: "assistant",
                runId: "parent-run",
                timestamp: 2_000,
                content: [
                  { type: "text", text: "The backend work is delegated." },
                  { type: "toolCall", id: "yield", name: "sessions_yield", arguments: {} },
                ],
              },
              {
                role: "toolResult",
                runId: "parent-run",
                toolCallId: "yield",
                toolName: "sessions_yield",
                timestamp: 2_001,
                content: [{ type: "text", text: '{"status":"yielded"}' }],
              },
            ],
            subagentSessions: children,
            subagentSessionsHydrated: hydrated,
            onOpenSubagents,
          },
          context,
        );
        flush();
      };
      await draw([], false);
      await waitForSolid(() =>
        expect(container.querySelector(".chat-working-indicator")?.textContent).toContain(
          "Waiting for subagents",
        ),
      );
      await draw([child]);
      await vi.dynamicImportSettled();
      flush();
      if (access === "view-only subagent") {
        expect(container.querySelector(".agent-chat__disabled-banner")?.textContent).toContain(
          "View-only subagent",
        );
        expect(container.querySelector(".agent-chat__composer-combobox")).toBeNull();
      }
      expect(container.querySelector(".chat-working-indicator .chat-reading-indicator")).toBeNull();
      expect(container.querySelector(".chat-subagent-activity")).toBeNull();
      expect(container.querySelector("openclaw-working-phrase")).toBeNull();
      const wait = () => container.querySelector(".chat-working-indicator__status")?.textContent;
      expect(wait()).toBe("Waiting for subagents");
      expect(container.querySelector(".chat-working-indicator openclaw-elapsed-time")).toBeNull();
      await draw([
        child,
        { ...child, key: "agent:main:subagent:frontend", label: "Frontend implementation" },
      ]);
      expect(wait()).toBe("Waiting for subagents");
      expect(container.textContent).not.toContain("Frontend implementation");
      await draw([{ ...child, hasActiveRun: false }]);
      expect(container.querySelector(".chat-subagent-activity")).toBeNull();
      expect(container.querySelector(".chat-subagent-wait")).toBeNull();
    },
  );
});

describe("resumed handoff list", () => {
  it("re-renders a settled row when a listed child's name or attention changes", async () => {
    const parent: GatewaySessionRow = { key: "agent:main:parent", kind: "direct", endedAt: 4_100 };
    const child: GatewaySessionRow = {
      key: "agent:main:subagent:docs",
      kind: "direct",
      spawnedBy: parent.key,
      label: "Docs",
      status: "done",
      startedAt: 2_100,
      endedAt: 3_000,
    };
    const acknowledgment = "Started the docs session.";
    const yieldCall = {
      type: "toolCall",
      id: "yield",
      name: "sessions_yield",
      arguments: { acknowledgment },
    };
    const messages = [
      { role: "assistant", runId: "parent-run", timestamp: 1_900, content: [yieldCall] },
      {
        role: "toolResult",
        runId: "parent-run",
        toolCallId: "yield",
        toolName: "sessions_yield",
        timestamp: 2_000,
        content: [{ type: "text", text: JSON.stringify({ status: "yielded", acknowledgment }) }],
      },
      { role: "assistant", runId: "resumed-run", timestamp: 4_000, content: "Docs are ready." },
    ];
    const { pane, state, context } = createRefreshChatPane();
    state.sessionKey = parent.key;
    state.sessionsResult = sessionsResult([parent]);
    pane.render();
    const container = createApplicationContextProvider(context);
    const draw = async (row: GatewaySessionRow, session = parent) => {
      const props = { selectedSession: session, messages, subagentSessions: [row] };
      const chatProps = expectDefined(pane.chatProps, "chat props");
      renderChatPropsInto(
        container,
        { ...chatProps, ...props, subagentSessionsHydrated: true },
        context,
      );
      flush();
      const collapsed = ".chat-handoff-resume button[aria-expanded=false]";
      await waitForSolid(() =>
        expect(container.querySelector(".chat-handoff-resume")).not.toBeNull(),
      );
      container.querySelector<HTMLButtonElement>(collapsed)?.click();
      flush();
      const rows = container.querySelectorAll(".chat-handoff-resume li");
      return [...rows].map((item) => item.textContent?.replace(/\s+/gu, " ").trim());
    };
    expect(await draw(child)).toEqual(["Docs Done"]);
    const renamed = { ...child, label: "Docs and changelog" };
    expect(await draw(renamed)).toEqual(["Docs and changelog Done"]);
    const working = { ...parent, startedAt: 4_200 };
    const pausedRows = await draw({ ...renamed, subagentRunState: "paused" }, working);
    expect(pausedRows).toEqual(["Docs and changelog Paused"]);
    const agentStatus = {
      note: "Pick a release note",
      attention: "hand" as const,
      expiresAt: 9e15,
    };
    expect(await draw({ ...renamed, agentStatus })).toEqual([
      "Docs and changelog Needs your input",
    ]);
  });
});
