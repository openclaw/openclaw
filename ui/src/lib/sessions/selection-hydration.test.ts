// @vitest-environment node
import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "@openclaw/gateway-client/browser";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { createRequireRecord } from "../../../../test/helpers/record.js";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import {
  createAgentSelectionCapability,
  selectApplicationSession,
} from "../../app/agent-selection.ts";
import { makeBootRoster } from "../../app/bootstrap.test-support.ts";
import { createConnectionBootstrapCoordinator } from "../../app/connection-bootstrap.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayEventFrame } from "../../test-helpers/gateway-frames.test-support.ts";
import { sessionRequest } from "./hydration-family.test-support.ts";
import { createSessionCapability } from "./index.ts";
import {
  createGatewayHarness,
  createSubscriptionHydrationHarness,
  runningSessionsResult,
  sessionsResult,
} from "./session-capability.test-support.ts";

const requireRecord = createRequireRecord("object", "expected-label");
type Sessions = ReturnType<typeof createSubscriptionHydrationHarness>["sessions"];

function row(key: string, updatedAt = 1, fields: Partial<GatewaySessionRow> = {}) {
  return { key, kind: "direct" as const, updatedAt, ...fields };
}

function listRequest(
  list: (params?: Record<string, unknown>) => SessionsListResult | Promise<SessionsListResult>,
) {
  return sessionRequest({
    "sessions.subscribe": () => ({ subscribed: true }),
    "sessions.list": list,
  });
}

function writerHarness(archived = false, savedAgentId: string | null = null) {
  const result = sessionsResult(
    [row(`agent:writer:${archived ? "draft" : "dashboard:one"}`, 1, archived ? { archived } : {})],
    1,
  );
  const request = listRequest((params) =>
    params?.agentId === "writer" ? result : sessionsResult([], 1),
  );
  const h = createSubscriptionHydrationHarness(request, savedAgentId);
  onTestFinished(() => h.sessions.dispose());
  return { ...h, request, result };
}

function expectRoster(sessions: Sessions, agentId: string, result: SessionsListResult) {
  expect(sessions.state.agentId).toBe(agentId);
  expect(sessions.state.result?.sessions).toEqual(result.sessions);
}

function recordAgents(sessions: Sessions) {
  const agents: Array<string | null> = [];
  const stop = sessions.subscribe(({ result, agentId }) => {
    if (result) {
      agents.push(agentId);
    }
  });
  onTestFinished(stop);
  return agents;
}

describe("session selection hydration", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  it("drops a previous profile's admitted drawer read when the new profile is hidden", async () => {
    const old = createDeferred<SessionsListResult>();
    let reads = 0;
    const result = sessionsResult([row("agent:main:new-profile")]);
    const request = listRequest(() => (++reads === 1 ? old.promise : result));
    const client = createTestGatewayClient((method) => request(method));
    const h = createGatewayHarness(client, undefined, { selfUser: { id: "first" } });
    const sessions = createSessionCapability(
      h.gateway,
      { state: { selectedId: "main" }, subscribe: () => () => {} },
      { initialRosterVisible: false },
    );
    onTestFinished(() => sessions.dispose());
    h.publish(true);
    sessions.setNavigationRosterVisible(true);
    expect(reads).toBe(1);
    sessions.setNavigationRosterVisible(false);
    h.update({ selfUser: { id: "second" } });
    old.resolve(sessionsResult([row("agent:main:old-profile")]));
    await vi.advanceTimersByTimeAsync(0);
    expect(sessions.state.result).toBeNull();
    expect(sessions.presentation.result).toBeNull();
    sessions.setNavigationRosterVisible(true);
    await vi.advanceTimersByTimeAsync(0);
    expectRoster(sessions, "main", result);
    expect(reads).toBe(2);
  });
  it.each([
    { warm: false, opened: "after hello" },
    { warm: true, opened: "after hello" },
    { warm: false, opened: "offline" },
    { warm: true, opened: "offline" },
    { warm: false, opened: "cancelled offline" },
  ])(
    "admits one drawer read during a reconnect reply (previous roster: $warm, opened: $opened)",
    async ({ warm, opened }) => {
      const coordinator = createConnectionBootstrapCoordinator();
      const result = sessionsResult([row("agent:main:active")]);
      const read = vi.fn(() => result);
      const h = createSubscriptionHydrationHarness(listRequest(read), "main", {
        connectionBootstrap: coordinator,
        initialRosterVisible: warm,
      });
      onTestFinished(() => h.sessions.dispose());
      onTestFinished(() => coordinator.reset());
      onTestFinished(
        h.gateway.subscribe(({ client, phase }) =>
          coordinator.synchronize({ client, connected: phase === "connected" }),
        ),
      );
      h.connect();
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(Number(warm));
      h.disconnect();
      const open = () => {
        h.sessions.setNavigationRosterVisible(false);
        h.sessions.setNavigationRosterVisible(true);
      };
      if (opened !== "after hello") {
        open();
        if (opened === "cancelled offline") {
          h.sessions.setNavigationRosterVisible(false);
        }
      }
      const pane = {};
      const sessionKey = "agent:main:main";
      let run: string | undefined = "foreground";
      coordinator.setForegroundRoute(sessionKey);
      coordinator.setForegroundPane(pane, {
        sessionKey,
        client: h.client,
        ready: true,
        replyRunId: () => run,
      });
      coordinator.prioritizeReconnect(h.client);
      h.connect();
      await vi.advanceTimersByTimeAsync(0);
      if (opened !== "offline") {
        expect(read).toHaveBeenCalledTimes(Number(warm));
        open();
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(read).toHaveBeenCalledTimes(Number(warm) + 1);
      expectRoster(h.sessions, "main", result);
      run = undefined;
      coordinator.reconcileReply(pane);
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(Number(warm) + 1);
    },
  );
  it("only releases reconnect reads for the matching terminal session and run", async () => {
    const coordinator = createConnectionBootstrapCoordinator();
    const sessionKey = "agent:main:current";
    const read = vi.fn(() => sessionsResult([row(sessionKey)]));
    const h = createSubscriptionHydrationHarness(listRequest(read), "main", {
      connectionBootstrap: coordinator,
    });
    onTestFinished(() => h.sessions.dispose());
    onTestFinished(() => coordinator.reset());
    coordinator.setForegroundRoute(sessionKey);
    coordinator.setForegroundPane(
      {},
      {
        sessionKey,
        client: h.client,
        ready: true,
        replyRunId: () => "active",
      },
    );
    coordinator.prioritizeReconnect(h.client);
    coordinator.synchronize({ client: h.client, connected: true });
    h.connect();
    const terminal = {
      sessionKeys: [sessionKey],
      runId: "active",
      status: "done" as const,
      endedAt: 2,
    };
    h.sessions.reconcileRunTerminal({ ...terminal, sessionKeys: ["agent:main:other"] });
    h.sessions.reconcileRunTerminal({ ...terminal, runId: "another" });
    h.sessions.reconcileRunTerminal({ ...terminal, status: "queued" });
    h.sessions.reconcileRunTerminal({ ...terminal, status: "running" });
    await vi.advanceTimersByTimeAsync(0);
    expect(read).not.toHaveBeenCalled();
    h.sessions.reconcileRunTerminal(terminal);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledOnce();
  });
  it("rehydrates an observed archive without opening the navigation roster", async () => {
    const archived = row("agent:main:archived", 1, { archived: true });
    const reads: unknown[] = [];
    const request = listRequest((params) => {
      reads.push(params?.archived);
      return sessionsResult([archived]);
    });
    const h = createSubscriptionHydrationHarness(request, "main", { initialRosterVisible: false });
    onTestFinished(() => h.sessions.dispose());
    const scope = { agentId: "main", archivedFilter: "archived" } as const;
    onTestFinished(h.sessions.subscribeList(scope, () => {}));
    h.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toEqual([true]);
    h.disconnect();
    h.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toEqual([true, true]);
    expect(h.sessions.listSnapshot(scope).result?.sessions).toEqual([archived]);
    expect(h.sessions.state.result).toBeNull();
  });
  it("recovers observed archive membership when the drawer closes before reconnect admission", async () => {
    const coordinator = createConnectionBootstrapCoordinator();
    const archived = row("agent:main:archived", 1, { archived: true });
    const active = row("agent:main:active");
    const reads: unknown[] = [];
    const request = listRequest((params) => {
      reads.push(params?.archived);
      return sessionsResult(params?.archived ? [archived] : [active], reads.length);
    });
    const h = createSubscriptionHydrationHarness(request, "main", {
      connectionBootstrap: coordinator,
      initialRosterVisible: false,
    });
    onTestFinished(() => h.sessions.dispose());
    onTestFinished(() => coordinator.reset());
    onTestFinished(
      h.gateway.subscribe(({ client, phase }) =>
        coordinator.synchronize({ client, connected: phase === "connected" }),
      ),
    );
    const scope = { agentId: "main", archivedFilter: "archived" } as const;
    onTestFinished(h.sessions.subscribeList(scope, () => {}));
    h.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toEqual([true]);

    h.disconnect();
    h.sessions.setNavigationRosterVisible(true);
    coordinator.setForegroundRoute("agent:main:main");
    h.connect();
    h.sessions.setNavigationRosterVisible(false);
    coordinator.setForegroundPane(
      {},
      { sessionKey: "agent:main:main", client: h.client, ready: true },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toEqual([true, true]);
    expect(h.sessions.listSnapshot(scope).result).toMatchObject({ ts: 2, sessions: [archived] });
    expect(h.sessions.state.result).toBeNull();

    h.sessions.setNavigationRosterVisible(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toEqual([true, true, undefined]);
    expectRoster(h.sessions, "main", sessionsResult([active]));
  });
  it("parks hidden roster reads without retiring an in-flight window or an explicit consumer", async () => {
    const pending = createDeferred<SessionsListResult>();
    const agents: string[] = [];
    const request = listRequest((params) => {
      const agentId = params?.agentId;
      if (typeof agentId !== "string") {
        throw new Error("Session query has no agent owner");
      }
      agents.push(agentId);
      return agents.length === 1
        ? pending.promise
        : sessionsResult([row(`agent:${agentId}:active`)]);
    });
    const h = createSubscriptionHydrationHarness(request, "main", { initialRosterVisible: false });
    onTestFinished(() => h.sessions.dispose());
    h.connect();
    h.disconnect();
    h.connect();
    h.sessions.invalidate();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(agents).toEqual([]);
    h.sessions.setNavigationRosterVisible(true);
    h.sessions.setNavigationRosterVisible(false);
    h.sessions.setNavigationRosterVisible(true);
    expect(agents).toEqual(["main"]);
    h.sessions.setNavigationRosterVisible(false);
    h.selection.set("writer");
    pending.resolve(sessionsResult([row("agent:main:retired")]));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.sessions.state.result?.sessions ?? []).toEqual([]);
    expect(agents).toEqual(["main"]);
    const release = h.sessions.subscribeList({ agentId: "writer" }, () => {});
    await vi.advanceTimersByTimeAsync(0);
    expectRoster(h.sessions, "writer", sessionsResult([row("agent:writer:active")]));
    h.sessions.setNavigationRosterVisible(true);
    h.sessions.setNavigationRosterVisible(false);
    h.sessions.invalidate();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(agents).toEqual(["main", "writer", "writer"]);
    release();
    h.sessions.invalidate();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(agents).toHaveLength(3);
  });
  it.each([
    { finalAgent: "main" },
    { finalAgent: "research" },
    { finalAgent: "research", queuedExplicit: true },
    { finalAgent: "research", remembered: "before" },
    { finalAgent: "research", remembered: "after" },
    { finalAgent: "research", recover: true },
    { finalAgent: "research", direct: { append: true, offset: 1 } },
    { finalAgent: "research", direct: { backgroundHydrate: true } },
  ])(
    "retires a slow intermediate agent when automatic selection moves main to writer to $finalAgent (queued explicit: $queuedExplicit, observer recovery: $recover, remembered refresh: $remembered)",
    async ({ finalAgent, queuedExplicit, recover, direct, remembered }) => {
      const writer = createDeferred<SessionsListResult>();
      const subscription = createDeferred<{ subscribed: boolean }>();
      let subscriptions = 0;
      const result = (agentId: string, ts: number) =>
        sessionsResult([row(`agent:${agentId}:main`, ts)], ts);
      const reads: string[] = [];
      const client = createTestGatewayClient(
        sessionRequest({
          "sessions.subscribe": () =>
            ++subscriptions === 1 && recover ? subscription.promise : { subscribed: true },
          "sessions.list": (params) => {
            const agentId = requireRecord(params, "sessions.list params").agentId;
            if (typeof agentId !== "string") {
              throw new Error("Session query has no agent owner");
            }
            reads.push(agentId);
            return agentId === "writer" ? writer.promise : result(agentId, reads.length);
          },
        }),
      );
      const { gateway, publish, emitEvent } = createGatewayHarness(client);
      const selection = createAgentSelectionCapability(
        { ...gateway, connection: { gatewayUrl: "ws://gateway.example.test" } },
        {
          state: {
            agentsList: makeBootRoster({
              agents: ["main", "writer", "research"].map((id) => ({ id })),
            }),
          },
          subscribe: () => () => undefined,
        },
      );
      const coordinator = createConnectionBootstrapCoordinator();
      coordinator.synchronize({ client, connected: true });
      const automaticSelection = {
        get state() {
          return selection.state;
        },
        subscribe: selection.subscribe,
      };
      const sessions = createSessionCapability(gateway, automaticSelection, {
        connectionBootstrap: coordinator,
      });
      const publishedAgents = recordAgents(sessions);
      let superseded: Promise<void> | undefined;
      try {
        publish(true);
        await vi.advanceTimersByTimeAsync(0);
        expect(reads).toEqual(["main"]);
        selection.set("writer");
        await vi.advanceTimersByTimeAsync(0);
        expect(reads).toEqual(["main", "writer"]);
        if (queuedExplicit) {
          superseded = sessions.refresh({ agentId: "writer", force: true });
        }
        if (remembered === "before") {
          superseded = sessions.refreshReplacement().then(() => undefined);
        }
        coordinator.setForegroundRoute(`agent:${finalAgent}:main`);
        selection.set(finalAgent);
        expect(selection.state.selectedId).toBe(finalAgent);
        if (remembered === "after") {
          superseded = sessions.refreshReplacement().then(() => undefined);
        }
        emitEvent(gatewayEventFrame("sessions.changed", { agentId: "writer", reason: "create" }));
        await vi.advanceTimersByTimeAsync(5_000);
        if (recover) {
          subscription.resolve({ subscribed: false });
          await vi.advanceTimersByTimeAsync(1_000);
          expect(subscriptions).toBe(2);
        }
        writer.resolve(result("writer", 2));
        subscription.resolve({ subscribed: true });
        await vi.advanceTimersByTimeAsync(0);
        expect.soft(publishedAgents).not.toContain("writer");
        expect(reads).toEqual(["main", "writer"]);
        if (direct) {
          await sessions.refresh({ agentId: "writer", force: true, ...direct });
          expect(reads).toEqual(["main", "writer", "writer"]);
        }
        coordinator.setForegroundPane(
          {},
          { sessionKey: `agent:${finalAgent}:main`, client, ready: true },
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(reads).toEqual(["main", "writer", ...(direct ? ["writer"] : []), finalAgent]);
        expect(sessions.state).toMatchObject({
          agentId: finalAgent,
          result: { ts: direct ? 4 : 3, sessions: [{ key: `agent:${finalAgent}:main` }] },
        });
      } finally {
        writer.resolve(result("writer", 2));
        subscription.resolve({ subscribed: true });
        sessions.dispose();
        await superseded;
        selection.dispose();
        coordinator.reset();
      }
    },
  );

  it.each([
    { name: "different owners with the same SID", agentId: "writer", preview: undefined },
    { name: "the same owner and SID", agentId: "main", preview: undefined },
    { name: "a present Work preview", agentId: "writer", preview: "Work preview" },
  ])("keeps presentation with its owner across $name", async ({ agentId, preview }) => {
    const main: GatewaySessionRow = {
      key: "global",
      agentId: "main",
      sessionId: "00000000-0000-4000-8000-000000000101",
      kind: "global",
      derivedTitle: "Main conversation",
      lastMessagePreview: "Main preview",
      updatedAt: 10,
    };
    const { lastMessagePreview: _preview, derivedTitle: _title, ...mainFields } = main;
    const mainWithoutEnrichment = { ...mainFields, updatedAt: 20 };
    const incoming: GatewaySessionRow = {
      ...mainFields,
      agentId,
      derivedTitle: agentId === "main" ? "Main current title" : "Work current title",
      ...(preview === undefined ? {} : { lastMessagePreview: preview }),
      updatedAt: 30,
    };
    const replacement = createDeferred<SessionsListResult>();
    let replacing = false;
    const request = listRequest((params) => {
      if (params?.includeLastMessage) {
        expect(params.agentId).toBe("main");
        return sessionsResult([main], 10);
      }
      expect(params?.includeLastMessage).toBeUndefined();
      expect(params?.agentId).toBe(replacing ? agentId : "main");
      return replacing ? replacement.promise : sessionsResult([mainWithoutEnrichment], 20);
    });
    const { gateway, selection, sessions, connect } = createSubscriptionHydrationHarness(request);
    let sameOwnerRefresh: ReturnType<typeof sessions.refreshReplacement> | undefined;
    try {
      connect();
      await vi.advanceTimersByTimeAsync(0);
      expect(sessions.state.result?.sessions[0]?.lastMessagePreview).toBe(main.lastMessagePreview);

      await sessions.refresh({ agentId: "main", force: true });
      expect(sessions.state.result?.sessions[0]).toMatchObject({
        derivedTitle: main.derivedTitle,
        lastMessagePreview: main.lastMessagePreview,
      });
      const heldMain = sessions.state.result;
      replacing = true;
      if (agentId === "main") {
        sameOwnerRefresh = sessions.refreshReplacement();
      } else {
        selectApplicationSession({ selection, gateway, sessionKey: `agent:${agentId}:main` });
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(selection.state.selectedId).toBe(agentId);
      expect(sessions.state.result).toBe(heldMain);
      expect(sessions.state).toMatchObject({ loading: true, agentId: "main" });
      expect(request).toHaveBeenLastCalledWith(
        "sessions.list",
        expect.objectContaining({ agentId, includeGlobal: true, includeDerivedTitles: true }),
      );

      replacement.resolve(sessionsResult([incoming], 30));
      await vi.advanceTimersByTimeAsync(0);
      await sameOwnerRefresh;
      expect(sessions.state).toMatchObject({
        agentId,
        loading: false,
        result: { ts: 30, count: 1, sessions: [incoming] },
      });
      const current = sessions.state.result?.sessions[0];
      expect({ title: current?.derivedTitle, preview: current?.lastMessagePreview }).toEqual({
        title: incoming.derivedTitle,
        preview: preview ?? (agentId === "main" ? main.lastMessagePreview : undefined),
      });
    } finally {
      sessions.dispose();
      replacement.resolve(sessionsResult([incoming], 30));
      await vi.advanceTimersByTimeAsync(0);
      await sameOwnerRefresh;
    }
  });

  it("discards a delayed default-agent bootstrap after the route selects another agent", async () => {
    const bootstrap = createDeferred<SessionsListResult>();
    const writerList = createDeferred<SessionsListResult>();
    const writerResult = sessionsResult(
      [row("agent:writer:dashboard:one", 2), row("agent:writer:dashboard:two")],
      1,
    );
    const request = listRequest((params) =>
      params?.agentId === "writer" ? writerList.promise : bootstrap.promise,
    );
    const { gateway, selection, sessions, connect } = createSubscriptionHydrationHarness(request);
    const publishedAgents = recordAgents(sessions);
    try {
      connect();
      await vi.advanceTimersByTimeAsync(0);
      expect(request).toHaveBeenCalledWith(
        "sessions.subscribe",
        {},
        { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS, defaultTimeout: true },
      );
      expect(request).toHaveBeenCalledWith(
        "sessions.list",
        expect.objectContaining({ agentId: "main" }),
      );

      selectApplicationSession({ selection, gateway, sessionKey: "agent:writer:dashboard:one" });
      bootstrap.resolve(runningSessionsResult());
      await vi.advanceTimersByTimeAsync(0);

      expect(publishedAgents).toEqual([]);
      expect(sessions.state.result).toBeNull();
      expect(request).toHaveBeenCalledWith(
        "sessions.list",
        expect.objectContaining({ agentId: "writer" }),
      );
      writerList.resolve(writerResult);
      await vi.advanceTimersByTimeAsync(0);

      expectRoster(sessions, "writer", writerResult);
      expect(new Set(publishedAgents)).toEqual(new Set(["writer"]));
    } finally {
      sessions.dispose();
      bootstrap.resolve(runningSessionsResult());
      writerList.resolve(writerResult);
    }
  });

  it.each([false, true])("retains the writer roster across reconnect=%s", async (reconnect) => {
    const { gateway, selection, sessions, connect, disconnect, request, result } = writerHarness(
      reconnect,
      reconnect ? null : "writer",
    );
    const writerQuery = { agentId: "writer", search: "draft", archived: true, limit: 25 };
    if (!reconnect) {
      expect(gateway.snapshot.assistantAgentId).toBeNull();
      expect(selection.state.selectedId).toBe("writer");
    }
    connect();
    await vi.advanceTimersByTimeAsync(0);
    if (reconnect) {
      expect(sessions.state.agentId).toBe("main");
      await sessions.refresh({
        agentId: "main",
        search: "draft",
        archivedFilter: "archived",
        limit: 25,
        force: true,
      });
      disconnect();
      selection.set("writer");
      connect();
      await vi.advanceTimersByTimeAsync(0);
      expect(request).toHaveBeenLastCalledWith(
        "sessions.list",
        expect.objectContaining(writerQuery),
      );
    } else {
      expect(request).toHaveBeenCalledWith(
        "sessions.list",
        expect.objectContaining({ agentId: "writer" }),
      );
    }
    expectRoster(sessions, "writer", result);
    const requestsBeforeScopeChange = request.mock.calls.length;
    if (reconnect) {
      await sessions.refreshReplacement();
      expect(request).toHaveBeenLastCalledWith(
        "sessions.list",
        expect.objectContaining(writerQuery),
      );
    } else {
      selection.setScope(null);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(selection.state).toEqual({ selectedId: "writer", scopeId: null });
      expect(request).toHaveBeenCalledTimes(requestsBeforeScopeChange);
    }
    expectRoster(sessions, "writer", result);
  });
});
