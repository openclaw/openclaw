import { describe, expect, it, vi } from "vitest";
import {
  GatewayClientRequestError,
  GatewayClientRequestTimeoutError,
} from "../../packages/gateway-client/src/request-error.js";
import { createDeferred, nextEventLoopTurn } from "../../test/helpers/promise.js";
import { ChatLog } from "./components/chat-log.js";
import type { TuiBackend } from "./tui-backend.js";
import { createCommandHandlers } from "./tui-command-handlers.js";
import { createEventHandlers } from "./tui-event-handlers.js";
import {
  createBaseState,
  createTestSessionActions,
  makeTui,
  makeTuiBackend,
  makeTuiSessionDescription,
} from "./tui-session-actions-test-support.js";
import {
  readTuiSessionProjectionScope,
  reduceTuiSessionProjection,
  retireTuiPrivateCommandDisplay,
} from "./tui-session-projection.js";
import {
  getPendingSubmitAcceptedRunId,
  getPendingSubmitDraft,
  type TuiPendingSubmit,
} from "./tui-submit-state.js";
import type { TuiHistoryLoadResult, TuiStateAccess } from "./tui-types.js";

type TuiSessionDescription = Awaited<ReturnType<TuiBackend["describeSession"]>>;
type ActionContext = Parameters<typeof createTestSessionActions>[0];
type HarnessContext = Omit<ActionContext, "client" | "state" | "chatLog" | "tui" | "btw">;
const defaultChatMocks = [
  "addSystem",
  "addUser",
  "addLiveUser",
  "addPendingUser",
  "finalizeAssistant",
  "clearAll",
] as const;
const historyChatMocks = [...defaultChatMocks, "updateAssistant", "startTool"] as const;
type ChatMockMethod = (typeof historyChatMocks)[number];
function createHarness({
  state: stateOverrides = {},
  backend = {},
  context = {},
  chatLog: providedChatLog,
  mockChatMethods = providedChatLog ? [] : defaultChatMocks,
}: {
  state?: Partial<TuiStateAccess>;
  backend?: Partial<TuiBackend>;
  context?: HarnessContext | ((state: TuiStateAccess) => HarnessContext);
  chatLog?: ChatLog;
  mockChatMethods?: readonly ChatMockMethod[];
}) {
  const state = createBaseState(stateOverrides);
  const client = makeTuiBackend(backend);
  const tui = makeTui();
  const chatLog = providedChatLog ?? new ChatLog();
  for (const method of mockChatMethods) {
    vi.spyOn(chatLog, method).mockImplementation(vi.fn());
  }
  const btw = { clear: vi.fn(), showResult: vi.fn() };
  const spies = {
    updateHeader: vi.fn(),
    updateFooter: vi.fn(),
    updateAutocompleteProvider: vi.fn(),
    setActivityStatus: vi.fn(),
    invalidateRunOwnership: vi.fn(),
    clearLocalRunIds: vi.fn(),
    rememberSessionKey: vi.fn(),
    requestRender: vi.spyOn(tui, "requestRender"),
    addSystem: vi.spyOn(chatLog, "addSystem"),
    addUser: vi.spyOn(chatLog, "addUser"),
    clearAll: vi.spyOn(chatLog, "clearAll"),
    updateAssistant: vi.spyOn(chatLog, "updateAssistant"),
    finalizeAssistant: vi.spyOn(chatLog, "finalizeAssistant"),
    addPendingUser: vi.spyOn(chatLog, "addPendingUser"),
  };
  const shared = {
    ...spies,
    client,
    chatLog,
    tui,
    btw,
    state,
    ...(typeof context === "function" ? context(state) : context),
  };
  const actions = createTestSessionActions(shared);
  return {
    ...shared,
    ...actions,
    spies,
    events: (overrides: Partial<Parameters<typeof createEventHandlers>[0]> = {}) =>
      createEventHandlers({
        ...shared,
        loadHistory: actions.loadHistory,
        pendingHistoryRecovery: actions.pendingHistoryRecovery,
        ...overrides,
      }),
    commands: (overrides: Partial<Parameters<typeof createCommandHandlers>[0]>) =>
      createCommandHandlers({
        returnTextToEditor: vi.fn(),
        ...shared,
        ...actions,
        loadHistory: (reason) => actions.loadHistory({ preserveBtw: reason === "toggle-thinking" }),
        opts: {},
        deliverDefault: false,
        openOverlay: (component) => tui.showOverlay(component),
        closeOverlay: () => tui.hideOverlay(),
        requestExit: vi.fn(),
        ...overrides,
      }),
  };
}
const renderChat = (chatLog: ChatLog) => chatLog.render(120).join("\n");
const mainSession = { key: "agent:main:main", sessionId: "session-main" };
const description = (
  session: TuiSessionDescription["session"],
  defaults: TuiSessionDescription["defaults"] = {},
) => makeTuiSessionDescription({ session, defaults });
const session = (sessionId: string, fields: Record<string, unknown> = {}) => ({
  key: mainSession.key,
  sessionId,
  ...fields,
});
const historyResult = (messages: unknown[], fields: Record<string, unknown>) => ({
  messages,
  ...fields,
});
const mockHistory = (messages: unknown[] = [], fields: Record<string, unknown> = {}) =>
  vi.fn().mockResolvedValue(historyResult(messages, fields));
const selectedHistory = (messages: unknown[], sessionId: string, info: Record<string, unknown>) =>
  historyResult(messages, { sessionId, sessionInfo: session(sessionId, info) });
const selectHistoryHarness = (
  messages: unknown[],
  info: Record<string, unknown> = {},
  state: Partial<TuiStateAccess> = {},
) =>
  createHarness({
    mockChatMethods: [],
    state,
    backend: {
      describeSession: vi.fn(),
      loadHistory: vi.fn().mockResolvedValue(selectedHistory(messages, "session-main", info)),
    },
  });

it("retires requester-private text after the history renderer adopts it", async () => {
  const canonical = {
    role: "assistant",
    content: [{ type: "text", text: "Setup code: [redacted]" }],
    __openclaw: { id: "pair-reply", runId: "pair-run", seq: 1 },
  };
  const h = selectHistoryHarness([canonical]);
  reduceTuiSessionProjection(h.state, {
    type: "messagePersisted",
    message: {
      ...canonical,
      content: [{ type: "text", text: "synthetic-private-code" }],
      openclawPrivateCommand: { content: canonical.content, text: "Setup code: [redacted]" },
    },
    scope: readTuiSessionProjectionScope(h.state),
  });
  await h.loadHistory();
  expect(renderChat(h.chatLog)).toContain("synthetic-private-code");
  for (const [runId, text] of retireTuiPrivateCommandDisplay(h.state)) {
    h.chatLog.retireAssistantDisplay(runId, text);
  }
  expect(renderChat(h.chatLog)).toContain("[redacted]");
  expect(renderChat(h.chatLog)).not.toContain("synthetic-private-code");
});
const switchSession = (name: "A" | "B") => ({
  key: `agent:main:${name}`,
  sessionId: `session-${name.toLowerCase()}`,
  updatedAt: name === "A" ? 10 : 20,
});
const switchHistory = (name: "A" | "B", extra: Record<string, unknown> = {}) =>
  historyResult([{ role: "user", content: `message from ${name}` }], {
    sessionId: switchSession(name).sessionId,
    sessionInfo: switchSession(name),
    ...extra,
  });
const assistantEvent = (
  runId: string,
  sessionKey: string,
  seq: number,
  state: "delta" | "final",
  text: string,
) => ({
  runId,
  sessionKey,
  seq,
  state,
  message: { role: "assistant", content: [{ type: "text", text }] },
});
const expectCalls = (count: number, ...spies: unknown[]) => {
  for (const spy of spies) {
    expect(spy).toHaveBeenCalledTimes(count);
  }
};
const assistantMessage = (content: string, id?: string, seq?: number) => ({
  role: "assistant",
  content,
  ...(id ? { __openclaw: { id, seq } } : {}),
});
const userMessage = (
  content: string,
  id: string,
  seq: number,
  imported: Record<string, unknown> = {},
) => ({
  role: "user",
  content,
  __openclaw: { id, seq, ...imported },
});
const createDeferredHistory = (
  stateOverrides: Partial<TuiStateAccess> = { currentSessionId: "session-main" },
  chatLog = new ChatLog(),
) => {
  const history = createDeferred<unknown>();
  return {
    history,
    ...createHarness({
      state: stateOverrides,
      backend: { describeSession: vi.fn(), loadHistory: vi.fn(() => history.promise) },
      chatLog,
    }),
  };
};

describe("tui session actions", () => {
  const acceptedSubmit = (
    runId: string,
    draftText: string | null = "pending",
  ): TuiPendingSubmit => ({ phase: "accepted", runId, draftText });
  const persistLiveUser = (
    state: TuiStateAccess,
    params: { text: string; messageId: string; messageSeq?: number; runId?: string },
  ) =>
    reduceTuiSessionProjection(state, {
      type: "messagePersisted",
      message: {
        role: "user",
        content: params.text,
        __openclaw: {
          id: params.messageId,
          ...(params.messageSeq !== undefined ? { seq: params.messageSeq } : {}),
          ...(params.runId ? { idempotencyKey: `${params.runId}:user` } : {}),
        },
      },
      scope: readTuiSessionProjectionScope(state),
    });

  const sendPendingUser = (state: TuiStateAccess, runId: string, text: string) =>
    reduceTuiSessionProjection(state, {
      type: "sendPending",
      message: { role: "user", content: text, idempotencyKey: `${runId}:user` },
      runId,
      scope: readTuiSessionProjectionScope(state),
    });

  it("keeps an explicit session choice when the Gateway first supplies its agents", async () => {
    const { state, setSession, refreshAgents } = createHarness({
      state: { initialSessionApplied: false },
      context: { initialSessionInput: "agent:main:main" },
      backend: {
        loadHistory: async () => {
          throw new Error("gateway unavailable");
        },
        listAgents: async () => ({
          defaultId: "main",
          mainKey: "main",
          scope: "per-sender",
          agents: [{ id: "main" }],
        }),
      },
    });
    await setSession("agent:main:early-choice");
    await refreshAgents();
    expect(state.currentSessionKey).toBe("agent:main:early-choice");
  });

  it("keeps the cached agent roster when a refresh fails", async () => {
    const cachedAgents = [{ id: "cached", name: "Cached Agent" }];
    const agentNames = new Map([["cached", "Cached Agent"]]);
    const { state, refreshAgents, spies } = createHarness({
      mockChatMethods: ["addSystem"],
      state: {
        agentDefaultId: "cached",
        sessionMainKey: "cached-main",
        sessionScope: "per-sender",
        agents: cachedAgents,
        currentAgentId: "cached",
      },
      backend: {
        listAgents: vi.fn().mockRejectedValue(new Error("gateway unavailable")),
      },
      context: { agentNames },
    });

    await expect(refreshAgents()).resolves.toBe(false);
    expect(state.agents).toBe(cachedAgents);
    expect(state).toMatchObject({
      agentDefaultId: "cached",
      sessionMainKey: "cached-main",
      sessionScope: "per-sender",
    });
    expect([...agentNames]).toEqual([["cached", "Cached Agent"]]);
    expect(spies.addSystem).toHaveBeenCalledWith("agents list failed: gateway unavailable");
  });

  it("retires the previous global agent before replacement history resolves", async () => {
    const history = createDeferred<unknown>();
    const loadHistory = vi.fn(() => history.promise);
    const { state, chatLog, setSession, spies } = createHarness({
      mockChatMethods: [],
      backend: { loadHistory },
      context: (currentState) => ({
        resolveSessionSelection: vi.fn((_raw?: string, agentId = currentState.currentAgentId) => ({
          key: "global",
          agentId,
        })),
      }),
      state: {
        currentAgentId: "research",
        currentSessionKey: "global",
        currentSessionId: "research-session",
        activeChatRunId: "research-run",
        pendingSubmit: acceptedSubmit("research-pending", "private draft"),
        historyLoaded: true,
        sessionInfo: {
          displayName: "Research secret",
          updatedAt: 100,
          modelProvider: "anthropic",
          model: "private-research-model",
          thinkingLevel: "high",
          thinkingLevels: [{ id: "high", label: "high" }],
          agentRuntime: { id: "private-runtime", source: "agent" },
          responseUsage: "full",
          effectiveResponseUsage: "full",
          contextTokens: 999_999,
          verboseLevel: "full",
        },
      },
    });
    sendPendingUser(state, "research-pending", "private draft");
    chatLog.addUser("PRIVATE RESEARCH HISTORY");

    const switching = setSession("", "ops");

    expect(state).toMatchObject({
      currentAgentId: "ops",
      currentSessionKey: "global",
      currentSessionId: null,
      activeChatRunId: null,
      pendingSubmit: null,
      historyLoaded: false,
    });
    expect(state.sessionInfo).toEqual({});
    expect(state.sessionProjection?.entries).toEqual([]);
    expect(renderChat(chatLog)).not.toContain("PRIVATE RESEARCH HISTORY");
    expectCalls(1, spies.invalidateRunOwnership, spies.clearLocalRunIds);
    expect(loadHistory).toHaveBeenCalledWith({
      sessionKey: "global",
      agentId: "ops",
      limit: 200,
      signal: expect.any(AbortSignal),
    });

    history.resolve({
      messages: [],
      sessionInfo: { sessionId: "ops-session" },
      defaults: { modelProvider: "openai", model: "gpt-5.4", contextTokens: 128_000 },
    });
    await switching;
    expect(state).toMatchObject({
      currentSessionId: "ops-session",
      sessionInfo: {
        modelProvider: "openai",
        model: "gpt-5.4",
        contextTokens: 128_000,
      },
    });
    expect([
      state.sessionInfo.thinkingLevel,
      state.sessionInfo.agentRuntime,
      state.sessionInfo.responseUsage,
    ]).toEqual([undefined, undefined, undefined]);
  });

  it("keeps the fresh agent roster when an older picker response arrives last", async () => {
    const agentNames = new Map([["cached", "Cached Agent"]]);
    const { client, state, refreshAgents, spies } = createHarness({
      state: { agents: [{ id: "cached", name: "Cached Agent" }], currentAgentId: "cached" },
      backend: {
        listAgents: vi.fn().mockResolvedValue({
          defaultId: " Team Lead ",
          mainKey: " Primary ",
          scope: "per-sender",
          agents: [
            { id: " Team Lead ", name: " Lead Agent " },
            { id: " System Agent ", kind: "system", name: " System Agent " },
          ],
        }),
      },
      context: (currentState) => ({
        agentNames,
        resolveSessionSelection: vi.fn((_raw?: string, agentId = currentState.currentAgentId) => ({
          key: `agent:${agentId}:${currentState.sessionMainKey}`,
          agentId,
        })),
      }),
    });

    const picker = createDeferred<Awaited<ReturnType<TuiBackend["listAgents"]>>>();
    vi.mocked(client.listAgents).mockReturnValueOnce(picker.promise);
    const pending = refreshAgents();
    await expect(refreshAgents()).resolves.toBe(true);
    picker.resolve({
      defaultId: "cached",
      mainKey: "main",
      scope: "per-sender",
      agents: [{ id: "cached", name: "Cached Agent" }],
    });
    await pending;
    expect(state).toMatchObject({
      agentDefaultId: "team-lead",
      sessionMainKey: "primary",
      sessionScope: "per-sender",
      currentAgentId: "team-lead",
      currentSessionKey: "agent:team-lead:primary",
    });
    expect(state.agents).toEqual([
      { id: "team-lead", kind: undefined, name: "Lead Agent" },
      { id: "system-agent", kind: "system", name: "System Agent" },
    ]);
    expect([...agentNames]).toEqual([
      ["team-lead", "Lead Agent"],
      ["system-agent", "System Agent"],
    ]);
    expectCalls(1, spies.updateHeader, spies.updateFooter);
  });

  it("loads the replacement chat when the picker sees removal first", async () => {
    const { client, refreshAgents } = createHarness({
      state: { currentAgentId: "removed", currentSessionKey: "agent:removed:main" },
      context: {
        resolveSessionSelection: (_raw, agentId = "removed") => ({
          key: `agent:${agentId}:main`,
          agentId,
        }),
      },
    });
    const removal = createDeferred<Awaited<ReturnType<TuiBackend["listAgents"]>>>();
    const roster = {
      defaultId: "main",
      mainKey: "main",
      scope: "per-sender" as const,
      agents: [{ id: "main" }],
    };
    vi.mocked(client.listAgents).mockReturnValueOnce(removal.promise).mockResolvedValue(roster);
    const change = refreshAgents(undefined, { event: "config.changed" });
    await refreshAgents();
    removal.resolve(roster);
    await change;
    expect(client.loadHistory).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sessionKey: "agent:main:main" }),
    );
  });

  it.each(["success", "failure"])(
    "does not publish a superseded picker roster %s",
    async (outcome) => {
      const pendingRoster = createDeferred<Awaited<ReturnType<TuiBackend["listAgents"]>>>();
      const cachedAgents = [{ id: "research", name: "Research" }];
      const agentNames = new Map([["research", "Research"]]);
      const { state, refreshAgents, addSystem } = createHarness({
        mockChatMethods: ["addSystem"],
        backend: { listAgents: vi.fn(() => pendingRoster.promise) },
        context: { agentNames },
        state: {
          agentDefaultId: "research",
          agents: cachedAgents,
          currentAgentId: "research",
          currentSessionKey: "agent:research:incident",
        },
      });
      let ownsRefresh = true;

      const refresh = refreshAgents(() => ownsRefresh);
      ownsRefresh = false;
      if (outcome === "success") {
        pendingRoster.resolve({
          defaultId: "ops",
          mainKey: "main",
          scope: "per-sender",
          agents: [{ id: "ops", name: "Operations" }],
        });
      } else {
        pendingRoster.reject(new Error("obsolete roster request failed"));
      }
      await refresh;

      expect(state).toMatchObject({
        currentAgentId: "research",
        currentSessionKey: "agent:research:incident",
      });
      expect(state.agents).toBe(cachedAgents);
      expect([...agentNames]).toEqual([["research", "Research"]]);
      expect(addSystem).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["per-sender", "agent:research:main", "agent:ops:main"],
    ["global", "global", "global"],
  ] as const)(
    "retires the complete %s session when its selected agent disappears",
    async (scope, previousKey, nextKey) => {
      const { state, refreshAgents, spies, btw, client } = createHarness({
        mockChatMethods: ["clearAll"],
        backend: {
          loadHistory: vi.fn(),
          listAgents: vi.fn().mockResolvedValue({
            defaultId: "ops",
            mainKey: "main",
            scope,
            agents: [{ id: "ops" }],
          }),
        },
        context: (currentState) => ({
          resolveSessionSelection: vi.fn(
            (_raw?: string, agentId = currentState.currentAgentId) => ({
              key: scope === "global" ? "global" : `agent:${agentId}:main`,
              agentId,
            }),
          ),
        }),
        state: {
          agents: [{ id: "research" }],
          currentAgentId: "research",
          currentSessionKey: previousKey,
          currentSessionId: "old-session",
          sessionMainKey: "main",
          sessionScope: scope,
          activeChatRunId: "old-run",
          pendingSubmit: acceptedSubmit("pending-run"),
          historyLoaded: true,
          sessionInfo: { updatedAt: 100, thinkingLevel: "high", verboseLevel: "full" },
        },
      });
      sendPendingUser(state, "pending-run", "stale prompt");

      await expect(refreshAgents()).resolves.toBe(true);

      expect(state).toMatchObject({
        currentAgentId: "ops",
        currentSessionKey: nextKey,
        currentSessionId: null,
        activeChatRunId: null,
        pendingSubmit: null,
        historyLoaded: false,
        sessionInfo: {},
      });
      expect([state.sessionInfo.thinkingLevel, state.sessionInfo.verboseLevel]).toEqual([
        undefined,
        undefined,
      ]);
      expect(state.sessionProjection?.entries).toEqual([]);
      expectCalls(
        1,
        spies.invalidateRunOwnership,
        spies.clearLocalRunIds,
        spies.clearAll,
        btw.clear,
      );
      expect(client.loadHistory).not.toHaveBeenCalled();
    },
  );

  it("preserves the complete selected session when its agent remains in the roster", async () => {
    const resolveSessionSelection = vi.fn();
    const selected = {
      currentAgentId: "research",
      currentSessionKey: "agent:research:incident",
      currentSessionId: "current-session",
      sessionScope: "per-sender" as const,
      activeChatRunId: "current-run",
      pendingSubmit: acceptedSubmit("pending-run"),
      historyLoaded: true,
      sessionInfo: { updatedAt: 100, thinkingLevel: "high" },
    };
    const { state, refreshAgents, invalidateRunOwnership } = createHarness({
      backend: {
        listAgents: vi.fn().mockResolvedValue({
          defaultId: "ops",
          mainKey: "main",
          scope: "per-sender",
          agents: [{ id: "ops" }, { id: "research" }],
        }),
      },
      context: { resolveSessionSelection },
      state: { agents: [{ id: "research" }], ...selected },
    });
    sendPendingUser(state, "pending-run", "current prompt");
    const previousProjection = state.sessionProjection;

    await expect(refreshAgents()).resolves.toBe(true);

    expect(state).toMatchObject({
      ...selected,
      sessionInfo: { updatedAt: 100, thinkingLevel: "high" },
    });
    expect(state.pendingSubmit).toEqual(acceptedSubmit("pending-run"));
    expect(state.sessionProjection).toBe(previousProjection);
    expectCalls(0, invalidateRunOwnership, resolveSessionSelection);
  });

  it("coalesces refresh bursts and applies the latest result", async () => {
    const firstResult = createDeferred<TuiSessionDescription>();
    const secondResult = createDeferred<TuiSessionDescription>();
    const describeSession = vi
      .fn()
      .mockReturnValueOnce(firstResult.promise)
      .mockReturnValueOnce(secondResult.promise);

    const { state, refreshSessionInfo, updateFooter, updateAutocompleteProvider, requestRender } =
      createHarness({
        mockChatMethods: ["addSystem"],
        backend: { describeSession },
      });

    const first = refreshSessionInfo();
    const second = refreshSessionInfo();
    const third = refreshSessionInfo();

    await nextEventLoopTurn();
    expect(describeSession).toHaveBeenCalledTimes(1);
    expect(describeSession).toHaveBeenNthCalledWith(1, {
      signal: expect.any(AbortSignal),
      sessionKey: "agent:main:main",
    });

    firstResult.resolve(
      description({
        ...mainSession,
        sessionId: "session-old",
        model: "old",
        modelProvider: "anthropic",
      }),
    );

    await nextEventLoopTurn();

    expect(describeSession).toHaveBeenCalledTimes(2);

    secondResult.resolve(
      description({
        ...mainSession,
        sessionId: "session-current",
        model: "Minimax-M2.7",
        modelProvider: "minimax",
      }),
    );

    await Promise.all([first, second, third]);
    expect(describeSession).toHaveBeenCalledTimes(2);

    expect(state).toMatchObject({
      sessionInfo: { model: "Minimax-M2.7" },
      currentSessionId: "session-current",
    });
    expectCalls(2, updateAutocompleteProvider, updateFooter, requestRender);
  });

  it.each([
    ["an ACP child", "agent:main:acp:child", {}, [undefined, undefined, undefined]],
    [
      "an ACP child with a runtime model",
      "agent:main:acp:child",
      { model: "acp-antigravity/gemini-4-neon" },
      [undefined, "acp-antigravity/gemini-4-neon", undefined],
    ],
    [
      "a session on an ordinary key",
      "agent:main:bound",
      { model: "acp-bound-model" },
      ["openai", "acp-bound-model", 128_000],
    ],
  ] as const)("fills %s's missing model fields only from its own facts", async (...args) => {
    const [, key, fields, expected] = args;
    const defaults = { modelProvider: "openai", model: "gpt-5.4", contextTokens: 128_000 };
    const describeSession = vi
      .fn()
      .mockResolvedValue(description({ key, sessionId: "described", ...fields }, defaults));
    const { state, refreshSessionInfo } = createHarness({
      backend: { describeSession },
      state: { currentSessionKey: key, sessionInfo: { ...defaults } },
    });

    await refreshSessionInfo();

    expect(describeSession).toHaveBeenCalledExactlyOnceWith({
      sessionKey: key,
      signal: expect.any(AbortSignal),
    });
    expect([
      state.sessionInfo.modelProvider,
      state.sessionInfo.model,
      state.sessionInfo.contextTokens,
    ]).toEqual(expected);
  });

  it("keeps an ACP child's shown model on a settings reply until the refresh", async () => {
    const key = "agent:main:acp:child";
    const harnessModel = "acp-antigravity/gemini-4-neon";
    const defaults = { modelProvider: "openai", model: "gpt-5.4", contextTokens: 128_000 };
    const describeSession = vi
      .fn()
      .mockResolvedValue(description({ key, sessionId: "acp", model: harnessModel }, defaults));
    const { state, refreshSessionInfo, applySessionInfoFromPatch } = createHarness({
      backend: { describeSession },
      state: { currentSessionKey: key },
    });
    await refreshSessionInfo();
    const modelFields = () => [
      state.sessionInfo.modelProvider,
      state.sessionInfo.model,
      state.sessionInfo.contextTokens,
    ];
    expect(modelFields()).toEqual([undefined, harnessModel, undefined]);

    const lastRun = { modelProvider: "openai", model: "gpt-5.4", contextTokens: 128_000 };
    applySessionInfoFromPatch({
      ok: true,
      key,
      entry: { sessionId: "acp", ...lastRun, thinkingLevel: "high", updatedAt: 1 },
      resolved: { modelProvider: "openai", model: "gpt-5.5", thinkingLevel: "high" },
    });
    expect(modelFields()).toEqual([undefined, harnessModel, undefined]);
    expect(state.sessionInfo.thinkingLevel).toBe("high");

    applySessionInfoFromPatch({
      ok: true,
      key,
      entry: { sessionId: "acp", ...lastRun, traceLevel: "raw", updatedAt: 2 },
    });
    expect(modelFields()).toEqual([undefined, harnessModel, undefined]);

    await refreshSessionInfo();
    expect(modelFields()).toEqual([undefined, harnessModel, undefined]);

    applySessionInfoFromPatch({
      ok: true,
      path: "",
      key,
      entry: {
        sessionId: "acp",
        providerOverride: "anthropic",
        modelOverride: "claude-sonnet-4",
        updatedAt: 3,
      },
      resolved: { modelProvider: "anthropic", model: "claude-sonnet-4" },
    });
    expect(modelFields()).toEqual(["anthropic", "claude-sonnet-4", undefined]);
  });

  it("keeps patched model selection when a refresh returns an older snapshot", async () => {
    const oldModel = { model: "old-model", modelProvider: "ollama", updatedAt: 100 };
    const describeSession = vi
      .fn()
      .mockResolvedValue(description({ key: mainSession.key, ...oldModel }));

    const { state, applySessionInfoFromPatch, refreshSessionInfo } = createHarness({
      backend: { describeSession },
      state: {
        sessionInfo: {
          ...oldModel,
          fastMode: true,
          verboseLevel: "full",
          traceLevel: "off",
          reasoningLevel: "stream",
        },
      },
    });

    applySessionInfoFromPatch({
      ok: true,
      key: "agent:main:main",
      entry: {
        sessionId: "session-1",
        model: "new-model",
        modelProvider: "openai",
        updatedAt: 200,
        traceLevel: "raw",
      },
    });

    expect(state.sessionInfo).toMatchObject({ model: "new-model", modelProvider: "openai" });

    await refreshSessionInfo();

    expect(state.sessionInfo).toMatchObject({
      model: "new-model",
      modelProvider: "openai",
      updatedAt: 200,
      fastMode: true,
      verboseLevel: "full",
      traceLevel: "raw",
      reasoningLevel: "stream",
    });
  });

  it.each([
    ["another session", "agent:main:current", "agent:main:previous"],
    ["the same request key owned by another agent", "agent:main:main", "agent:work:main"],
  ])("ignores a session patch belonging to %s", (_name, currentSessionKey, resultKey) => {
    const currentAgentId = "main";
    const { state, applySessionInfoFromPatch, updateHeader, updateFooter } = createHarness({
      state: {
        currentAgentId,
        currentSessionKey,
        sessionInfo: { model: "current-model", modelProvider: "openai" },
      },
    });

    applySessionInfoFromPatch({
      ok: true,
      path: "/sessions/patch",
      key: resultKey,
      entry: { model: "stale-model", modelProvider: "anthropic" },
    });

    expect(state).toMatchObject({
      currentSessionKey,
      currentAgentId,
      sessionInfo: { model: "current-model", modelProvider: "openai" },
    });
    expectCalls(0, updateHeader, updateFooter);
  });

  it("adopts the canonical key for a patch belonging to the selected alias", () => {
    const { state, applySessionInfoFromPatch, updateHeader } = createHarness({
      state: { currentSessionKey: "main" },
    });

    applySessionInfoFromPatch({
      ok: true,
      path: "/sessions/patch",
      key: "agent:main:main",
      entry: { model: "gpt-5.6-luna", modelProvider: "openai" },
    });

    expect(state).toMatchObject({
      currentSessionKey: mainSession.key,
      currentAgentId: "main",
      sessionInfo: { model: "gpt-5.6-luna" },
    });
    expect(updateHeader).toHaveBeenCalledOnce();
  });

  it("clears the footer goal when the current session has no row yet", async () => {
    const describeSession = vi.fn().mockResolvedValue({
      defaults: { model: "gpt-5.4", modelProvider: "openai", contextTokens: 272000 },
      session: null,
    });
    const { state, refreshSessionInfo } = createHarness({
      backend: { describeSession },
      state: {
        sessionInfo: {
          goal: {
            schemaVersion: 1,
            id: "goal-1",
            objective: "old goal",
            status: "active",
            createdAt: 1,
            updatedAt: 1,
            tokenStart: 0,
            tokenStartFresh: true,
            tokensUsed: 0,
            continuationTurns: 0,
          },
        },
      },
    });

    await refreshSessionInfo();

    expect(state.sessionInfo.goal).toBeUndefined();
    expect(state.sessionInfo).toMatchObject({
      model: "gpt-5.4",
      modelProvider: "openai",
      contextTokens: 272000,
    });
  });

  const createRunMessageHarness = () => {
    const describeSession = vi.fn().mockResolvedValue(description(session("session-main")));
    const h = createHarness({
      backend: { describeSession },
      state: { activeChatRunId: "run-1", currentSessionId: "session-main" },
    });
    const events = h.events({
      refreshSessionInfo: h.refreshSessionInfo,
      applySessionEventRow: h.applySessionEventRow,
    });
    const message = (updatedAt: number, row?: Record<string, unknown>) =>
      events.handleSessionMessageEvent({
        sessionKey: mainSession.key,
        sessionId: "session-main",
        updatedAt,
        message: { role: "toolResult", content: [] },
        ...(row ? { session: session("session-main", { updatedAt, ...row }) } : {}),
      });
    return { describeSession, state: h.state, events, message };
  };

  it("applies session rows from run messages without describing the session", async () => {
    const { describeSession, state, events, message } = createRunMessageHarness();
    try {
      for (let toolCall = 1; toolCall <= 10; toolCall += 1) {
        message(100 + toolCall, { totalTokens: toolCall * 100, contextTokens: 120000 });
      }
      await nextEventLoopTurn();
      expect(describeSession).not.toHaveBeenCalled();
      expect(state.sessionInfo).toMatchObject({ totalTokens: 1000, contextTokens: 120000 });
    } finally {
      events.dispose();
    }
  });

  it.each([
    { snapshot: "stale", included: false, scrollback: false, userSeq: 3, replySeq: 4 },
    { snapshot: "includes live user", included: true, scrollback: false, userSeq: 1, replySeq: 2 },
    { snapshot: "full scrollback", included: false, scrollback: true, userSeq: 19, replySeq: 20 },
  ])(
    "reconciles an authoritative live user against $snapshot history",
    async ({ included, scrollback, userSeq, replySeq }) => {
      const chatLog = new ChatLog(scrollback ? 20 : undefined);
      chatLog.addUser("Deleted prompt from an earlier branch", {
        messageId: "deleted-history-user",
      });
      const {
        history: deferredHistory,
        state,
        loadHistory,
      } = createDeferredHistory(undefined, chatLog);

      const loading = loadHistory();
      persistLiveUser(state, {
        text: "Browser prompt received during refresh",
        messageId: "live-user",
        messageSeq: userSeq,
        runId: "live-run",
      });
      deferredHistory.resolve({
        sessionId: "session-main",
        sessionInfo: mainSession,
        messages: [
          ...(scrollback
            ? Array.from({ length: 18 }, (_, index) =>
                userMessage(`Earlier history ${index + 1}`, `history-user-${index + 1}`, index + 1),
              )
            : [
                userMessage(
                  included ? "Browser prompt received during refresh" : "Current branch prompt",
                  included ? "live-user" : "current-history-user",
                  included ? userSeq : 2,
                ),
              ]),
          assistantMessage("Current branch reply", "current-assistant", replySeq),
        ],
      });

      await expect(loading).resolves.toMatchObject({ loaded: true });
      const rendered = renderChat(chatLog);
      expect(rendered).not.toContain("Deleted prompt from an earlier branch");
      expect(rendered.match(/Browser prompt received during refresh/g)).toHaveLength(1);
      expect(rendered).toContain("Current branch reply");
      expect(rendered.indexOf("Browser prompt received during refresh")).toBeLessThan(
        rendered.indexOf("Current branch reply"),
      );
      if (scrollback) {
        expect(chatLog.children).toHaveLength(20);
      }
    },
  );

  it("preserves new-session live users without leaking the previous session during a switch", async () => {
    const { history: deferredHistory, state, chatLog, setSession } = createDeferredHistory();
    persistLiveUser(state, {
      text: "Private prompt from previous session",
      messageId: "previous-user",
      runId: "previous-run",
    });
    const switching = setSession("agent:main:other");
    persistLiveUser(state, {
      text: "Browser prompt in selected session",
      messageId: "other-user",
      messageSeq: 1,
      runId: "other-run",
    });
    deferredHistory.resolve({
      sessionId: "session-other",
      sessionInfo: { key: "agent:main:other", sessionId: "session-other" },
      messages: [assistantMessage("Other session reply", "other-assistant", 2)],
    });

    await switching;
    const rendered = renderChat(chatLog);
    expect(rendered).toContain("Browser prompt in selected session");
    expect(rendered.match(/Browser prompt in selected session/g)).toHaveLength(1);
    expect(rendered).toContain("Other session reply");
    expect(rendered.indexOf("Browser prompt in selected session")).toBeLessThan(
      rendered.indexOf("Other session reply"),
    );
    expect(rendered).not.toContain("Private prompt from previous session");
  });

  it("discards old live users when a same-key history response rotates the session id", async () => {
    const {
      history: deferredHistory,
      state,
      chatLog,
      loadHistory,
    } = createDeferredHistory({
      currentSessionId: "session-before-reset",
    });

    const loading = loadHistory();
    persistLiveUser(state, {
      text: "Private prompt from before reset",
      messageId: "before-reset-user",
      runId: "before-reset-run",
    });
    deferredHistory.resolve({
      sessionId: "session-after-reset",
      sessionInfo: { key: "agent:main:main", sessionId: "session-after-reset" },
      messages: [{ role: "assistant", content: "Fresh session reply" }],
    });

    await expect(loading).resolves.toMatchObject({ loaded: true });
    const rendered = renderChat(chatLog);
    expect(rendered).toContain("Fresh session reply");
    expect(rendered).not.toContain("Private prompt from before reset");
  });

  it("accepts older session snapshots after switching session keys", async () => {
    const metadata = {
      key: "agent:main:other",
      model: "session-model",
      modelProvider: "openai",
      updatedAt: 50,
    };
    const describeSession = vi.fn().mockResolvedValue(description(metadata));
    const loadHistory = mockHistory([], {
      sessionId: "session-2",
      sessionInfo: session("session-2", {
        ...metadata,
        thinkingLevel: "medium",
        contextTokens: 120_000,
      }),
    });
    const { state, setSession, btw, setActivityStatus } = createHarness({
      backend: { describeSession, loadHistory },
      state: {
        historyLoaded: true,
        sessionInfo: {
          model: "previous-model",
          modelProvider: "anthropic",
          inputTokens: 1,
          outputTokens: 2,
          totalTokens: 3,
          updatedAt: 500,
        },
      },
    });

    await setSession("agent:main:other");

    expect(setActivityStatus).toHaveBeenCalledWith("idle");
    expect(loadHistory).toHaveBeenCalledWith({
      sessionKey: "agent:main:other",
      limit: 200,
      signal: expect.any(AbortSignal),
    });
    expect(state).toMatchObject({
      currentSessionKey: "agent:main:other",
      currentSessionId: "session-2",
      sessionInfo: {
        model: "session-model",
        modelProvider: "openai",
        updatedAt: 50,
        thinkingLevel: "medium",
        contextTokens: 120_000,
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
      },
    });
    expect(describeSession).not.toHaveBeenCalled();
    expect(btw.clear).toHaveBeenCalled();
  });

  it("renders a fresh session total as 0 (not '?') when totalTokensFresh is set", async () => {
    const describeSession = vi.fn().mockResolvedValue({ session: null });
    const loadHistory = mockHistory([], {
      sessionId: "session-fresh",
      sessionInfo: session("session-fresh", {
        key: "agent:main:fresh",
        model: "session-model",
        modelProvider: "openai",
        totalTokensFresh: true,
        updatedAt: 60,
      }),
    });
    const { state, setSession } = createHarness({
      backend: { describeSession, loadHistory },
      state: {
        historyLoaded: true,
        sessionInfo: {
          totalTokens: 3,
          updatedAt: 500,
        },
      },
    });

    await setSession("agent:main:fresh");

    expect(state.sessionInfo).toMatchObject({ totalTokens: 0, totalTokensFresh: true });
  });

  it.each([
    ["a different session", false, undefined, false],
    ["a same-session replacement with exact active runs", true, ["run-next"], false],
    ["a same-session concurrent run", true, ["run-previous", "run-next"], true],
    ["a same-session run with unknown active membership", true, undefined, true],
    ["a same-session run with malformed active membership", true, ["run-next", 42], true],
  ])(
    "reconciles previous run ownership when restoring %s",
    async (_description, sameSession, activeRunIds, preservesOld) => {
      vi.useFakeTimers();
      try {
        const previousSessionKey = "agent:main:previous";
        const nextSessionKey = sameSession ? previousSessionKey : "agent:main:next";
        const previousRunId = "run-previous";
        const nextRunId = "run-next";
        const h = createHarness({
          mockChatMethods: [],
          state: {
            currentSessionKey: previousSessionKey,
            currentSessionId: "session-previous",
            historyLoaded: true,
          },
          context: (state) => ({
            setActivityStatus: vi.fn((text: string) => {
              state.activityStatus = text;
            }),
            invalidateRunOwnership: () => handlers.dispose(),
          }),
          backend: {
            describeSession: vi.fn(),
            loadHistory: mockHistory([], {
              sessionId: sameSession ? "session-previous" : "session-next",
              sessionInfo: session(sameSession ? "session-previous" : "session-next", {
                key: nextSessionKey,
                activeRunIds,
                updatedAt: 1,
              }),
              inFlightRun: { runId: nextRunId, text: "new partial" },
            }),
          },
        });
        const { state, chatLog, setActivityStatus } = h;
        const addPendingSystem = vi.spyOn(chatLog, "addPendingSystem");
        let loadSelectedHistory: () => Promise<TuiHistoryLoadResult> = async () => ({
          loaded: false,
        });
        const handlers = h.events({
          loadHistory: () => loadSelectedHistory(),
          streamingWatchdogMs: 100,
        });
        handlers.handleChatEvent(
          assistantEvent(previousRunId, previousSessionKey, 1, "delta", "old partial"),
        );
        expect(state.activeChatRunId).toBe(previousRunId);

        loadSelectedHistory = async () => {
          const reconcileMembership = handlers.captureHistoryRunMembership();
          const result = await h.loadHistory();
          if (result.loaded) {
            reconcileMembership(result.activeRunIds);
          }
          return result;
        };

        if (sameSession) {
          handlers.pauseStreamingWatchdog();
          handlers.reconnectStreamingWatchdog();
          const recovered = await loadSelectedHistory();
          expect(recovered.loaded).toBe(true);
          if (recovered.loaded) {
            handlers.reconnectStreamingWatchdog(recovered.runOutcome);
          }
        } else {
          await h.setSession(nextSessionKey);
        }
        expect(state.activeChatRunId).toBe(nextRunId);

        handlers.handleChatEvent(
          assistantEvent(nextRunId, nextSessionKey, 2, "final", "new final"),
        );

        expect(state.activeChatRunId).toBe(preservesOld ? previousRunId : null);
        if (preservesOld) {
          expect(setActivityStatus).toHaveBeenLastCalledWith("running");
        } else {
          expect(setActivityStatus).toHaveBeenLastCalledWith("idle", "completed");
        }
        vi.advanceTimersByTime(101);
        expect(addPendingSystem).toHaveBeenCalledTimes(preservesOld ? 1 : 0);
        if (sameSession && !preservesOld) {
          handlers.handleChatEvent(
            assistantEvent(previousRunId, previousSessionKey, 3, "final", "late complete reply"),
          );
          expect(renderChat(chatLog)).toContain("late complete reply");
          expect(state.activeChatRunId).toBeNull();
        }
        handlers.dispose();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["agent:main:main", "main"])(
    "preserves run ownership when reselecting the same session as %s",
    async (selectedKey) => {
      const sessionKey = "agent:main:main";
      const activeRunId = "run-active";
      const pendingRunId = "run-pending";
      const pendingText = "still waiting for the Gateway";
      const loadHistory = vi.fn();
      const { state, chatLog, setSession, invalidateRunOwnership, clearLocalRunIds } =
        createHarness({
          mockChatMethods: [],
          context: (currentState) => ({
            setActivityStatus: (text) => {
              currentState.activityStatus = text;
            },
          }),

          backend: { describeSession: vi.fn(), loadHistory },
          state: {
            currentSessionKey: sessionKey,
            activeChatRunId: activeRunId,
            pendingSubmit: acceptedSubmit(pendingRunId, pendingText),
            activityStatus: "streaming",
            historyLoaded: true,
          },
        });
      sendPendingUser(state, pendingRunId, pendingText);
      chatLog.addPendingUser(pendingRunId, pendingText);

      await setSession(selectedKey);

      expect(state).toMatchObject({ activeChatRunId: activeRunId, activityStatus: "streaming" });
      expect(state.pendingSubmit).toEqual(acceptedSubmit(pendingRunId, pendingText));
      expect(renderChat(chatLog)).toContain(pendingText);
      expectCalls(0, invalidateRunOwnership, clearLocalRunIds, loadHistory);
    },
  );

  it("reloads the current session when its initial history never loaded", async () => {
    const sessionKey = "agent:main:main";
    const loadHistory = mockHistory([], { sessionId: "session-main", sessionInfo: mainSession });
    const { state, setSession } = createHarness({
      backend: { describeSession: vi.fn(), loadHistory },
      state: { currentSessionKey: sessionKey, historyLoaded: false },
    });

    await setSession(sessionKey);

    expect(loadHistory).toHaveBeenCalledOnce();
    expect(state.historyLoaded).toBe(true);
  });

  it("adopts an in-flight run with no buffered text (Codex) and shows streaming", async () => {
    const loadHistory = mockHistory([], {
      sessionId: "session-bg",
      inFlightRun: { runId: "run-bg", text: "" },
    });
    const { state, setSession, updateAssistant, setActivityStatus } = createHarness({
      mockChatMethods: [
        "addSystem",
        "clearAll",
        "addUser",
        "finalizeAssistant",
        "updateAssistant",
        "startTool",
      ],

      backend: { describeSession: vi.fn(), loadHistory },
      state: { currentSessionKey: "agent:main:other" },
    });

    await setSession("agent:main:main");

    expect(updateAssistant).not.toHaveBeenCalled();
    expect(state.activeChatRunId).toBe("run-bg");
    expect(setActivityStatus).toHaveBeenLastCalledWith("streaming");
  });

  it.each(["history success", "history failure", "description success"] as const)(
    "ignores a superseded switch during %s",
    async (outcome) => {
      const historyA = createDeferred<unknown>();
      const historyB = createDeferred<unknown>();
      const sessionInfoA = createDeferred<TuiSessionDescription>();
      const sessionInfoB = createDeferred<TuiSessionDescription>();
      const loadHistory = vi
        .fn()
        .mockImplementationOnce(() => historyA.promise)
        .mockImplementationOnce(() => historyB.promise);
      const describeSession = vi.fn<TuiBackend["describeSession"]>();
      if (outcome === "description success") {
        describeSession
          .mockReturnValueOnce(sessionInfoA.promise)
          .mockReturnValueOnce(sessionInfoB.promise);
      }
      const { state, setSession, addSystem, addUser } = createHarness({
        mockChatMethods: historyChatMocks,
        state: { currentSessionKey: "agent:main:home" },
        backend: { describeSession, loadHistory },
      });

      const firstSwitch = setSession("agent:main:A");
      if (outcome === "description success") {
        historyA.resolve(
          historyResult([{ role: "user", content: "message from A" }], { sessionId: "session-a" }),
        );
        await vi.waitFor(() => expect(describeSession).toHaveBeenCalledTimes(1));
      }
      const secondSwitch = setSession("agent:main:B");
      if (outcome === "description success") {
        historyB.resolve(
          historyResult([{ role: "user", content: "message from B" }], { sessionId: "session-b" }),
        );
        await vi.waitFor(() => expect(describeSession).toHaveBeenCalledTimes(2));
        expect(describeSession.mock.calls[0]?.[0].signal?.aborted).toBe(true);
        sessionInfoB.resolve(description(switchSession("B")));
        await secondSwitch;
        expect(state.historyLoaded).toBe(true);
        sessionInfoA.resolve(description(switchSession("A")));
      } else {
        historyB.resolve(switchHistory("B"));
      }
      if (outcome === "history failure") {
        historyA.reject(new Error("history rpc aborted"));
      } else if (outcome === "history success") {
        historyA.resolve(
          switchHistory("A", { inFlightRun: { runId: "run-a", text: "stale A run" } }),
        );
      }

      await Promise.all([firstSwitch, secondSwitch]);

      expect(state).toMatchObject({
        currentSessionKey: "agent:main:B",
        currentSessionId: "session-b",
        ...(outcome === "description success" ? {} : { activeChatRunId: null }),
      });
      const renderedUsers = addUser.mock.calls.map((call) => call[0]);
      expect(renderedUsers).toContain("message from B");
      expect(renderedUsers).not.toContain("message from A");
      if (outcome === "description success") {
        expect(addSystem).not.toHaveBeenCalledWith(
          expect.stringContaining("session description failed"),
        );
      } else {
        const systemMessages = addSystem.mock.calls.map((call) => call[0]);
        expect(systemMessages.some((message) => message.includes("history failed"))).toBe(false);
      }
    },
  );

  it.each([
    {
      scenario: "shutdown cancellation",
      error: new DOMException("history loading stopped", "AbortError"),
      expectedMessages: [],
      expectedRenders: [],
    },
    {
      scenario: "backend failure",
      error: new Error("gateway unavailable"),
      expectedMessages: [["history failed: gateway unavailable"]],
      expectedRenders: [[true]],
    },
  ])(
    "renders only genuine history errors for $scenario",
    async ({ error, expectedMessages, expectedRenders }) => {
      const { loadHistory, addSystem, requestRender } = createHarness({
        mockChatMethods: ["addSystem"],
        backend: { loadHistory: vi.fn().mockRejectedValue(error) },
      });

      await expect(loadHistory()).resolves.toEqual({ loaded: false });
      expect(addSystem.mock.calls).toEqual(expectedMessages);
      expect(requestRender.mock.calls).toEqual(expectedRenders);
    },
  );

  function unavailableHistory(retryAfterMs?: number, method = "chat.history") {
    return new GatewayClientRequestError({
      code: "UNAVAILABLE",
      message: "session history read timed out; retry shortly",
      details: { method },
      retryable: true,
      retryAfterMs,
    });
  }

  function historyTimeout(method: string) {
    return new GatewayClientRequestTimeoutError({ method, timeoutMs: 30_000, requestSent: true });
  }

  it("backs off one read at a time after a history timeout and publishes ready once", async () => {
    vi.useFakeTimers();
    try {
      const history = vi
        .fn<TuiBackend["loadHistory"]>()
        .mockRejectedValueOnce(historyTimeout("chat.history"))
        .mockRejectedValueOnce(unavailableHistory(6_000))
        .mockRejectedValueOnce(unavailableHistory())
        .mockRejectedValueOnce(unavailableHistory())
        .mockRejectedValueOnce(unavailableHistory(120_000))
        .mockRejectedValueOnce(unavailableHistory())
        .mockResolvedValueOnce({ messages: [] });
      const onHistoryStateChange = vi.fn();
      const chatLog = new ChatLog(20);
      for (let i = 0; i < 19; i++) {
        chatLog.addSystem(`retained row ${i}`);
      }
      const { loadHistory, state, pendingHistoryRecovery, events } = createHarness({
        chatLog,
        backend: { loadHistory: history },
        context: { onHistoryStateChange },
      });
      await expect(loadHistory()).resolves.toEqual({ loaded: false, retrying: true });
      expect(history.mock.calls[0]?.[0].recovery).toBeUndefined();

      const handlers = events();
      const delays = [2_000, 6_000, 8_000, 16_000, 120_000, 30_000];
      for (const [index, delay] of delays.entries()) {
        if (delay === 120_000) {
          handlers.reconcileHistoryAfterGap();
          handlers.reconcileHistoryAfterGap();
        }
        const rendered = renderChat(chatLog);
        expect(rendered).toContain("retained row 0");
        expect(rendered.match(/retrying automatically/g)).toHaveLength(1);
        if (index > 0) {
          expect(rendered).toContain("session history read timed out");
        }
        const pending = pendingHistoryRecovery()?.result;
        expect(pending).toBeDefined();
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(history).toHaveBeenCalledTimes(index + 1);
        expect(state.historyLoaded).toBe(false);
        expect(onHistoryStateChange).toHaveBeenLastCalledWith("retrying");
        await vi.advanceTimersByTimeAsync(1);
        expect(history.mock.calls[index + 1]?.[0].recovery).toBe(true);
        await expect(pending).resolves.toMatchObject({ loaded: index === delays.length - 1 });
      }
      expect(renderChat(chatLog)).not.toContain("retrying automatically");
      expect(state.historyLoaded).toBe(true);
      expect(onHistoryStateChange).toHaveBeenLastCalledWith("ready", undefined);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(history).toHaveBeenCalledTimes(7);
      expect(pendingHistoryRecovery()).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["timer", "session"])("stops on a terminal result after a %s retry", async (trigger) => {
    vi.useFakeTimers();
    try {
      const history = vi
        .fn()
        .mockRejectedValueOnce(unavailableHistory())
        .mockRejectedValueOnce(
          new GatewayClientRequestError({
            code: "UNAVAILABLE",
            message: "history unavailable",
            retryable: false,
          }),
        );
      const onHistoryStateChange = vi.fn();
      const { loadHistory, setSession, state, events, chatLog } = createHarness({
        chatLog: new ChatLog(),
        backend: { loadHistory: history },
        context: { onHistoryStateChange },
      });
      await expect(loadHistory()).resolves.toEqual({ loaded: false, retrying: true });
      expect(onHistoryStateChange).toHaveBeenLastCalledWith("retrying");
      if (trigger === "timer") {
        await vi.advanceTimersByTimeAsync(2_000);
      } else {
        const handlers = events();
        handlers.reconcileHistoryAfterGap();
        handlers.reconcileHistoryAfterGap();
        await setSession(state.currentSessionKey);
      }
      expect(renderChat(chatLog)).not.toContain("retrying automatically");
      expect(renderChat(chatLog)).toContain("history failed: history unavailable");
      expect(state.historyLoaded).toBe(false);
      expect(onHistoryStateChange).toHaveBeenLastCalledWith("unavailable");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(history).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps one retry notice during a sustained outage, then one final error", async () => {
    vi.useFakeTimers();
    try {
      let attempt = 0;
      const history = vi.fn<TuiBackend["loadHistory"]>(async () => {
        attempt += 1;
        if (attempt <= 25) {
          throw new GatewayClientRequestError({
            code: "UNAVAILABLE",
            message: `outage-${attempt}-end`,
            details: { method: "chat.history" },
            retryable: true,
          });
        }
        throw new GatewayClientRequestError({
          code: "UNAVAILABLE",
          message: "history unavailable for good",
          retryable: false,
        });
      });
      const { loadHistory, chatLog, pendingHistoryRecovery } = createHarness({
        mockChatMethods: [],
        backend: { loadHistory: history },
      });
      for (let row = 0; row < 170; row += 1) {
        chatLog.addUser(`kept history row ${row}`);
      }
      await expect(loadHistory()).resolves.toEqual({ loaded: false, retrying: true });
      for (let failure = 1; failure < 25; failure += 1) {
        const pending = pendingHistoryRecovery()?.result;
        expect(pending).toBeDefined();
        await vi.advanceTimersByTimeAsync(Math.min(2_000 * 2 ** (failure - 1), 30_000));
        await expect(pending).resolves.toMatchObject({ loaded: false, retrying: true });
      }
      expect(history).toHaveBeenCalledTimes(25);
      const duringOutage = renderChat(chatLog);
      expect(duringOutage.match(/retrying automatically/g)).toHaveLength(1);
      expect(duringOutage).toContain("outage-25-end");
      expect(duringOutage).not.toContain("outage-1-end");
      expect(duringOutage).toContain("kept history row 0");
      expect(duringOutage).toContain("kept history row 169");

      const pending = pendingHistoryRecovery()?.result;
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(pending).resolves.toEqual({ loaded: false });
      expect(history).toHaveBeenCalledTimes(26);
      const afterTerminal = renderChat(chatLog);
      expect(afterTerminal).not.toContain("retrying automatically");
      expect(afterTerminal.match(/history unavailable for good/g)).toHaveLength(1);
      expect(afterTerminal).toContain("kept history row 0");
      expect(afterTerminal).toContain("kept history row 169");
      expect(pendingHistoryRecovery()).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["other method", unavailableHistory(200, "sessions.list"), false, false],
    ["other timeout", historyTimeout("chat.send"), false, false],
    ["local failure", unavailableHistory(), true, false],
    ["loaded refresh", unavailableHistory(), false, true],
  ] as const)("does not retry a %s", async (_, error, local, historyLoaded) => {
    vi.useFakeTimers();
    try {
      const history = vi.fn().mockRejectedValue(error);
      const onHistoryStateChange = vi.fn();
      const { loadHistory, state } = createHarness({
        state: { historyLoaded },
        backend: { loadHistory: history },
        context: { onHistoryStateChange, opts: { local } },
      });
      await expect(loadHistory()).resolves.toEqual({ loaded: false });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(history).toHaveBeenCalledOnce();
      expect(state.historyLoaded).toBe(historyLoaded);
      expect(onHistoryStateChange).not.toHaveBeenCalledWith("retrying");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["resolve", "reject"])(
    "discards a late %s after retiring the history load",
    async (outcome) => {
      vi.useFakeTimers();
      try {
        const late = createDeferred<unknown>();
        const history = vi.fn<TuiBackend["loadHistory"]>(() => late.promise);
        const onHistoryStateChange = vi.fn();
        const { loadHistory, cancelHistoryLoad, state, addSystem } = createHarness({
          backend: { loadHistory: history },
          context: { onHistoryStateChange },
        });
        const result = loadHistory();
        const signal = history.mock.calls[0]?.[0].signal;
        expect(signal?.aborted).toBe(false);
        cancelHistoryLoad();
        expect(signal?.aborted).toBe(true);
        if (outcome === "resolve") {
          late.resolve(switchHistory("A"));
        } else {
          late.reject(unavailableHistory());
        }
        await expect(result).resolves.toEqual({ loaded: false, superseded: true });
        await vi.advanceTimersByTimeAsync(30_000);
        expect(state.historyLoaded).toBe(false);
        expect(state.currentSessionId).toBeNull();
        expect(history).toHaveBeenCalledOnce();
        expect(onHistoryStateChange.mock.calls).toEqual([["loading"]]);
        expect(addSystem).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("reads once more for a gap that arrives after the recovery snapshot started", async () => {
    vi.useFakeTimers();
    try {
      const snapshot = createDeferred<unknown>();
      const history = vi
        .fn<TuiBackend["loadHistory"]>()
        .mockRejectedValueOnce(unavailableHistory())
        .mockImplementationOnce(() => snapshot.promise)
        .mockResolvedValueOnce({ messages: [], sessionInfo: mainSession });
      const { loadHistory, events, state } = createHarness({ backend: { loadHistory: history } });
      await loadHistory();
      const handlers = events();
      handlers.reconcileHistoryAfterGap();
      await vi.advanceTimersByTimeAsync(2_000);
      handlers.reconcileHistoryAfterGap();
      expect(history).toHaveBeenCalledTimes(2);
      expect(history.mock.calls[1]?.[0].signal?.aborted).toBe(false);
      snapshot.resolve({ messages: [], sessionInfo: mainSession });
      await vi.advanceTimersByTimeAsync(0);
      expect(history).toHaveBeenCalledTimes(3);
      expect(history.mock.calls[2]?.[0].recovery).toBeUndefined();
      expect(state.historyLoaded).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs an automatic history retry through the caller's reload", async () => {
    vi.useFakeTimers();
    try {
      const loadHistoryBackend = vi
        .fn()
        .mockRejectedValueOnce(
          new GatewayClientRequestError({
            code: "UNAVAILABLE",
            message: "session history read timed out; retry shortly",
            retryable: true,
          }),
        )
        .mockResolvedValueOnce({ messages: [] });
      const { loadHistory, state } = createHarness({
        state: { activeChatRunId: "run-before-sleep" },
        backend: { loadHistory: loadHistoryBackend },
      });
      const reconnectResults: TuiHistoryLoadResult[] = [];
      const reloadAfterReconnect = async (): Promise<TuiHistoryLoadResult> => {
        const result = await loadHistory({
          preserveBtw: true,
          retry: reloadAfterReconnect,
          recovery: reconnectResults.length > 0,
        });
        reconnectResults.push(result);
        return result;
      };

      await expect(reloadAfterReconnect()).resolves.toEqual({ loaded: false, retrying: true });
      await vi.advanceTimersByTimeAsync(2_000);

      expect(loadHistoryBackend).toHaveBeenCalledTimes(2);
      expect(state.historyLoaded).toBe(true);
      expect(reconnectResults).toEqual([
        { loaded: false, retrying: true },
        { loaded: true, runOutcome: { state: "completed" } },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["backoff", "read"])(
    "recovers the same selected key if its session rotates during %s",
    async (phase) => {
      vi.useFakeTimers();
      try {
        const first = createDeferred<unknown>();
        const latest = { key: "agent:main:main", sessionId: "replacement" };
        const history = vi
          .fn<TuiBackend["loadHistory"]>()
          .mockImplementationOnce(() => first.promise)
          .mockResolvedValueOnce({ sessionInfo: latest, messages: [] });
        const { loadHistory, state, addUser } = createHarness({
          backend: { loadHistory: history },
          state: { currentSessionKey: latest.key, currentSessionId: "prior", sessionGeneration: 1 },
        });
        const loading = loadHistory();
        if (phase === "backoff") {
          first.reject(unavailableHistory());
          await expect(loading).resolves.toEqual({ loaded: false, retrying: true });
        }
        Object.assign(state, { sessionGeneration: 2, currentSessionId: latest.sessionId });
        if (phase === "read") {
          first.resolve({ sessionId: "prior", messages: [{ role: "user", content: "stale" }] });
          await expect(loading).resolves.toEqual({ loaded: false, superseded: true });
        }
        expect(state.historyLoaded).toBe(false);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(history).toHaveBeenCalledTimes(2);
        expect(history.mock.calls[1]?.[0]).toMatchObject({
          sessionKey: latest.key,
          recovery: true,
        });
        expect(state).toMatchObject({ currentSessionId: latest.sessionId, historyLoaded: true });
        expect(addUser).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("drops a pending history retry when the backend disconnects", async () => {
    vi.useFakeTimers();
    try {
      const loadHistoryBackend = vi
        .fn()
        .mockRejectedValueOnce(
          new GatewayClientRequestError({
            code: "UNAVAILABLE",
            message: "session history read timed out; retry shortly",
            retryable: true,
          }),
        )
        .mockRejectedValue(new Error("gateway not connected"));
      const onHistoryStateChange = vi.fn();
      const { loadHistory, cancelHistoryLoad, pendingHistoryRecovery, addSystem, events, chatLog } =
        createHarness({
          chatLog: new ChatLog(),
          backend: { loadHistory: loadHistoryBackend },
          context: { onHistoryStateChange },
        });

      await expect(loadHistory()).resolves.toEqual({ loaded: false, retrying: true });
      expect(onHistoryStateChange).toHaveBeenLastCalledWith("retrying");

      const pending = pendingHistoryRecovery()?.result;
      const handlers = events();
      handlers.reconcileHistoryAfterGap();
      handlers.reconcileHistoryAfterGap();
      expect(renderChat(chatLog)).toContain("retrying automatically");
      cancelHistoryLoad();
      expect(renderChat(chatLog)).not.toContain("retrying automatically");
      await expect(pending).resolves.toEqual({ loaded: false, superseded: true });
      expect(pendingHistoryRecovery()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(30_000);

      expect(loadHistoryBackend).toHaveBeenCalledTimes(1);
      expect(onHistoryStateChange).not.toHaveBeenCalledWith("unavailable");
      expect(addSystem).not.toHaveBeenCalledWith(expect.stringContaining("gateway not connected"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not report an aborted history load as unavailable", async () => {
    const onHistoryStateChange = vi.fn();
    const { loadHistory } = createHarness({
      backend: {
        loadHistory: vi
          .fn()
          .mockRejectedValue(new DOMException("history loading stopped", "AbortError")),
      },
      context: { onHistoryStateChange },
    });

    await expect(loadHistory()).resolves.toEqual({ loaded: false });
    expect(onHistoryStateChange).not.toHaveBeenCalledWith("unavailable");
  });

  it("marks a startup load superseded by a session switch instead of failed", async () => {
    const historyA = createDeferred<unknown>();
    const loadHistoryBackend = vi
      .fn()
      .mockImplementationOnce(() => historyA.promise)
      .mockResolvedValueOnce(switchHistory("B"));
    const { loadHistory, setSession, state } = createHarness({
      state: { currentSessionKey: "agent:main:A" },
      backend: { loadHistory: loadHistoryBackend },
    });

    const startupLoad = loadHistory();
    await setSession("agent:main:B");
    expect(state.historyLoaded).toBe(true);

    historyA.resolve(switchHistory("A"));
    await expect(startupLoad).resolves.toEqual({ loaded: false, superseded: true });
    expect(state.currentSessionKey).toBe("agent:main:B");
    expect(state.historyLoaded).toBe(true);
  });

  it("publishes the replacing session outcome when startup is superseded first", async () => {
    const historyA = createDeferred<unknown>();
    const historyB = createDeferred<unknown>();
    const loadHistoryBackend = vi
      .fn()
      .mockImplementationOnce(() => historyA.promise)
      .mockImplementationOnce(() => historyB.promise);
    const onHistoryStateChange = vi.fn();
    const { loadHistory, setSession, state } = createHarness({
      state: { currentSessionKey: "agent:main:A" },
      backend: { loadHistory: loadHistoryBackend },
      context: { onHistoryStateChange },
    });

    const startupLoad = loadHistory();
    const switchLoad = setSession("agent:main:B");

    historyA.resolve(switchHistory("A"));
    await expect(startupLoad).resolves.toEqual({ loaded: false, superseded: true });
    expect(state.currentSessionKey).toBe("agent:main:B");
    expect(state.historyLoaded).toBe(false);
    expect(onHistoryStateChange).not.toHaveBeenCalledWith("unavailable");

    historyB.reject(
      new GatewayClientRequestError({
        code: "UNAVAILABLE",
        message: "session history is unavailable",
        retryable: false,
      }),
    );
    await switchLoad;
    expect(state.historyLoaded).toBe(false);
    expect(onHistoryStateChange.mock.calls).toEqual([["loading"], ["loading"], ["unavailable"]]);
  });

  it("ignores stale session info after switching away and back to the same key", async () => {
    const firstHistoryA = createDeferred<unknown>();
    const historyB = createDeferred<unknown>();
    const secondHistoryA = createDeferred<unknown>();
    const firstSessionInfoA = createDeferred<TuiSessionDescription>();
    const loadHistory = vi
      .fn()
      .mockImplementationOnce(() => firstHistoryA.promise)
      .mockImplementationOnce(() => historyB.promise)
      .mockImplementationOnce(() => secondHistoryA.promise);
    const describeSession = vi.fn(() => firstSessionInfoA.promise);
    const { state, setSession } = createHarness({
      state: { currentSessionKey: "agent:main:home" },
      backend: { describeSession, loadHistory },
    });

    const firstSwitchA = setSession("agent:main:A");
    firstHistoryA.resolve({ sessionId: "session-a-old", messages: [] });
    await vi.waitFor(() => expect(describeSession).toHaveBeenCalledTimes(1));

    const switchB = setSession("agent:main:B");
    historyB.resolve({
      sessionInfo: { key: "agent:main:B", sessionId: "session-b", updatedAt: 20 },
      messages: [],
    });
    await switchB;

    const secondSwitchA = setSession("agent:main:A");
    secondHistoryA.resolve({
      sessionInfo: {
        key: "agent:main:A",
        sessionId: "session-a-new",
        model: "new-model",
        updatedAt: 30,
      },
      messages: [],
    });
    await secondSwitchA;

    firstSessionInfoA.resolve(
      description({
        key: "agent:main:A",
        sessionId: "session-a-old",
        model: "old-model",
        updatedAt: 10,
      }),
    );
    await firstSwitchA;

    expect(state).toMatchObject({
      currentSessionKey: "agent:main:A",
      currentSessionId: "session-a-new",
      sessionInfo: { model: "new-model" },
    });
  });

  it("adopts a reset mutation's replacement key without reloading gateway history", () => {
    const loadHistory = mockHistory();
    const { state, applySessionMutationResult, addSystem, clearAll } = createHarness({
      mockChatMethods: ["addSystem", "clearAll"],
      backend: { loadHistory },
      state: {
        currentSessionKey: "old",
        currentSessionId: "old-session",
        sessionInfo: {
          model: "old-model",
          modelProvider: "old-provider",
        },
      },
    });

    const applied = applySessionMutationResult({
      ok: true,
      key: "agent:main:new",
      entry: {
        sessionId: "new-session",
        model: "new-model",
        modelProvider: "openai",
        updatedAt: 123,
      },
    });

    expect(applied).toBe(true);
    expect(loadHistory).not.toHaveBeenCalled();
    expect(state).toMatchObject({
      currentSessionKey: "agent:main:new",
      currentSessionId: "new-session",
      sessionInfo: { model: "new-model", modelProvider: "openai", updatedAt: 123 },
      historyLoaded: true,
    });
    expect(clearAll).toHaveBeenCalled();
    expect(addSystem).toHaveBeenCalledWith("session agent:main:new");
  });

  it.each(["none", "before adoption", "during refresh", "after acknowledgement"])(
    "keeps the reset acknowledgement with a notification %s",
    async (notification) => {
      const entry = { sessionId: "same-session", updatedAt: 20, totalTokens: 0 };
      const result = { ok: true, key: mainSession.key, entry };
      const refreshStarted = createDeferred();
      const refreshResult = createDeferred<TuiSessionDescription>();
      const resetResponse = createDeferred<typeof result>();
      const h = createHarness({
        mockChatMethods: [],
        state: {
          currentSessionId: "same-session",
          sessionGeneration: 4,
          historyLoaded: true,
          sessionInfo: { updatedAt: 10, totalTokens: 42 },
        },
        backend: {
          resetSession: vi.fn(() => resetResponse.promise),
          describeSession: vi.fn(() => {
            refreshStarted.resolve();
            return refreshResult.promise;
          }),
          loadHistory: vi.fn(async () => ({
            messages: [],
            sessionInfo: { key: result.key, ...entry },
          })),
        },
      });
      const { state, chatLog } = h;
      chatLog.addUser("before reset");
      const setActivityStatus = (text: string) => {
        state.activityStatus = text;
      };
      const commands = h.commands({ setActivityStatus });
      const histories: Array<Promise<TuiHistoryLoadResult>> = [];
      const events = h.events({
        setActivityStatus,
        confirmSessionReset: (source) => {
          if (source !== "drain") {
            return false;
          }
          commands.showSessionReset();
          return true;
        },
        updateFooter: vi.fn(),
        loadHistory: () => {
          const history = h.loadHistory();
          histories.push(history);
          return history;
        },
        refreshSessionInfo: h.refreshSessionInfo,
      });
      const notify = () =>
        events.handleSessionsChangedEvent({
          sessionKey: result.key,
          agentId: "main",
          reason: "reset",
          ...entry,
        });
      try {
        const resetting = commands.handleCommand("/reset");
        resetResponse.resolve(result);
        if (notification === "before adoption") {
          notify();
        } else {
          await refreshStarted.promise;
          if (notification === "during refresh") {
            notify();
          }
        }
        refreshResult.resolve(description({ key: result.key, ...entry }));
        await resetting;
        if (notification === "after acknowledgement") {
          notify();
        }
        await Promise.all(histories);
        await vi.waitFor(() => {
          const rendered = renderChat(chatLog);
          expect(rendered).not.toContain("before reset");
          expect(rendered.match(/session agent:main:main reset/g)).toHaveLength(1);
        });
        expect(commands.resolveMessageAdmission("after reset")).toEqual({ status: "allowed" });
      } finally {
        events.dispose();
      }
    },
  );

  it.each(["local", "external"])(
    "fences pre-reset history and session-info after a %s reset",
    async (source) => {
      const history = createDeferred<unknown>();
      const sessionInfo = createDeferred<TuiSessionDescription>();
      const loadHistory = vi.fn(() => history.promise);
      const describeSession = vi.fn(() => sessionInfo.promise);
      const {
        state,
        addUser,
        cancelHistoryLoad,
        addSystem,
        clearAll,
        applySessionMutationResult,
        loadHistory: readHistory,
        refreshSessionInfo,
      } = createHarness({
        mockChatMethods: historyChatMocks,
        backend: { loadHistory, describeSession },
        state: {
          currentSessionId: "session-before-reset",
          sessionGeneration: 4,
          sessionInfo: {
            model: "model-before-reset",
            ...(source === "local" ? { updatedAt: 10 } : {}),
          },
        },
      });

      const staleHistory = readHistory();
      const staleSessionInfo = refreshSessionInfo();
      await vi.waitFor(() => {
        expect(loadHistory).toHaveBeenCalledOnce();
        expect(describeSession).toHaveBeenCalledOnce();
      });

      const replacement = {
        sessionId: "session-after-reset",
        model: "model-after-reset",
        updatedAt: 20,
      };
      if (source === "local") {
        expect(
          applySessionMutationResult({ ok: true, key: mainSession.key, entry: replacement }),
        ).toBe(true);
      } else {
        Object.assign(state, {
          sessionGeneration: 5,
          currentSessionId: replacement.sessionId,
          sessionInfo: { model: replacement.model },
        });
      }

      history.resolve({
        sessionInfo: {
          key: "agent:main:main",
          sessionId: "session-before-reset",
          model: "stale-history-model",
          ...(source === "local" ? { updatedAt: 10 } : {}),
        },
        messages: [{ role: "user", content: "before reset" }],
      });
      sessionInfo.resolve(
        description({
          key: mainSession.key,
          sessionId: "session-before-reset",
          model: "stale-session-info-model",
          updatedAt: 10,
        }),
      );

      await expect(staleHistory).resolves.toEqual({ loaded: false, superseded: true });
      await staleSessionInfo;

      expect(state).toMatchObject({
        sessionGeneration: 5,
        currentSessionId: "session-after-reset",
        sessionInfo: { model: "model-after-reset" },
      });
      expect(addUser).not.toHaveBeenCalled();
      expect(clearAll).toHaveBeenCalledTimes(source === "local" ? 1 : 0);
      if (source === "external") {
        expect(addSystem).not.toHaveBeenCalled();
      }
      cancelHistoryLoad();
    },
  );

  it("discards an in-flight description error after an external same-key reset", async () => {
    const result = createDeferred<TuiSessionDescription>();
    const h = createHarness({
      mockChatMethods: ["addSystem"],
      backend: { describeSession: vi.fn(() => result.promise) },
      state: {
        currentSessionId: "session-before-reset",
        sessionGeneration: 4,
        sessionInfo: { model: "model-before-reset", updatedAt: 10 },
      },
    });
    const stale = h.refreshSessionInfo();
    Object.assign(h.state, {
      sessionGeneration: 5,
      currentSessionId: "session-after-reset",
      sessionInfo: { model: "model-after-reset", updatedAt: 20 },
    });
    result.reject(new Error("private previous-session details"));
    await stale;
    expect(h.addSystem).not.toHaveBeenCalled();
    expect(h.state).toMatchObject({
      currentSessionId: "session-after-reset",
      sessionInfo: { model: "model-after-reset" },
    });
  });

  it.each([
    {
      reason: "another selection",
      result: {
        ok: true,
        key: "agent:main:previous",
        entry: {
          sessionId: "stale-reset-session",
          model: "stale-model",
          modelProvider: "anthropic",
        },
      },
      requestSelection: { sessionKey: "agent:main:previous", agentId: "main" },
      historyLoaded: true,
    },
    {
      reason: "no replacement entry",
      result: { ok: true },
      requestSelection: undefined,
      historyLoaded: false,
    },
  ])(
    "does not fast-clear a reset result with $reason",
    ({ result, requestSelection, historyLoaded }) => {
      const { state, applySessionMutationResult, clearAll, addSystem, updateHeader } =
        createHarness({
          mockChatMethods: ["addSystem", "clearAll"],
          state: {
            currentSessionKey: "agent:main:current",
            currentSessionId: "current-session",
            historyLoaded,
            sessionInfo: { model: "current-model", modelProvider: "openai" },
          },
        });

      const applied = applySessionMutationResult(result, requestSelection);

      expect(applied).toBe(false);
      expect(state).toMatchObject({
        currentSessionKey: "agent:main:current",
        currentSessionId: "current-session",
        sessionInfo: { model: "current-model" },
        historyLoaded,
      });
      expectCalls(0, clearAll, addSystem, updateHeader);
    },
  );

  it("remembers the selected session after history loads", async () => {
    const describeSession = vi.fn().mockResolvedValue(description(mainSession));
    const loadHistory = mockHistory([], { sessionId: "session-main" });
    const {
      state,
      loadHistory: runLoadHistory,
      rememberSessionKey,
    } = createHarness({
      backend: { describeSession, loadHistory },
      state: { currentSessionKey: "main" },
    });

    await runLoadHistory();

    expect(state).toMatchObject({
      currentSessionId: "session-main",
      currentSessionKey: mainSession.key,
    });
    expect(rememberSessionKey).toHaveBeenCalledWith("agent:main:main");
  });

  it.each([
    ["interrupted", { status: "killed", abortedLastRun: true }, { state: "interrupted" }],
    [
      "failed",
      { status: "failed", lastRunError: "provider failed" },
      { state: "failed", errorMessage: "provider failed" },
    ],
  ] as const)("projects a closed %s history outcome", async (_name, sessionInfo, runOutcome) => {
    const { loadHistory } = createHarness({
      backend: {
        describeSession: vi.fn(),
        loadHistory: mockHistory([], { sessionId: "session-main", sessionInfo }),
      },
    });

    await expect(loadHistory()).resolves.toEqual({ loaded: true, runOutcome });
  });

  it.each([
    { verboseLevel: "off", showsTool: false, showsOutput: false },
    { verboseLevel: "on", showsTool: true, showsOutput: false },
    { verboseLevel: "full", showsTool: true, showsOutput: true },
  ] as const)(
    "preserves $verboseLevel tool-output visibility when rebuilding history",
    async ({ verboseLevel, showsTool, showsOutput }) => {
      const privateOutput = "TUI_PRIVATE_TOOL_OUTPUT";
      const { chatLog, loadHistory } = selectHistoryHarness(
        [
          {
            role: "toolResult",
            toolCallId: "tool-private",
            toolName: "read_file",
            content: [{ type: "text", text: privateOutput }],
            details: { accessToken: "TUI_PRIVATE_TOOL_DETAILS" },
          },
        ],
        { verboseLevel },
        { sessionInfo: { verboseLevel } },
      );
      const startTool = vi.spyOn(chatLog, "startTool");

      await loadHistory();

      expect(startTool).toHaveBeenCalledTimes(showsTool ? 1 : 0);
      expect(renderChat(chatLog).includes(privateOutput)).toBe(showsOutput);
    },
  );

  it("keeps a side answer when showing thinking but clears it on reload", async () => {
    const { chatLog, loadHistory, state } = selectHistoryHarness([
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "I checked the hours." },
          { type: "text", text: "The trail opens at sunrise." },
        ],
      },
    ]);
    await loadHistory();
    chatLog.showBtw({ question: "How long is the loop?", text: "The loop is three miles." });
    expect(renderChat(chatLog)).toContain("The loop is three miles.");
    expect(renderChat(chatLog)).not.toContain("I checked the hours.");

    state.showThinking = true;
    await loadHistory({ preserveBtw: true });
    expect(renderChat(chatLog)).toContain("I checked the hours.");
    expect(renderChat(chatLog)).toContain("The trail opens at sunrise.");
    expect(renderChat(chatLog)).toContain("The loop is three miles.");

    await loadHistory();
    expect(renderChat(chatLog)).not.toContain("The loop is three miles.");
  });

  it("restores attachment-only assistant rows from history without exposing references", async () => {
    const loadHistory = mockHistory(
      [
        { role: "assistant", content: [{ type: "image", data: "secret-image" }] },
        {
          role: "assistant",
          content: [{ type: "audio", source: { type: "url", url: "file:///private/audio.mp3" } }],
        },
        { role: "assistant", content: [{ type: "video", url: "file:///private/video.mp4" }] },
        { role: "assistant", content: [{ type: "file", url: "file:///etc/passwd" }] },
      ],
      { sessionId: "session-main" },
    );
    const { loadHistory: runLoadHistory, finalizeAssistant } = createHarness({
      mockChatMethods: ["addSystem", "finalizeAssistant", "clearAll"],
      backend: { describeSession: vi.fn(), loadHistory },
    });

    await runLoadHistory();

    expect(finalizeAssistant.mock.calls.map(([text]) => text)).toEqual([
      "Attached image",
      "Attached audio",
      "Attached video",
      "Attached file",
    ]);
  });

  it.each(["active", "accepted", "concurrent", "superseded"] as const)(
    "settles a delivered %s turn through real history reconciliation",
    async (phase) => {
      const runId = "run-delivered";
      const history = createDeferred<Awaited<ReturnType<TuiBackend["loadHistory"]>>>();
      const h = createHarness({
        mockChatMethods: [],
        backend: { loadHistory: vi.fn(() => history.promise) },
        context: (currentState) => ({
          setActivityStatus: (value) => {
            currentState.activityStatus = value;
          },
        }),
        state: {
          currentSessionId: "session-main",
          activeChatRunId: phase === "active" ? runId : null,
          pendingSubmit: phase === "active" ? null : acceptedSubmit(runId),
          activityStatus: "waiting",
        },
      });
      const { state, chatLog } = h;
      sendPendingUser(state, runId, "question");
      const handlers = h.events();

      handlers.handleSessionsChangedEvent({
        sessionKey: state.currentSessionKey,
        clientRunId: runId,
        runId: "runtime-run",
        phase: "end",
      });
      if (phase === "superseded") {
        state.pendingSubmit = acceptedSubmit("run-new");
      }
      history.resolve({
        sessionInfo: {
          key: state.currentSessionKey,
          sessionId: "session-main",
          activeRunIds: phase === "concurrent" ? ["run-other"] : [],
        },
        ...(phase === "concurrent"
          ? { inFlightRun: { runId: "run-other", text: "Still running" } }
          : {}),
        messages: [
          userMessage("question", "user", 1, { idempotencyKey: `${runId}:user` }),
          assistantMessage("Delivered reply"),
        ],
      });
      await nextEventLoopTurn();

      expect(state.activeChatRunId).toBe(phase === "concurrent" ? "run-other" : null);
      expect(getPendingSubmitAcceptedRunId(state)).toBe(phase === "superseded" ? "run-new" : null);
      expect(state.activityStatus).toBe(
        phase === "concurrent" ? "streaming" : phase === "superseded" ? "waiting" : "idle",
      );
      expect(renderChat(chatLog)).toContain("Delivered reply");
      handlers.dispose();
    },
  );

  it.each([
    { persistedRunId: "local-run", pendingRunId: null, pendingUsers: 0, copies: 1 },
    { persistedRunId: "remote-client-run", pendingRunId: "local-run", pendingUsers: 1, copies: 2 },
    { persistedRunId: undefined, pendingRunId: "local-run", pendingUsers: 1, copies: 1 },
    {
      input: { runId: "local-run", state: "pending", cancelled: true },
      pendingRunId: null,
      pendingUsers: 0,
      copies: 0,
    },
    {
      input: { runId: "local-run", state: "pending", queued: true },
      pendingRunId: "local-run",
      pendingUsers: 1,
      copies: 1,
    },
    {
      input: { runId: "local-run", state: "consumed", consumedByEventId: "outside-window" },
      pendingRunId: null,
      pendingUsers: 0,
      copies: 0,
    },
    {
      input: { runId: "other-run", state: "pending", cancelled: true },
      pendingRunId: "local-run",
      pendingUsers: 1,
      copies: 1,
    },
  ])(
    "reconciles a pending submit against $persistedRunId history and $input",
    async ({ persistedRunId, input, pendingRunId, pendingUsers, copies }) => {
      const { state, chatLog, loadHistory } = createHarness({
        chatLog: new ChatLog(40),
        state: {
          currentSessionId: persistedRunId ? "session-main" : null,
          pendingSubmit: acceptedSubmit("local-run", "continue"),
        },
        backend: {
          describeSession: vi.fn(),
          loadHistory: vi.fn<TuiBackend["loadHistory"]>(async ({ inputRunIds }) => ({
            sessionId: "session-main",
            ...(persistedRunId ? { sessionInfo: mainSession } : {}),
            inputReceipts: input && inputRunIds?.includes(input.runId) ? [input] : [],
            messages: persistedRunId
              ? [
                  {
                    role: "user",
                    content: "continue",
                    timestamp: Date.now(),
                    __openclaw: {
                      id: "persisted-pending-user",
                      idempotencyKey: `${persistedRunId}:user`,
                      runId: "execution-run",
                      seq: 1,
                    },
                  },
                ]
              : [],
          })),
        },
      });
      sendPendingUser(state, "local-run", "continue");

      await expect(loadHistory()).resolves.toMatchObject({ loaded: true });

      if (pendingRunId === null) {
        expect(state.pendingSubmit).toBeNull();
      }
      expect(getPendingSubmitAcceptedRunId(state)).toBe(pendingRunId);
      expect(getPendingSubmitDraft(state)).toEqual(
        pendingRunId ? { runId: pendingRunId, text: "continue" } : null,
      );
      expect(chatLog.countPendingUsers()).toBe(pendingUsers);
      expect(Array.from(renderChat(chatLog).matchAll(/continue/g))).toHaveLength(copies);
    },
  );
});

it.each([
  { role: "user", attachment: { kind: "document", url: "/invoice.pdf", label: "invoice.pdf" } },
  { role: "user", attachment: { kind: "audio", url: "/recording.ogg", label: "recording.ogg" } },
  {
    role: "user",
    attachment: { kind: "video", url: "/walkthrough.mp4", label: "walkthrough.mp4" },
  },
  {
    role: "user",
    media: [{ kind: "document", url: "/report.pdf", contentType: "application/pdf" }],
  },
])(
  "keeps attachment cues alongside $role text for $attachment $media",
  async ({ role, attachment, media }) => {
    const render = async (withText: boolean) => {
      const message = {
        role,
        timestamp: 1,
        content: [
          ...(withText ? [{ type: "text", text: "attachment-probe" }] : []),
          ...(attachment ? [{ type: "attachment", attachment }] : []),
        ],
        ...(media ? { __openclaw: { media } } : {}),
      };
      const h = selectHistoryHarness([message]);
      await h.loadHistory();
      return renderChat(h.chatLog);
    };
    expect(await render(false)).toContain("Attached file");
    const mixed = await render(true);
    expect(mixed).toContain("attachment-probe");
    expect(mixed).toContain("Attached file");
  },
);

it("keeps one sent file cue when history refreshes", async () => {
  const message = {
    role: "user",
    content: [
      { type: "text", text: "sent-caption" },
      { type: "attachment", attachment: { kind: "document", url: "/report.pdf" } },
    ],
    __openclaw: { id: "sent-file-message", seq: 1 },
  };
  const h = selectHistoryHarness([message], {}, { currentSessionId: "session-main" });
  h.events().handleSessionMessageEvent({
    sessionKey: mainSession.key,
    sessionId: "session-main",
    message,
  });
  for (const refresh of [false, true]) {
    if (refresh) {
      await h.loadHistory();
    }
    const text = renderChat(h.chatLog);
    expect(text.match(/sent-caption/g)).toHaveLength(1);
    expect(text.match(/Attached file/g)).toHaveLength(1);
  }
});

it("shows a saved failure in place once, even when the same run reconnects", async () => {
  const notice = {
    role: "custom",
    customType: "run-failed-before-reply",
    display: true,
    content: "Try again later.",
    __openclaw: { runId: "failed-run" },
  };
  const h = selectHistoryHarness(
    [
      { role: "user", content: "First" },
      notice,
      { ...notice, display: false, content: "Not for display", __openclaw: { runId: "hidden" } },
      { role: "user", content: "Second" },
    ],
    { status: "failed", lastRunError: "Another failure" },
  );
  const handlers = h.events();
  try {
    const loaded = await h.loadHistory();
    expect(loaded.loaded).toBe(true);
    const text = renderChat(h.chatLog);
    expect(text).toContain("run error: Try again later.");
    expect(text.indexOf("Try again later.")).toBeLessThan(text.indexOf("Second"));
    h.chatLog.clearTools();
    h.state.activeChatRunId = "failed-run";
    if (loaded.loaded) {
      handlers.reconnectStreamingWatchdog(loaded.runOutcome);
    }
    h.state.activeChatRunId = "failed-run";
    handlers.reconnectStreamingWatchdog({ state: "interrupted" });
    const reconnected = renderChat(h.chatLog);
    expect(reconnected.match(/run error:/g)).toHaveLength(1);
    expect(reconnected).not.toContain("Not for display");
    expect(reconnected).not.toContain("Another failure");
    expect(reconnected).not.toContain("run aborted");
  } finally {
    handlers.dispose();
  }
});

it.each([
  { first: true, auth: true },
  { first: false, auth: true },
  { first: true, auth: false },
  { first: false, auth: false },
])(
  "keeps distinct live advice with the public summary (history first: $first, auth: $auth)",
  async ({ first, auth }) => {
    const runId = "job:user";
    const detail = auth ? "/auth openai" : "Try in five minutes.";
    const h = selectHistoryHarness(
      [
        {
          role: "custom",
          customType: "run-failed-before-reply",
          display: true,
          openclawRunError: { runId, summary: "Check the provider." },
          content: "Generic failure",
          __openclaw: { runId },
        },
        { role: "user", content: "Next turn" },
      ],
      { modelProvider: "openai" },
      { sessionInfo: { modelProvider: "openai" } },
    );
    const handlers = h.events({ localMode: true });
    try {
      if (first) {
        await h.loadHistory();
      }
      handlers.handleChatEvent({
        runId,
        sessionKey: h.state.currentSessionKey,
        seq: 1,
        state: "error",
        errorMessage: auth
          ? "Authentication failed with an HTML 403 response from the provider. Re-authenticate and verify your provider account access."
          : detail,
      });
      if (!first) {
        await h.loadHistory();
      }
      const text = renderChat(h.chatLog);
      expect(text).toContain("Check the provider.");
      expect(text).not.toContain("Generic failure");
      expect(text.split(detail)).toHaveLength(2);
      expect(text.indexOf(detail)).toBeLessThan(text.indexOf("Next turn"));
    } finally {
      handlers.dispose();
    }
  },
);

it("keeps a late diagnostic visible when the saved row has left scrollback", async () => {
  const runId = "old-run";
  const h = selectHistoryHarness([
    {
      role: "custom",
      customType: "run-failed-before-reply",
      display: true,
      content: "Old failure",
      __openclaw: { runId },
    },
    ...Array.from({ length: 180 }, (_, i) => ({ role: "user", content: `Followup ${i}` })),
  ]);
  const handlers = h.events();
  try {
    await h.loadHistory();
    expect(renderChat(h.chatLog)).not.toContain("Old failure");
    handlers.handleChatEvent({
      runId,
      sessionKey: h.state.currentSessionKey,
      seq: 1,
      state: "error",
      errorMessage: "Late diagnostic",
    });
    expect(renderChat(h.chatLog)).toContain("Late diagnostic");
  } finally {
    handlers.dispose();
  }
});
