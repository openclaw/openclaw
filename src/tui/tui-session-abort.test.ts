import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import type { TuiBackend } from "./tui-backend.js";
import { createEventHandlers } from "./tui-event-handlers.js";
import { createMockBtwPresenter, createMockChatLog } from "./tui-event-test-support.js";
import {
  createBaseState,
  createTestSessionActions,
  makeChatLog,
  makeTui,
  makeTuiBackend,
} from "./tui-session-actions-test-support.js";
import { TUI_TURN_ONLY_STOP } from "./tui-session-stop.js";
import type { TuiPendingSubmit } from "./tui-submit-state.js";

const acceptedSubmit = (runId: string, draftText: string | null = "pending"): TuiPendingSubmit => ({
  phase: "accepted",
  runId,
  draftText,
});

function abortHarness({
  aborted = true,
  local = false,
  isLocalRunId = () => true,
  ...overrides
}: Parameters<typeof createBaseState>[0] & {
  aborted?: boolean;
  local?: boolean;
  isLocalRunId?: (id: string) => boolean;
}) {
  const backend = {
    abortChat: vi.fn<TuiBackend["abortChat"]>().mockResolvedValue({ ok: true, aborted }),
    loadHistory: vi
      .fn<TuiBackend["loadHistory"]>()
      .mockResolvedValue({ sessionInfo: { hasActiveRun: false } }),
    listSessions: vi
      .fn<TuiBackend["listSessions"]>()
      .mockResolvedValue({ ts: 0, path: "", count: 0, sessions: [] }),
    abortSession: local
      ? undefined
      : vi
          .fn<NonNullable<TuiBackend["abortSession"]>>()
          .mockResolvedValue({ ok: true, aborted, runIds: [] }),
  };
  const chatLog = { addSystem: vi.fn(), clearAll: vi.fn(), dropPendingUser: vi.fn() };
  const tui = { requestRender: vi.fn() };
  const effects = {
    setActivityStatus: vi.fn(),
    invalidateRunOwnership: vi.fn(),
  };
  const state = createBaseState({ historyLoaded: true, ...overrides });
  const actions = createTestSessionActions({
    client: makeTuiBackend({ describeSession: vi.fn(), ...backend }),
    chatLog: makeChatLog(chatLog),
    tui: makeTui(tui),
    opts: { local },
    isLocalRunId,
    state,
    ...effects,
    resolveSessionSelection: (raw = state.currentSessionKey, agentId = state.currentAgentId) => ({
      key: raw,
      agentId,
    }),
  });
  return { ...actions, ...backend, ...chatLog, ...tui, ...effects, state };
}

function pendingAbort(overrides: Parameters<typeof abortHarness>[0] = {}) {
  const result = createDeferred<Awaited<ReturnType<TuiBackend["abortChat"]>>>();
  const h = abortHarness({ activeChatRunId: "run-old", ...overrides });
  h.abortChat.mockImplementation(() => result.promise);
  return { ...h, result, pending: h.abortActive() };
}

const child = (rest: string, row: Record<string, unknown>) => ({
  key: `agent:main:${rest}`,
  ...row,
});

it.each([
  [
    "running and queued subagents",
    [
      child("subagent:a", { status: "running" }),
      child("subagent:b", { status: "queued" }),
      child("subagent:c", { status: "killed" }),
    ],
    2,
  ],
  [
    "a paused orchestrator whose children run",
    [child("subagent:a", { status: "done", hasActiveSubagentRun: true })],
    1,
  ],
  ["a running child that is not a subagent", [child("dashboard:a", { status: "running" })], 0],
  ["no running subagent", [child("subagent:a", { status: "done" })], 0],
  ["the list read failing", "error", 0],
] as const)(
  "reports earlier background subagents after Esc with %s",
  async (_name, rows, count) => {
    const h = abortHarness({ activeChatRunId: "run-active" });
    if (rows === "error") {
      h.listSessions.mockRejectedValue(new Error("offline"));
    } else {
      h.listSessions.mockResolvedValue({
        ts: 0,
        path: "",
        count: rows.length,
        sessions: [...rows],
      });
    }
    await h.abortActive();

    expect(h.listSessions).toHaveBeenCalledWith({ spawnedBy: "agent:main:main" });
    expect(h.setActivityStatus).toHaveBeenCalledWith("aborted");
    const notices = h.addSystem.mock.calls.filter(([text]) =>
      String(text).startsWith("Stopped turn"),
    );
    expect(notices).toEqual(
      count === 0
        ? []
        : [
            [
              `Stopped turn (${count} background subagent${count === 1 ? "" : "s"} still running; /stop stops all)`,
            ],
          ],
    );
  },
);

it("does not read background subagents after a local Esc", async () => {
  const h = abortHarness({ activeChatRunId: "run-active", local: true });
  await h.abortActive();
  expect(h.setActivityStatus).toHaveBeenCalledWith("aborted");
  expect(h.listSessions).not.toHaveBeenCalled();
});

it("counts background subagents across every page of the child list", async () => {
  const h = abortHarness({ activeChatRunId: "run-active" });
  const page = (sessions: ReturnType<typeof child>[], hasMore: boolean) => ({
    ts: 0,
    path: "",
    count: sessions.length,
    hasMore,
    sessions,
  });
  h.listSessions
    .mockResolvedValueOnce(
      page(
        [child("subagent:new", { status: "done" }), child("subagent:a", { status: "running" })],
        true,
      ),
    )
    .mockResolvedValueOnce(page([child("subagent:old", { status: "running" })], false));
  await h.abortActive();

  expect(h.listSessions.mock.calls).toEqual([
    [{ spawnedBy: "agent:main:main" }],
    [{ spawnedBy: "agent:main:main", offset: 2 }],
  ]);
  expect(h.addSystem).toHaveBeenCalledWith(
    "Stopped turn (2 background subagents still running; /stop stops all)",
  );
});

it.each([
  ["/stop", { wholeSession: true }, "whole session"],
  ["Esc", undefined, "turn"],
] as const)("%s stops the requested scope", async (_key, params, scope) => {
  const h = abortHarness({ activeChatRunId: "run-active" });
  await h.abortActive(params);

  const [used, unused] =
    scope === "whole session" ? [h.abortSession, h.abortChat] : [h.abortChat, h.abortSession];
  expect(used).toHaveBeenCalledWith({
    sessionKey: "agent:main:main",
    ...(scope === "turn" ? { runId: "run-active" } : {}),
  });
  expect(unused).not.toHaveBeenCalled();
  expect(h.setActivityStatus).toHaveBeenCalledWith("aborted");
  expect(h.listSessions).toHaveBeenCalledTimes(scope === "turn" ? 1 : 0);
});

it.each([
  ["its own turn stopped", true],
  ["another person's run still active", false],
] as const)("says when /stop could stop only the caller's turn (%s)", async (_name, aborted) => {
  const h = abortHarness({ activeChatRunId: "run-active" });
  h.abortSession?.mockResolvedValue({ ok: true, aborted, runIds: [], turnOnly: true });
  h.loadHistory.mockResolvedValue({ sessionInfo: { hasActiveRun: !aborted } });
  await h.abortActive({ wholeSession: true });

  expect(h.addSystem.mock.calls.map(([text]) => text)).toEqual([TUI_TURN_ONLY_STOP]);
  expect(h.listSessions).not.toHaveBeenCalled();
});

it.each([
  ["registered pending run", null, null, false, true],
  ["optimistic pending run", "hello", null, false, true],
  ["selected global run", null, null, true, true],
  ["missing backend run", "hello", null, false, false],
  ["completed active run", null, "run-active", false, false],
] as const)(
  "reconciles %s after stopping from the terminal",
  async (_name, draft, active, global, aborted) => {
    const sessionKey = global ? "global" : "agent:main:main";
    const h = abortHarness({
      ...(global ? { currentSessionKey: sessionKey, currentAgentId: "work" } : {}),
      activeChatRunId: active,
      pendingSubmit: acceptedSubmit("run-pending", draft),
      aborted,
    });
    await h.abortActive();
    expect(h.abortChat).toHaveBeenCalledWith({
      sessionKey,
      ...(global ? { agentId: "work" } : {}),
      ...(active ? { runId: active } : {}),
    });
    expect(h.state.pendingSubmit).toBeNull();
    expect(h.setActivityStatus).toHaveBeenCalledWith(aborted ? "aborted" : "idle");
    if (!aborted) {
      expect(h.state.activeChatRunId).toBeNull();
      expect(h.invalidateRunOwnership).toHaveBeenCalledOnce();
      expect(h.addSystem).toHaveBeenCalledWith("no active run", { coalesceConsecutive: true });
    }
    if (draft !== null) {
      expect(h.dropPendingUser).toHaveBeenCalledWith("run-pending");
    } else {
      expect(h.dropPendingUser).not.toHaveBeenCalled();
    }
  },
);

it("lets the Gateway preserve a recovered side run when stopping the session's turn", async () => {
  const h = abortHarness({
    activeChatRunId: "side",
    isLocalRunId: (id) => id === "main",
  });
  await h.abortActive();
  expect(h.abortChat).toHaveBeenCalledWith({ sessionKey: h.state.currentSessionKey });
});

it.each([null, "queued"])(
  "keeps another submission with draft %j when Esc stops the active turn",
  async (draft) => {
    const pendingSubmit = acceptedSubmit("run-queued", draft);
    const h = abortHarness({ activeChatRunId: "run-active", pendingSubmit });
    await h.abortActive();
    expect(h.abortChat).toHaveBeenCalledWith({
      sessionKey: h.state.currentSessionKey,
      runId: "run-active",
    });
    expect(h.state.pendingSubmit).toEqual(pendingSubmit);
    expect(h.dropPendingUser).not.toHaveBeenCalled();
  },
);

it("drops a queued row that terminalizes while session abort is pending", async () => {
  const h = pendingAbort({
    activeChatRunId: "run-active",
    pendingSubmit: acceptedSubmit("run-queued", "queued"),
  });
  h.state.pendingSubmit = null;
  h.result.resolve({ ok: true, aborted: true, runIds: ["run-active", "run-queued"] });
  await h.pending;

  expect(h.dropPendingUser).toHaveBeenCalledExactlyOnceWith("run-queued");
});

it("drops a queued row that terminalizes while a whole-session Stop is pending", async () => {
  const result = createDeferred<Awaited<ReturnType<NonNullable<TuiBackend["abortSession"]>>>>();
  const h = abortHarness({
    activeChatRunId: "run-active",
    pendingSubmit: acceptedSubmit("run-queued", "queued"),
  });
  h.abortSession?.mockImplementation(() => result.promise);
  const pending = h.abortActive({ wholeSession: true });
  h.state.pendingSubmit = null;
  result.resolve({ ok: true, aborted: true, runIds: ["run-active"] });
  await pending;

  expect(h.dropPendingUser).toHaveBeenCalledExactlyOnceWith("run-queued");
});

it("keeps the terminal event's cancellation notice when the abort acknowledgment arrives", async () => {
  vi.useFakeTimers();
  const h = pendingAbort();
  h.setActivityStatus.mockImplementation((text: string) => {
    h.state.activityStatus = text;
  });
  const handlers = createEventHandlers({
    state: h.state,
    setActivityStatus: h.setActivityStatus,
    chatLog: createMockChatLog(),
    btw: createMockBtwPresenter(),
    tui: { requestRender: h.requestRender },
    updateFooter: vi.fn(),
    loadHistory: async () => ({ loaded: false }),
  });
  onTestFinished(() => {
    handlers.dispose();
    vi.useRealTimers();
  });
  handlers.handleChatEvent({
    runId: "run-old",
    sessionKey: h.state.currentSessionKey,
    state: "aborted",
    localModelMayStillBeFinishing: true,
  });
  expect(h.state.activityStatus).toBe(
    "Cancellation requested; the local model may still be finishing.",
  );
  h.result.resolve({ ok: true, aborted: true, runIds: ["run-old"] });
  await h.pending;
  expect(h.state.activityStatus).toBe(
    "Cancellation requested; the local model may still be finishing.",
  );
  vi.advanceTimersByTime(5_000);
  expect(h.state.activityStatus).toBe("aborted");
});

it.each([true, undefined])(
  "preserves a non-abortable run until the session is idle (hasActiveRun=%s)",
  async (hasActiveRun) => {
    const h = abortHarness({
      activeChatRunId: "run-finalizing",
      pendingSubmit: acceptedSubmit("run-pending"),
      aborted: false,
    });
    h.loadHistory.mockResolvedValue({ sessionInfo: { hasActiveRun } });

    await h.abortActive();

    expect(h.state).toMatchObject({
      activeChatRunId: "run-finalizing",
      pendingSubmit: acceptedSubmit("run-pending"),
    });
    expect(h.invalidateRunOwnership).not.toHaveBeenCalled();
    expect(h.dropPendingUser).not.toHaveBeenCalled();
    expect(h.setActivityStatus).not.toHaveBeenCalled();
    expect(h.addSystem).toHaveBeenCalledWith("run is still active; waiting for completion", {
      coalesceConsecutive: true,
    });
  },
);

it.each([false, true])(
  "preserves a newer run after an older abort (aborted=%s)",
  async (aborted) => {
    const h = pendingAbort();
    h.loadHistory.mockResolvedValue({ messages: [] });

    h.state.activeChatRunId = "run-new";
    h.result.resolve({ ok: true, aborted, runIds: ["run-old"] });
    await h.pending;

    expect(h.state.activeChatRunId).toBe("run-new");
    expect(h.invalidateRunOwnership).not.toHaveBeenCalled();
    expect(h.setActivityStatus).not.toHaveBeenCalled();
  },
);

it("preserves a newer pending submission after an older abort succeeds", async () => {
  const h = pendingAbort({
    pendingSubmit: acceptedSubmit("old-pending"),
  });
  const next = { phase: "sending", runId: "run-new", draftText: "Next question" } as const;
  h.state.pendingSubmit = next;
  h.result.resolve({ ok: true, aborted: true, runIds: ["run-old", "old-pending"] });
  await h.pending;
  expect(h.state.pendingSubmit).toEqual(next);
  expect(h.setActivityStatus).not.toHaveBeenCalled();
});

it.each([
  ["successful session switch", "agent:main:first", "agent:main:second", true, false],
  ["rejected session switch", "agent:main:first", "agent:main:second", false, true],
  ["successful global agent switch", "global", "global", true, false],
  ["successful same-session replacement", "agent:main:main", "agent:main:main", true, false],
])("ignores a %s", async (_name, initialKey, nextKey, aborted, rejected) => {
  const h = pendingAbort({
    currentSessionKey: initialKey,
    currentSessionId: "first-session",
    activeChatRunId: "first-active-run",
    pendingSubmit: acceptedSubmit("first-pending-run"),
  });
  h.loadHistory.mockResolvedValue({
    sessionInfo: { key: nextKey, sessionId: "second-session" },
    messages: [],
  });
  expect(h.abortChat).toHaveBeenCalledWith({
    sessionKey: initialKey,
    runId: "first-active-run",
    ...(initialKey === "global" ? { agentId: "main" } : {}),
  });
  if (initialKey === nextKey && initialKey !== "global") {
    h.state.sessionGeneration = (h.state.sessionGeneration ?? 0) + 1;
    h.state.currentSessionId = "second-session";
  } else {
    await h.setSession(nextKey, initialKey === "global" ? "work" : undefined);
  }
  h.state.activeChatRunId = "second-active-run";
  h.state.pendingSubmit = acceptedSubmit("second-pending-run", "second draft");
  h.addSystem.mockClear();
  h.setActivityStatus.mockClear();

  if (rejected) {
    h.result.reject(new Error("stale session abort"));
  } else {
    h.result.resolve({
      ok: true,
      aborted,
      runIds: ["first-active-run", "first-pending-run"],
    });
  }
  await h.pending;

  expect(h.state).toMatchObject({
    currentSessionKey: nextKey,
    currentAgentId: initialKey === "global" ? "work" : "main",
    currentSessionId: "second-session",
    activeChatRunId: "second-active-run",
    pendingSubmit: acceptedSubmit("second-pending-run", "second draft"),
  });
  expect(h.dropPendingUser).not.toHaveBeenCalled();
  expect(h.addSystem).not.toHaveBeenCalled();
  expect(h.setActivityStatus).not.toHaveBeenCalled();
});

it.each([false, true])(
  "requires explicit stop during local maintenance (explicit=%s)",
  async (explicit) => {
    const h = abortHarness({
      activeChatRunId: "run-finishing",
      activityStatus: "finishing context",
      local: true,
    });
    await h.abortActive(explicit ? { wholeSession: true } : undefined);
    if (explicit) {
      expect(h.abortChat).toHaveBeenCalledWith({ sessionKey: "agent:main:main" });
      expect(h.setActivityStatus).toHaveBeenCalledWith("aborted");
    } else {
      expect(h.abortChat).not.toHaveBeenCalled();
      expect(h.addSystem).toHaveBeenCalledWith(
        "agent is finishing context; wait for it to finish before aborting",
      );
      expect(h.state.activeChatRunId).toBe("run-finishing");
    }
  },
);
