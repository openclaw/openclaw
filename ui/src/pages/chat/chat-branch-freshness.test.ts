import { createEffect, createMemo, createRoot, flush } from "@solidjs/signals";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { SessionBranch } from "../../api/types.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { projectChatFields } from "./chat-field-projection.ts";
import {
  displayedChatSessionBranches,
  chatBranchesScopeKey,
  getChatBranchesQueryState,
  invalidateChatBranches,
  loadChatBranches,
  refreshChatBranches,
  retireChatBranchRequests,
} from "./chat-history-branches.ts";
import { chatHistoryRequests } from "./chat-history-state.ts";
import { applyChatAgentsList, loadChatHistory } from "./chat-history.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { handlePageGatewayEvent } from "./chat-state-events.test-support.ts";
import type { ChatPageHost } from "./chat-state-host.ts";

function branch(leafEntryId = "original-reply", active = false): SessionBranch {
  return { leafEntryId, headline: "Original reply", messageCount: 2, active };
}

function chatEvent(state: ChatPageHost, payload: Record<string, unknown>) {
  handlePageGatewayEvent(state, {
    type: "event",
    event: "chat",
    payload: { sessionKey: state.sessionKey, runId: "replacement-run", ...payload },
  });
}

function persistedMessage(
  state: ChatPageHost,
  role: string,
  messageId = "replacement-reply",
  messageSeq = 4,
  presented?: () => boolean,
) {
  handlePageGatewayEvent(
    state,
    {
      type: "event",
      event: "session.message",
      payload: {
        sessionKey: state.sessionKey,
        hasActiveRun: false,
        messageId,
        messageSeq,
        message: { role, content: role === "user" ? "Replacement prompt" : "Replacement reply" },
      },
    },
    presented,
  );
}

describe("chat branch freshness", () => {
  it.each([false, true])(
    "separates opaque Matrix thread branch scopes, pending=%s",
    async (pending) => {
      const from = "agent:main:matrix:direct:peer:thread:$Ab";
      const to = "agent:main:matrix:direct:peer:thread:$ab";
      const state = makeChatHost({ sessionKey: from, client: createTestGatewayClient(vi.fn()) });
      const first = createDeferred<SessionBranch[]>();
      const oldRows = [branch("first-thread", true)];
      const newRows = [branch("second-thread", true)];
      const list = vi
        .spyOn(state.sessions, "listBranches")
        .mockReturnValueOnce(pending ? first.promise : Promise.resolve(oldRows))
        .mockResolvedValue(newRows);
      const initial = loadChatBranches(state);
      if (!pending) {
        await initial;
      }
      const scope = chatBranchesScopeKey(state);
      state.sessionKey = "AGENT:MAIN:MATRIX:DIRECT:PEER:THREAD:$Ab";
      expect(chatBranchesScopeKey(state)).toBe(scope);
      const joined = loadChatBranches(state);
      expect(list).toHaveBeenCalledOnce();
      state.sessionKey = "  AGENT:MAIN:MATRIX:DIRECT:PEER:THREAD:$Ab  ";
      expect(chatBranchesScopeKey(state)).toBe(scope);
      const whitespaceJoined = loadChatBranches(state);
      expect(list).toHaveBeenCalledOnce();

      state.sessionKey = to;
      expect(chatBranchesScopeKey(state)).not.toBe(scope);
      expect(displayedChatSessionBranches(state)).toEqual([]);
      expect(getChatBranchesQueryState(state).status).toBe("idle");
      await refreshChatBranches(state);
      expect(list).toHaveBeenCalledOnce();
      await loadChatBranches(state);
      expect(list.mock.calls).toEqual([
        [from, {}],
        [to, {}],
      ]);
      first.resolve(oldRows);
      await Promise.all([initial, joined, whitespaceJoined]);
      expect(displayedChatSessionBranches(state)).toEqual(newRows);
      expect(getChatBranchesQueryState(state).status).toBe("ready");
    },
  );

  it.each([false, true])(
    "retires a bare-key default owner with an old pending read=%s",
    async (pending) => {
      const client = createTestGatewayClient(vi.fn());
      const state = makeChatHost({ sessionKey: "foo", client });
      const roster: NonNullable<ChatPageHost["agentsList"]> = {
        defaultId: "first",
        mainKey: "main",
        scope: "per-sender",
        agents: [{ id: "first" }, { id: "second" }, { id: "research" }],
      };
      applyChatAgentsList(state, roster, client);
      state.assistantAgentId = "research";
      const oldRows = [branch("first-owner", true)];
      const newRows = [branch("second-owner", true)];
      const first = createDeferred<SessionBranch[]>();
      const list = vi
        .spyOn(state.sessions, "listBranches")
        .mockReturnValueOnce(pending ? first.promise : Promise.resolve(oldRows))
        .mockResolvedValue(newRows);
      const initial = loadChatBranches(state);
      if (!pending) {
        await initial;
      }
      const scope = chatBranchesScopeKey(state);
      const epoch = state.connectionEpoch;
      state.assistantAgentId = "second";
      expect(chatBranchesScopeKey(state)).toBe(scope);
      const sameOwner = loadChatBranches(state);
      expect(list).toHaveBeenCalledOnce();

      applyChatAgentsList(state, { ...roster, defaultId: "second" }, client);
      expect(state.connectionEpoch).toBe(epoch);
      expect(chatBranchesScopeKey(state)).not.toBe(scope);
      expect(getChatBranchesQueryState(state).status).toBe("idle");
      expect(displayedChatSessionBranches(state)).toEqual([]);
      await refreshChatBranches(state);
      expect(list).toHaveBeenCalledOnce();
      await loadChatBranches(state);
      expect(list).toHaveBeenCalledTimes(2);
      expect(list).toHaveBeenLastCalledWith("foo", {});
      first.resolve(oldRows);
      await Promise.all([initial, sameOwner]);
      expect(displayedChatSessionBranches(state)).toEqual(newRows);
      expect(getChatBranchesQueryState(state).status).toBe("ready");
    },
  );

  it.each([false, true])(
    "reuses branch demand across configured-global aliases, pending=%s",
    async (pending) => {
      const state = makeChatHost({ sessionKey: "main", client: createTestGatewayClient(vi.fn()) });
      state.agentsList = { defaultId: "first", mainKey: "home", scope: "global", agents: [] };
      state.assistantAgentId = "first";
      const rows = [branch("global", true)];
      const first = createDeferred<SessionBranch[]>();
      const list = vi
        .spyOn(state.sessions, "listBranches")
        .mockReturnValueOnce(pending ? first.promise : Promise.resolve(rows))
        .mockResolvedValue(rows);
      const initial = loadChatBranches(state);
      if (!pending) {
        await initial;
      }
      const scope = chatBranchesScopeKey(state);
      state.sessionKey = "global";
      expect(chatBranchesScopeKey(state)).toBe(scope);
      const joined = loadChatBranches(state);
      expect(list).toHaveBeenCalledOnce();
      first.resolve(rows);
      await Promise.all([initial, joined]);
      expect(displayedChatSessionBranches(state)).toEqual(rows);
    },
  );

  it.each([false, true])(
    "separates per-sender global from main with an old pending read=%s",
    async (pending) => {
      const first = createDeferred<SessionBranch[]>();
      const state = makeChatHost({ sessionKey: "main", client: createTestGatewayClient(vi.fn()) });
      state.agentsList = { defaultId: "first", mainKey: "main", scope: "per-sender", agents: [] };
      state.assistantAgentId = "first";
      const mainRows = [branch("main", true)];
      const globalRows = [branch("global", true)];
      const list = vi
        .spyOn(state.sessions, "listBranches")
        .mockReturnValueOnce(pending ? first.promise : Promise.resolve(mainRows))
        .mockResolvedValue(globalRows);
      const initial = loadChatBranches(state);
      if (!pending) {
        await initial;
      }
      const mainScope = chatBranchesScopeKey(state);
      state.sessionKey = "global";
      expect(chatBranchesScopeKey(state)).not.toBe(mainScope);
      expect(displayedChatSessionBranches(state)).toEqual([]);
      expect(getChatBranchesQueryState(state).status).toBe("idle");
      await refreshChatBranches(state);
      expect(list).toHaveBeenCalledOnce();
      await loadChatBranches(state);
      expect(list).toHaveBeenCalledTimes(2);
      expect(list).toHaveBeenLastCalledWith("global", { agentId: "first" });
      first.resolve(mainRows);
      await initial;
      expect(displayedChatSessionBranches(state)).toEqual(globalRows);
    },
  );

  it.each(["ready", "error"] as const)(
    "reuses a %s receipt for passive hydration while mutations and Retry refresh",
    async (status) => {
      const listBranches = vi.fn().mockResolvedValue({ branches: [branch("current", true)] });
      if (status === "error") {
        listBranches.mockRejectedValueOnce(new Error("Unavailable"));
      }
      const state = makeChatHost({
        requestHandlers: { "sessions.branches.list": listBranches },
      });
      await loadChatBranches(state);
      expect(getChatBranchesQueryState(state).status).toBe(status);
      await refreshChatBranches(state, { ifStale: true });
      expect(listBranches).toHaveBeenCalledOnce();
      await loadChatBranches(state, { retry: true });
      expect(listBranches).toHaveBeenCalledTimes(2);
      await refreshChatBranches(state);
      expect(listBranches).toHaveBeenCalledTimes(3);
      invalidateChatBranches(state);
      await refreshChatBranches(state, { ifStale: true });
      expect(listBranches).toHaveBeenCalledTimes(4);
    },
  );

  it.each([
    ["invalidation", invalidateChatBranches],
    ["retirement", retireChatBranchRequests],
  ] as const)("shares an initial branch read until %s retires it", async (_reason, retire) => {
    const first = createDeferred<{ branches: SessionBranch[] }>();
    const replacement = createDeferred<{ branches: SessionBranch[] }>();
    const listBranches = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(replacement.promise);
    const state = makeChatHost({
      sessionKey: "agent:main:main",
      connectionEpoch: 1,
      requestHandlers: { "sessions.branches.list": listBranches },
    });
    const initial = loadChatBranches(state);
    const joined = loadChatBranches(state);
    expect(listBranches).toHaveBeenCalledOnce();

    retire(state);
    const refreshed = loadChatBranches(state);
    const refreshedJoin = loadChatBranches(state);
    expect(listBranches).toHaveBeenCalledTimes(2);
    const current = { ...branch("current", true), headline: "Current reply" };
    replacement.resolve({ branches: [current] });
    await Promise.all([refreshed, refreshedJoin]);
    first.resolve({ branches: [] });
    await Promise.all([initial, joined]);
    expect(state.chatBranches).toEqual([current]);
    expect(displayedChatSessionBranches(state)).toEqual([current]);
    expect(getChatBranchesQueryState(state).status).toBe("ready");
  });

  it("keeps the replacement branch read pending when a retired read rejects", async () => {
    const { state } = createSessionEventState();
    const retired = createDeferred<SessionBranch[]>();
    const current = createDeferred<SessionBranch[]>();
    vi.mocked(state.sessions.listBranches)
      .mockReturnValueOnce(retired.promise)
      .mockReturnValueOnce(current.promise);
    const first = loadChatBranches(state);
    retireChatBranchRequests(state);
    const replacement = loadChatBranches(state);

    retired.reject(new Error("Retired branch read"));
    await first;
    expect(getChatBranchesQueryState(state).status).toBe("loading");
    const joined = loadChatBranches(state);
    expect(state.sessions.listBranches).toHaveBeenCalledTimes(2);
    const rows = [branch("current", true)];
    current.resolve(rows);
    await Promise.all([replacement, joined]);
    expect(displayedChatSessionBranches(state)).toEqual(rows);
    expect(getChatBranchesQueryState(state).status).toBe("ready");
  });

  function createSessionEventState(branches?: SessionBranch[]) {
    const request = vi.fn().mockResolvedValue({
      messages: [],
      sessionId: "selected-session",
      thinkingLevel: null,
    });
    const host = makeChatHost({
      client: createTestGatewayClient(request),
      connectionEpoch: 1,
      sessionKey: "agent:main:main",
    });
    vi.spyOn(host.sessions, "refresh").mockResolvedValue(undefined);
    vi.spyOn(host.sessions, "listBranches").mockResolvedValue([]);
    const state = Object.assign(host, {
      chatBranches: branches ?? [],
      currentSessionId: "selected-session",
      chatMessagesBySession: new Map(),
    }) as unknown as ChatPageHost;
    return { request, state };
  }

  function observeBranchMenu(state: ChatPageHost) {
    const published: SessionBranch[][] = [];
    const dispose = createRoot((stop) => {
      projectChatFields(state, ["chatBranches", "client"]);
      projectChatFields(chatHistoryRequests(state), ["branchDataScope"]);
      const branches = createMemo(() => displayedChatSessionBranches(state));
      createEffect(branches, (rows) => {
        published.push(rows);
      });
      return stop;
    });
    onTestFinished(dispose);
    flush();
    return published;
  }

  it("keeps unchanged and failed branch reads idle, then publishes recovered branch changes", async () => {
    const original = branch("original-reply", true);
    const { state } = createSessionEventState([original]);
    const listBranches = vi
      .mocked(state.sessions.listBranches)
      .mockResolvedValueOnce([{ ...original }])
      .mockRejectedValueOnce(new Error("Branch read failed"));
    await loadChatBranches(state);
    const published = observeBranchMenu(state);
    flush();
    expect(published).toEqual([[original]]);
    invalidateChatBranches(state);
    await loadChatBranches(state, { retry: true });
    flush();
    expect(state.chatBranches).toEqual([original]);
    expect(getChatBranchesQueryState(state).status).toBe("error");
    expect(published).toEqual([[original]]);

    const recovered = { ...original, headline: "Recovered reply", messageCount: 3 };
    listBranches.mockResolvedValueOnce([recovered]);
    await loadChatBranches(state, { retry: true });
    flush();
    expect(state.chatBranches).toEqual([recovered]);
    expect(getChatBranchesQueryState(state).status).toBe("ready");
    expect(published).toEqual([[original], [recovered]]);
  });

  it("publishes accepted client ownership even when branch rows do not change", async () => {
    const original = branch("unchanged", true);
    const { state } = createSessionEventState([original]);
    vi.mocked(state.sessions.listBranches).mockResolvedValue([original]);
    await loadChatBranches(state);
    const retainedRows = state.chatBranches;
    const published = observeBranchMenu(state);
    expect(published).toEqual([[original]]);

    state.client = createTestGatewayClient(vi.fn());
    flush();
    expect(published).toEqual([[original], []]);
    await loadChatBranches(state);
    flush();
    expect(state.chatBranches).toBe(retainedRows);
    expect(published).toEqual([[original], [], [original]]);
  });

  it.each([
    { role: "assistant", historyPending: false },
    { role: "toolResult", historyPending: false },
    { role: "assistant", historyPending: true },
  ])(
    "refreshes branches after persisted $role (history pending: $historyPending)",
    async ({ role, historyPending }) => {
      const original = branch();
      const replacement = { ...branch("replacement-reply", true), headline: "Replacement reply" };
      const { request, state } = createSessionEventState([original]);
      const listBranches = vi.mocked(state.sessions.listBranches).mockResolvedValueOnce([original]);
      await loadChatBranches(state);
      listBranches.mockClear().mockResolvedValue([replacement, original]);
      const history = createDeferred<{ messages: []; sessionId: string }>();
      let pending: ReturnType<typeof loadChatHistory> | undefined;
      if (historyPending) {
        request.mockReturnValueOnce(history.promise);
        pending = loadChatHistory(state);
      } else {
        await loadChatHistory(state);
        chatEvent(state, {
          state: "delta",
          deltaText: "Replacement",
          message: { role: "assistant", content: [{ type: "text", text: "Replacement" }] },
        });
        expect(state.chatStream).toBe("Replacement");
        expect(listBranches).not.toHaveBeenCalled();
        chatEvent(state, {
          state: role === "toolResult" ? "aborted" : "final",
          message: { role: "assistant", content: "Replacement reply" },
        });
      }
      persistedMessage(state, role);
      if (historyPending) {
        history.resolve({ messages: [], sessionId: "selected-session" });
        await pending;
      }
      await vi.waitFor(() => expect(state.chatBranches).toEqual([replacement, original]));
      const reads = listBranches.mock.calls.length;
      await loadChatHistory(state);
      expect(listBranches).toHaveBeenCalledTimes(reads);
    },
  );

  it("retires a pre-append branch read and defers hidden-pane refresh until presentation", async () => {
    const original = branch();
    const replacement = { ...original, leafEntryId: "replacement", active: true };
    const { state } = createSessionEventState([original]);
    const stale = createDeferred<SessionBranch[]>();
    const listBranches = vi
      .mocked(state.sessions.listBranches)
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValue([replacement, original]);
    const pending = loadChatBranches(state);
    persistedMessage(state, "user", "replacement", 3, () => false);
    stale.resolve([original]);
    await pending;
    await loadChatHistory(state, { deferBranches: true });
    expect(listBranches).toHaveBeenCalledOnce();
    expect(state.chatBranches).toEqual([original]);
    expect(getChatBranchesQueryState(state).status).toBe("idle");
    await loadChatBranches(state);
    expect(state.chatBranches).toEqual([replacement, original]);
    expect(listBranches).toHaveBeenCalledTimes(2);
  });

  it("does not enumerate seeded branches on ordinary history, events, or reveal", async () => {
    const { state } = createSessionEventState([branch()]);
    await loadChatHistory(state);
    persistedMessage(state, "assistant");
    await loadChatHistory(state);
    await refreshChatBranches(state);
    expect(state.sessions.listBranches).not.toHaveBeenCalled();
    expect(getChatBranchesQueryState(state).status).toBe("idle");
    expect(displayedChatSessionBranches(state)).toEqual([]);
  });

  it("reuses explicit ready demand and refreshes it after hidden invalidation", async () => {
    const { state } = createSessionEventState();
    vi.mocked(state.sessions.listBranches).mockResolvedValue([branch()]);
    await loadChatBranches(state);
    await loadChatBranches(state);
    expect(state.sessions.listBranches).toHaveBeenCalledOnce();
    retireChatBranchRequests(state);
    invalidateChatBranches(state);
    await refreshChatBranches(state);
    expect(state.sessions.listBranches).toHaveBeenCalledTimes(2);
  });

  it("keeps offline rows but requires explicit demand for a new connection epoch", async () => {
    const { state } = createSessionEventState();
    const rows = [branch()];
    vi.mocked(state.sessions.listBranches).mockResolvedValue(rows);
    await loadChatBranches(state);
    state.connected = false;
    retireChatBranchRequests(state);
    expect(displayedChatSessionBranches(state)).toEqual(rows);
    state.connected = true;
    state.connectionEpoch += 1;
    await refreshChatBranches(state);
    expect(state.sessions.listBranches).toHaveBeenCalledOnce();
    expect(getChatBranchesQueryState(state).status).toBe("idle");
    await loadChatBranches(state);
    expect(state.sessions.listBranches).toHaveBeenCalledTimes(2);
  });

  it.each(["main", "global"])(
    "keeps %s branch rows with their actual agent and client",
    async (sessionKey) => {
      const { state } = createSessionEventState();
      state.sessionKey = sessionKey;
      state.settings.gatewayUrl = "ws://test.invalid";
      state.agentsList = { defaultId: "first", mainKey: "main", scope: "per-sender", agents: [] };
      state.assistantAgentId = "first";
      vi.mocked(state.sessions.listBranches).mockResolvedValue([branch()]);
      await loadChatBranches(state);
      expect(displayedChatSessionBranches(state)).toHaveLength(1);
      state.assistantAgentId = "second";
      if (sessionKey === "main") {
        expect(displayedChatSessionBranches(state)).toHaveLength(1);
        state.agentsList = { ...state.agentsList, defaultId: "second" };
      }
      expect(displayedChatSessionBranches(state)).toEqual([]);
      await refreshChatBranches(state);
      expect(state.sessions.listBranches).toHaveBeenCalledOnce();
      state.assistantAgentId = "first";
      state.agentsList = { ...state.agentsList, defaultId: "first" };
      state.client = createTestGatewayClient(vi.fn());
      expect(displayedChatSessionBranches(state)).toEqual([]);
      expect(getChatBranchesQueryState(state).status).toBe("idle");
      await refreshChatBranches(state);
      expect(state.sessions.listBranches).toHaveBeenCalledOnce();
    },
  );

  it.each(["main", "lobby"])(
    "keeps settled branch rows when %s resolves to its canonical default-agent key",
    async (alias) => {
      const { state } = createSessionEventState();
      state.agentsList = { defaultId: "first", mainKey: "lobby", scope: "per-sender", agents: [] };
      state.sessionKey = alias;
      const rows = [branch("current", true)];
      vi.mocked(state.sessions.listBranches).mockResolvedValue(rows);
      await loadChatBranches(state);
      const scope = chatBranchesScopeKey(state);

      state.sessionKey = "agent:first:main";
      expect(chatBranchesScopeKey(state)).toBe(scope);
      expect(getChatBranchesQueryState(state).status).toBe("ready");
      expect(displayedChatSessionBranches(state)).toEqual(rows);
      await loadChatBranches(state);
      expect(state.sessions.listBranches).toHaveBeenCalledOnce();
    },
  );

  it("fences a pending read when legacy recovery scope resolves and accepts renewed demand", async () => {
    const { state } = createSessionEventState();
    state.settings.gatewayUrl = "ws://test.invalid";
    const recovery = { scope: undefined as string | undefined };
    Object.defineProperty(state.client!, "recoveryScope", { get: () => recovery.scope });
    const pending = createDeferred<SessionBranch[]>();
    vi.mocked(state.sessions.listBranches)
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue([branch("current", true)]);
    const before = chatBranchesScopeKey(state);
    const first = loadChatBranches(state);
    recovery.scope = "resolved-account";
    expect(chatBranchesScopeKey(state)).not.toBe(before);
    expect(getChatBranchesQueryState(state).status).toBe("idle");
    await refreshChatBranches(state);
    expect(state.sessions.listBranches).toHaveBeenCalledOnce();
    pending.resolve([branch("stale", true)]);
    await first;
    expect(displayedChatSessionBranches(state)).toEqual([]);
    await loadChatBranches(state);
    expect(displayedChatSessionBranches(state)).toEqual([branch("current", true)]);
    expect(state.sessions.listBranches).toHaveBeenCalledTimes(2);
  });
});
