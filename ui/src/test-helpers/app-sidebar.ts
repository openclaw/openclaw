import { expectDefined } from "@openclaw/normalization-core";
import { flush } from "solid-js";
import { onTestFinished, vi } from "vitest";
import type {
  SessionCatalogPullRequestSummary,
  SessionsCatalogListResult,
  SessionsPatchManyParams,
  SessionsPatchManyResult,
} from "../../../packages/gateway-protocol/src/index.ts";
import { registerListener } from "../../../src/shared/listeners.ts";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { AgentsListResult, GatewaySessionRow, SessionsListResult } from "../api/types.ts";
import type { RouteId } from "../app-route-paths.ts";
import { createApplicationRouter } from "../app-routes.ts";
import { AssistantDock } from "../app/assistant-dock.ts";
import { createApplicationNavigationPreferences } from "../app/bootstrap-navigation-preferences.ts";
import { createChatSubmissions } from "../app/chat-submissions.ts";
import { createApplicationConfigCapability } from "../app/config.ts";
import type {
  ApplicationContext,
  ApplicationGateway,
  ApplicationGatewaySnapshot,
} from "../app/context.ts";
import type { ExecApprovalRequest } from "../app/exec-approval.ts";
import type { ApplicationOverlays } from "../app/overlays-types.ts";
import type { AppSidebarElement, AppSidebarOwner } from "../components/app-sidebar.tsx";
import type { AgentIdentityCapability } from "../lib/agents/identity.ts";
import { createAgentCapability } from "../lib/agents/index.ts";
import { createInitialConfigState } from "../lib/config/config-state-model.ts";
import { isSessionRunStateActive } from "../lib/session-run-state.ts";
import {
  createSessionCapability,
  type SessionCapability,
  type SessionListOptions,
} from "../lib/sessions/index.ts";
import { reconcileSessionHistory } from "../lib/sessions/reconcile.ts";
import { createSessionArchiveState } from "../lib/sessions/session-archive-state.ts";
import { createSessionState as emptySessionState } from "../lib/sessions/session-capability.ts";
import type { SessionRequestClient } from "../lib/sessions/session-capability.ts";
import { createSessionRowProvenance } from "../lib/sessions/session-row-provenance.ts";
import { createSidebarContextLifecycle } from "./app-sidebar-context-lifecycle.ts";
import { seedSidebarEveryonePreference } from "./app-sidebar-setup.ts";
import { createApplicationGatewaySnapshot } from "./application-context-fixtures.ts";
import {
  createApplicationContextProvider,
  hiddenScopeUpgradeCapability,
} from "./application-context.ts";
import { sessionListResult } from "./chat-model.ts";
import { sidebarGatewayHello } from "./gateway-methods.ts";
import { waitForSolid } from "./solid-settle.ts";

if (!("__vitest_browser__" in globalThis)) {
  // mock-isolation: Isolate unit RPC order only; Chromium cannot remap an imported sidebar.
  vi.doMock("../components/sidebar-attention.tsx", () => ({
    SidebarAttention: () => document.createElement("openclaw-sidebar-attention"),
  }));
}

export type SessionGroupMutationResult = Awaited<ReturnType<SessionCapability["groupsRename"]>>;
type SessionDeleteResult = Awaited<ReturnType<SessionCapability["delete"]>>;
type SessionState = SessionCapability["state"];
const sidebarSessionGatewayBindings = new WeakMap<
  SessionCapability,
  (gateway: ApplicationGateway, selection: ApplicationContext["agentSelection"]) => void
>();

export type SidebarLifecycleState = AppSidebarElement &
  Omit<AppSidebarOwner, keyof AppSidebarElement>;

export type TestSessionMenu = HTMLElementTagNameMap["openclaw-session-menu"];

export function createGatewayHarness(client: GatewayBrowserClient) {
  const originalRequest =
    typeof client.request === "function"
      ? (client.request.bind(client) as GatewayBrowserClient["request"])
      : undefined;
  client.request = <T = unknown>(
    ...args: Parameters<GatewayBrowserClient["request"]>
  ): Promise<T> => {
    const [method] = args;
    if (method === "cron.list" || method === "cron.listSuspended") {
      return Promise.resolve({ jobs: [], total: 0 } as T);
    }
    if (method === "cron.status") {
      return Promise.resolve({ enabled: true, triggersEnabled: true, jobs: 0 } as T);
    }
    if (method === "models.authStatus") {
      return Promise.resolve({ ts: 0, providers: [] } as T);
    }
    if (!originalRequest) {
      return Promise.reject(new Error(`Unexpected sidebar gateway request: ${method}`));
    }
    return originalRequest<T>(...args);
  };
  let snapshot = createApplicationGatewaySnapshot({
    client,
    phase: "connected",
    hello: sidebarGatewayHello(),
    assistantAgentId: "main",
    sessionKey: "agent:main:main",
  });
  const listeners = new Set<(next: ApplicationGatewaySnapshot) => void>();
  const eventListeners = new Set<(event: { event: string; payload: unknown }) => void>();
  const publish = (patch: Partial<ApplicationGatewaySnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) {
      listener(snapshot);
    }
  };
  const gateway = {
    get snapshot() {
      return snapshot;
    },
    connection: {
      gatewayUrl: "ws://gateway.test",
      token: "",
      bootstrapToken: "",
      password: "",
    },
    connectionRevision: 0,
    setSessionKey: () => undefined,
    subscribe: (listener: (next: ApplicationGatewaySnapshot) => void) =>
      registerListener(listeners, listener),
    subscribeEvents: (listener: (event: { event: string; payload: unknown }) => void) =>
      registerListener(eventListeners, listener),
    updateSelfUser(
      patch: Partial<Omit<NonNullable<ApplicationGatewaySnapshot["selfUser"]>, "id">>,
    ) {
      if (!snapshot.selfUser) {
        return;
      }
      publish({ selfUser: { ...snapshot.selfUser, ...patch } });
    },
  } as unknown as ApplicationGateway;
  return {
    gateway,
    publish,
    publishEvent(event: string, payload: unknown) {
      for (const listener of eventListeners) {
        listener({ event, payload });
      }
    },
  };
}

export function createSessionState(agentId: string, keys: string[]) {
  const rows = keys.map((key, index) => ({
    key,
    sessionId: `session:${key}`,
    kind: "direct" as const,
    updatedAt: index + 1,
  }));
  return {
    ...emptySessionState(),
    result: sessionListResult(1, rows),
    agentId,
  };
}

export function successfulSessionPatch(key: string) {
  return {
    ok: true as const,
    path: "",
    key,
    entry: { sessionId: key },
  };
}

function usesPrimarySessionList(scope: SessionListOptions = {}) {
  return (
    (!scope.archivedFilter || scope.archivedFilter === "active") &&
    !scope.spawnedBy &&
    !scope.excludeSubagentKeys &&
    scope.source !== "dashboard" &&
    !scope.ownerId &&
    !scope.involvingMe
  );
}

export function createSessionsHarness(agentId: string, keys: string[]) {
  let state: SessionState = createSessionState(agentId, keys);
  let revision = 0;
  let canonicalListRevision = 1;
  const listeners = new Set<(next: SessionState) => void>();
  const notify = () => {
    revision += 1;
    for (const listener of listeners) {
      listener(state);
    }
  };
  const pullRequestSummaries = new Map<string, SessionCatalogPullRequestSummary>();
  const deletions = new Map<string, "pending" | "confirmed">();
  let sidebarFacts = { key: "", revision: 0 };
  const archiveProvenance = createSessionRowProvenance();
  const archiveState = createSessionArchiveState(
    (key) => state.result?.sessions.find((row) => row.key === key),
    notify,
    archiveProvenance,
  );
  const groupsCreate = vi.fn<SessionCapability["groupsCreate"]>(async () => "completed");
  const groupsPut = vi.fn(() => Promise.resolve<SessionGroupMutationResult>("completed"));
  const groupsRename = vi.fn(() => Promise.resolve<SessionGroupMutationResult>("completed"));
  const groupsDelete = vi.fn(() => Promise.resolve<SessionGroupMutationResult>("completed"));
  const groupsUpdate = vi.fn<SessionCapability["groupsUpdate"]>(async () => "completed");
  const create = vi.fn(() => Promise.resolve("agent:main:fork"));
  const patch = vi.fn((key: string, _patch: Parameters<SessionCapability["patch"]>[1]) =>
    Promise.resolve(successfulSessionPatch(key)),
  );
  const deleteSession = vi.fn((): Promise<SessionDeleteResult> =>
    Promise.resolve({ deleted: false }),
  );
  const deleteMany = vi.fn<SessionCapability["deleteMany"]>(() =>
    Promise.resolve({
      deleted: [],
      errors: [],
      preservedWorktrees: [],
    }),
  );
  const refresh = vi.fn((_options?: Parameters<SessionCapability["refresh"]>[0]) =>
    Promise.resolve(),
  );
  const refreshReplacement = vi.fn(() => Promise.resolve(state.result));
  const reconcileMutation = vi.fn<SessionCapability["reconcileMutation"]>(async () => ({
    status: "refreshed",
  }));
  const patchMany = vi.fn(
    async (
      targets: SessionsPatchManyParams["targets"],
      _patch: SessionsPatchManyParams["patch"],
    ): Promise<SessionsPatchManyResult> => ({
      outcomes: targets.map((target) => ({
        ok: true,
        key: target.key,
        ...(target.agentId ? { agentId: target.agentId } : {}),
      })),
    }),
  );
  const subscribeMessages = vi.fn(
    (key: string, options?: Parameters<SessionCapability["subscribeMessages"]>[1]) =>
      Promise.resolve({ key, agentId: options?.agentId ?? null }),
  );
  const unsubscribeMessages = vi.fn(
    (_subscription: Parameters<SessionCapability["unsubscribeMessages"]>[0]) => Promise.resolve(),
  );
  const list = vi.fn((_options?: Parameters<SessionCapability["list"]>[0]) =>
    Promise.resolve<SessionsListResult | null>(state.result),
  );
  const reconcile = vi.fn<SessionCapability["reconcile"]>((row, defaults, options) => {
    const result = reconcileSessionHistory(state.result, row, defaults, options);
    if (result === state.result) {
      return false;
    }
    state = { ...state, result };
    notify();
    return true;
  });
  let scopedSessions: SessionCapability | null = null;
  onTestFinished(() => scopedSessions?.dispose());
  const assignOwner = vi.fn<SessionCapability["assignOwner"]>(async (key, owner, options) => {
    const assigned = scopedSessions ? await scopedSessions.assignOwner(key, owner, options) : null;
    if (!assigned || !state.result) {
      return assigned;
    }
    state = {
      ...state,
      result: {
        ...state.result,
        sessions: state.result.sessions.map((row) =>
          row.key === key ? { ...row, owner: assigned } : row,
        ),
      },
    };
    notify();
    return assigned;
  });
  const sessions = {
    get revision() {
      return revision;
    },
    captureBootRoster: () => null,
    get state() {
      return state;
    },
    get presentation() {
      return state;
    },
    get eventSubscriptionError() {
      return scopedSessions?.eventSubscriptionError ?? null;
    },
    get canonicalListRevision() {
      return canonicalListRevision;
    },
    canonicalListReady: true,
    captureConnectionScope: () => scopedSessions?.captureConnectionScope() ?? null,
    isConnectionScopeCurrent: (
      scope: Parameters<SessionCapability["isConnectionScopeCurrent"]>[0],
    ) => scopedSessions?.isConnectionScopeCurrent(scope) ?? false,
    subscribe: (listener: (next: SessionState) => void) => registerListener(listeners, listener),
    subscribeCreated: () => () => undefined,
    isPreparedWorkSession: () => false,
    isRunVisuallyActive: (row: GatewaySessionRow) =>
      scopedSessions?.isRunVisuallyActive(row) ?? isSessionRunStateActive(row),
    pullRequestSummary: (key: string) => pullRequestSummaries.get(key),
    setPullRequestSummary(key: string, summary: SessionCatalogPullRequestSummary | undefined) {
      if (summary) {
        pullRequestSummaries.set(key, summary);
      } else {
        pullRequestSummaries.delete(key);
      }
      notify();
    },
    groupsLoad: () => Promise.resolve(),
    groupsStatus: () => "ready",
    groupsInvalidate: () => undefined,
    groupsCreate,
    groupsPut,
    groupsRename,
    groupsDelete,
    groupsUpdate,
    create,
    patch,
    sidebarPinnedMovePreview: () => false,
    hasPendingCategoryPatch: () => false,
    retirePinnedMovePreview: () => undefined,
    archiveVisibility: archiveState.visibility,
    beginArchive: archiveState.beginPending,
    assignOwner,
    patchMany,
    acknowledgeHiddenRuns: (...args: Parameters<SessionCapability["acknowledgeHiddenRuns"]>) =>
      scopedSessions!.acknowledgeHiddenRuns(...args),
    deletionState: (key: string) => deletions.get(key.trim()),
    // Keyed by value like the session owner's revision.
    get sidebarFactsRevision() {
      const factsKey = [
        ...[...pullRequestSummaries].map(
          ([key, summary]) => `pr\0${key}\0${JSON.stringify(summary)}`,
        ),
        ...archiveState.facts(),
        ...[...deletions].map(([key, deletion]) => `deletion\0${key}\0${deletion}`),
      ]
        .toSorted()
        .join("\n");
      if (factsKey !== sidebarFacts.key) {
        sidebarFacts = { key: factsKey, revision: sidebarFacts.revision + 1 };
      }
      return sidebarFacts.revision;
    },
    delete: deleteSession,
    deleteMany,
    list,
    listSnapshot(scope: Parameters<SessionCapability["listSnapshot"]>[0]) {
      if (usesPrimarySessionList(scope)) {
        return {
          result: state.result,
          agentId: state.agentId,
          loading: state.loading,
          error: state.error,
        };
      }
      return scopedSessions!.listSnapshot(scope);
    },
    setBackgroundLists: (...args: Parameters<SessionCapability["setBackgroundLists"]>) =>
      scopedSessions!.setBackgroundLists(...args),
    setNavigationRosterVisible: (visible: boolean) =>
      scopedSessions!.setNavigationRosterVisible(visible),
    subscribeList: (...args: Parameters<SessionCapability["subscribeList"]>) =>
      scopedSessions!.subscribeList(...args),
    observeList: (...args: Parameters<SessionCapability["observeList"]>) =>
      scopedSessions!.observeList(...args),
    refreshList(options: Parameters<SessionCapability["refreshList"]>[0]) {
      if (usesPrimarySessionList(options)) {
        return refresh(options);
      }
      return scopedSessions!.refreshList(options);
    },
    wakeList(scope: Parameters<SessionCapability["wakeList"]>[0]) {
      if (usesPrimarySessionList(scope)) {
        void refresh({ ...scope, force: true });
      } else {
        scopedSessions!.wakeList(scope);
      }
    },
    reconcile,
    captureReconcile: () => reconcile,
    describe: (
      params: Parameters<SessionCapability["describe"]>[0],
      options: Parameters<SessionCapability["describe"]>[1],
    ) =>
      scopedSessions!.describe(params, {
        ...options,
        client: options?.client ? (scopedClients.get(options.client) ?? options.client) : undefined,
      }),
    observeRow: (...args: Parameters<SessionCapability["observeRow"]>) =>
      scopedSessions!.observeRow(...args),
    inheritRow: (...args: Parameters<SessionCapability["inheritRow"]>) =>
      scopedSessions!.inheritRow(...args),
    projectRows: (rows: readonly GatewaySessionRow[]) => scopedSessions!.projectRows(rows),
    refresh,
    invalidate: (...args: Parameters<SessionCapability["invalidate"]>) =>
      scopedSessions!.invalidate(...args),
    refreshReplacement,
    reconcileMutation,
    subscribeMessages,
    unsubscribeMessages,
  } as unknown as SessionCapability;
  let boundGateway: ApplicationGateway | null = null;
  let boundSelection: ApplicationContext["agentSelection"] | null = null;
  const scopedClients = new WeakMap<SessionRequestClient, GatewayBrowserClient>();
  sidebarSessionGatewayBindings.set(sessions, (gateway, selection) => {
    if (boundGateway === gateway && boundSelection === selection) {
      return;
    }
    scopedSessions?.dispose();
    boundGateway = gateway;
    boundSelection = selection;
    const scopedClient = (client: GatewayBrowserClient | null): GatewayBrowserClient | null => {
      if (!client) {
        return null;
      }
      const existing = scopedClients.get(client);
      if (existing) {
        return existing;
      }
      const proxy = {
        request: async <T>(method: string, params?: unknown): Promise<T> => {
          if (method === "sessions.subscribe") {
            return { subscribed: true } as T;
          }
          if (method === "sessions.patchMany") {
            const { targets, patch: sessionPatch } = params as SessionsPatchManyParams;
            return (await patchMany(targets, sessionPatch)) as T;
          }
          if (method !== "sessions.list") {
            return client.request<T>(method, params);
          }
          const { archived, ...options } = (params ?? {}) as SessionListOptions & {
            archived?: true | "all";
          };
          if (!archived && usesPrimarySessionList(options)) {
            return state.result as T;
          }
          return (await list({
            ...options,
            ...(archived ? { archivedFilter: archived === true ? "archived" : "all" } : {}),
          })) as T;
        },
      } as GatewayBrowserClient;
      scopedClients.set(client, proxy);
      return proxy;
    };
    scopedSessions = createSessionCapability(
      {
        get snapshot() {
          const snapshot = gateway.snapshot;
          return { ...snapshot, client: scopedClient(snapshot.client) };
        },
        subscribe: (listener) =>
          gateway.subscribe((snapshot) =>
            listener({ ...snapshot, client: scopedClient(snapshot.client) }),
          ),
        subscribeEvents: (listener) => gateway.subscribeEvents(listener),
      },
      selection,
    );
    scopedSessions.subscribe(notify);
  });
  const fixtureResult = () => expectDefined(state.result, "session list fixture");
  const publish = (statePatch: Partial<SessionState>) => {
    state = { ...state, ...statePatch };
    notify();
  };
  return {
    get result() {
      return fixtureResult();
    },
    row(key: string) {
      return expectDefined(
        fixtureResult().sessions.find((row) => row.key === key),
        key,
      );
    },
    sessions,
    groupsCreate,
    groupsPut,
    groupsRename,
    groupsDelete,
    groupsUpdate,
    create,
    patch,
    patchMany,
    deleteSession,
    deleteMany,
    list,
    reconcile,
    refresh,
    refreshReplacement,
    reconcileMutation,
    subscribeMessages,
    unsubscribeMessages,
    /** Sets or clears a deletion the sidebar hides, as the session owner's deletions do. */
    setDeletionState(key: string, deletion: "pending" | "confirmed" | undefined) {
      if (deletion) {
        deletions.set(key, deletion);
      } else {
        deletions.delete(key);
      }
      notify();
    },
    publish,
    publishList(statePatch: Partial<SessionState>) {
      canonicalListRevision += 1;
      for (const row of statePatch.result?.sessions ?? []) {
        archiveProvenance.observeReadRow(row, canonicalListRevision, statePatch.agentId);
        if (row.archived === true || archiveState.visibility(row.key) === "archived") {
          archiveState.observe(row.key, row.archived === true, row);
        }
      }
      publish(statePatch);
    },
  };
}

export const createGateway = (client: GatewayBrowserClient): ApplicationGateway =>
  createGatewayHarness(client).gateway;

export const createSessions = (agentId: string, keys: string[]): SessionCapability =>
  createSessionsHarness(agentId, keys).sessions;

export function createContext(
  gateway: ApplicationGateway,
  sessions: SessionCapability,
  agentsList: AgentsListResult | null = null,
  approvalQueue: readonly ExecApprovalRequest[] = [],
  agentIdentity: AgentIdentityCapability = {
    get: () => null,
    entries: () => [],
    ensure: async () => undefined,
    invalidate: () => undefined,
    subscribe: () => () => undefined,
  },
): ApplicationContext {
  const selectedAgentId = sessions.state.agentId ?? "main";
  const agents = createAgentCapability({ snapshot: gateway.snapshot, subscribe: () => () => {} });
  agents.state.agentsList = agentsList;
  agents.ensureList = async () => agents.state.agentsList;
  onTestFinished(() => agents.dispose());
  const lifecycle = createSidebarContextLifecycle(gateway, agents, selectedAgentId);
  sidebarSessionGatewayBindings.get(sessions)?.(gateway, lifecycle.agentSelection);
  const router = createApplicationRouter();
  onTestFinished(() => router.stop());
  return {
    basePath: "",
    resourceBasePath: "",
    config: createApplicationConfigCapability({ resourceBasePath: "" }),
    gateway,
    ...lifecycle,
    chatSubmissions: createChatSubmissions(),
    assistantDock: new AssistantDock(),
    navigation: createApplicationNavigationPreferences(lifecycle.theme),
    navigate: vi.fn(),
    router,
    sessions,
    plugins: {
      registrations: () => [],
      selectedReplacement: () => undefined,
      subscribe: () => () => undefined,
      errors: [],
    },
    placementStartup: { pause: vi.fn<ApplicationContext["placementStartup"]["pause"]>() },
    agents,
    agentIdentity,
    runtimeConfig: {
      state: createInitialConfigState(gateway.snapshot),
      ensureLoaded: async () => undefined,
      ensureDisplayLoaded: async () => undefined,
      subscribe: () => () => undefined,
    },
    scopeUpgrade: hiddenScopeUpgradeCapability,
    overlays: {
      snapshot: { approvalQueue },
      subscribe: vi.fn<ApplicationOverlays["subscribe"]>(() => () => undefined),
    } as unknown as ApplicationOverlays,
  } as unknown as ApplicationContext;
}

export async function mountSidebar(
  gateway: ApplicationGateway,
  sessions: SessionCapability,
  _variant: "panel" | "drawer" = "panel",
  agentsList: AgentsListResult | null = null,
  approvalQueue: readonly ExecApprovalRequest[] = [],
  agentIdentity?: AgentIdentityCapability,
) {
  const context = createContext(gateway, sessions, agentsList, approvalQueue, agentIdentity);
  return mountSidebarContext(context, _variant);
}

export async function createSidebarElement(): Promise<SidebarLifecycleState> {
  const { getAppSidebarOwner } = await import("../components/app-sidebar.tsx");
  const element = document.createElement("openclaw-app-sidebar") as AppSidebarElement;
  return new Proxy(element, {
    get(target, key) {
      const owner = getAppSidebarOwner(target);
      if (key === "hostElement") {
        return target;
      }
      if (key === "updateComplete") {
        return target.updateComplete.then(() => {
          flush();
          return getAppSidebarOwner(target)?.updateComplete ?? true;
        });
      }
      const source = Reflect.has(target, key) ? target : owner;
      const value = source && Reflect.get(source, key);
      return typeof value === "function" && !vi.isMockFunction(value) ? value.bind(source) : value;
    },
    set(target, key, value) {
      if (Reflect.has(target, key)) {
        return Reflect.set(target, key, value);
      }
      const owner = getAppSidebarOwner(target);
      if (!owner) {
        return false;
      }
      const written = Reflect.set(owner, key, value);
      owner.invalidate();
      return written;
    },
  }) as SidebarLifecycleState;
}

export async function mountSidebarContext(
  context: ApplicationContext,
  _variant: "panel" | "drawer" = "panel",
  activeRouteId?: RouteId,
) {
  const { getAppSidebarOwner } = await import("../components/app-sidebar.tsx");
  const provider = createApplicationContextProvider(context);
  const sidebar = await createSidebarElement();
  const element = sidebar.hostElement;
  let mode = context.theme.settings.sidebarAgentsMode ?? "chip";
  sidebar.sidebarAgentsMode = mode;
  onTestFinished(
    context.theme.subscribe(() => {
      const next = context.theme.settings.sidebarAgentsMode ?? "chip";
      if (next !== mode) {
        mode = next;
        sidebar.sidebarAgentsMode = next;
      }
    }),
  );
  seedSidebarEveryonePreference(context.gateway);
  if (activeRouteId) {
    sidebar.activeRouteId = activeRouteId;
  }
  provider.append(element);
  document.body.append(provider);
  await sidebar.updateComplete;
  await waitForSolid(() => {
    if (!getAppSidebarOwner(element)) {
      throw new Error("Sidebar owner is not mounted");
    }
  });
  const owner = getAppSidebarOwner(element)!;
  await Promise.all([
    import("../components/app-sidebar-session-narration.ts"),
    owner.catalogRendererImport.load(),
    owner.sidebarMenus.preloadMenuRenderer(),
  ]);
  await sidebar.updateComplete;
  if (sidebar.querySelector("openclaw-channel-avatar")) {
    await customElements.whenDefined("openclaw-channel-avatar");
    const channelAvatars = sidebar.querySelectorAll<
      HTMLElement & { updateComplete: Promise<boolean> }
    >("openclaw-channel-avatar");
    await Promise.all(Array.from(channelAvatars, (avatar) => avatar.updateComplete));
  }
  return { provider, sidebar, context };
}

export async function mountSessionCatalogSidebar(client: GatewayBrowserClient) {
  const gateway = createGatewayHarness(client);
  gateway.publish({
    hello: {
      auth: { role: "operator", scopes: ["operator.read"] },
      features: { methods: ["sessions.catalog.list"] },
    } as ApplicationGatewaySnapshot["hello"],
  });
  const { sidebar } = await mountSidebar(
    gateway.gateway,
    createSessions("main", ["agent:main:main"]),
  );
  sidebar.connected = true;
  await sidebar.updateComplete;
  await vi.advanceTimersByTimeAsync(0);
  await sidebar.updateComplete;
  return { gateway, sidebar };
}

export const TWO_AGENTS = {
  defaultId: "main",
  mainKey: "main",
  scope: "per-sender",
  agents: [{ id: "main", identity: { name: "Molty" } }, { id: "research" }],
} as AgentsListResult;

export { manyAgents } from "./app-sidebar-setup.ts";

type CatalogHost = SessionsCatalogListResult["catalogs"][number]["hosts"][number];
const catalogWithHost = (catalogId: string, host: CatalogHost): SessionsCatalogListResult => ({
  catalogs: [
    {
      id: catalogId,
      label: catalogId === "codex" ? "Codex" : "Claude",
      capabilities: { continueSession: true, archive: true },
      hosts: [host],
    },
  ],
});

export const catalogPage = (
  sessions: Array<{ threadId: string; name: string; sessionKey?: string; color?: string }>,
  nextCursor?: string,
  catalogId = "codex",
): SessionsCatalogListResult =>
  catalogWithHost(catalogId, {
    hostId: "gateway:local",
    label: "Local Codex",
    kind: "gateway",
    connected: true,
    sessions: sessions.map((session) => ({
      ...session,
      status: "idle",
      archived: false,
      canContinue: true,
      canArchive: true,
    })),
    ...(nextCursor ? { nextCursor } : {}),
  });

export const catalogErrorPage = (message: string, catalogId = "codex"): SessionsCatalogListResult =>
  catalogWithHost(catalogId, {
    hostId: "gateway:local",
    label: "Unavailable host",
    kind: "gateway",
    connected: false,
    sessions: [],
    error: { code: "unavailable", message },
  });
