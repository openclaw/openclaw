import { afterEach, describe, expect, it, vi } from "vitest";
// @vitest-environment node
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
import { createSessionDataHost } from "./session-data-controller.test-support.ts";
import { SessionDataOwner } from "./session-data.ts";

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
  unresolvedProfile = false,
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
  const { gateway, update, emitEvent } = createGatewayHarness(
    client,
    undefined,
    unresolvedProfile ? { initial: { phase: "reconnecting", selfUser: undefined } } : undefined,
  );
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
      subscribe(listener: (state: ApplicationContext["agents"]["state"]) => void) {
        agentListeners.add(listener);
        return () => agentListeners.delete(listener);
      },
    },
    agentSelection,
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
  if (unresolvedProfile) {
    update({ phase: "connected" });
  }

  return {
    notify,
    updateGateway: update,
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
    refreshError: async (
      failure?: string,
      expected: string | null = failure ?? null,
      operation: "refresh" | "next" = "refresh",
    ) => {
      if (failure) {
        list.mockRejectedValueOnce(new Error(failure));
      }
      await (operation === "next"
        ? controller.loadMoreSidebarSessions()
        : controller.refreshSidebarSessions());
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

      await controller.loadMoreSidebarSessions();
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

      // A mutation of the previous agent can settle after this selection.
      const outcome = await context.sessions.reconcileMutation("main");
      expect(outcome.status).toBe("refreshed");
      expectQuery({ agentId: "main" });
      const readsAfterMutation = list.mock.calls.length;
      await controller.refreshSidebarSessions("main");
      controller.refreshPresentation();
      expect(list).toHaveBeenCalledTimes(readsAfterMutation);
      expect(controller.sessionsAgentId).toBe("research");
      await controller.loadMoreSidebarSessions();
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
  it("advances the observed continuation after late profile and pending replacement", async () => {
    const { controller, context, list, updateGateway } = await readyController(
      "active",
      pageSize * 4,
      true,
      true,
    );
    await controller.loadMoreSidebarSessions();
    const heldCount = controller.sessionsResult!.sessions.length;
    updateGateway({ selfUser: { id: "profile-ada" } });
    const reply = list.getMockImplementation()!;
    const pending = createDeferred<Awaited<ReturnType<typeof list>>>();
    list.mockImplementationOnce(() => pending.promise);
    const scope = { ...controller.sessionListQuery("main"), excludeSubagentKeys: true };
    const refresh = context.sessions.refreshList({ ...scope, force: true });
    expect(context.sessions.listSnapshot(scope).loading).toBe(true);
    const more = controller.loadMoreSidebarSessions();
    pending.resolve(await reply({ ...scope, limit: heldCount }));
    await Promise.all([refresh, more]);
    expect(controller.sessionsResult?.sessions).toHaveLength(heldCount + pageSize);
    await controller.loadMoreSidebarSessions();
    expect(controller.sessionsResult?.sessions).toHaveLength(pageSize * 4);
  });

  it.each(["initial", "established"] as const)(
    "retires the %s continuation across reconnect",
    async (stage) => {
      const { controller, updateGateway, list, client } = await readyController(
        "archived",
        pageSize * 4,
        true,
      );
      const reply = list.getMockImplementation()!;
      if (stage === "established") {
        await controller.loadMoreSidebarSessions();
      } else {
        list.mockImplementationOnce(reply);
      }
      const held = controller.sessionsResult!.sessions.map((row) => row.key);
      expect(held).toHaveLength(pageSize * (stage === "initial" ? 1 : 2));
      const stale = await reply({ offset: held.length, limit: pageSize });
      const oldPage = createDeferred<Awaited<ReturnType<typeof list>>>();
      const oldStarted = createDeferred();
      list.mockImplementationOnce(() => {
        oldStarted.resolve();
        return oldPage.promise;
      });
      const oldAppend = controller.loadMoreSidebarSessions();
      await oldStarted.promise;
      expect(controller.sidebarContinuationSnapshot?.loading).toBe(true);
      updateGateway({
        phase: "reconnecting",
        ...(stage === "established"
          ? { client: { request: client.request.bind(client) } as GatewayBrowserClient }
          : {}),
      });
      expect(controller.sessionsResult?.sessions.map((row) => row.key)).toEqual(held);
      if (stage === "initial") {
        oldPage.resolve(stale);
        await oldAppend;
        expect(controller.sessionsResult?.sessions.map((row) => row.key)).toEqual(held);
      }
      const fresh = {
        ...sessionPage(["agent:main:reconnected"]),
        totalCount: 1,
        nextOffset: null,
        hasMore: false,
      };
      list.mockResolvedValue(fresh);
      updateGateway({ phase: "connected" });
      await controller.refreshSidebarSessions();
      await vi.waitFor(() => expect(controller.sessionsResult).toMatchObject(fresh));
      if (stage === "established") {
        oldPage.resolve(stale);
        await oldAppend;
      }
      expect(controller.sessionsResult).toMatchObject(fresh);
      expect(controller.sessionListError).toBeNull();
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
        pageSize * 8,
        true,
      );
      await refreshError("Session request failed");
      await refreshError(undefined, "Session request failed", "next");
      expectRows(pageSize * 2);
      await refreshError("Older conversations unavailable", "Session request failed", "next");
      await refreshError(undefined, "Older conversations unavailable");
      await refreshError(undefined, null, "next");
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
      controller.dismissSessionListError();
      await refreshError(undefined, null, "next");
      await refreshError("New older-conversation failure", undefined, "next");
      await refreshError(undefined, null, "next");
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

  it.each(["primary", "continuation"] as const)(
    "ignores a retired filter's delayed %s failure after the replacement scope binds",
    async (source) => {
      const { controller, list, selectStatusFilter } = await readyController("archived");
      const delayedList = createDeferred<Awaited<ReturnType<typeof list>>>();
      list.mockImplementationOnce(async () => await delayedList.promise);

      const retiredRefresh =
        source === "primary"
          ? controller.refreshSidebarSessions()
          : controller.loadMoreSidebarSessions();
      expect(list).toHaveBeenCalledOnce();
      selectStatusFilter("all");
      delayedList.reject(new Error("Retired archived request failed"));
      await retiredRefresh;

      expect(controller.sessionListError).toBeNull();
    },
  );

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
