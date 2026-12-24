import { expectDefined } from "@openclaw/normalization-core";
/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { createApplicationContextProvider } from "../../test-helpers/application-context.ts";
import { sessionListResult } from "../../test-helpers/chat-model.ts";
import { sessionMutationGatewayHello } from "../../test-helpers/gateway-methods.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createGatewayBrowserClientFixture } from "./chat-application-context.test-support.ts";
import { activeHistory, message } from "./chat-history.inflight.test-support.ts";
import { loadChatHistory } from "./chat-history.ts";
import { createRefreshChatPane } from "./chat-pane-history.test-support.ts";
import { emitGatewayEvent } from "./chat-state.test-support.ts";
import { renderChatPropsInto } from "./chat-view.test-helpers.ts";
import { resetChatComposerState } from "./components/chat-composer.tsx";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";
import { admitInitialChatTurn } from "./initial-turn-handoff-admission.ts";
import { adoptStartedChatRun } from "./run-lifecycle.ts";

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

function timerPane(runId: string, rowStart?: number) {
  const clock = vi.spyOn(Date, "now").mockReturnValue(100_000);
  const history = activeHistory(runId);
  history.messages = [message("user", "Check", { runId, id: "prompt", seq: 1 }, 25_000)];
  const client = createGatewayBrowserClientFixture({
    request: (method) => (method === "chat.history" ? history : {}),
  });
  const { pane, state, context } = createRefreshChatPane(client);
  const sessionKey = "main";
  state.sessionKey = sessionKey;
  state.chatMessages = history.messages;
  if (rowStart) {
    state.sessionsResult = sessionsResult([{ ...history.sessionInfo!, startedAt: rowStart }]);
  }
  const container = createApplicationContextProvider(context);
  const elapsed = async (expected?: string) => {
    pane.render();
    renderChatPropsInto(container, expectDefined(pane.chatProps, "chat props"), context);
    const selector = ".chat-working-indicator__elapsed";
    await waitForSolid(() => expect(container.querySelector(selector)).not.toBeNull());
    if (expected) {
      await waitForSolid(() =>
        expect(container.querySelector(selector)?.textContent).toBe(expected),
      );
    }
    return container.querySelector(selector)?.textContent;
  };
  const delta = () =>
    emitGatewayEvent(state, "chat", {
      sessionKey,
      runId,
      seq: 1,
      state: "delta",
      message: message("assistant", ""),
    });
  return { state, pane, clock, history, elapsed, delta };
}

it.each([false, true])("times history before the list (delta first: %s)", async (first) => {
  const { state, history, delta, elapsed } = timerPane("history-" + first);
  history.sessionInfo!.startedAt = 25_000;
  if (first) {
    delta();
  }
  await loadChatHistory(state);
  expect(await elapsed()).toBe("1m 15s");
});

it("counts from first render when the row clock is ahead", async () => {
  const { clock, elapsed } = timerPane("ahead", 160_000);
  await elapsed("1s");
  clock.mockReturnValue(105_000);
  await elapsed("5s");
});

it("times an untimed snapshot from the row through a delta and a saved step", async () => {
  const runId = "persisting";
  const { state, elapsed, delta } = timerPane(runId, 95_000);
  const sessionKey = state.sessionKey;
  await loadChatHistory(state);
  const times = [await elapsed()];
  delta();
  times.push(await elapsed());
  emitGatewayEvent(state, "agent", {
    sessionKey,
    runId,
    seq: 2,
    ts: 100_000,
    stream: "item",
    data: { kind: "preamble", phase: "end", itemId: "step", progressText: "Reading" },
  });
  emitGatewayEvent(state, "session.message", {
    sessionKey,
    runId,
    hasActiveRun: true,
    message: message("assistant", "Checking", { runId, id: "saved", seq: 2 }),
  });
  expect([...times, await elapsed()]).toEqual(["5s", "5s", "5s"]);
});

it("keeps the row clock through a pending interrupt until acknowledgement", async () => {
  const { state, pane, elapsed, clock } = timerPane("interrupted", 25_000);
  expect(await elapsed()).toBe("1m 15s");
  const item = {
    id: "next",
    text: "Replace",
    createdAt: 100_000,
    sendRunId: "next",
    sendSubmittedAtMs: 1,
    queueMode: "interrupt" as const,
  };
  for (const sendState of ["submitting", "sending"] as const) {
    state.chatQueue = [
      {
        ...item,
        sendState,
        ...(sendState === "sending" ? { sendAttempts: 1, displayTargetRunId: null } : {}),
      },
    ];
    expect.soft(await elapsed(), sendState).toBe("1m 15s");
    expect.soft(pane.chatProps?.runId, sendState).toBe("interrupted");
  }
  clock.mockReturnValue(105_000);
  adoptStartedChatRun(state, "next", 100_000);
  state.chatQueue = [];
  await elapsed("5s");
  expect(pane.chatProps?.runId).toBe("next");
});

it.each([
  [95_000, "5s"],
  [100_100, "1s"],
] as const)("keeps server start %i across untimed refresh", async (start, expected) => {
  const { state, history, elapsed } = timerPane("reload-" + start);
  history.inFlightRun!.startedAt = start;
  await loadChatHistory(state);
  await elapsed(expected);
  delete history.inFlightRun!.startedAt;
  await loadChatHistory(state);
  await elapsed(expected);
});

it("keeps the initial chat submission ahead of a later row start", async () => {
  const { state, elapsed } = timerPane("initial", 95_000);
  admitInitialChatTurn(state, { id: "initial", startedAt: 25_000, sessionId: undefined });
  await elapsed("1m 15s");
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
