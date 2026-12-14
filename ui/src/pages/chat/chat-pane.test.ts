/* @vitest-environment jsdom */

import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { createMemo, createRoot } from "solid-js";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createEmptyCostUsageTotals } from "../../../../src/infra/session-cost-usage-totals.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewaySessionRow, ModelCatalogEntry } from "../../api/types.ts";
import { createChatSubmissions } from "../../app/chat-submissions.ts";
import type { ApplicationContext } from "../../app/context.ts";
import * as chunkImports from "../../app/stale-chunk-reload.ts";
import { t } from "../../i18n/index.ts";
import * as clipboard from "../../lib/clipboard.ts";
import { sessionContextReportsForGateway } from "../../lib/session-context-report.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { showToast } from "../../lib/toast.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
  type GatewayRequestHandler,
} from "../../test-helpers/gateway-client.ts";
import {
  installDialogPolyfill,
  submitInputDialog,
  waitForConfirmDialogActions,
  waitForInputDialog,
} from "../../test-helpers/modal-dialog.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  createGatewayBrowserClientFixture,
  createInitializationContext,
  createSessionContext,
} from "./chat-application-context.test-support.ts";
import { isExpiredIncognitoSession } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeRequestMock } from "./chat-host.test-support.ts";
import { observeMovedTurn } from "./chat-moved-turn.runtime.ts";
import { ChatPaneRuntime } from "./chat-pane-render.ts";
import { consumePaneSessionHandoff } from "./chat-pane-shared.ts";
import { subscribeChatPaneSnapshotInvalidation } from "./chat-pane-startup-subscriptions.ts";
import {
  runPaneHeaderAction,
  createTestChatPane,
  createPaneTestHost,
  getPaneTestRuntime,
  connectPaneTestView,
  nativeHistoryMessage,
  type TestChatPane,
} from "./chat-pane.test-support.ts";
import { createSessionCapabilityFixture } from "./chat-session-capability.test-support.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { countRunningSubagents, listSubagents } from "./chat-subagent-wait.ts";
import { persistedMessageEntryId } from "./chat-thread-item-identity.ts";
import { openSessionWorkspacePreview } from "./components/chat-session-workspace-state.ts";
import type { SidebarContent } from "./components/chat-sidebar-content-types.ts";
import { cacheChatSessionSnapshot, type ChatMessageCache } from "./session-message-cache.ts";
import { openSlot } from "./sidebar-layout.ts";

vi.mock("../../lib/toast.ts", () => ({ showToast: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
});

function createPaneWithRequest(request: GatewayRequestHandler) {
  return createTestChatPane({
    client: createGatewayBrowserClientFixture({ request }),
    sessions: createSessionCapabilityFixture(),
  });
}

function dispatchSidebarShortcut(pane: TestChatPane, shiftKey = true) {
  const event = new KeyboardEvent("keydown", {
    cancelable: true,
    key: "и",
    code: "KeyB",
    metaKey: true,
    shiftKey,
  });
  pane.handleDocumentKeydown(event);
  return event;
}

function observeErrors(state: ChatPageHost) {
  return createRoot((dispose) => {
    onTestFinished(dispose);
    return createMemo(() => ({ lastError: state.lastError, chatError: state.chatError }));
  });
}

it.each([true, false])(
  "restores a read-only moved request past the tail (active=%s)",
  async (active) => {
    const source = { sessionKey: "agent:main:dashboard:stock", sessionId: "warehouse" };
    const message = {
      role: "user",
      content: "Count bolts",
      idempotencyKey: "inventory:user",
      __openclaw: { id: "source-only" },
    };
    const tail = Array.from({ length: 100 }, (_, timestamp) => ({ role: "toolResult", timestamp }));
    const { pane, state } = createTestChatPane({
      client: createGatewayBrowserClientFixture({
        request: (_, params) => ({
          sessionId: source.sessionId,
          ...(asNullableRecord(params)?.cursor === "previous"
            ? { messages: [{ role: "user", content: "Earlier" }, message, { role: "toolResult" }] }
            : {
                messages: tail,
                olderCursor: "previous",
                inFlightRun: active ? { runId: "inventory" } : undefined,
              }),
        }),
      }),
      sessions: createSessionCapabilityFixture({
        subscribeMessages: async () => ({ key: source.sessionKey, agentId: "main" }),
        unsubscribeMessages: vi.fn(),
      }),
    });
    if (!active) {
      vi.spyOn(state.client!, "request").mockRejectedValueOnce(
        new GatewayRequestError({ code: "UNAVAILABLE", message: "Busy", retryable: true }),
      );
    }
    let current = true;
    const observer = observeMovedTurn(
      pane.context,
      state,
      source,
      "inventory",
      "main",
      () => current,
      () => ({
        key: source.sessionKey,
        sessionId: source.sessionId,
        kind: "direct",
        spawnedBy: state.sessionKey,
        hasActiveRun: active,
        activeRunIds: active ? ["inventory"] : [],
        lastRunId: "inventory",
      }),
    );
    await vi.waitFor(() =>
      expect(state.followedTurn?.merge([])[0]).toMatchObject({
        role: "user",
        content: message.content,
      }),
    );
    const projected = state.followedTurn!.merge([]);
    expect(projected.slice(1)).toEqual(active ? tail : []);
    expect(persistedMessageEntryId(projected[0])).toBeNull();
    expect(persistedMessageEntryId(message)).toBe("source-only");
    current = false;
    observer.stop();
    expect(state.followedTurn).toBeNull();
  },
);

it("follows only the workflow moved to this copy when the original chat is reused", async () => {
  const source = { sessionKey: "agent:main:dashboard:stock", sessionId: "warehouse" };
  const row: GatewaySessionRow = {
    key: source.sessionKey,
    sessionId: source.sessionId,
    kind: "direct",
    hasActiveRun: true,
    activeRunIds: ["inventory"],
    snoozedUntil: Date.now() + 60000,
  };
  const message = { role: "user", content: "Count bolts" };
  const subscribeMessages = vi.fn(async () => ({ key: row.key, agentId: "main" }));
  const history = vi.fn(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 750);
    });
    return {
      sessionId: source.sessionId,
      messages: [message],
      inFlightRun: { runId: "inventory" },
    };
  });
  let spend = 2;
  const sourceUsage = vi.fn(() => ({
    ...row,
    usage: { ...createEmptyCostUsageTotals(), totalCost: spend },
    computing: row.hasActiveRun,
  }));
  const { pane, state, emitGatewayEvent } = createTestChatPane({
    client: createGatewayBrowserClientFixture({
      request: (method, params) => {
        if (method === "sessions.describe") {
          return { session: row };
        }
        if (method === "sessions.usage") {
          const key = asNullableRecord(params)?.key;
          const copy = {
            key,
            sessionId: "copy",
            usage: { ...createEmptyCostUsageTotals(), totalCost: 1 },
          };
          return { sessions: [key === row.key ? sourceUsage() : copy] };
        }
        return history();
      },
    }),
    sessions: createSessionCapabilityFixture({ subscribeMessages, unsubscribeMessages: vi.fn() }),
  });
  row.spawnedBy = state.sessionKey;
  const roster = {
    selectedSession: {
      kind: "direct" as const,
      key: state.sessionKey,
      hasActiveSubagentRun: true,
      forkSource: source,
      movedRunId: "inventory",
    },
    subagentSessions: [row],
    subagentSessionsHydrated: true,
  };
  const children = () => listSubagents(roster);
  expect(countRunningSubagents(roster)).toBe(1);
  expect(children()).toMatchObject([{ listed: true, status: "running" }]);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const observer = observeMovedTurn(
    pane.context,
    state,
    source,
    "inventory",
    "main",
    () => true,
    () => row,
  );
  onTestFinished(() => observer.stop());
  try {
    observer.refresh();
    await vi.advanceTimersByTimeAsync(500);
    observer.refresh();
    await vi.advanceTimersByTimeAsync(250);
    expect(state.followedTurn?.merge([])).toEqual([message]);
    await vi.advanceTimersByTimeAsync(750);
    expect(history).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
  const reports = sessionContextReportsForGateway(pane.context.gateway);
  const target = {
    sessionKey: state.sessionKey,
    sessionId: "copy",
    agentId: "main",
    movedFrom: { ...source, runId: "inventory" },
    used: 100,
  };
  reports.watch(pane, target);
  onTestFinished(() => reports.unwatch(pane));
  const expectCost = (usd: number, partial: boolean) =>
    vi.waitFor(() => expect(reports.get(target).cost).toMatchObject({ usd, partial }));
  await expectCost(3, true);
  emitGatewayEvent("agent", {
    sessionKey: row.key,
    runId: "inventory",
    seq: 1,
    stream: "tool",
    ts: Date.now(),
    data: { phase: "start", name: "read", toolCallId: "stock", args: { path: "stock.txt" } },
  });
  await vi.waitFor(() => expect(state.followedTurn?.toolMessages).toHaveLength(1));
  spend = 4;
  const usage = { sessionKey: row.key, seq: 2, stream: "usage", data: { outputTokens: 20 } };
  emitGatewayEvent("agent", { ...usage, runId: "unrelated" });
  expect(reports.get(target).loading).toBe(false);
  emitGatewayEvent("agent", { ...usage, runId: "inventory" });
  await expectCost(5, true);
  emitGatewayEvent("agent", { ...usage, runId: "inventory" });
  expect(reports.get(target).loading).toBe(false);
  row.hasActiveRun = false;
  row.activeRunIds = [];
  observer.refresh();
  await expectCost(5, false);
  row.hasActiveRun = true;
  row.activeRunIds = ["unrelated"];
  observer.refresh();
  expect(subscribeMessages).toHaveBeenCalledTimes(1);
  expect(sourceUsage).toHaveBeenCalledTimes(3);
  expect(state.followedTurn?.runId).toBeNull();
  expect(state.followedTurn?.toolMessages).toEqual([]);
  expect(children()).toEqual([]);
});

describe("chat pane retained presentation", () => {
  it.each(["hidden", "frame", "no-frame"] as const)(
    "keeps session publications current during %s presentation",
    async (presentation) => {
      const { pane, state } = createPaneWithRequest(makeRequestMock());
      pane.presented = presentation !== "hidden";
      if (presentation === "no-frame") {
        vi.stubGlobal("requestAnimationFrame", undefined);
      }
      const rendered: Array<ChatPageHost["sessionsResult"]> = [];
      pane.render = () => {
        rendered.push(state.sessionsResult);
        return { layout: null, capabilityDialogs: undefined, providerReviewSource: undefined };
      };
      connectPaneTestView(pane);
      await pane.updateComplete;
      rendered.length = 0;
      for (const updatedAt of [1, 2, 3]) {
        const result = {
          ts: updatedAt,
          count: 1,
          path: "",
          defaults: { modelProvider: null, model: null, contextTokens: null },
          sessions: [{ key: state.sessionKey, kind: "direct", updatedAt }],
        } satisfies NonNullable<ApplicationContext["sessions"]["state"]["result"]>;
        Object.assign(pane.context.sessions.state, {
          agentId: "main",
          deletedSessions: [],
          error: null,
          groups: [],
          groupSettings: [],
          loading: false,
          modelOverrides: {},
          result,
          sectionOrder: [],
        });
        pane.applySessionsState(pane.context.sessions.state);
        expect(state.sessionsResult).toBe(result);
      }

      if (presentation === "hidden") {
        await Promise.resolve();
        flush();
        expect(rendered).toEqual([]);
        pane.presented = true;
      }
      await waitForSolid(() => expect(rendered).toEqual([state.sessionsResult]));
    },
  );

  it("does not redraw a retained transcript when its navigation callback is replaced", async () => {
    const { pane } = createTestChatPane({ sessions: createSessionCapabilityFixture() });
    const lifecycle = pane;
    lifecycle.render = () => ({
      layout: null,
      capabilityDialogs: undefined,
      providerReviewSource: undefined,
    });
    connectPaneTestView(lifecycle);
    await lifecycle.updateComplete;
    const performUpdate = vi.spyOn(lifecycle, "render");

    lifecycle.onPaneSessionChange = () => undefined;
    await lifecycle.updateComplete;

    expect(performUpdate).not.toHaveBeenCalled();
    lifecycle.disconnectedCallback();
  });
});

describe("chat pane header state", () => {
  const sessionRow = (
    key = "agent:main:current",
    extra: Partial<GatewaySessionRow> = {},
  ): GatewaySessionRow => ({ key, kind: "direct", updatedAt: 0, ...extra });
  const workspaceSession = sessionRow();

  it("offers a background move only while the running chat can be forked", () => {
    const { pane, state } = createTestChatPane();
    const row = sessionRow(state.sessionKey, { sessionId: "source" });
    state.currentSessionId = row.sessionId;
    state.chatRunId = "workflow";
    state.workflowSkillRun = { sessionKey: row.key, runId: "workflow" };
    const move = () => getPaneTestRuntime(pane).render().sessionChat!.onMoveToBackground;
    state.sessionsResult = sessionsResult([row]);
    expect(move()).toBeTypeOf("function");
    state.sessionsResult = sessionsResult([{ ...row, modelSelectionLocked: true }]);
    expect(move()).toBeUndefined();
    state.sessionsResult = sessionsResult([row]);
    state.sessionsLoading = true;
    expect(move()).toBeUndefined();
  });

  it.each([false, true])("scopes a move error (replaced=%s)", async (replaced) => {
    const { pane, state } = createTestChatPane({ sessions: createSessionCapabilityFixture() });
    state.currentSessionId = "source";
    state.sessionsResult = sessionsResult([sessionRow(state.sessionKey, { sessionId: "source" })]);
    const load = vi.spyOn(chunkImports, "retryControlUiImport");
    onTestFinished(() => load.mockRestore());
    load.mockRejectedValueOnce(new Error("Move unavailable"));
    const pending = pane.forkConversation(undefined, "workflow");
    if (replaced) {
      state.currentSessionId = "replacement";
    }
    expect(await pending).toBe("failed");
    expect(state.chatError).toBe(replaced ? null : "Move unavailable");
  });

  it("aborts a stale header delete confirm and shows a retry notice when the connection is replaced while it is open", async () => {
    const restoreDialogPolyfill = installDialogPolyfill();
    try {
      const deleteOne = vi.fn(async () => ({ deleted: true }));
      const sessions = createSessionCapabilityFixture({
        delete: deleteOne,
        refreshReplacement: vi.fn(async () => null),
      });
      const { pane } = createTestChatPane({ sessions });
      const session = sessionRow("agent:main:current", { label: "Current session" });

      const pending = runPaneHeaderAction(pane, { kind: "delete" }, session);
      await waitForConfirmDialogActions();
      pane.applyGatewaySnapshot({
        ...pane.context.gateway.snapshot,
        phase: "reconnecting",
        hello: null,
      });
      await pending;

      expect(deleteOne).not.toHaveBeenCalled();
      expect(document.body.querySelector("openclaw-modal-dialog")).toBeNull();
      expect(showToast).toHaveBeenCalledWith({
        severity: "error",
        message: t("sessionsView.deleteSessionStale", { session: "Current session" }),
      });
    } finally {
      document.body.replaceChildren();
      restoreDialogPolyfill();
    }
  });

  it("skips a no-ID header group move when the session leaves during the catalog write", async () => {
    const restoreDialogPolyfill = installDialogPolyfill();
    try {
      const catalogWrite = createDeferred<"completed">();
      const patch = vi.fn(async () => ({}));
      const session = { ...workspaceSession };
      const result = { ...sessionsResult([session]), path: "sessions.json" };
      const groupsCreate = vi.fn(() => catalogWrite.promise);
      const sessions = createSessionCapabilityFixture({
        groupsCreate,
        patch,
        state: { error: null, groups: [], result },
      });
      const { pane } = createTestChatPane({ sessions });

      const pending = runPaneHeaderAction(pane, { kind: "new-group" }, session);
      await waitForInputDialog();
      await submitInputDialog("Projects");
      await vi.waitFor(() => expect(groupsCreate).toHaveBeenCalledOnce());

      result.sessions = [];
      catalogWrite.resolve("completed");
      await vi.waitFor(() =>
        expect(document.body.querySelector("openclaw-modal-dialog [role=alert]")).not.toBeNull(),
      );
      expect((await waitForInputDialog()).value).toBe("Projects");
      document.body
        .querySelector<HTMLButtonElement>('openclaw-modal-dialog button[type="button"]')
        ?.click();
      await pending;

      expect(patch).not.toHaveBeenCalled();
      expect(showToast).toHaveBeenCalledWith({
        severity: "error",
        message: t("sessionsView.newGroupMoveSkipped"),
      });
    } finally {
      document.body.replaceChildren();
      restoreDialogPolyfill();
    }
  });

  it("skips a no-ID group move after its row was removed", async () => {
    const patch = vi.fn(async () => ({}));
    const session = { ...workspaceSession };
    const result = { ...sessionsResult([session]), path: "sessions.json" };
    const sessions = createSessionCapabilityFixture({
      patch,
      state: { error: null, groups: ["Projects"], result },
    });
    const { pane } = createTestChatPane({ sessions });

    result.sessions = [];
    await runPaneHeaderAction(pane, { kind: "move-to-group", category: "Projects" }, session);

    expect(patch).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith({ severity: undefined, message: t("common.refresh") });
  });

  it("copies the resolved workspace path and branch", async () => {
    const { pane } = createTestChatPane({ sessions: createSessionCapabilityFixture() });
    const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(true);
    onTestFinished(() => copy.mockRestore());
    pane.handleHeaderMenuAction("copy-path", workspaceSession, "/src/openclaw", "feature/header");
    pane.handleHeaderMenuAction("copy-branch", workspaceSession, "/src/openclaw", "feature/header");
    await Promise.resolve();
    expect(copy).toHaveBeenNthCalledWith(1, "/src/openclaw");
    expect(copy).toHaveBeenNthCalledWith(2, "feature/header");
  });

  it("surfaces a rejected workspace clipboard action", async () => {
    const { pane, state } = createTestChatPane({ sessions: createSessionCapabilityFixture() });
    const errors = observeErrors(state);
    expect(errors()).toEqual({ lastError: null, chatError: null });
    const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(false);
    onTestFinished(() => copy.mockRestore());

    pane.handleHeaderMenuAction("copy-path", workspaceSession, "/src/openclaw", "feature/header");

    await vi.waitFor(() => expect(state.chatError).toBe("Couldn’t copy. Try again."));
    flush();
    expect(errors()).toEqual({
      lastError: "Couldn’t copy. Try again.",
      chatError: "Couldn’t copy. Try again.",
    });
  });

  it("does not query gateway-local branches for exec-node sessions", async () => {
    const request = vi.fn();
    const { pane } = createPaneWithRequest(request);
    await pane.loadHeaderMenuData(
      sessionRow("agent:main:remote", {
        execNode: "build-mac",
        execCwd: "/remote/repo",
      }),
      "/local/default",
      true,
    );
    expect(request).not.toHaveBeenCalled();
  });

  it("retries failed worktree metadata lookups on the next menu open", async () => {
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error("temporary failure"))
      .mockResolvedValueOnce({
        worktrees: [{ id: "wt-1", path: "/src/worktree" }],
      });
    const { pane } = createPaneWithRequest(request);
    const session = sessionRow("agent:main:worktree", {
      worktree: { id: "wt-1", branch: "feature", repoRoot: "/src/openclaw" },
    });
    await pane.loadHeaderMenuData(session, "/src/default", true);
    await pane.loadHeaderMenuData(session, "/src/default", true);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("retries failed branch metadata lookups on the next menu open", async () => {
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error("temporary failure"))
      .mockResolvedValueOnce({ headBranch: "feature/header" });
    const { pane } = createPaneWithRequest(request);
    const session = sessionRow("agent:main:plain");
    await pane.loadHeaderMenuData(session, "/src/openclaw", true);
    await pane.loadHeaderMenuData(session, "/src/openclaw", true);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("probes session-specific roots for a branch even when the agent workspace is not Git", async () => {
    const request = vi.fn().mockResolvedValue({ headBranch: "spawned/topic" });
    const { pane } = createPaneWithRequest(request);
    const session = sessionRow("agent:main:spawned", { spawnedWorkspaceDir: "/src/spawned-repo" });
    await pane.loadHeaderMenuData(session, "/plain/agent-workspace", false);
    expect(request).toHaveBeenCalledWith(
      "worktrees.branches",
      { repoRoot: "/src/spawned-repo" },
      { signal: expect.any(AbortSignal) },
    );

    request.mockClear();
    const plain = sessionRow("agent:main:plain2");
    await pane.loadHeaderMenuData(plain, "/plain/agent-workspace", false);
    expect(request).not.toHaveBeenCalled();
  });

  it("does not reuse worktree workspace facts after an in-place session reset", async () => {
    const request = vi.fn().mockImplementation(async (method: string) => {
      if (method === "worktrees.list") {
        return { worktrees: [{ id: "wt-1", path: "/src/worktree-checkout" }] };
      }
      return { headBranch: "main" };
    });
    const { pane } = createPaneWithRequest(request);
    const worktreeRow = sessionRow("agent:main:reused", {
      worktree: { id: "wt-1", branch: "feature", repoRoot: "/src/openclaw" },
    });
    await pane.loadHeaderMenuData(worktreeRow, "/src/agent-workspace", true);

    const resetRow = sessionRow("agent:main:reused");
    await pane.loadHeaderMenuData(resetRow, "/src/agent-workspace", true);
    expect(request).toHaveBeenLastCalledWith(
      "worktrees.branches",
      { repoRoot: "/src/agent-workspace" },
      { signal: expect.any(AbortSignal) },
    );
  });

  it("skips branch lookups while the session runs remotely", async () => {
    const request = vi.fn().mockResolvedValue({ headBranch: "main" });
    const { pane } = createPaneWithRequest(request);
    const dispatched = sessionRow("agent:main:moves", {
      placement: { state: "active" } as GatewaySessionRow["placement"],
    });
    await pane.loadHeaderMenuData(dispatched, "/src/openclaw", true);
    expect(request).not.toHaveBeenCalled();
  });

  it("refreshes the head branch on every menu open so checkouts do not go stale", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ headBranch: "main" })
      .mockResolvedValueOnce({ headBranch: "feature/next" });
    const { pane } = createPaneWithRequest(request);
    const session = sessionRow("agent:main:plain");
    await pane.loadHeaderMenuData(session, "/src/openclaw", true);
    await pane.loadHeaderMenuData(session, "/src/openclaw", true);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("surfaces resolved reveal failures in the chat error", async () => {
    const request = vi.fn(async () => ({ ok: false, error: "No desktop available." }));
    const { pane, state } = createPaneWithRequest(request);
    pane.handleHeaderMenuAction("reveal", workspaceSession, "/src/openclaw", null);
    await vi.waitFor(() => expect(state.chatError).toBe("No desktop available."));
    expect(state.lastError).toBe(state.chatError);
  });

  it.each([
    {
      name: "leaving and returning before settlement",
      retire: (pane: TestChatPane) => {
        pane.presented = false;
        pane.presented = true;
      },
    },
    {
      name: "replacing the Gateway generation",
      retire: (pane: TestChatPane) => {
        pane.connectionGeneration += 1;
      },
    },
  ])("does not resurrect a reveal failure after $name", async ({ retire }) => {
    const revealed = createDeferred<{ ok: false; error: string }>();
    const request = vi.fn(() => revealed.promise);
    const { pane, state } = createPaneWithRequest(
      makeRequestMock({ "sessions.files.reveal": request }),
    );
    pane.handleHeaderMenuAction("reveal", workspaceSession, "/src/openclaw", null);
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    retire(pane);
    revealed.resolve({ ok: false, error: "No desktop available." });
    await vi.waitFor(() => expect(request).toHaveResolved());

    expect(state.chatError).toBeNull();
    expect(state.lastError).toBeNull();
  });
});

describe("chat pane initialization", () => {
  it("sets the pane route before attaching outbox projection", () => {
    // SAFETY: The test host forwards the fixture controller surface.
    const pane = createPaneTestHost(
      "openclaw-chat-runtime-test",
      ChatPaneRuntime,
    ) as unknown as TestChatPane;
    const targetSessionKey = "agent:main:pane-b";
    const sharedMessages = new Map();
    pane.sessionKey = targetSessionKey;
    pane.chatMessagesBySession = sharedMessages;
    pane.context = createInitializationContext();
    const stopAfterAttach = new Error("stop after attach");
    let attachedSessionKey: string | undefined;
    let attachedMessages: ChatMessageCache | undefined;
    vi.spyOn(pane.chatState, "attach").mockImplementation((state) => {
      attachedSessionKey = state.sessionKey;
      attachedMessages = state.chatMessagesBySession;
      throw stopAfterAttach;
    });

    try {
      expect(() => getPaneTestRuntime(pane).start()).toThrow(stopAfterAttach);
      expect(attachedSessionKey).toBe(targetSessionKey);
      expect(attachedMessages).toBe(sharedMessages);
    } finally {
      pane.disconnectedCallback();
    }
  });

  it("hydrates a new split pane from the shared session snapshot before startup", () => {
    // SAFETY: The test host forwards the fixture controller surface.
    const pane = createPaneTestHost(
      "openclaw-chat-runtime-test",
      ChatPaneRuntime,
    ) as unknown as TestChatPane;
    const targetSessionKey = "agent:main:pane-b";
    const messages = [nativeHistoryMessage(1, "retained split history")];
    const sharedMessages: ChatMessageCache = new Map();
    pane.sessionKey = targetSessionKey;
    pane.chatMessagesBySession = sharedMessages;
    pane.context = createInitializationContext(createTestGatewayClient(async () => ({})));
    cacheChatSessionSnapshot(
      sharedMessages,
      {
        assistantAgentId: "main",
        agentsList: null,
        hello: null,
        settings: pane.context.gateway.connection,
        client: pane.context.gateway.snapshot.client,
      },
      { sessionKey: targetSessionKey },
      {
        messages,
        pagination: { hasMore: true, nextOffset: 1, totalMessages: 2 },
        sessionId: "split-session",
      },
    );
    const stopAfterAttach = new Error("stop after attach");
    let attachedState: ChatPageHost | undefined;
    vi.spyOn(pane.chatState, "attach").mockImplementation((state) => {
      attachedState = state;
      throw stopAfterAttach;
    });

    try {
      expect(() => getPaneTestRuntime(pane).start()).toThrow(stopAfterAttach);
      expect(attachedState?.chatMessages).toEqual(messages);
      expect(attachedState?.chatHistoryPagination).toEqual({
        hasMore: true,
        nextOffset: 1,
        totalMessages: 2,
      });
      expect(attachedState?.currentSessionId).toBe("split-session");
    } finally {
      pane.disconnectedCallback();
    }
  });

  it("clears a mounted transcript and fences delayed history after cross-tab invalidation", async () => {
    const response = createDeferred<Record<string, unknown>>();
    const request = vi.fn(() => response.promise);
    const client = createGatewayBrowserClientFixture({ request });
    const { state, sessions } = createTestChatPane({ client });
    vi.spyOn(sessions, "listBranches").mockResolvedValue([]);
    state.chatMessagesBySession = new Map();
    state.chatMessages = [nativeHistoryMessage(1, "prior account transcript")];
    const stop = subscribeChatPaneSnapshotInvalidation(() => state);
    const loading = loadChatHistory(state);

    try {
      await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "openclaw.control.chatSnapshots.invalidate.v1",
          newValue: "other-tab",
        }),
      );
      expect(state.chatMessages).toEqual([]);

      response.resolve({
        messages: [nativeHistoryMessage(2, "stale delayed transcript")],
        sessionId: "stale-session",
      });
      await loading;
      expect(state.chatMessages).toEqual([]);
    } finally {
      stop();
    }
  });

  it("starts the connected client when a route alias is already selected canonically", async () => {
    const canonicalSessionKey = "agent:main:main";
    const subscriptionRequested = createDeferred();
    const subscriptionAdmitted = createDeferred<{ key: string }>();
    const startupRequested = createDeferred();
    const request = createGatewayRequestMock((method) => {
      if (method === "sessions.messages.subscribe") {
        subscriptionRequested.resolve();
        return subscriptionAdmitted.promise;
      }
      if (method === "chat.startup") {
        startupRequested.resolve();
      }
      return new Promise<never>(() => {});
    });
    const client = createGatewayBrowserClientFixture({
      request,
    });
    const { pane, state } = createTestChatPane({ client });
    const hello = {
      features: { methods: ["chat.startup"] },
      snapshot: {
        sessionDefaults: {
          defaultAgentId: "main",
          mainKey: "main",
          mainSessionKey: canonicalSessionKey,
        },
      },
    } as unknown as NonNullable<ApplicationContext["gateway"]["snapshot"]["hello"]>;
    const snapshot = {
      ...pane.context.gateway.snapshot,
      client,
      phase: "connected" as const,
      hello,
      sessionKey: canonicalSessionKey,
    };
    const navigate = vi.fn();
    pane.context = {
      ...pane.context,
      gateway: { ...pane.context.gateway, snapshot },
      config: {
        current: {
          assistantIdentity: {
            agentId: "main",
            avatar: null,
            avatarReason: null,
            avatarStatus: null,
            name: "Assistant",
          },
          terminalEnabled: false,
        },
      },
    } as unknown as ApplicationContext;
    pane.sessionKey = "main";
    state.sessionKey = canonicalSessionKey;
    state.settings = {
      sessionKey: canonicalSessionKey,
      lastActiveSessionKey: canonicalSessionKey,
    } as ChatPageHost["settings"];
    state.hello = hello;
    state.loadAssistantIdentity = vi.fn(async () => {});
    pane.connectedClient = null;
    pane.onPaneSessionChange = navigate;
    pane.active = true;
    pane.presented = true;

    pane.applyGatewaySnapshot(snapshot);

    expect(navigate).toHaveBeenCalledWith("single", canonicalSessionKey, { replace: true });
    expect(pane.connectedClient).toBe(client);
    await subscriptionRequested.promise;
    expect(request.mock.calls.filter(([method]) => method === "chat.startup")).toHaveLength(0);
    subscriptionAdmitted.resolve({ key: canonicalSessionKey });
    await startupRequested.promise;
    expect(request).toHaveBeenCalledWith(
      "chat.startup",
      expect.objectContaining({ sessionKey: canonicalSessionKey }),
      { signal: expect.any(AbortSignal), timeoutMs: 30_000 },
    );
  });

  it("keeps active turn state when re-entry canonicalizes the main route alias", async () => {
    const consoleError = vi.spyOn(console, "error");
    onTestFinished(() => consoleError.mockRestore());
    const canonicalSessionKey = "agent:main:main";
    const models: ModelCatalogEntry[] = [
      { id: "fixture-model", name: "Fixture model", provider: "test", available: true },
    ];
    const authStatus = { ts: 1, providers: [] };
    const request = createGatewayRequestMock(async (method) => {
      switch (method) {
        case "models.list":
        case "chat.metadata":
          return { commands: [], models, swarmEnabled: false };
        case "models.authStatus":
          return authStatus;
        default:
          throw new Error(`Unexpected gateway request: ${method}`);
      }
    });
    const client = createGatewayBrowserClientFixture({ request });
    const { pane, state } = createTestChatPane({
      client,
      sessions: createSessionCapabilityFixture(),
    });
    onTestFinished(() => pane.disconnectedCallback());
    const hello = {
      snapshot: {
        sessionDefaults: {
          defaultAgentId: "main",
          mainKey: "main",
          mainSessionKey: canonicalSessionKey,
        },
      },
    } as unknown as NonNullable<ApplicationContext["gateway"]["snapshot"]["hello"]>;
    pane.context = {
      ...pane.context,
      gateway: {
        ...pane.context.gateway,
        snapshot: { ...pane.context.gateway.snapshot, hello },
      },
    } as unknown as ApplicationContext;
    state.sessionKey = "main";
    state.hello = hello;
    state.chatSubmissions = createChatSubmissions();
    state.chatRunId = "run-reconnected";
    state.chatStream = "The response survived navigation.";
    state.loadAssistantIdentity = vi.fn(async () => undefined);
    pane.sessionKey = canonicalSessionKey;

    (
      pane as TestChatPane & {
        willUpdate: (changedProperties: Map<PropertyKey, unknown>) => void;
      }
    ).willUpdate(new Map([["sessionKey", "main"]]));

    expect(state.chatModelsLoading).toBe(true);
    await vi.waitFor(() => expect(state.chatModelsLoading).toBe(false));
    expect(consoleError).not.toHaveBeenCalled();
    expect(state.chatModelCatalog).toEqual(models);
    expect(state.chatModelCatalogError).toBeNull();
    expect(state.modelAuthStatusResult).toEqual(authStatus);
    expect(state.sessionKey).toBe(canonicalSessionKey);
    expect(state.chatRunId).toBe("run-reconnected");
    expect(state.chatStream).toBe("The response survived navigation.");
  });
});

describe("chat pane keyboard shortcuts", () => {
  it("toggles only the active pane's session workspace", () => {
    const { pane, state } = createTestChatPane({ sessions: createSessionCapabilityFixture() });
    const canvasContent: SidebarContent = {
      kind: "canvas",
      docId: "canvas-1",
      entryUrl: "/__openclaw__/canvas/canvas-1/index.html",
    };
    pane.active = true;
    state.connected = false;
    state.sidebarContent = canvasContent;
    state.sidebarLayout = openSlot({ columns: [] }, "detail");

    const hasWorkspace = () =>
      state.sidebarLayout.columns[0]?.panels.some((panel) => panel.slot === "workspace") === true;
    expect(hasWorkspace()).toBe(false);

    const expandEvent = dispatchSidebarShortcut(pane);

    expect(expandEvent.defaultPrevented).toBe(true);
    expect(hasWorkspace()).toBe(true);
    expect(state.sidebarLayout.columns[0]?.panels.map((panel) => panel.slot)).toEqual([
      "detail",
      "workspace",
    ]);
    expect(state.sidebarContent).toBe(canvasContent);
    openSessionWorkspacePreview(state, "attachment:report", "report.pdf", {
      kind: "attachment",
      attachmentKind: "document",
      title: "report.pdf",
      src: "/media/report.pdf",
    });

    const collapseEvent = new KeyboardEvent("keydown", {
      cancelable: true,
      key: "b",
      code: "KeyB",
      ctrlKey: true,
      shiftKey: true,
    });
    pane.handleDocumentKeydown(collapseEvent);

    expect(collapseEvent.defaultPrevented).toBe(true);
    expect(hasWorkspace()).toBe(false);
    expect(state.sidebarLayout.columns[0]?.panels[0]?.slot).toBe("detail");
    expect(state.sidebarContent).toBe(canvasContent);
    expect(state.sessionWorkspaceState?.previews ?? []).toEqual([]);

    const mainSidebarEvent = dispatchSidebarShortcut(pane, false);
    expect(mainSidebarEvent.defaultPrevented).toBe(false);

    pane.active = false;
    const inactivePaneEvent = dispatchSidebarShortcut(pane);
    expect(inactivePaneEvent.defaultPrevented).toBe(false);
    expect(hasWorkspace()).toBe(false);
  });

  it("toggles the terminal tab in the active pane", () => {
    const { pane, state } = createTestChatPane({ sessions: createSessionCapabilityFixture() });
    pane.active = true;
    state.terminalAvailable = true;
    const press = () => {
      const event = new KeyboardEvent("keydown", {
        cancelable: true,
        code: "Backquote",
        ctrlKey: true,
      });
      pane.handleDocumentKeydown(event);
      return event;
    };

    expect(press().defaultPrevented).toBe(true);
    expect(state.sidebarLayout.columns[0]?.panels.map((panel) => panel.slot)).toEqual(["terminal"]);
    expect(press().defaultPrevented).toBe(true);
    expect(state.sidebarLayout.columns[0]?.panels).toEqual([]);
    expect(state.sidebarLayout.open).toBe(false);
    state.terminalAvailable = false;
    expect(press().defaultPrevented).toBe(false);
    expect(state.sidebarLayout.open).toBe(false);
  });
});

describe("chat pane session creation lifecycle", () => {
  function pendingCreation() {
    const created = createDeferred<string | null>();
    const sessions = createSessionCapabilityFixture({ create: vi.fn(() => created.promise) });
    const client = createGatewayBrowserClientFixture();
    return { ...createTestChatPane({ client, sessions }), created, client };
  }

  function advertiseSessionCreate(pane: TestChatPane) {
    pane.context.gateway.snapshot.hello = {
      auth: { role: "operator", scopes: ["operator.write"] },
      features: { methods: ["sessions.create"] },
    } as typeof pane.context.gateway.snapshot.hello;
  }

  it("opens one fresh private session with unsent input while retaining failed input", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const created = createDeferred<string | null>();
    const request = vi.fn((method: string) => (method === "chat.history" ? { messages: [] } : {}));
    const client = createGatewayBrowserClientFixture({ request });
    const { pane, state } = createTestChatPane({ client });
    const sessions = pane.context.sessions;
    const createRequested = createDeferred();
    vi.spyOn(sessions, "create").mockImplementation(() => {
      createRequested.resolve();
      return created.promise;
    });
    state.sessionKey = "agent:main:dashboard:incognito-expired";
    state.chatMessage = "Unsent private draft";
    state.chatAttachments = [
      { id: "unsent-image", mimeType: "image/png", dataUrl: "data:image/png;base64,eA==" },
    ];
    const failed = {
      id: "failed-copy",
      text: "Failed private input",
      createdAt: 1,
      sendState: "failed" as const,
    };
    state.chatQueue = [failed];
    await loadChatHistory(state);
    expect(state.chatError).toBeNull();
    expect(isExpiredIncognitoSession(state)).toBe(true);
    advertiseSessionCreate(pane);
    pane.context.gateway.snapshot.hello!.auth!.scopes = ["operator.admin"];
    const navigate = vi.fn();
    pane.onPaneSessionChange = navigate;

    const pending = pane.createSession();
    await expect(pane.createSession()).resolves.toBe(false);
    await createRequested.promise;
    expect(sessions.create).toHaveBeenCalledExactlyOnceWith(
      { agentId: "main", incognito: true },
      { signal: expect.any(AbortSignal) },
    );
    const nextKey = "agent:main:dashboard:incognito-fresh";
    created.resolve(nextKey);
    await expect(pending).resolves.toBe(true);
    expect(navigate).toHaveBeenCalledExactlyOnceWith(pane.paneId, nextKey);
    expect(consumePaneSessionHandoff(pane.context, pane.paneId, nextKey)).toMatchObject({
      draft: "Unsent private draft",
      attachments: [{ mimeType: "image/png", dataUrl: "data:image/png;base64,eA==" }],
    });
    expect(state.chatQueue).toEqual([failed]);
    expect(request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
  });

  it("drops a created session after a same-client reconnect", async () => {
    const { created, sessions, pane, state } = pendingCreation();
    const navigate = vi.fn();
    pane.onPaneSessionChange = navigate;
    advertiseSessionCreate(pane);

    const pending = pane.createSession();
    await vi.waitFor(() => expect(sessions.create).toHaveBeenCalledOnce());
    state.connected = false;
    pane.connectionGeneration += 1;
    state.connectionEpoch = pane.connectionGeneration;
    state.connected = true;
    pane.connectionGeneration += 1;
    state.connectionEpoch = pane.connectionGeneration;
    created.resolve("agent:main:new");

    await expect(pending).resolves.toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });

  it.each(["context is replaced", "pane detaches"])(
    "does not publish a stale creation error after the %s",
    async (detachment) => {
      const { created, client, sessions, pane, state } = pendingCreation();
      const errors = observeErrors(state);
      const initialErrors = errors();
      advertiseSessionCreate(pane);

      const pending = pane.createSession();
      await vi.waitFor(() => expect(sessions.create).toHaveBeenCalledOnce());
      state.sessionsError = "stale sessions.create failure";
      if (detachment === "context is replaced") {
        pane.context = createSessionContext(client, createSessionCapabilityFixture());
      } else {
        Object.defineProperty(pane, "isConnected", { configurable: true, value: false });
      }
      created.resolve(null);

      await expect(pending).resolves.toBe(false);
      expect(state.lastError).toBeNull();
      expect(state.chatError).toBeNull();
      flush();
      expect(errors()).toBe(initialErrors);
    },
  );
});

describe("chat pane history pagination intent", () => {
  function scrollFixture() {
    const fixture = createPaneWithRequest(vi.fn());
    const { pane, state } = fixture;
    state.handleChatScroll = vi.fn();
    pane.transcriptScrollTop = 100;
    const thread = document.createElement("div");
    Object.defineProperties(thread, {
      scrollHeight: { value: 1000 },
      clientHeight: { value: 500 },
    });
    const event = new Event("scroll");
    Object.defineProperty(event, "target", { value: thread });
    return { ...fixture, thread, event };
  }

  function blockedIntentFixture() {
    const { pane } = createPaneWithRequest(vi.fn());
    vi.spyOn(pane.transcript, "isPositionSettled", "get").mockReturnValue(true);
    pane.historyAutoLoadBlocked = true;
    pane.hasOlderMessages = vi.fn(() => true);
    pane.loadOlderMessages = vi.fn(async () => true);
    const thread = document.createElement("div");
    pane.append(thread);
    vi.spyOn(pane.transcript, "scrollElement", "get").mockReturnValue(thread);
    return { pane, thread };
  }

  it("re-arms a failed older-page load only after another user scroll", () => {
    const { pane, state, thread, event } = scrollFixture();
    pane.historyAutoLoadBlocked = true;
    vi.spyOn(pane.transcript, "isPositionSettled", "get").mockReturnValue(true);
    thread.scrollTop = 80;

    pane.handleTranscriptScroll(event);

    expect(pane.historyAutoLoadBlocked).toBe(false);
    expect(pane.historyReaderIntent).toBe(true);
    expect(state.handleChatScroll).toHaveBeenCalledWith(event);
  });

  it("does not arm older history on downward or in-flight scroll movement", () => {
    const { pane, state, thread, event } = scrollFixture();

    thread.scrollTop = 120;
    pane.handleTranscriptScroll(event);
    pane.history.loadingOlder = true;
    thread.scrollTop = 80;
    pane.handleTranscriptScroll(event);

    expect(pane.historyReaderIntent).toBe(false);
    expect(state.handleChatScroll).toHaveBeenCalledTimes(2);
  });

  it("loads a blocked unscrollable transcript from renewed upward intent", async () => {
    const { pane, thread } = blockedIntentFixture();
    vi.stubGlobal("TouchEvent", undefined);

    const event = new WheelEvent("wheel", { deltaY: -1 });
    Object.defineProperty(event, "currentTarget", { value: thread });

    pane.handleTranscriptHistoryIntent(event);
    pane.handleTranscriptHistoryIntent(event);
    await Promise.resolve();

    expect(pane.loadOlderMessages).toHaveBeenCalledOnce();
    expect(pane.historyAutoLoadBlocked).toBe(false);
  });

  it("loads a blocked unscrollable transcript from a downward touch pull", async () => {
    const { pane, thread } = blockedIntentFixture();
    class TestTouchEvent extends Event {
      readonly touches: Array<{ clientY: number }>;

      constructor(type: string, clientY: number) {
        super(type);
        this.touches = [{ clientY }];
      }
    }
    vi.stubGlobal("TouchEvent", TestTouchEvent);

    const touchEvent = (type: string, clientY: number) => {
      const event = new TestTouchEvent(type, clientY);
      Object.defineProperty(event, "currentTarget", { value: thread });
      return event;
    };

    pane.handleTranscriptHistoryIntent(touchEvent("touchstart", 100));
    pane.handleTranscriptHistoryIntent(touchEvent("touchmove", 106));
    pane.handleTranscriptHistoryIntent(touchEvent("touchmove", 112));
    await Promise.resolve();

    expect(pane.loadOlderMessages).toHaveBeenCalledOnce();
    expect(pane.historyAutoLoadBlocked).toBe(false);
  });
});
