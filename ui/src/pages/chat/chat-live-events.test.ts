// @vitest-environment jsdom
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

const pendingImport = vi.hoisted(() => {
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  const { promise: started, resolve: start } = Promise.withResolvers<void>();
  return { held, started, release, start, dispatchImports: 0 };
});
vi.mock("./chat-live-events.runtime.ts", async (importOriginal) => {
  pendingImport.dispatchImports += 1;
  pendingImport.start();
  await pendingImport.held;
  return importOriginal();
});

async function harness(activeRunId?: string, globalAgentId?: string) {
  const { makeChatHost } = await import("./chat-host.test-support.ts");
  const { handlePageGatewayEvent } = await import("./chat-state-events.ts");
  const { sessionListResult } = await import("../../test-helpers/chat-model.ts");
  const sessionKey = globalAgentId ? "global" : "agent:main:main";
  const host = makeChatHost({
    sessionKey,
    ...(globalAgentId
      ? {
          assistantAgentId: globalAgentId,
          agentsList: { defaultId: "main", mainKey: "main", scope: "global" as const },
        }
      : {}),
    connectionEpoch: 1,
    requestHandlers: { "chat.history": { messages: [], sessionId: "selected-session" } },
    sessionsResult: activeRunId
      ? sessionListResult(0, [
          {
            key: sessionKey,
            kind: "direct",
            updatedAt: 1,
            hasActiveRun: true,
            activeRunIds: [activeRunId],
            status: "running",
          },
        ])
      : null,
  });
  const state = Object.assign(host, {
    currentSessionId: "selected-session",
    chatMessagesBySession: new Map(),
    pendingSessionMessageReloadSessionKey: null,
    observerDigest: null,
    knownAgentRunIds: new Set(),
    waitingApprovalStatuses: new Map(),
    waitingApprovalResolvedIds: new Set(),
    guardianNotices: [],
    compactionStatus: null,
  }) as unknown as ChatPageHost;
  const send = (event: string, payload: unknown, row?: GatewaySessionRow) =>
    handlePageGatewayEvent(
      state,
      { type: "event", event, payload },
      () => false,
      row ? { applied: true, row } : { applied: false },
    );
  const chat = (runId: string, phase: string, text: string, agentId?: string) =>
    send("chat", {
      sessionKey: state.sessionKey,
      ...(agentId ? { agentId } : {}),
      runId,
      state: phase,
      message: { role: "assistant", content: [{ type: "text", text }] },
    });
  return { state, send, chat };
}

function activeHistory(key: string, runId: string, content: string, text: string) {
  return {
    messages: [{ role: "user", content }],
    sessionId: "selected-session",
    sessionInfo: {
      key,
      sessionId: "selected-session",
      hasActiveRun: true,
      activeRunIds: [runId],
      status: "running",
    },
    inFlightRun: {
      runId,
      text,
      events: [{ runId, seq: 1, stream: "usage", ts: 1, data: { outputTokens: 3 } }],
    },
  };
}

it("preserves live ordering across one shared import and retires superseded pane/snapshot work", async () => {
  const boundary = await import("./chat-live-events.ts");
  const { chatRunPresentation } = await import("./chat-run-presentation.ts");
  const foreground = await harness();
  chatRunPresentation(foreground.state);
  const streamWrites = vi.spyOn(foreground.state, "chatStream", "set");
  foreground.chat("run-1", "delta", "First token");
  foreground.send("agent", {
    sessionKey: foreground.state.sessionKey,
    runId: "run-1",
    seq: 1,
    stream: "usage",
    ts: 1,
    data: { outputTokens: 3 },
  });
  for (const phase of ["start", "end"]) {
    foreground.send("session.operation", {
      sessionKey: foreground.state.sessionKey,
      operation: "compact",
      operationId: "compact-1",
      phase,
      completed: false,
    });
  }
  foreground.chat("run-1", "final", "Complete answer");

  const resetPanes = [];
  for (const reason of ["reset", "new", "rewind", "branch-switch"]) {
    const pane = await harness();
    pane.chat("retired-run", "delta", "Retired reply");
    pane.send("sessions.changed", { key: pane.state.sessionKey, reason });
    resetPanes.push(pane);
  }
  const foreign = await harness();
  foreign.chat("run-1", "delta", "Current reply");
  foreign.send("sessions.changed", { key: "agent:main:fork", reason: "fork" });

  const terminalPanes = [];
  for (const includeFinal of [false, true]) {
    const pane = await harness();
    pane.chat("settled-run", "delta", "Already settled");
    if (includeFinal) {
      pane.chat("settled-run", "final", "Durable final");
    }
    const row: GatewaySessionRow = {
      key: pane.state.sessionKey,
      sessionId: pane.state.currentSessionId!,
      kind: "direct",
      updatedAt: 2,
      lastRunId: "settled-run",
      hasActiveRun: false,
      status: "done",
    };
    pane.send("sessions.changed", { ...row, reason: "agent.run.ended" }, row);
    terminalPanes.push(pane);
  }

  const retiredPanes = [];
  for (const change of ["connection", "session", "physical-session", "agent", "dispose"]) {
    const pane = await harness();
    if (change === "agent") {
      pane.state.sessionKey = "global";
      pane.state.assistantAgentId = "main";
    }
    pane.chat("stale-run", "delta", "Wrong owner");
    if (change === "connection") {
      pane.state.connectionEpoch += 1;
    }
    if (change === "session") {
      pane.state.sessionKey = "agent:main:other";
    }
    if (change === "physical-session") {
      pane.state.currentSessionId = "successor-session";
    }
    if (change === "agent") {
      pane.state.assistantAgentId = "other";
    }
    if (change === "dispose") {
      boundary.disposeChatLiveEvents(pane.state);
    }
    retiredPanes.push(pane);
  }

  const opaqueRetired = await harness();
  opaqueRetired.state.sessionKey = "agent:main:main:thread:$Ab";
  opaqueRetired.send("chat", {
    sessionKey: "agent:main:main:thread:$ab",
    runId: "retired-opaque-run",
    state: "delta",
    message: { role: "assistant", content: [{ type: "text", text: "Wrong opaque owner" }] },
  });
  opaqueRetired.state.sessionKey = "agent:main:main:thread:$ab";
  retiredPanes.push(opaqueRetired);

  const opaqueAlias = await harness();
  opaqueAlias.state.sessionKey = "agent:main:main:thread:$Ab";
  opaqueAlias.chat("opaque-alias-run", "delta", "Same opaque owner");
  opaqueAlias.state.sessionKey = "Agent:Main:Main:Thread:$Ab";

  const tools = await import("./chat-live-tools.ts");
  const loadToolsNow = tools.loadChatLiveTools;
  const loadTools = vi.spyOn(tools, "loadChatLiveTools").mockImplementation(async () => {
    await pendingImport.held;
    return loadToolsNow();
  });
  const history = await harness();
  const { loadChatHistory } = await import("./chat-history.ts");
  vi.spyOn(history.state.client!, "request").mockResolvedValue(
    activeHistory(history.state.sessionKey, "history-run", "Old history", "Old snapshot"),
  );
  const loadingHistory = loadChatHistory(history.state);
  const cutHistories = [];
  for (const reason of ["reset", "new", "rewind", "branch-switch"]) {
    const pane = await harness();
    vi.spyOn(pane.state.client!, "request")
      .mockResolvedValueOnce(
        activeHistory(
          pane.state.sessionKey,
          "pre-cut-run",
          "Before transcript cut",
          "Old branch reply",
        ),
      )
      .mockResolvedValue({ messages: [], sessionId: "selected-session" });
    cutHistories.push({ pane, reason, loading: loadChatHistory(pane.state) });
  }
  await vi.waitFor(() => expect(loadTools).toHaveBeenCalledTimes(5));
  for (const { pane, reason } of cutHistories) {
    expect(pane.state.chatRunId, `before ${reason}`).toBeNull();
    pane.send("sessions.changed", { key: pane.state.sessionKey, reason });
  }
  await pendingImport.started;
  expect(history.state.chatMessages).toEqual([]);
  expect(history.state.chatRunId).toBeNull();
  history.state.connectionEpoch += 1;
  expect(foreground.state.chatRunId).toBeNull();

  pendingImport.release();
  await vi.waitFor(() => expect(streamWrites).toHaveBeenCalledWith("First token"));
  await loadingHistory;
  await Promise.all(cutHistories.map(({ loading }) => loading));
  expect(foreground.state.chatRunUsageById?.get("run-1")?.outputTokens).toBe(3);
  expect(foreground.state.chatRunId).toBeNull();
  expect(JSON.stringify(foreground.state.chatMessages)).toContain("Complete answer");
  expect(foreground.state.compactionStatus).toBeNull();
  foreground.chat("run-2", "delta", "Next run is synchronous");
  expect(foreground.state.chatStream).toBe("Next run is synchronous");
  expect(pendingImport.dispatchImports).toBe(1);
  expect(foreign.state.chatRunId).toBe("run-1");
  expect(foreign.state.chatStream).toBe("Current reply");
  expect(opaqueAlias.state.chatStream).toBe("Same opaque owner");
  for (const pane of [...resetPanes, ...terminalPanes, ...retiredPanes]) {
    expect(pane.state).toMatchObject({ chatRunId: null, chatStream: null });
  }
  expect(JSON.stringify(terminalPanes[1]!.state.chatMessages)).toContain("Durable final");
  expect(history.state).toMatchObject({ chatMessages: [], chatRunId: null });
  for (const { pane, reason } of cutHistories) {
    expect(JSON.stringify(pane.state.chatMessages), reason).not.toContain("Before transcript cut");
    expect(pane.state.chatRunId, reason).toBeNull();
    expect(pane.state.chatStream).toBeNull();
    await loadChatHistory(pane.state);
    expect(pane.state.chatMessages).toEqual([]);
  }
});

it("refreshes history only for a forward gap in the selected run", async () => {
  pendingImport.release();
  const runId = "streaming";
  const pane = await harness(runId);
  const { sessionKey } = pane.state;
  pane.chat(runId, "delta", "First");
  await vi.waitFor(() => expect(pane.state.chatRunId).toBe(runId));
  const request = vi
    .spyOn(pane.state.client!, "request")
    .mockResolvedValue(activeHistory(sessionKey, runId, "Question", "First and second"));
  const gap = {
    sessionKey,
    runId,
    stream: "error",
    ts: 1,
    data: { reason: "seq gap", expected: 3, received: 4 },
  };
  pane.send("agent", { ...gap, sessionKey: "agent:main:other" });
  pane.send("agent", { ...gap, runId: "other" });
  pane.send("agent", { ...gap, data: { ...gap.data, received: 2 } });
  const reads = () => request.mock.calls.filter(([method]) => method === "chat.history");
  expect(reads()).toHaveLength(0);
  pane.send("agent", gap);
  await vi.waitFor(() => expect(pane.state.chatStream).toBe("First and second"));
  expect(reads()).toHaveLength(1);
});

it("refreshes history for a forward gap in a selected non-default agent global chat", async () => {
  pendingImport.release();
  const runId = "streaming-global";
  const pane = await harness(undefined, "work");
  pane.chat(runId, "delta", "First", "work");
  await vi.waitFor(() => expect(pane.state.chatRunId).toBe(runId));
  const request = vi
    .spyOn(pane.state.client!, "request")
    .mockResolvedValue(activeHistory("global", runId, "Question", "First and second"));
  const gap = {
    sessionKey: "global",
    runId,
    stream: "error",
    ts: 1,
    data: { reason: "seq gap", expected: 3, received: 4 },
  };
  const reads = () => request.mock.calls.filter(([method]) => method === "chat.history");
  pane.send("agent", { ...gap, agentId: "main" });
  pane.send("agent", gap);
  await vi.dynamicImportSettled();
  expect(reads()).toHaveLength(0);
  pane.send("agent", { ...gap, agentId: "work" });
  await vi.waitFor(() => expect(pane.state.chatStream).toBe("First and second"));
  expect(reads()).toHaveLength(1);
});

it.each(["selected", "replacement"] as const)(
  "keeps a Matrix DM pending reload when a foreign terminal matches the %s pane",
  async (paneKind) => {
    pendingImport.release();
    const { handleChatLiveEvent } = await import("./chat-live-events.runtime.ts");
    const pane = await harness();
    const selected = "agent:main:main:thread:$Ab";
    const distinct = "agent:main:main:thread:$ab";
    pane.state.sessionKey = paneKind === "selected" ? selected : distinct;
    pane.state.pendingSessionMessageReloadSessionKey = selected;
    const request = vi.spyOn(pane.state.client!, "request");

    handleChatLiveEvent(pane.state, {
      type: "event",
      event: "chat",
      payload: { sessionKey: distinct, runId: "foreign-terminal", state: "aborted" },
    });
    await vi.dynamicImportSettled();
    expect(pane.state.pendingSessionMessageReloadSessionKey).toBe(selected);
    expect(request.mock.calls.filter(([method]) => method === "chat.history")).toHaveLength(0);

    pane.state.sessionKey = selected;
    handleChatLiveEvent(pane.state, {
      type: "event",
      event: "chat",
      payload: { sessionKey: selected, runId: "own-terminal", state: "aborted" },
    });
    await vi.dynamicImportSettled();
    expect(pane.state.pendingSessionMessageReloadSessionKey).toBeNull();
    expect(request.mock.calls.filter(([method]) => method === "chat.history")).toHaveLength(1);
  },
);

it.each([false, true])(
  "fences Matrix DM queue recovery after a held history read (same thread: %s)",
  async (sameThread) => {
    pendingImport.release();
    const historyOwner = await import("./chat-history.ts");
    const sendOwner = await import("./chat-send-actions.ts");
    const held = Promise.withResolvers<undefined>();
    const history = vi.spyOn(historyOwner, "loadChatHistory").mockReturnValue(held.promise);
    const flushQueue = vi.spyOn(sendOwner, "flushChatQueueForEvent").mockResolvedValue(undefined);
    onTestFinished(async () => {
      held.resolve(undefined);
      await held.promise;
      history.mockRestore();
      flushQueue.mockRestore();
    });
    const pane = await harness("held-history-run");
    const selected = "agent:main:main:thread:$Ab";
    pane.state.sessionKey = selected;
    pane.state.chatRunId = "held-history-run";
    Object.assign(pane.state.sessionsResult!.sessions[0]!, {
      key: selected,
      lastRunId: "held-history-run",
      hasActiveRun: false,
      activeRunIds: [],
      status: "done",
    });
    pane.send("session.message", {
      key: selected,
      runId: "held-history-run",
      hasActiveRun: false,
    });
    expect(history).toHaveBeenCalledOnce();
    pane.state.sessionKey = sameThread
      ? "Agent:Main:Main:Thread:$Ab"
      : selected.replace("$Ab", "$ab");
    held.resolve(undefined);
    await held.promise;
    expect(flushQueue).toHaveBeenCalledTimes(sameThread ? 1 : 0);
  },
);

it.each([
  { label: "visible error", dismissed: false, errorKind: undefined },
  { label: "dismissed error", dismissed: true, errorKind: undefined },
  { label: "dismissed timeout", dismissed: true, errorKind: "timeout" },
  { label: "visible rate limit", dismissed: false, errorKind: "rate_limit" },
] as const)(
  "shows settled failure feedback without reading history before its terminal ($label)",
  async ({ dismissed, errorKind }) => {
    pendingImport.release();
    const runId = "run-held-failure-history";
    const pane = await harness(runId);
    const { getChatSessionProjection } = await import("./history-merge.ts");
    const message =
      errorKind === "timeout"
        ? "The AI service timed out."
        : errorKind === "rate_limit"
          ? "The provider rate limit was reached."
          : "The selected model does not support Ultrafast.";
    pane.chat(runId, "delta", "");
    await vi.waitFor(() => expect(pane.state.chatRunId).toBe(runId));
    const request = vi.spyOn(pane.state.client!, "request");
    request.mockClear();
    const historyReads = () => request.mock.calls.filter(([method]) => method === "chat.history");
    pane.send("agent", {
      sessionKey: pane.state.sessionKey,
      runId,
      seq: 2,
      ts: 2,
      stream: "notice",
      data: {
        phase: "chat_error",
        message,
        error: { errorKind, stopReason: errorKind === "timeout" ? "timeout" : undefined },
      },
    });
    await vi.waitFor(() =>
      expect(pane.state.chatRunError).toMatchObject({ runId, summary: message }),
    );
    expect(pane.state.chatRunId).toBeNull();
    expect(pane.state.guardianNotices).toEqual([]);
    expect(historyReads()).toHaveLength(0);
    const expectFailureStatus = () => {
      expect(getChatSessionProjection(pane.state).runs[runId]).toMatchObject({
        status: errorKind === "timeout" ? "timeout" : "error",
        ...(errorKind ? { errorKind } : {}),
        ...(errorKind === "timeout" ? { stopReason: "timeout" } : {}),
      });
      expect(pane.state.sessionsResult?.sessions[0]).toMatchObject({
        status: errorKind === "timeout" ? "timeout" : "failed",
        hasActiveRun: false,
      });
    };
    expectFailureStatus();
    if (dismissed) {
      const { dismissChatRunError } = await import("./run-lifecycle.ts");
      dismissChatRunError(pane.state);
      expect(pane.state.chatRunError).toBeNull();
    }
    const terminal = {
      sessionKey: pane.state.sessionKey,
      runId,
      seq: 2,
      state: "error",
      errorMessage: message,
      ...(errorKind ? { errorKind } : {}),
      ...(errorKind === "timeout" ? { stopReason: "timeout" } : {}),
    };
    pane.send("chat", terminal);
    await vi.waitFor(() => expect(historyReads()).toHaveLength(1));
    await vi.dynamicImportSettled();
    if (dismissed) {
      expect(pane.state.chatRunError).toBeNull();
    } else {
      expect(pane.state.chatRunError).toMatchObject({ runId, summary: message });
    }
    expect(pane.state.chatRunId).toBeNull();
    expectFailureStatus();
    pane.send("chat", terminal);
    await vi.dynamicImportSettled();
    expect(historyReads()).toHaveLength(1);
  },
);

it("keeps suppressed failures out of terminal history recovery", async () => {
  pendingImport.release();
  const pane = await harness();
  const runId = "run-suppressed-failure";
  pane.chat(runId, "delta", "");
  await vi.waitFor(() => expect(pane.state.chatRunId).toBe(runId));
  const request = vi.spyOn(pane.state.client!, "request");
  request.mockClear();
  pane.send("chat", {
    sessionKey: pane.state.sessionKey,
    runId,
    state: "error",
    errorMessage: "Suppressed failure",
    suppressErrorNotice: true,
  });
  await vi.dynamicImportSettled();
  expect(pane.state.chatRunError).toBeNull();
  expect(pane.state.chatRunId).toBeNull();
  expect(request.mock.calls.filter(([method]) => method === "chat.history")).toHaveLength(0);
});

describe("terminal queued-turn ownership", () => {
  it.each([
    { state: "error", visible: 1 },
    { state: "error", progress: "Older history is omitted.", visible: 0 },
    { state: "aborted", visible: 1 },
    { state: "aborted", text: "Older history is omitted.\n\nPartial answer", visible: 0 },
    { state: "final", visible: 0 },
  ])("reconciles pending omitted history: %o", async (terminal) => {
    const runId = "bounded-run";
    pendingImport.release();
    const pane = await harness(runId);
    const { buildChatItems } = await import("./chat-thread-build.ts");
    const { loadNoticeContent } = await import("./system-notice-kinds.ts");
    await loadNoticeContent.preload();
    const notices = () =>
      buildChatItems({
        paneId: "bounded-pane",
        sessionKey: pane.state.sessionKey,
        messages: [],
        toolMessages: [],
        streamSegments: [],
        stream: null,
        streamStartedAt: null,
        showToolCalls: true,
        guardianNotices: pane.state.guardianNotices,
      }).filter((item) => item.key.endsWith(":context_bounded"));
    const earlier = Array.from({ length: 50 }, (_, index) => ({
      key: `warning-${index}`,
      runId,
      timestamp: 1,
      kind: "warning" as const,
      source: "system" as const,
      message: `Warning ${index}`,
    }));
    pane.state.guardianNotices = earlier;
    pane.chat(runId, "delta", "");
    await vi.waitFor(() => expect(pane.state.chatRunId).toBe(runId));
    pane.send("agent", {
      sessionKey: pane.state.sessionKey,
      runId,
      seq: 2,
      ts: 2,
      stream: "compaction",
      data: {
        phase: "context_bounded",
        message: "Older history is omitted.",
        webchatNotice: true,
      },
    });
    await vi.dynamicImportSettled();
    expect(notices()).toHaveLength(0);
    expect(pane.state.guardianNotices).toEqual(earlier);
    if (terminal.progress) {
      pane.chat(runId, "delta", terminal.progress);
      await vi.waitFor(() => expect(pane.state.chatStream).toBe(terminal.progress));
    }
    pane.send("chat", {
      sessionKey: pane.state.sessionKey,
      runId,
      state: terminal.state,
      ...(terminal.state === "error" ? { errorMessage: "The provider failed." } : {}),
      ...(terminal.text
        ? { message: { role: "assistant", content: [{ type: "text", text: terminal.text }] } }
        : {}),
    });
    await vi.waitFor(() => expect(pane.state.chatRunId).toBeNull());
    expect(notices()).toHaveLength(terminal.visible);
    expect(pane.state.guardianNotices).toHaveLength(50);
    if (terminal.progress) {
      expect(
        pane.state.chatMessages.filter((message) =>
          JSON.stringify(message).includes(terminal.progress),
        ),
      ).toHaveLength(1);
    }
  });

  useChatSendBrowserFixture();

  it("retires a terminal event into its own opaque cache while its sibling is selected", async () => {
    pendingImport.release();
    const [
      { makeChatHost },
      { admitHostQueueItems },
      { chatOutboxOwner },
      { queued },
      { readChatMessagesFromCache, cacheChatSessionSnapshot },
      { handleChatLiveEvent },
    ] = await Promise.all([
      import("./chat-host.test-support.ts"),
      import("./chat-outbox-recovery.test-support.ts"),
      import("./chat-outbox-owner.ts"),
      import("./chat-thread-fixtures.test-support.ts"),
      import("./session-message-cache.ts"),
      import("./chat-live-events.runtime.ts"),
    ]);
    const first = "agent:main:main:thread:$Ab";
    const second = "agent:main:main:thread:$ab";
    const host = makeChatHost({
      sessionKey: first,
      chatQueue: [
        queued("terminal-first", "First-thread terminal input", 1, "sending", {
          sendRunId: "terminal-first-run",
          sendAttempts: 1,
        }),
      ],
      requestHandlers: {},
    });
    host.currentSessionId = "matrix-first";
    cacheChatSessionSnapshot(
      host.chatMessagesBySession!,
      host,
      { sessionKey: first },
      {
        messages: [],
        sessionId: "matrix-first",
        pagination: { hasMore: false, completeSnapshot: true },
      },
    );
    admitHostQueueItems(host);
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    host.sessionKey = second;
    host.currentSessionId = null;
    host.chatMessages = [{ role: "assistant", content: "Sibling transcript" }];
    const sibling = structuredClone(host.chatMessages);
    const state = Object.assign(host, {
      knownAgentRunIds: new Set(),
      waitingApprovalStatuses: new Map(),
      waitingApprovalResolvedIds: new Set(),
      guardianNotices: [],
      compactionStatus: null,
    }) as unknown as ChatPageHost;
    handleChatLiveEvent(state, {
      type: "event",
      event: "chat",
      payload: {
        sessionKey: first,
        runId: "terminal-first-run",
        state: "final",
        message: { role: "assistant", content: "First-thread terminal reply" },
      },
    });
    await vi.waitFor(() =>
      expect(
        JSON.stringify(
          readChatMessagesFromCache(host.chatMessagesBySession!, host, { sessionKey: first }),
        ),
      ).toContain("First-thread terminal input"),
    );
    expect(host.chatMessages).toEqual(sibling);
    const cached = JSON.stringify(
      readChatMessagesFromCache(host.chatMessagesBySession!, host, { sessionKey: first }),
    );
    expect(cached).toContain("First-thread terminal input");
    expect(cached).toContain("First-thread terminal reply");
  });
});

describe("terminal retirement commit", () => {
  useChatSendBrowserFixture();
  it.each([true, false])(
    "renders injected assistant messages without outgoing cleanup (visible: %s)",
    async (visible) => {
      pendingImport.release();
      const [
        { storageTargetForComposer, subscribeStoredChatOutboxChanges },
        actions,
        { readChatMessagesFromCache, cacheChatSessionSnapshot },
      ] = await Promise.all([
        import("../../lib/chat/outbox-store.ts"),
        import("./chat-send-actions.ts"),
        import("./session-message-cache.ts"),
      ]);
      const { state, send } = await harness("active-run");
      state.chatRunId = "active-run";
      state.chatError = "Existing warning";
      const targetSessionKey = visible ? state.sessionKey : "agent:main:other";
      if (!visible) {
        cacheChatSessionSnapshot(
          state.chatMessagesBySession!,
          state,
          { sessionKey: targetSessionKey },
          {
            messages: [],
            sessionId: "other-session",
            pagination: { hasMore: false, completeSnapshot: true },
          },
        );
      }
      const key = storageTargetForComposer(state).key;
      const originalGet = sessionStorage.getItem.bind(sessionStorage);
      const reader = vi.spyOn(sessionStorage, "getItem").mockImplementation((target) => {
        if (target === key) {
          throw new Error("Storage unavailable");
        }
        return originalGet(target);
      });
      const stop = subscribeStoredChatOutboxChanges(() => {});
      const event = new StorageEvent("storage", { key });
      Object.defineProperty(event, "storageArea", { value: sessionStorage });
      window.dispatchEvent(event);
      reader.mockClear();
      const resume = vi.spyOn(actions, "resumeStoredChatOutboxes").mockResolvedValue(undefined);
      try {
        send("chat", {
          sessionKey: targetSessionKey,
          runId: "inject-note",
          seq: 0,
          state: "final",
          message: { role: "assistant", content: "Injected note" },
        });
        await vi.dynamicImportSettled();
        const messages = visible
          ? state.chatMessages
          : readChatMessagesFromCache(state.chatMessagesBySession!, state, {
              sessionKey: targetSessionKey,
            });
        expect(JSON.stringify(messages)).toContain("Injected note");
        expect(state.chatRunId).toBe("active-run");
        expect(state.chatError).toBe("Existing warning");
        expect(resume).not.toHaveBeenCalled();
        expect(reader.mock.calls.some(([target]) => target === key)).toBe(false);
      } finally {
        stop();
        reader.mockRestore();
        resume.mockRestore();
      }
    },
  );

  it.each(["none", "command", "read", "read-once", "write", "foreign"])(
    "renders the terminal reply but only wakes queues after retirement commits (failure: %s)",
    async (failure) => {
      pendingImport.release();
      const [
        { makeChatHost },
        { admitHostQueueItems },
        { chatOutboxOwner },
        { queued },
        { handleChatLiveEvent },
        actions,
        { storageTargetForComposer },
      ] = await Promise.all([
        import("./chat-host.test-support.ts"),
        import("./chat-outbox-recovery.test-support.ts"),
        import("./chat-outbox-owner.ts"),
        import("./chat-thread-fixtures.test-support.ts"),
        import("./chat-live-events.runtime.ts"),
        import("./chat-send-actions.ts"),
        import("../../lib/chat/outbox-store.ts"),
      ]);
      const host = makeChatHost({
        sessionKey: "agent:main:main",
        currentSessionId: "selected-session",
        chatRunId: failure === "foreign" ? "foreign-run" : "terminal-run",
        chatQueue: [
          queued(
            "terminal-input",
            failure === "write" || failure === "command" ? "/status" : "Accepted input",
            1,
            "sending",
            {
              sendRunId: "terminal-run",
              sendAttempts: 1,
            },
          ),
        ],
        requestHandlers: {},
      });
      admitHostQueueItems(host);
      const owner = chatOutboxOwner(host);
      onTestFinished(owner.subscribe(host));
      const state = Object.assign(host, {
        knownAgentRunIds: new Set(),
        waitingApprovalStatuses: new Map(),
        waitingApprovalResolvedIds: new Set(),
        guardianNotices: [],
        compactionStatus: null,
      }) as unknown as ChatPageHost;
      const resume = vi.spyOn(actions, "resumeStoredChatOutboxes").mockResolvedValue(undefined);
      const key = storageTargetForComposer(host).key;
      const original = sessionStorage.setItem.bind(sessionStorage);
      const originalRemove = sessionStorage.removeItem.bind(sessionStorage);
      let refused = false;
      const refuseRemoval = (target: string) => {
        if (failure === "write" && !refused && target === key) {
          refused = true;
          throw new DOMException("Storage unavailable", "QuotaExceededError");
        }
      };
      const writer = vi.spyOn(sessionStorage, "setItem").mockImplementation((target, value) => {
        refuseRemoval(target);
        original(target, value);
      });
      const remover = vi.spyOn(sessionStorage, "removeItem").mockImplementation((target) => {
        refuseRemoval(target);
        originalRemove(target);
      });
      const originalGet = sessionStorage.getItem.bind(sessionStorage);
      let readFailed = false;
      let terminalStarted = false;
      const reader = vi.spyOn(sessionStorage, "getItem").mockImplementation((target) => {
        if (
          target === key &&
          (failure === "read" ||
            failure === "foreign" ||
            (failure === "read-once" && (!terminalStarted || !readFailed)))
        ) {
          readFailed = true;
          throw new Error("Storage unavailable");
        }
        return originalGet(target);
      });
      if (failure === "read" || failure === "read-once" || failure === "foreign") {
        const event = new StorageEvent("storage", { key });
        Object.defineProperty(event, "storageArea", { value: sessionStorage });
        window.dispatchEvent(event);
        readFailed = false;
      }
      terminalStarted = true;
      try {
        handleChatLiveEvent(state, {
          type: "event",
          event: "chat",
          payload: {
            sessionKey: host.sessionKey,
            runId: failure === "foreign" ? "foreign-run" : "terminal-run",
            state: "final",
            message: { role: "assistant", content: "Terminal reply" },
          },
        });
        await vi.dynamicImportSettled();
        expect(JSON.stringify(state.chatMessages)).toContain("Terminal reply");
        const succeeded = failure === "none" || failure === "command";
        expect(resume).toHaveBeenCalledTimes(succeeded ? 1 : 0);
        if (!succeeded) {
          expect(state.chatError).toBe(
            "Couldn’t check saved messages in this browser. Reload and review them before sending again.",
          );
          expect(state.chatError).not.toContain("accepted");
        }
        if (failure === "write") {
          expect(refused).toBe(true);
        }
        if (failure === "read" || failure === "read-once" || failure === "foreign") {
          expect(readFailed).toBe(true);
        }
        reader.mockRestore();
        expect(owner.durable(host, "terminal-input")?.queue[0]?.id).toBe(
          failure === "command" ? undefined : "terminal-input",
        );
      } finally {
        resume.mockRestore();
        writer.mockRestore();
        remover.mockRestore();
        reader.mockRestore();
      }
    },
  );
});
