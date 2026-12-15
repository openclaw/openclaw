import { afterEach, describe, expect, it, vi } from "vitest";
// @vitest-environment node
import { SESSION_LIST_EXCLUDE_SUBAGENT_KEYS } from "../../../packages/gateway-protocol/src/server-capabilities.ts";
import { SIDEBAR_SESSION_ROSTER_LIMIT } from "../../../src/shared/session-list-limits.ts";
import { createDeferred } from "../../../test/helpers/promise.ts";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { createConnectionBootstrapCoordinator } from "../app/connection-bootstrap.ts";
import type { ApplicationContext } from "../app/context.ts";
import { createSessionCapability, type SessionCapability } from "../lib/sessions/index.ts";
import {
  createGatewayHarness,
  sessionsResult,
} from "../lib/sessions/session-capability.test-support.ts";
import type { SessionGateway } from "../lib/sessions/session-capability.ts";
import { SwarmRosterHydrator } from "../lib/sessions/swarm-roster.ts";
import * as toast from "../lib/toast.ts";
import { createFrameClock } from "../test-helpers/animation-frame-clock.ts";
import { gatewayHelloForMethods } from "../test-helpers/gateway-methods.ts";
import { createSessionDataHost } from "./session-data-controller.test-support.ts";
import { loadSidebarPagination } from "./session-data-events.ts";
import { SessionDataOwner } from "./session-data.ts";

const { pageSidebarSessions } = await loadSidebarPagination();
const cleanups: Array<() => void> = [];
const pageSize = SIDEBAR_SESSION_ROSTER_LIMIT;
type ListOptions = Parameters<SessionCapability["list"]>[0];
const sessionPage = (keys: string[], ts = 1) =>
  sessionsResult(
    keys.map((key) => ({ key, kind: "direct", updatedAt: ts })),
    ts,
  );

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function createFilteredSessionController(
  statusFilter: "active" | "archived" | "all",
  rowCount = 1,
  includeActiveRows = false,
  capabilities = [SESSION_LIST_EXCLUDE_SUBAGENT_KEYS],
) {
  vi.stubGlobal("document", {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    visibilityState: "visible",
  });
  vi.stubGlobal("addEventListener", vi.fn());
  vi.stubGlobal("removeEventListener", vi.fn());

  const rows = Array.from({ length: rowCount }, (_, index) => ({
    key: index === 0 ? "agent:main:remote-change" : `agent:main:session-${index}`,
    kind: "direct" as const,
    updatedAt: index + 1,
  }));
  const list = vi.fn(async (options?: Parameters<SessionCapability["list"]>[0]) => {
    const offset = options?.offset ?? 0;
    const limit = options?.limit ?? 60;
    const matchingRows =
      options?.involvingMe || options?.ownerId ? rows.filter((_, index) => index % 2 === 0) : rows;
    const sessions = matchingRows.slice(offset, offset + limit);
    const nextOffset = offset + sessions.length;
    const hasMore = nextOffset < matchingRows.length;
    return {
      ...sessionsResult(sessions),
      totalCount: matchingRows.length,
      nextOffset: hasMore ? nextOffset : null,
      hasMore,
    };
  });
  const client = {
    request: <T>(method: string, params?: unknown): Promise<T> => {
      if (method === "sessions.groups.list") {
        return Promise.resolve({ groups: [], sectionOrder: [] } as T);
      }
      if (method === "sessions.subscribe") {
        return Promise.resolve({ subscribed: true } as T);
      }
      if ((params as { source?: string } | undefined)?.source === "agent-roster") {
        return Promise.resolve(sessionsResult([]) as T);
      }
      const { archived, ...options } = (params ?? {}) as NonNullable<
        Parameters<SessionCapability["list"]>[0]
      > & { archived?: true | "all" };
      if (!includeActiveRows && !archived && !options.spawnedBy) {
        return Promise.resolve(sessionsResult([]) as T);
      }
      return list({
        ...options,
        ...(archived ? { archivedFilter: archived === true ? "archived" : "all" } : {}),
      }) as Promise<T>;
    },
  } as GatewayBrowserClient;
  const { gateway, update, emitEvent } = createGatewayHarness(client);
  update({
    hello: { ...gatewayHelloForMethods([], ["operator.read"]), features: { capabilities } },
  });
  let selectedAgentId = "main";
  const agentSelection = {
    get state() {
      return { selectedId: selectedAgentId, scopeId: selectedAgentId };
    },
    subscribe: () => () => undefined,
  };
  const connectionBootstrap = createConnectionBootstrapCoordinator();
  const synchronizeBootstrap = (next: SessionGateway["snapshot"]) =>
    connectionBootstrap.synchronize({ client: next.client, connected: next.phase === "connected" });
  synchronizeBootstrap(gateway.snapshot);
  const stopBootstrap = gateway.subscribe(synchronizeBootstrap);
  const sessions = createSessionCapability(gateway, agentSelection, { connectionBootstrap });
  cleanups.push(() => {
    stopBootstrap();
    sessions.dispose();
    connectionBootstrap.reset();
  });
  let selectedStatusFilter = statusFilter;
  let membership = { ownerId: null as string | null, involvingMe: false };
  const agentsState = {
    connected: true,
    client,
    agentsList: {
      defaultId: "main",
      mainKey: "main",
      agents: [{ id: "main" }, { id: "research" }],
    } as ApplicationContext["agents"]["state"]["agentsList"],
  };
  const agentListeners = new Set<(state: ApplicationContext["agents"]["state"]) => void>();
  const context = {
    connectionBootstrap,
    gateway,
    sessions,
    agents: {
      state: agentsState,
      ensureList: async () => agentsState.agentsList,
      subscribe(listener: (state: ApplicationContext["agents"]["state"]) => void) {
        agentListeners.add(listener);
        return () => agentListeners.delete(listener);
      },
    },
    agentSelection,
    agentIdentity: { get: () => null, subscribe: () => () => undefined, ensure: async () => {} },
  } as unknown as ApplicationContext;
  const host = createSessionDataHost(context, {
    connected: true,
    expandedAgentId: () => selectedAgentId,
    selectedAgentIdForSessions: () => selectedAgentId,
    sidebarSessionStatusFilter: () => selectedStatusFilter,
    sidebarSessionOwnerFilter: () => membership,
  });
  const notify = vi.fn();
  const controller = new SessionDataOwner(host, notify);
  cleanups.unshift(() => controller.disconnect());

  return {
    rows,
    notify,
    client,
    context,
    host,
    disconnectHost: () => {
      host.isConnected = false;
      controller.disconnect();
    },
    controller,
    list,
    publishPresence: (instanceId: string) =>
      emitEvent({
        type: "event",
        event: "presence",
        payload: { presence: [{ instanceId, ts: 1 }] },
      }),
    expectRows: (count: number) => expect(controller.sessionsResult?.sessions).toHaveLength(count),
    expectQuery: (query: ListOptions) =>
      expect(list).toHaveBeenLastCalledWith(expect.objectContaining(query)),
    refreshError: async (failure?: string, expected: string | null = failure ?? null) => {
      if (failure) {
        list.mockRejectedValueOnce(new Error(failure));
      }
      await controller.refreshSidebarSessions();
      expect(controller.sessionListError).toBe(expected);
    },
    reconnect: () => {
      for (const phase of ["reconnecting", "connected"] as const) {
        update({ phase });
      }
    },
    selectMembership: async (filter: typeof membership) => {
      membership = filter;
      await controller.refreshSidebarSessions();
    },
    selectAgent: (agentId: string) => {
      selectedAgentId = agentId;
      controller.synchronizeSessionScope();
    },
    selectStatusFilter: (nextStatusFilter: "active" | "archived" | "all") => {
      selectedStatusFilter = nextStatusFilter;
      controller.resetSessionList();
    },
    publishSessionChanged: (payload: Record<string, unknown> = {}) =>
      emitEvent({
        type: "event" as const,
        event: "sessions.changed",
        payload: {
          sessionKey: "agent:main:remote-change",
          agentId: "main",
          reason: "archive",
          ...payload,
        },
      }),
    publishAgentRoster: (agentIds: string[] | null) => {
      agentsState.agentsList = agentIds
        ? {
            defaultId: "main",
            mainKey: "main",
            scope: "global",
            agents: agentIds.map((id) => ({ id })),
          }
        : null;
      for (const listener of agentListeners) {
        listener(agentsState as ApplicationContext["agents"]["state"]);
      }
    },
  };
}

async function readyController(...args: Parameters<typeof createFilteredSessionController>) {
  const harness = createFilteredSessionController(...args);
  harness.controller.connect();
  await harness.controller.refreshSidebarSessions();
  harness.list.mockClear();
  return harness;
}

describe("filtered sidebar session event refresh", () => {
  it.each(["hidden worker", "hidden scheduled session", "held chat"])(
    "avoids reloading the held window for a certified %s patch",
    async (kind) => {
      const { controller, list, publishSessionChanged, rows } = await readyController(
        "active",
        pageSize + 1,
        true,
      );
      await pageSidebarSessions(controller);
      expect(list.mock.lastCall?.[0]).toMatchObject({
        excludeSubagentKeys: true,
        excludeCronKeys: true,
      });
      list.mockClear();
      vi.useFakeTimers();
      const session =
        kind !== "held chat"
          ? {
              key:
                kind === "hidden worker"
                  ? "agent:main:subagent:elsewhere"
                  : "agent:main:cron:weekly",
              kind: "direct",
              updatedAt: 500,
              sessionId: "elsewhere",
            }
          : { ...rows[0]!, label: "New title" };
      publishSessionChanged({
        sessionKey: session.key,
        reason: "patch",
        session,
        ancestorSessions: [],
      });
      await vi.advanceTimersByTimeAsync(5000);
      expect(list.mock.calls.filter(([q]) => q?.excludeSubagentKeys)).toHaveLength(0);
    },
  );

  it("keeps the next chat reachable after a worker archive on an unfiltered Gateway", async () => {
    vi.useFakeTimers();
    const { controller, rows, list, publishSessionChanged } = createFilteredSessionController(
      "active",
      pageSize * 2 + 2,
      true,
      [],
    );
    const worker = rows[pageSize]!;
    worker.key = "agent:main:subagent:background";
    const target = rows[pageSize * 2]!.key;
    controller.connect();
    await controller.refreshSidebarSessions();
    list.mockClear();
    await pageSidebarSessions(controller);
    expect(list).toHaveBeenCalledOnce();
    expect(list.mock.lastCall?.[0]?.offset).toBe(pageSize);
    expect(list.mock.lastCall?.[0]).not.toHaveProperty("excludeSubagentKeys");
    expect(controller.sessionsResult?.nextOffset).toBe(pageSize * 2);
    rows.splice(pageSize, 1);
    publishSessionChanged({
      reason: "patch",
      sessionKey: worker.key,
      session: { ...worker, archived: true, updatedAt: 10_000 },
      ancestorSessions: [],
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await pageSidebarSessions(controller);
    expect(controller.sessionsResult?.sessions.map((row) => row.key)).toContain(target);
  });

  it("restores depth with fresh membership when returning during a pending read", async () => {
    const { controller, context, list, selectAgent, rows } = await readyController(
      "active",
      pageSize * 2 + 1,
      true,
    );
    await pageSidebarSessions(controller);
    await pageSidebarSessions(controller);
    const stale = rows[pageSize]!.key;
    const keys = () => controller.sessionsResult?.sessions.map((row) => row.key);
    expect(keys()).toContain(stale);
    const old = createDeferred<Awaited<ReturnType<typeof list>>>();
    const fresh = createDeferred<Awaited<ReturnType<typeof list>>>();
    const read = list.getMockImplementation()!;
    list.mockReturnValueOnce(old.promise);
    const pending = context.sessions.refreshList({
      ...controller.sidebarContinuation!.scope,
      force: true,
    });
    const research = "agent:research:current";
    list.mockResolvedValueOnce({
      ...sessionPage([research], 2),
      totalCount: 1,
      hasMore: false,
      nextOffset: null,
    });
    await context.sessions.refresh({ agentId: "research", force: true });
    expect(keys()).toEqual([research]);
    selectAgent("research");
    expect(keys()).toEqual([research]);
    const replacement = "agent:main:replacement";
    const previous = await read({ limit: pageSize * 2 });
    rows[pageSize] = { ...rows[pageSize]!, key: replacement };
    list
      .mockClear()
      .mockImplementation((options) =>
        options?.excludeSubagentKeys ? fresh.promise : read(options),
      );
    try {
      selectAgent("main");
      old.resolve(previous);
      await context.sessions.refresh({ agentId: "main", force: true });
      await vi.waitFor(() =>
        expect(list).toHaveBeenCalledWith(
          expect.objectContaining({ excludeSubagentKeys: true, limit: pageSize * 2 }),
        ),
      );
      expect(keys() ?? []).not.toContain(stale);
    } finally {
      fresh.resolve(await read({ limit: pageSize * 2 }));
      await pending;
    }
    await vi.waitFor(() => expect(keys()).toContain(replacement));
    expect(keys()).not.toContain(stale);
  });

  it("restores the paged Active list once when returning from All", async () => {
    const { controller, list, selectStatusFilter } = await readyController(
      "active",
      pageSize * 2 + 1,
      true,
    );
    await pageSidebarSessions(controller);
    await pageSidebarSessions(controller);
    selectStatusFilter("all");
    await controller.refreshSidebarSessions();
    list.mockClear();
    selectStatusFilter("active");
    await controller.refreshSidebarSessions();
    expect(controller.sessionsResult?.nextOffset).toBe(pageSize * 2);
    expect(list.mock.calls.flatMap(([q]) => (q?.excludeSubagentKeys ? [q.limit] : []))).toEqual([
      pageSize * 2,
    ]);
  });

  it("replaces a retired continuation on the first click back in All", async () => {
    const { controller, list, selectStatusFilter } = await readyController(
      "all",
      pageSize + 1,
      true,
    );
    const old = createDeferred<Awaited<ReturnType<typeof list>>>();
    list.mockReturnValueOnce(old.promise);
    const previous = pageSidebarSessions(controller);
    await vi.waitFor(() =>
      expect(list).toHaveBeenCalledWith(expect.objectContaining({ excludeSubagentKeys: true })),
    );
    selectStatusFilter("archived");
    selectStatusFilter("all");
    await controller.refreshSidebarSessions();
    const current = pageSidebarSessions(controller);
    old.resolve({ ...sessionPage([], 1), totalCount: 0, hasMore: false, nextOffset: null });
    await previous;
    expect(await current).toBe(true);
    expect(controller.sessionsResult?.nextOffset).toBe(pageSize);
  });

  it("refreshes displayed filtered membership and its terminal cursor", async () => {
    const { controller, list } = await readyController("archived");
    await pageSidebarSessions(controller);
    expect(controller.sessionsResult?.hasMore).toBe(false);
    const key = "agent:main:replacement";
    list.mockResolvedValue({
      ...sessionPage([key], 2),
      hasMore: true,
      nextOffset: 1,
      totalCount: 2,
    });
    await controller.refreshSidebarSessions();
    expect(controller.sessionsResult?.sessions.map((row) => row.key)).toEqual([key]);
    expect(controller.sessionsResult).toMatchObject({ hasMore: true, nextOffset: 1 });
  });

  it.each(["active", "all"] as const)(
    "coalesces %s session and presence publications while preserving immediate state",
    async (statusFilter) => {
      const { controller, notify, publishPresence, disconnectHost } =
        createFilteredSessionController(statusFilter, 300, true);
      const framesClock = createFrameClock();

      vi.stubGlobal("requestAnimationFrame", framesClock.request);
      vi.stubGlobal("cancelAnimationFrame", framesClock.cancel);
      const flushFrame = () => {
        framesClock.flush(0);
      };
      controller.connect();
      await controller.refreshSidebarSessions();
      flushFrame();
      notify.mockClear();

      for (let index = 0; index < 30; index += 1) {
        publishPresence(`profile-${index}`);
        await Promise.resolve();
      }
      await controller.refreshSidebarSessions();

      expect(controller.presencePayload?.presence?.[0]?.instanceId).toBe("profile-29");
      expect(controller.sessionsResult?.sessions).toHaveLength(SIDEBAR_SESSION_ROSTER_LIMIT);
      expect(notify).not.toHaveBeenCalled();
      flushFrame();
      expect(notify).toHaveBeenCalledOnce();

      notify.mockClear();
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      publishPresence("hidden-profile");
      expect(controller.presencePayload?.presence?.[0]?.instanceId).toBe("hidden-profile");
      expect(notify).toHaveBeenCalledOnce();

      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      notify.mockClear();
      publishPresence("retired-profile");
      disconnectHost();
      flushFrame();
      expect(notify).not.toHaveBeenCalled();
    },
  );

  it("keeps shared group hydration when its first sidebar presenter disconnects", async () => {
    const { controller, context, host, disconnectHost } = createFilteredSessionController("active");
    const bootstrap = context.connectionBootstrap;
    const client = context.gateway.snapshot.client;
    bootstrap.setForegroundRoute("agent:main:pending");
    const load = vi.spyOn(context.sessions, "groupsLoad");
    const replacement = new SessionDataOwner({ ...host, isConnected: true }, () => undefined);
    cleanups.unshift(() => replacement.disconnect());
    controller.connect();
    replacement.connect();
    expect(load).not.toHaveBeenCalled();
    disconnectHost();
    bootstrap.setForegroundPane({}, { sessionKey: "agent:main:pending", client, ready: true });
    await bootstrap.run(context.sessions.groupsLoad, async () => {});
    expect(load).toHaveBeenCalledOnce();
  });

  it("releases a retired sidebar's held bootstrap refresh before the foreground becomes ready", async () => {
    const { controller, context, disconnectHost } = createFilteredSessionController("archived");
    const bootstrap = context.connectionBootstrap;
    bootstrap.setForegroundRoute("agent:main:pending");
    controller.connect();
    const settled = vi.fn();
    void controller.scheduleSidebarSessions().then(settled);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();

    disconnectHost();
    await Promise.resolve();

    expect(settled).toHaveBeenCalledOnce();
    expect(bootstrap.foregroundReady).toBe(false);
  });

  it("keeps the owner-filtered refresh pending for the selected agent when the previous agent settles", async () => {
    const { controller, context, list, selectMembership, selectAgent } =
      createFilteredSessionController("archived", 4, true);
    controller.connect();
    const main = Promise.withResolvers<void>();
    const research = Promise.withResolvers<void>();
    cleanups.unshift(() => {
      main.resolve();
      research.resolve();
    });
    await selectMembership({ ownerId: "profile-ada", involvingMe: false });
    const mainQuery = controller.sessionListQuery("main");
    const researchQuery = controller.sessionListQuery("research");
    const listRows = list.getMockImplementation()!;
    const researchKey = "agent:research:owner-session";
    list.mockImplementation(async (options) => {
      if (options?.ownerId === "profile-ada") {
        if (options.agentId === "research") {
          await research.promise;
          return { ...sessionPage([researchKey]), totalCount: 1, nextOffset: null, hasMore: false };
        }
        await main.promise;
      }
      return listRows(options);
    });
    const refreshingMain = controller.refreshSidebarSessions();
    expect(context.sessions.listSnapshot(mainQuery).loading).toBe(true);
    expect(controller.sessionsLoading).toBe(true);

    selectAgent("research");
    const refreshingResearch = controller.refreshSidebarSessions();
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "research", ownerId: "profile-ada" }),
    );
    expect(context.sessions.listSnapshot(mainQuery).loading).toBe(true);
    expect(context.sessions.listSnapshot(researchQuery).loading).toBe(true);
    expect(controller.sessionsLoading).toBe(true);

    main.resolve();
    await refreshingMain;
    expect(controller.sessionsLoading).toBe(true);
    expect(controller.sessionsResult).toBeNull();

    research.resolve();
    await refreshingResearch;
    expect(controller.sessionsLoading).toBe(false);
    expect(controller.sessionsResult?.sessions.map((row) => row.key)).toEqual([researchKey]);
  });

  it.each(["archived", "all"] as const)(
    "automatically rebinds the restored %s filter across controller reconnect",
    async (statusFilter) => {
      vi.useFakeTimers();
      const { controller, list } = createFilteredSessionController(statusFilter);
      controller.connect();
      await vi.advanceTimersByTimeAsync(0);
      expect(list).toHaveBeenCalledOnce();
      expect(controller.sessionsResult?.sessions).toHaveLength(1);
      controller.disconnect();
      controller.connect();
      await vi.advanceTimersByTimeAsync(0);
      expect(list).toHaveBeenCalledTimes(2);
      expect(controller.sessionsResult?.sessions).toHaveLength(1);
    },
  );

  it.each(["active", "archived", "all"] as const)(
    "keeps membership in the displayed %s query across refresh, pagination, and agent changes",
    async (statusFilter) => {
      vi.useFakeTimers();
      const {
        controller,
        context,
        list,
        expectRows,
        expectQuery,
        selectMembership,
        selectAgent,
        selectStatusFilter,
        reconnect,
        publishSessionChanged,
      } = createFilteredSessionController(statusFilter, SIDEBAR_SESSION_ROSTER_LIMIT * 4, true);
      controller.connect();
      await selectMembership({ ownerId: null, involvingMe: true });
      expectRows(pageSize);
      expectQuery({ involvingMe: true, excludeDock: true });
      expect(controller.sessionsResult?.sessions.every((row) => row.updatedAt! % 2 === 1)).toBe(
        true,
      );

      await pageSidebarSessions(controller);
      expectRows(pageSize);
      await pageSidebarSessions(controller);
      expectRows(pageSize * 2);
      expectQuery({ involvingMe: true, offset: pageSize });
      await controller.refreshSidebarSessions();
      expectRows(pageSize * 2);

      list.mockClear();
      publishSessionChanged();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(list.mock.calls.some(([query]) => query?.involvingMe === true)).toBe(true);
      expectRows(pageSize * 2);

      list.mockClear();
      reconnect();
      await controller.refreshSidebarSessions();
      expect(list.mock.calls.some(([query]) => query?.involvingMe === true)).toBe(true);
      expectRows(pageSize * 2);

      selectStatusFilter(statusFilter === "all" ? "archived" : "all");
      await controller.refreshSidebarSessions();
      expectQuery({ involvingMe: true });
      expectRows(pageSize);

      selectAgent("research");
      await controller.refreshSidebarSessions();
      expectQuery({ agentId: "research", involvingMe: true });
      expectRows(pageSize);

      const outcome = await context.sessions.reconcileMutation("main");
      expect(outcome.status).toBe("refreshed");
      expectQuery({ agentId: "main" });
      const readsAfterMutation = list.mock.calls.length;
      await controller.refreshSidebarSessions("main");
      controller.refreshPresentation();
      expect(list).toHaveBeenCalledTimes(readsAfterMutation);
      expect(controller.sessionsAgentId).toBe("research");
      await pageSidebarSessions(controller);
      expectRows(pageSize);
      await pageSidebarSessions(controller);
      expectQuery({ agentId: "research", involvingMe: true, offset: pageSize });
      expectRows(pageSize * 2);

      await selectMembership({ ownerId: "profile-ada", involvingMe: false });
      expectQuery({ ownerId: "profile-ada" });
      expect(list.mock.lastCall?.[0]?.involvingMe).toBeUndefined();
      expectRows(pageSize);

      await selectMembership({ ownerId: null, involvingMe: false });
      expect(list.mock.lastCall?.[0]?.ownerId).toBeUndefined();
      expect(list.mock.lastCall?.[0]?.involvingMe).toBeUndefined();
    },
  );
  it("does not replay a hidden primary list failure after its filter retires", async () => {
    const { controller, context, list, selectStatusFilter } = await readyController(
      "archived",
      1,
      true,
    );
    await context.sessions.refresh({ agentId: "main", force: true });
    list.mockRejectedValueOnce(new Error("Hidden primary list failed"));
    await context.sessions.refresh({ agentId: "main", force: true });
    expect(context.sessions.state.error).toBe("Hidden primary list failed");
    expect(controller.sessionListError).toBeNull();

    selectStatusFilter("active");
    context.sessions.patchRowLocal("agent:main:remote-change", { label: "Current title" });

    expect(controller.sessionListError).toBeNull();
  });

  it("keeps a failed session mutation with its caller instead of the sidebar list", async () => {
    const { controller, client, context } = await readyController("active", 1, true);
    const request = client.request.bind(client);
    vi.spyOn(client, "request").mockImplementation(
      <T>(method: string, params?: unknown): Promise<T> =>
        method === "sessions.patch"
          ? Promise.reject(new Error("Duplicate session name"))
          : request<T>(method, params),
    );

    await expect(
      context.sessions.patch("agent:main:remote-change", { label: "Duplicate" }),
    ).rejects.toThrow("Duplicate session name");

    expect(context.sessions.state.error).toBe("Duplicate session name");
    expect(controller.sessionListError).toBeNull();
  });

  it.each(["active", "archived", "all"] as const)(
    "keeps %s list recovery separate from current-scope action toasts",
    async (statusFilter) => {
      const showToast = vi.spyOn(toast, "showToast");
      const { controller, selectStatusFilter, refreshError, expectRows } = await readyController(
        statusFilter,
        1,
        true,
      );
      await refreshError("Session request failed");
      await refreshError();
      expectRows(1);
      await refreshError("Session request failed");
      const mutation = controller.beginSessionMutation();
      expect(mutation).not.toBeNull();
      controller.publishSessionMutationError(mutation!, new Error("Session request failed"));
      expect(showToast).toHaveBeenCalledExactlyOnceWith({
        severity: "error",
        placement: "top-right",
        message: "Session request failed",
      });
      await refreshError("Background session list failed");
      await refreshError();
      selectStatusFilter(statusFilter === "archived" ? "all" : "archived");
      expect(controller.sessionListError).toBeNull();
      expect(controller.sessionMutationError).toBe("Session request failed");

      controller.disconnect();
      expect(controller.sessionMutationError).toBeNull();
      controller.publishSessionMutationError(mutation!, new Error("Late rejection"));
      expect(showToast).toHaveBeenCalledOnce();
    },
  );

  it.each(["archived", "all"] as const)(
    "retires the %s list failure when its selected filter changes",
    async (statusFilter) => {
      const { controller, refreshError, selectStatusFilter } =
        createFilteredSessionController(statusFilter);
      controller.connect();
      await refreshError("Retired session list failed");
      selectStatusFilter("active");

      expect(controller.sessionListError).toBeNull();
      controller.disconnect();
    },
  );

  it("dismisses a filtered list failure without restoring it on recovery", async () => {
    const { controller, refreshError } = createFilteredSessionController("archived");
    controller.connect();
    await refreshError("Dismissed session list failed");
    controller.dismissSessionListError();
    expect(controller.sessionListError).toBeNull();

    await refreshError();
  });

  it("ignores a retired filter's delayed failure after the replacement scope binds", async () => {
    const { controller, list, selectStatusFilter } = await readyController("archived");
    const delayedList = createDeferred<Awaited<ReturnType<typeof list>>>();
    list.mockImplementationOnce(async () => await delayedList.promise);

    const retiredRefresh = controller.refreshSidebarSessions();
    expect(list).toHaveBeenCalledOnce();
    selectStatusFilter("all");
    delayedList.reject(new Error("Retired archived request failed"));
    await retiredRefresh;

    expect(controller.sessionListError).toBeNull();
  });

  it("evicts removed-agent caches while retaining current results owned by the roster", () => {
    const { controller, publishAgentRoster } = createFilteredSessionController("all");
    controller.connect();
    controller.sessionResultsByAgent = {
      main: sessionPage(["agent:main:kept"]),
      research: sessionPage(["agent:research:removed"]),
    };
    controller.sessionsResult = controller.sessionResultsByAgent.research ?? null;
    controller.sessionsAgentId = "research";

    publishAgentRoster(null);
    expect(Object.keys(controller.sessionResultsByAgent)).toEqual(["main", "research"]);

    publishAgentRoster(["main"]);
    expect(Object.keys(controller.sessionResultsByAgent)).toEqual(["main"]);
    expect(controller).toMatchObject({ sessionsResult: null, sessionsAgentId: null });

    const current = sessionPage(["agent:main:current"]);
    controller.sessionsResult = current;
    controller.sessionsAgentId = "main";
    controller.sessionResultsByAgent = {};
    publishAgentRoster(["main"]);
    expect(controller.sessionsAgentId).toBe("main");
    expect(controller.sessionsResult).toBe(current);
  });

  it.each(["other agent", "changed selection", "disconnected"] as const)(
    "does not refresh a retired event scope: %s",
    async (scope) => {
      vi.useFakeTimers();
      const { controller, list, publishSessionChanged, selectAgent } =
        await readyController("archived");
      publishSessionChanged(
        scope === "other agent"
          ? { sessionKey: "agent:research:remote-change", agentId: "research" }
          : {},
      );
      if (scope === "changed selection") {
        selectAgent("research");
        list.mockClear();
      } else if (scope === "disconnected") {
        controller.disconnect();
      }
      await vi.advanceTimersByTimeAsync(5_000);
      expect(list).not.toHaveBeenCalled();
    },
  );

  it("shares connection slots between child lists and other work as parents change", async () => {
    const { controller, context, host, list } = await readyController("active", 1, true);
    const first = "agent:main:first";
    const collapsed = "agent:main:collapsed";
    const last = "agent:main:last";
    const parents = new Set([first, collapsed, last]);
    vi.spyOn(host, "childSessionParents").mockImplementation(() => parents);
    const otherWork = createDeferred();
    const firstReply = createDeferred();
    const requested: string[] = [];
    const listRows = list.getMockImplementation()!;
    list.mockImplementation(async (options) => {
      if (options?.includeOwnerSessionCounts) {
        requested.push("owner counts");
      }
      const parent = options?.spawnedBy;
      if (!parent) {
        return listRows(options);
      }
      requested.push(parent);
      if (parent === first) {
        await firstReply.promise;
      }
      return { ...sessionPage([]), totalCount: 0, nextOffset: null, hasMore: false };
    });
    const occupied = context.connectionBootstrap.run(otherWork, () => otherWork.promise);
    try {
      controller.refreshPresentation();
      await vi.waitFor(() => expect(requested).toContain(first));
      expect(requested).toEqual([first]);

      parents.delete(collapsed);
      controller.refreshPresentation();
      const readCounts = () =>
        context.sessions.list({ source: "sidebar", includeOwnerSessionCounts: true, limit: 1 });
      const counts = context.connectionBootstrap.run(readCounts, readCounts);
      otherWork.resolve();
      await counts;
      expect(requested).toEqual([first, "owner counts"]);

      firstReply.resolve();
      await vi.waitFor(() => expect(requested).toEqual([first, "owner counts", last]));
    } finally {
      firstReply.resolve();
      otherWork.resolve();
      await occupied;
      await controller.loadChildSessions(first);
    }
  });

  it.each([
    { count: 50, pageLimit: 10_000, first: "sidebar" },
    { count: 50, pageLimit: 10_000, first: "swarm" },
    { count: 101, pageLimit: 100, first: "sidebar" },
    { count: 101, pageLimit: 100, first: "swarm" },
    { count: 10_001, pageLimit: 10_000, first: "swarm" },
  ])("shares $count children when $first starts first", async ({ count, pageLimit, first }) => {
    vi.useFakeTimers();
    const { controller, context, host, list } = await readyController("active");
    const parentKey = "agent:main:parent";
    const children = Array.from({ length: count }, (_, index) => ({
      key: `agent:worker:subagent:shared-${index}`,
      sessionId: `shared-child-${index}`,
      kind: "direct" as const,
      spawnedBy: parentKey,
      updatedAt: index + 1,
    }));
    const parent = {
      key: parentKey,
      sessionId: "shared-parent",
      kind: "direct" as const,
      childSessions: children.map(({ key }) => key),
    };
    vi.spyOn(host, "childSessionParents").mockReturnValue(new Set([parentKey]));
    const firstReply = createDeferred();
    const previousList = list.getMockImplementation()!;
    list.mockImplementation(async (options) => {
      if (options?.spawnedBy !== parentKey) {
        return previousList(options);
      }
      const offset = options.offset ?? 0;
      const page = children.slice(offset, offset + Math.min(options.limit ?? 100, pageLimit));
      const nextOffset = offset + page.length;
      if (offset === 0) {
        await firstReply.promise;
      }
      return {
        ...sessionsResult(page),
        totalCount: count,
        offset,
        nextOffset: nextOffset < count ? nextOffset : null,
        hasMore: nextOffset < count,
      };
    });
    const swarm = new SwarmRosterHydrator();
    cleanups.unshift(() => swarm.dispose());
    const startSwarm = async () => {
      swarm.update({
        sessions: context.sessions,
        readParent: async () => parent,
        parentKey,
        sourceEpoch: 1,
        currentRows: () => [],
      });
      await vi.advanceTimersByTimeAsync(0);
    };
    let sidebar: Promise<void>;
    if (first === "sidebar") {
      sidebar = controller.loadChildSessions(parentKey);
      await startSwarm();
    } else {
      await startSwarm();
      sidebar = controller.loadChildSessions(parentKey);
    }
    const childReads = () =>
      list.mock.calls.filter(([options]) => options?.spawnedBy === parentKey);
    expect(childReads()).toHaveLength(1);
    firstReply.resolve();
    await sidebar;
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.childSessionRowsByParent[parentKey]?.map(({ key }) => key)).toEqual(
      children.map(({ key }) => key),
    );
    expect(swarm.hydrated).toBe(true);
    expect(swarm.rows.filter(({ key }) => key !== parentKey).map(({ key }) => key)).toEqual(
      children.map(({ key }) => key),
    );
    expect(childReads()).toHaveLength(count > pageLimit ? 2 : 1);
  });

  it("retires an in-flight child snapshot when the status filter changes", async () => {
    const { controller, host, list, selectStatusFilter } = await readyController("archived");
    const parents = vi
      .spyOn(host, "childSessionParents")
      .mockReturnValue(new Set(["agent:main:parent"]));
    const childPage = createDeferred<Awaited<ReturnType<typeof list>>>();
    list.mockImplementationOnce(async () => await childPage.promise);

    const pendingChildren = controller.loadChildSessions("agent:main:parent");
    expect(controller.loadingChildSessionKeys.has("agent:main:parent")).toBe(true);

    parents.mockReturnValue(new Set());
    selectStatusFilter("all");
    childPage.resolve({
      ...sessionPage(["agent:main:stale-child"], 2),
      totalCount: 1,
      nextOffset: null,
      hasMore: false,
    });
    await pendingChildren;

    expect(controller.childSessionRowsByParent).toEqual({});
    expect(controller.loadedChildSessionKeys.has("agent:main:parent")).toBe(false);
    expect(controller.loadingChildSessionKeys.has("agent:main:parent")).toBe(false);
  });
});
