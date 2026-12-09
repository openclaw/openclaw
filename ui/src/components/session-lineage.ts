import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { GatewaySessionRow, SessionsListResult } from "../api/types.ts";
import { isSessionRouteId } from "../app-route-paths.ts";
import type { ApplicationContext } from "../app/context.ts";
import type {
  SessionCapability,
  SessionRowObservation,
  SessionRowTarget,
} from "../lib/sessions/index.ts";
import type { SessionListScope } from "../lib/sessions/session-capability.ts";
import {
  areUiSessionKeysEquivalent,
  isUiGlobalSessionKey,
  normalizeAgentId,
  normalizeDefaultMainSessionAliasForUi,
  parseAgentSessionKey,
  resolveUiConversationIdentity,
  resolveUiSessionNavigationParentKey,
  uiConversationMatches,
  type UiSessionDefaultsHost,
} from "../lib/sessions/session-key.ts";
import { isShallowEqualSessionRow } from "../lib/sessions/session-row-equality.ts";
import {
  createExistingSessionMatcher,
  matchesExistingSession,
} from "../lib/sessions/session-row-reconcile.ts";
import {
  collectKnownSessionRows,
  evictArchivedSessionLineage,
  fetchSessionLineage,
  publishActiveSessionLineage,
  publishActiveSessionRow,
  publishObservedSessionLineage,
  publishObservedSessionRow,
  retainActiveSessionRow,
  sessionLineageFailure,
  type RejectedLineageTarget,
  type SidebarChildSessionRead,
} from "./app-sidebar-child-session-data.ts";

type LineageOwner = {
  readonly context: ApplicationContext | undefined;
  readonly isSessionDataHostConnected: boolean;
  readonly sessionLineageVisible: boolean;
  sessionsResult: SessionsListResult | null;
  activeSessionLineageRoot: GatewaySessionRow | null;
  activeSessionLineageSelectedRow: GatewaySessionRow | null;
  childSessionRowsByParent: Readonly<Record<string, readonly GatewaySessionRow[]>>;
  requestSessionDataUpdate(): void;
};

type LineageScope = {
  key: string;
  selectedAgentId: string | null;
  gateway: ApplicationContext["gateway"];
  client: GatewayBrowserClient;
  sessions: SessionCapability;
  connectionRevision: number;
};

type DescriptorBinding = LineageScope & {
  target: SessionRowTarget;
  observation?: SessionRowObservation;
  refreshRequested: boolean;
};

type LineageRequest = {
  publishingSelected: boolean;
  promise: Promise<void>;
};

type RejectedWalk = RejectedLineageTarget & {
  rootRows: SessionsListResult["sessions"] | undefined;
  childRowsByParent: LineageOwner["childSessionRowsByParent"];
};

type LineageNavigation = Pick<LineageScope, "key" | "selectedAgentId" | "gateway" | "sessions"> & {
  identity: ReturnType<typeof resolveUiConversationIdentity>;
};

export function sessionLineageIdentityHost(
  context: ApplicationContext | undefined,
): UiSessionDefaultsHost {
  return {
    assistantAgentId:
      context?.agentSelection.state.selectedId ?? context?.gateway.snapshot.assistantAgentId,
    agentsList: context?.agents.state.agentsList,
    hello: context?.gateway.snapshot.hello,
  };
}

/** Owns routed ancestry requests and the selected descriptor's observation lease. */
export class SessionLineageOwner {
  routeKey: string | null = null;
  #settled: "loaded" | RejectedWalk | null = null;
  #request: LineageRequest | null = null;
  #retryTimer: ReturnType<typeof setTimeout> | null = null;
  #binding: DescriptorBinding | null = null;
  #navigation: LineageNavigation | null = null;

  constructor(
    private readonly owner: LineageOwner,
    private readonly route: () => { routeId: string | undefined; key: string },
    private readonly childScope: () => object,
  ) {}

  #selectedAgentId(): string | null {
    const selected = this.owner.context?.agentSelection.state.selectedId?.trim();
    return selected ? normalizeAgentId(selected) : null;
  }

  #identity(key: string) {
    return resolveUiConversationIdentity(sessionLineageIdentityHost(this.owner.context), key);
  }

  #scopeIsCurrent(scope: LineageScope): boolean {
    const context = this.owner.context;
    const route = this.route();
    return (
      this.owner.isSessionDataHostConnected &&
      isSessionRouteId(route.routeId) &&
      route.key.trim() === scope.key &&
      this.routeKey === scope.key &&
      this.#selectedAgentId() === scope.selectedAgentId &&
      context?.sessions === scope.sessions &&
      context.gateway === scope.gateway &&
      scope.sessions.captureConnectionScope() !== null &&
      scope.gateway.snapshot.phase === "connected" &&
      scope.gateway.snapshot.client === scope.client &&
      scope.gateway.connectionRevision === scope.connectionRevision
    );
  }

  #bindingIsCurrent(binding: DescriptorBinding): boolean {
    const identity = this.#identity(binding.key);
    return (
      this.#binding === binding &&
      this.#scopeIsCurrent(binding) &&
      identity.sessionKey === binding.target.key &&
      (identity.agentId ?? binding.selectedAgentId) === binding.target.agentId &&
      (binding.observation?.isCurrent() ?? true)
    );
  }

  #retireWalk(): void {
    this.#request = null;
    this.#settled = null;
    if (this.#retryTimer !== null) {
      globalThis.clearTimeout(this.#retryTimer);
      this.#retryTimer = null;
    }
  }

  #retire(): void {
    const binding = this.#binding;
    this.#binding = null;
    binding?.observation?.dispose();
    this.#retireWalk();
  }

  #clearPresentation(): void {
    this.owner.activeSessionLineageRoot = null;
    this.owner.activeSessionLineageSelectedRow = null;
  }

  #evictPreviousLineage(): void {
    if (this.routeKey && this.#identity(this.routeKey).sessionKey !== "global") {
      evictArchivedSessionLineage(this.owner, this.routeKey);
    }
  }

  synchronize(): void {
    const route = this.route();
    const context = this.owner.context;
    const key = isSessionRouteId(route.routeId) ? route.key.trim() : "";
    const identity = key ? this.#identity(key) : null;
    const selectedAgentId = this.#selectedAgentId();
    const previous = this.#navigation;
    if (!key || !identity || !context) {
      this.#navigation = null;
    } else if (
      previous?.key !== key ||
      previous.identity.sessionKey !== identity.sessionKey ||
      previous.identity.agentId !== identity.agentId ||
      previous.selectedAgentId !== selectedAgentId ||
      previous.sessions !== context.sessions ||
      previous.gateway !== context.gateway
    ) {
      // Navigation owns this token even while describes fail or a SID lease retires.
      this.#navigation = {
        key,
        identity,
        selectedAgentId,
        sessions: context.sessions,
        gateway: context.gateway,
      };
    }
    if (
      this.routeKey !== null &&
      (!isSessionRouteId(route.routeId) || route.key.trim() !== this.routeKey)
    ) {
      this.#evictPreviousLineage();
      this.#retire();
      this.routeKey = null;
      this.#clearPresentation();
      this.owner.requestSessionDataUpdate();
    } else if (
      previous !== this.#navigation ||
      (this.#binding && !this.#bindingIsCurrent(this.#binding))
    ) {
      this.#retire();
      this.#clearPresentation();
      this.owner.requestSessionDataUpdate();
    }
  }

  reset(preserveOperatorContext: boolean): void {
    // A list/filter generation does not retire a still-owned descriptor read.
    // The capability's ledger, route and connection decide that lease's lifetime.
    if (this.#binding && this.#bindingIsCurrent(this.#binding)) {
      // A rejected walk waits for its row to appear in a page used by load().
      if (this.#binding.target.key !== "global" && (!this.#settled || this.#settled === "loaded")) {
        this.#retireWalk();
      }
      this.#publish(this.#binding, this.#binding.observation?.row ?? null);
      return;
    }
    this.#retire();
    if (!preserveOperatorContext) {
      this.routeKey = null;
      this.#clearPresentation();
    }
  }

  disconnect(): void {
    this.#navigation = null;
    this.#retire();
  }

  #publish(binding: DescriptorBinding, row: GatewaySessionRow | null): void {
    if (!this.#bindingIsCurrent(binding)) {
      return;
    }
    const previous = this.#selectedRow();
    if (row) {
      if (binding.target.key === "global") {
        publishObservedSessionRow(this.owner, row, binding.sessions.inheritRow);
      } else {
        retainActiveSessionRow(this.owner, row, previous, binding.sessions.inheritRow);
      }
    } else {
      this.#clearPresentation();
    }
    if (
      binding.target.key !== "global" &&
      !this.#request?.publishingSelected &&
      previous &&
      row &&
      ((previous.sessionId && row.sessionId && previous.sessionId !== row.sessionId) ||
        normalizeDefaultMainSessionAliasForUi(resolveUiSessionNavigationParentKey(previous)) !==
          normalizeDefaultMainSessionAliasForUi(resolveUiSessionNavigationParentKey(row)))
    ) {
      // Pending ancestry belongs to the previous row as much as a completed walk does.
      this.#retireWalk();
    }
  }

  #observe(scope: LineageScope, target: SessionRowTarget): DescriptorBinding {
    const binding: DescriptorBinding = { ...scope, target, refreshRequested: false };
    // Registration may synchronously deliver a held live row.
    this.#binding = binding;
    binding.observation = scope.sessions.observeRow(
      target,
      (row) => {
        if (this.#binding !== binding) {
          return;
        }
        if (!this.#bindingIsCurrent(binding)) {
          this.synchronize();
          return;
        }
        this.#publish(binding, row);
        const rejected = this.#settled === "loaded" ? null : this.#settled;
        if (
          this.#request === null &&
          (rejected ? row && matchesExistingSession(row, rejected.key, rejected.agentId) : !row)
        ) {
          this.#settled = null;
        }
        this.owner.requestSessionDataUpdate();
      },
      {
        onInvalidate: (reason) => {
          if (reason === "runner-availability" && this.#bindingIsCurrent(binding)) {
            binding.refreshRequested = true;
            this.#settled = null;
            if (this.owner.sessionLineageVisible) {
              // Join the event's shared descriptor before a later event retires its cache entry.
              void this.load(binding.key);
            }
            this.owner.requestSessionDataUpdate();
          }
        },
      },
    );
    this.synchronize();
    if (!this.#bindingIsCurrent(binding)) {
      binding.observation.dispose();
      return binding;
    }
    this.#publish(binding, binding.observation.row);
    return binding;
  }

  #selectedRow(): GatewaySessionRow | undefined {
    return (
      this.owner.activeSessionLineageSelectedRow ??
      this.owner.sessionsResult?.sessions.find((row) =>
        areUiSessionKeysEquivalent(row.key, this.routeKey),
      )
    );
  }

  captureChildRead(sourceListScope?: SessionListScope): SidebarChildSessionRead {
    this.synchronize();
    const navigation = this.#navigation;
    const key = navigation?.key;
    const sessions = this.owner.context?.sessions;
    const gateway = this.owner.context?.gateway;
    const connection = sessions?.captureConnectionScope();
    const identityHost = sessionLineageIdentityHost(this.owner.context);
    const global = navigation?.identity.sessionKey === "global";
    const binding = global ? this.#binding : null;
    const observed = binding?.observation?.captureReconcile();
    const read = !global ? sessions?.captureReconcile() : undefined;
    const reconcile: SessionCapability["reconcile"] | undefined = read
      ? (row, defaults, options) => read(row, defaults, { ...options, sourceListScope })
      : undefined;
    const isCurrent = () =>
      this.owner.isSessionDataHostConnected &&
      sessions === this.owner.context?.sessions &&
      gateway === this.owner.context?.gateway &&
      Boolean(connection && sessions?.isConnectionScopeCurrent(connection));
    const isSelected = () => {
      this.synchronize();
      return isCurrent() && navigation !== null && navigation === this.#navigation;
    };
    return {
      isCurrent,
      reconcile: (row) => {
        const matches = global
          ? uiConversationMatches(identityHost, key, row.key, row.agentId)
          : areUiSessionKeysEquivalent(row.key, key);
        if (!matches || !isSelected()) {
          return { status: "not-selected" };
        }
        if (!global) {
          const accepted =
            reconcile && sessions
              ? publishActiveSessionRow(this.owner, row, reconcile, sessions.inheritRow, isSelected)
              : null;
          if (!isSelected()) {
            return { status: "not-selected" };
          }
          return { status: "selected", row: accepted };
        }
        // A retired incarnation is an admission rejection, not a navigation change.
        if (!binding || !observed || !this.#bindingIsCurrent(binding)) {
          return { status: "selected", row: null };
        }
        const outcome = observed(row);
        if (!isSelected()) {
          return { status: "not-selected" };
        }
        if (outcome.status === "current") {
          this.#publish(binding, outcome.row);
          return { status: "selected", row: outcome.row };
        }
        this.synchronize();
        return { status: "selected", row: null };
      },
    };
  }

  #hasRecoveredRow(rejected: RejectedWalk): boolean {
    // Only the selected global descriptor's observation can restore that read.
    if (this.#binding?.target.key === "global" && isUiGlobalSessionKey(rejected.key)) {
      return false;
    }
    const roots = this.owner.sessionsResult?.sessions;
    const children = this.owner.childSessionRowsByParent;
    const rootsChanged = roots !== rejected.rootRows;
    const childrenChanged = children !== rejected.childRowsByParent;
    if (!rootsChanged && !childrenChanged) {
      return false;
    }
    rejected.rootRows = roots;
    rejected.childRowsByParent = children;
    const matches = createExistingSessionMatcher(rejected.key, rejected.agentId);
    return (
      (rootsChanged && !!roots?.some(matches)) ||
      (childrenChanged && Object.values(children).some((rows) => rows.some(matches)))
    );
  }

  load(sessionKey: string): Promise<void> {
    this.synchronize();
    const key = sessionKey.trim();
    const creation = this.owner.context?.chatSubmissions?.readCreate()?.creation;
    // A displayed provisional key has no authoritative descriptor to discover yet.
    if (creation?.sessionKey === key && !creation.admitted) {
      return Promise.resolve();
    }
    if (key !== this.routeKey) {
      this.#evictPreviousLineage();
      this.#retire();
      this.routeKey = key;
      this.#clearPresentation();
      this.owner.requestSessionDataUpdate();
    }
    if (this.#request) {
      return this.#request.promise;
    }
    const rejected = this.#settled;
    if (rejected && rejected !== "loaded" && this.#hasRecoveredRow(rejected)) {
      this.#settled = null;
    }
    const { gateway, sessions } = this.owner.context ?? {};
    const client = gateway?.snapshot.client;
    if (!key || this.#settled || this.#retryTimer !== null || !gateway || !sessions || !client) {
      return Promise.resolve();
    }
    const scope: LineageScope = {
      key,
      gateway,
      sessions,
      client,
      selectedAgentId: this.#selectedAgentId(),
      connectionRevision: gateway.connectionRevision,
    };
    if (!this.#scopeIsCurrent(scope)) {
      return Promise.resolve();
    }
    const identity = this.#identity(key);
    if (identity.sessionKey === "global" && !identity.agentId) {
      return Promise.resolve();
    }
    const agentId = identity.agentId ?? scope.selectedAgentId;
    const retainedBinding = this.#binding;
    const binding = agentId
      ? (retainedBinding ?? this.#observe(scope, { key: identity.sessionKey, agentId }))
      : null;
    if (binding && !this.#bindingIsCurrent(binding)) {
      return Promise.resolve();
    }
    const globalBinding = identity.sessionKey === "global" ? binding : null;
    const heldRoot = () => {
      const row = binding?.observation?.row;
      if (!row || resolveUiSessionNavigationParentKey(row)) {
        return undefined;
      }
      const { key: rowKey, sessionId, snapshotAt } = row;
      const qualified = parseAgentSessionKey(rowKey) !== null;
      const matches = (candidate: GatewaySessionRow) =>
        candidate === row ||
        (qualified &&
          candidate.key === rowKey &&
          candidate.sessionId === sessionId &&
          candidate.snapshotAt === snapshotAt &&
          Object.keys(row).every((field) => Object.hasOwn(candidate, field)) &&
          isShallowEqualSessionRow(candidate, row));
      return sessions.state.result?.sessions.some(matches) &&
        this.owner.sessionsResult?.sessions.some(matches)
        ? row
        : undefined;
    };
    // Reuse a held descriptor; an empty retained observation still needs the initial lookup.
    const descriptorBinding =
      globalBinding ??
      ((binding === retainedBinding && binding?.observation?.row) ||
      binding?.refreshRequested ||
      heldRoot()
        ? binding
        : null);
    const childScope = this.childScope();
    const request: LineageRequest = {
      publishingSelected: false,
      promise: Promise.resolve(),
    };
    this.#request = request;
    // Defer execution until the one public completion promise is installed.
    request.promise = Promise.resolve().then(async () => {
      const isCurrent = () =>
        request === this.#request &&
        this.#scopeIsCurrent(scope) &&
        this.#identity(key).sessionKey === identity.sessionKey &&
        this.#identity(key).agentId === identity.agentId &&
        (globalBinding ? this.#bindingIsCurrent(globalBinding) : childScope === this.childScope());
      const rootRows = this.owner.sessionsResult?.sessions;
      const childRowsByParent = this.owner.childSessionRowsByParent;
      const lineage = await fetchSessionLineage({
        client,
        sessions,
        sessionKey: key,
        captureReconcile: sessions.captureReconcile,
        knownRows: () => collectKnownSessionRows(rootRows ?? [], childRowsByParent),
        isCurrent,
        ...(descriptorBinding
          ? {
              readSelected: async () => {
                const observation = descriptorBinding.observation;
                if (!observation || !isCurrent()) {
                  return undefined;
                }
                if (observation.row && !descriptorBinding.refreshRequested) {
                  return observation.row;
                }
                descriptorBinding.refreshRequested = false;
                const reconcile = observation.captureReconcile();
                const described = await descriptorBinding.sessions
                  .describe(
                    {
                      key: descriptorBinding.key,
                      ...(isUiGlobalSessionKey(descriptorBinding.key)
                        ? { agentId: descriptorBinding.target.agentId }
                        : {}),
                    },
                    { client: descriptorBinding.client },
                  )
                  .catch((error: unknown) => {
                    if (sessionLineageFailure(error) === "retryable") {
                      descriptorBinding.refreshRequested = true;
                    }
                    throw error;
                  });
                if (!isCurrent()) {
                  return undefined;
                }
                const outcome = reconcile(
                  described?.session
                    ? {
                        ...described.session,
                        runtimeSampledAt: described.session.runtimeSampledAt ?? Date.now(),
                      }
                    : undefined,
                );
                if (outcome.status !== "current") {
                  return observation.row ?? undefined;
                }
                this.#publish(descriptorBinding, outcome.row);
                return outcome.row ?? undefined;
              },
            }
          : {
              publishSelected: (row, reconcile) => {
                // This walk follows the admitted parent after synchronous observation delivery.
                request.publishingSelected = true;
                try {
                  return publishActiveSessionRow(
                    this.owner,
                    row,
                    reconcile,
                    sessions.inheritRow,
                    isCurrent,
                  );
                } finally {
                  request.publishingSelected = false;
                }
              },
            }),
      });
      if (!lineage || !isCurrent()) {
        if (request === this.#request) {
          this.#request = null;
          this.synchronize();
        }
        return;
      }
      if (globalBinding) {
        const row = globalBinding.observation?.row;
        if (row) {
          publishObservedSessionLineage(this.owner, lineage, row, sessions.inheritRow);
        } else {
          this.#clearPresentation();
        }
      } else {
        const row = heldRoot();
        if (row) {
          lineage.selectedObservation = { source: "observed", row };
        }
        publishActiveSessionLineage(this.owner, key, lineage, sessions.inheritRow, isCurrent);
      }
      if (!isCurrent()) {
        return;
      }
      this.#request = null;
      if (lineage.lookupFailure === "retryable") {
        this.#retryTimer = globalThis.setTimeout(() => {
          this.#retryTimer = null;
          if (this.routeKey === key) {
            this.owner.requestSessionDataUpdate();
          }
        }, 5_000);
      } else {
        this.#settled = binding?.refreshRequested
          ? null
          : lineage.lookupFailure
            ? { ...lineage.lookupFailure, rootRows, childRowsByParent }
            : "loaded";
      }
      this.owner.requestSessionDataUpdate();
    });
    return request.promise;
  }
}
