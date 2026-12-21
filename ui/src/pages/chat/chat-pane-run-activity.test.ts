import { expectDefined } from "@openclaw/normalization-core";
/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { reconcileSessionRunTerminal } from "../../lib/sessions/session-run-terminal.ts";
import { createApplicationContextProvider } from "../../test-helpers/application-context.ts";
import { sessionListResult } from "../../test-helpers/chat-model.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { sessionMutationGatewayHello } from "../../test-helpers/gateway-methods.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createComposerContainer } from "./chat-composer.test-support.ts";
import { handleChatGatewayEvent } from "./chat-gateway.ts";
import { createRefreshChatPane } from "./chat-pane-history.test-support.ts";
import { refreshPageChat } from "./chat-state-refresh.ts";
import { nativeMessage, queued } from "./chat-thread-fixtures.test-support.ts";
import { renderChatInto, renderChatPropsInto } from "./chat-view.test-helpers.ts";
import { resetChatComposerState } from "./components/chat-composer.tsx";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";
import { applySessionMessagePayload } from "./session-message-apply.ts";

function sessionsResult(rows: GatewaySessionRow[]): SessionsListResult {
  return sessionListResult(1, rows);
}

beforeEach(installTranscriptDomMocks);
afterEach(() => {
  resetChatComposerState();
  resetTranscriptTestDom();
  vi.restoreAllMocks();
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

it.each([false, true])(
  "starts a new clock after anonymous work without rendering idle (optimistic: %s)",
  async (optimistic) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const container = createComposerContainer();
    const elapsed = () => container.querySelector(".chat-working-indicator__elapsed")?.textContent;
    renderChatInto(container);
    renderChatInto(container, { runActive: true });
    await waitForSolid(() => expect(elapsed()).toBe("1s"));

    const runId = "fresh";
    const start = 2_821_000;
    clock.mockReturnValue(start + 5_000);
    if (optimistic) {
      const send = queued("prompt", "New prompt", start, "sending", {
        sendRunId: runId,
        sendAttempts: 1,
      });
      renderChatInto(container, { queue: [send], streamStartedAt: 1_000 });
      await waitForSolid(() => expect(elapsed()).toBe("5s"));
    }
    renderChatInto(container, {
      messages: [nativeMessage("user", "New prompt", start, { runId })],
      runId,
      stream: "",
      streamStartedAt: optimistic ? Date.now() : start,
    });
    await waitForSolid(() => expect(elapsed()).toBe("5s"));
  },
);

it.each([
  { name: "session only", stream: false, startedAt: undefined, expected: "1m 15s" },
  { name: "untimed snapshot", stream: true, startedAt: undefined, expected: "1m 15s" },
  { name: "timed snapshot", stream: true, startedAt: 90_000, expected: "10s" },
  { name: "future snapshot", stream: true, startedAt: 110_000, expected: "1m 15s" },
  { name: "overlapping turns", stream: true, startedAt: undefined, expected: "1s", overlap: true },
])(
  "restores the live turn timer when reopening a chat ($name)",
  async ({ stream, startedAt, expected, overlap }) => {
    vi.spyOn(Date, "now").mockReturnValue(100_000);
    const runId = "recovered";
    const row: GatewaySessionRow = {
      key: "agent:main:recovered",
      sessionId: "recovered-session",
      kind: "direct",
      updatedAt: 99_000,
      status: "running",
      hasActiveRun: true,
      activeRunIds: overlap ? ["earlier", runId] : [runId],
      startedAt: 25_000,
    };
    let snapshotStart = startedAt;
    const client = createTestGatewayClient((method) =>
      method === "chat.history"
        ? {
            messages: [],
            sessionInfo: row,
            inFlightRun: stream ? { runId, text: "", startedAt: snapshotStart } : undefined,
          }
        : { models: [], commands: [] },
    );
    const { pane, state, context } = createRefreshChatPane(client);
    state.sessionKey = row.key;
    await refreshPageChat(state, { awaitHistory: true, scheduleScroll: false });
    if (overlap) {
      state.sessionsResult = reconcileSessionRunTerminal(state.sessionsResult, {
        sessionKeys: [row.key],
        runId: "earlier",
        status: "done",
        endedAt: 95_000,
      });
    }
    const container = createApplicationContextProvider(context);
    const checkTimer = async (step: string) => {
      pane.render();
      renderChatPropsInto(container, expectDefined(pane.chatProps, "chat props"), context);
      await waitForSolid(() => {
        expect(container.querySelector(".chat-working-indicator__elapsed")?.textContent, step).toBe(
          expected,
        );
      });
    };
    await checkTimer("history");
    const message = { role: "assistant", content: "Checking files.", phase: "commentary" };
    handleChatGatewayEvent(state, { sessionKey: row.key, runId, state: "delta", message });
    await checkTimer("delta");
    applySessionMessagePayload(
      state,
      {
        runId,
        messageId: "progress",
        messageSeq: 1,
        message: {
          ...message,
          stopReason: "toolUse",
          __openclaw: { id: "progress", seq: 1, runId },
        },
      },
      true,
      { kind: "live", activeRunId: runId },
    );
    expect(state.chatStream).toBeNull();
    await checkTimer("persisted");
    if (startedAt != null) {
      snapshotStart = undefined;
      await refreshPageChat(state, { awaitHistory: true, scheduleScroll: false });
      await checkTimer("untimed refresh");
    }
  },
);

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
