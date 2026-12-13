// @vitest-environment node
import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "@openclaw/gateway-client/browser";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { createRequireRecord } from "../../../../test/helpers/record.js";
import { GatewayRequestError, type GatewayHelloOk } from "../../api/gateway.ts";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import {
  createAgentSelectionCapability,
  selectApplicationSession,
} from "../../app/agent-selection.ts";
import { makeBootRoster } from "../../app/bootstrap.test-support.ts";
import { createConnectionBootstrapCoordinator } from "../../app/connection-bootstrap.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { sessionRequest } from "./hydration-family.test-support.ts";
import { createSessionCapability } from "./index.ts";
import {
  createGatewayHarness,
  createSubscriptionHydrationHarness,
  runningSessionsResult,
  sessionsResult,
} from "./session-capability.test-support.ts";

const capableHello: GatewayHelloOk = {
  type: "hello-ok",
  protocol: 1,
  auth: { role: "operator", scopes: [] },
  features: { capabilities: ["session-roster-event-demand-v1"] },
};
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
  it("redeclares closed roster interest across reconnects without replaying an in-flight open", async () => {
    const first = createDeferred<{ subscribed: boolean }>();
    const subscriptions: unknown[] = [];
    const client = createTestGatewayClient(async (method, params) => {
      if (method !== "sessions.subscribe") {
        return sessionsResult([]);
      }
      subscriptions.push(params);
      return subscriptions.length === 1 ? first.promise : { subscribed: true };
    });
    const h = createGatewayHarness(client, undefined, {
      initial: {
        hello: capableHello,
      },
    });
    const sessions = createSessionCapability(
      h.gateway,
      { state: { selectedId: "main" }, subscribe: () => () => {} },
      { initialRosterVisible: false },
    );
    onTestFinished(() => sessions.dispose());
    h.publish(true);
    expect(subscriptions).toEqual([{ eventSessionKeys: [] }]);
    sessions.setNavigationRosterVisible(true);
    h.publish(false);
    sessions.setNavigationRosterVisible(false);
    h.publish(true);
    first.resolve({ subscribed: true });
    await vi.advanceTimersByTimeAsync(0);
    const stop = sessions.subscribeList({ agentId: "main" }, () => {});
    sessions.setNavigationRosterVisible(true);
    stop();
    await vi.advanceTimersByTimeAsync(0);
    sessions.setNavigationRosterVisible(false);
    expect(subscriptions).toEqual([
      { eventSessionKeys: [] },
      { eventSessionKeys: [] },
      {},
      { eventSessionKeys: [] },
    ]);
  });
  it("isolates row and discovery interest from a replacement signed profile and a legacy hello", async () => {
    const declarations: unknown[] = [];
    const client = createTestGatewayClient(async (method, params) => {
      if (method === "sessions.subscribe") {
        declarations.push(params);
        return { subscribed: true };
      }
      return sessionsResult([]);
    });
    const h = createGatewayHarness(client, undefined, {
      selfUser: { id: "first" },
      initial: { hello: capableHello },
    });
    const sessions = createSessionCapability(
      h.gateway,
      { state: { selectedId: "main" }, subscribe: () => () => {} },
      { initialRosterVisible: false },
    );
    onTestFinished(() => sessions.dispose());
    const settle = () => vi.advanceTimersByTimeAsync(0);
    h.publish(true);
    await settle();
    const first = sessions.observeRow({ key: "global", agentId: "a" }, () => {});
    const second = sessions.observeRow({ key: "global", agentId: "b" }, () => {});
    await settle();
    expect(declarations.at(-1)).toEqual({ eventSessionKeys: ["agent:a:global", "agent:b:global"] });
    const children = sessions.observeList({ spawnedBy: "agent:a:global" }, () => {});
    await children.refresh();
    await settle();
    expect(declarations.at(-1)).toEqual({ eventSessionKeys: ["agent:a:global", "agent:b:global"] });
    children.dispose();
    const release = sessions.retainRosterEvents("agent:first:report");
    const list = sessions.observeList({ archivedFilter: "all" }, () => {});
    await settle();
    expect(declarations.at(-1)).toEqual({});
    list.dispose();
    await settle();
    expect(declarations.at(-1)).toEqual({
      eventSessionKeys: ["agent:a:global", "agent:b:global", "agent:first:report"],
    });
    h.update({ selfUser: { id: "next" } });
    await settle();
    expect(declarations.at(-1)).toEqual({ eventSessionKeys: [] });
    first.dispose();
    second.dispose();
    release();
    h.publish(false);
    h.update({ hello: null, phase: "connected" });
    await settle();
    const legacyStart = declarations.length;
    expect(declarations.at(-1)).toEqual({});
    sessions.setNavigationRosterVisible(true);
    sessions.setNavigationRosterVisible(false);
    await settle();
    expect(declarations).toHaveLength(legacyStart);
  });
  it.each([false, true])(
    "revalidates a previously broad roster after an unobserved closed interval (retry: %s)",
    async (retry) => {
      let latest = 1;
      let reads = 0;
      let broad = 0;
      const client = createTestGatewayClient(async (method, params) => {
        if (method === "sessions.subscribe") {
          if (JSON.stringify(params) === "{}" && ++broad === 2 && retry) {
            throw new GatewayRequestError({
              code: "UNAVAILABLE",
              message: "Database inspection pending",
              retryable: true,
              retryAfterMs: 100,
              details: { code: "agent-database-inspection-pending" },
            });
          }
          return { subscribed: true };
        }
        reads++;
        return sessionsResult([row("agent:main:elsewhere", latest)]);
      });
      const h = createGatewayHarness(client, undefined, { initial: { hello: capableHello } });
      const sessions = createSessionCapability(
        h.gateway,
        { state: { selectedId: "main" }, subscribe: () => () => {} },
        { initialRosterVisible: false },
      );
      onTestFinished(() => sessions.dispose());
      h.publish(true);
      await vi.advanceTimersByTimeAsync(0);
      sessions.setNavigationRosterVisible(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(reads).toBe(1);
      sessions.setNavigationRosterVisible(false);
      latest = 9;
      await vi.advanceTimersByTimeAsync(6000);
      expect(reads).toBe(1);
      sessions.setNavigationRosterVisible(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(sessions.state.result?.sessions[0]?.updatedAt).toBe(latest);
      expect(reads).toBe(2);
      if (retry) {
        latest = 10;
        await vi.advanceTimersByTimeAsync(100);
        expect(sessions.state.result?.sessions[0]?.updatedAt).toBe(latest);
        expect(reads).toBe(3);
      }
    },
  );
  it("refreshes a returning reader after a missed completion without rereading a continuously watched row", async () => {
    const a = "agent:main:selected";
    const b = "agent:main:boardless";
    let finished = false;
    const pending = createDeferred<{ session: GatewaySessionRow }>();
    const reads: string[] = [];
    const declarations: unknown[] = [];
    const client = createTestGatewayClient(async (method, params) => {
      if (method === "sessions.describe") {
        const request = requireRecord(params, "sessions.describe params");
        const key = String(request.key);
        if (request.includeLastMessage) {
          return finished ? { session: row(key, 2, { status: "done" }) } : pending.promise;
        }
        reads.push(key);
        return {
          session: row(key, key === b && finished ? 2 : 1, {
            sessionId: key,
            status: key === b && finished ? "done" : "running",
          }),
        };
      }
      if (method === "sessions.subscribe") {
        declarations.push(params);
        return { subscribed: true };
      }
      return sessionsResult([]);
    });
    const h = createGatewayHarness(client, undefined, { initial: { hello: capableHello } });
    const sessions = createSessionCapability(
      h.gateway,
      { state: { selectedId: "main" }, subscribe: () => () => {} },
      { initialRosterVisible: false },
    );
    onTestFinished(() => sessions.dispose());
    h.publish(true);
    const watch = (key: string) => sessions.observeRow({ key, agentId: "main" }, () => {});
    const selected = watch(a);
    const initial = watch(b);
    const settle = () => vi.advanceTimersByTimeAsync(0);
    await settle();
    expect(declarations.at(-1)).toEqual({ eventSessionKeys: [b, a] });
    expect((await sessions.describe({ key: a })).session?.status).toBe("running");
    expect((await sessions.describe({ key: b })).session?.status).toBe("running");
    const preview = { key: b, includeLastMessage: true };
    const prior = sessions.describe(preview);
    initial.dispose();
    await settle();
    expect(declarations.at(-1)).toEqual({ eventSessionKeys: [a] });
    finished = true;
    const returning = watch(b);
    await settle();
    expect(declarations.at(-1)).toEqual({ eventSessionKeys: [b, a] });
    expect((await sessions.describe({ key: b })).session?.status).toBe("done");
    expect((await sessions.describe({ key: a })).session?.status).toBe("running");
    const current = sessions.describe(preview);
    pending.resolve({ session: row(b, 1, { status: "running" }) });
    expect((await prior).session?.status).toBe("running");
    expect((await current).session?.status).toBe("done");
    expect((await sessions.describe(preview)).session?.status).toBe("done");
    expect(reads).toEqual([a, b, b]);
    returning.dispose();
    selected.dispose();
  });
  it("does not share gap reads with a reader returning before withdrawal is acknowledged", async () => {
    const withdrawal = createDeferred<{ subscribed: boolean }>();
    const preview = createDeferred<{ session: GatewaySessionRow }>();
    const key = "agent:main:summary";
    let finished = false;
    let withdrawing = false;
    const client = createTestGatewayClient(async (method, params) => {
      if (method === "sessions.subscribe") {
        return withdrawing ? withdrawal.promise : { subscribed: true };
      }
      if (method === "sessions.describe") {
        if (requireRecord(params, "sessions.describe params").includeLastMessage && !finished) {
          return preview.promise;
        }
        return { session: row(key, finished ? 2 : 1, { status: finished ? "done" : "running" }) };
      }
      return sessionsResult([]);
    });
    const h = createGatewayHarness(client, undefined, { initial: { hello: capableHello } });
    const sessions = createSessionCapability(
      h.gateway,
      { state: { selectedId: "main" }, subscribe: () => () => {} },
      { initialRosterVisible: false },
    );
    onTestFinished(() => sessions.dispose());
    h.publish(true);
    const watch = () => sessions.observeRow({ key, agentId: "main" }, () => {});
    const initial = watch();
    await vi.advanceTimersByTimeAsync(0);
    withdrawing = true;
    initial.dispose();
    const withPreview = { key, includeLastMessage: true };
    const stale = sessions.describe(withPreview);
    expect((await sessions.describe({ key })).session?.status).toBe("running");
    finished = true;
    const returning = watch();
    const fresh = sessions.describe(withPreview);
    preview.resolve({ session: row(key, 1, { status: "running" }) });
    expect((await stale).session?.status).toBe("running");
    expect((await sessions.describe({ key })).session?.status).toBe("done");
    expect((await fresh).session?.status).toBe("done");
    withdrawing = false;
    withdrawal.resolve({ subscribed: true });
    await vi.advanceTimersByTimeAsync(0);
    returning.dispose();
  });
  it("catches up a scoped reader only after its queued declaration is acknowledged", async () => {
    const initial = createDeferred<{ subscribed: boolean }>();
    const next = createDeferred<{ subscribed: boolean }>();
    const declarations: unknown[] = [];
    const target = { key: "agent:main:summary", agentId: "main" };
    let finished = false;
    const client = createTestGatewayClient(async (method, params) => {
      if (method === "sessions.describe") {
        return {
          session: row(target.key, finished ? 2 : 1, { status: finished ? "done" : "running" }),
        };
      }
      if (method !== "sessions.subscribe") {
        return sessionsResult([]);
      }
      declarations.push(params);
      return declarations.length === 1 ? initial.promise : next.promise;
    });
    const h = createGatewayHarness(client, undefined, { initial: { hello: capableHello } });
    const sessions = createSessionCapability(
      h.gateway,
      { state: { selectedId: "main" }, subscribe: () => () => {} },
      { initialRosterVisible: false },
    );
    onTestFinished(() => sessions.dispose());
    h.publish(true);
    const caughtUp = vi.fn();
    const rowCaughtUp = vi.fn(() => sessions.describe(target));
    const rowObserver = sessions.observeRow(target, () => {}, { onInvalidate: rowCaughtUp });
    const release = sessions.retainRosterEvents("agent:main:summary", caughtUp);
    expect((await sessions.describe(target)).session?.status).toBe("running");
    finished = true;
    initial.resolve({ subscribed: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(declarations).toEqual([
      { eventSessionKeys: [] },
      { eventSessionKeys: ["agent:main:summary"] },
    ]);
    expect(caughtUp).not.toHaveBeenCalled();
    next.resolve({ subscribed: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(caughtUp).toHaveBeenCalledOnce();
    expect(rowCaughtUp).toHaveBeenCalledOnce();
    await expect(rowCaughtUp.mock.results[0]?.value).resolves.toMatchObject({
      session: { status: "done" },
    });
    rowObserver.dispose();
    release();
  });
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
  it("parks hidden roster reads without retiring an in-flight window or an explicit consumer", async () => {
    const pending = createDeferred<SessionsListResult>();
    const agents: string[] = [];
    const request = listRequest((params) => {
      const agentId = params?.agentId;
      if (typeof agentId !== "string") {
        throw new Error("Expected selected agent");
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
      const client = createTestGatewayClient(async (method, params) => {
        if (method === "sessions.subscribe") {
          if (++subscriptions === 1 && recover) {
            return subscription.promise;
          }
          return { subscribed: true };
        }
        if (method !== "sessions.list") {
          throw new Error(`Unexpected request: ${method}`);
        }
        const agentId = requireRecord(params, "sessions.list params").agentId;
        if (typeof agentId !== "string") {
          throw new Error("Session query has no agent owner");
        }
        reads.push(agentId);
        return agentId === "writer" ? writer.promise : result(agentId, reads.length);
      });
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
      // Roster/default reconciliation publishes selection without a new user intent.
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
        emitEvent({
          type: "event",
          event: "sessions.changed",
          payload: { agentId: "writer", reason: "create" },
        });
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

      // The normal chat query omits preview enrichment; replacements keep that query.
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
        { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS },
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
