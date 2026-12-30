import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionCatalogPullRequestSummary } from "../../../packages/gateway-protocol/src/schema/sessions-catalog.js";
import type {
  ControlUiSessionPullRequest,
  ControlUiSessionPullRequests,
  ControlUiSessionPullRequestSnapshot,
  ControlUiSessionPullRequestsChanged,
} from "../../../src/gateway/control-ui-contract.js";
import {
  CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT,
  CONTROL_UI_SESSION_PULL_REQUESTS_MAX_KEYS,
  SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
} from "../../../src/gateway/control-ui-contract.js";
import { operatorScopeSatisfied } from "../../../src/shared/operator-scope-compat.js";
import { pendingReconnectReply } from "../app/connection-bootstrap.ts";
import type { ApplicationGateway } from "../app/gateway.ts";
import { createGatewayConnectionLifecycle } from "./gateway-connection-lifecycle.ts";
import { canCallGatewayMethod } from "./gateway-methods.ts";
import { createGatewaySetSyncLifecycle } from "./gateway-set-sync-lifecycle.ts";
import { primarySessionPullRequest } from "./session-pull-request-presentation.ts";
import { readSessionChangedEvent } from "./sessions/reconcile.ts";
import { uiSessionEventMatches } from "./sessions/session-key.ts";

export function sessionGitHubRepository(
  snapshot: ControlUiSessionPullRequests | undefined,
): { owner: string; repo: string } | null {
  const repository = snapshot?.repository ?? snapshot?.branch ?? snapshot?.pullRequests[0];
  return repository ? { owner: repository.owner, repo: repository.repo } : null;
}

export function summarizeSessionPullRequests(
  pullRequests: readonly ControlUiSessionPullRequest[],
  previous?: SessionCatalogPullRequestSummary,
): SessionCatalogPullRequestSummary | undefined {
  const current = primarySessionPullRequest(pullRequests);
  if (!current) {
    return undefined;
  }
  const numbers = [...new Set(pullRequests.map((pullRequest) => pullRequest.number))]
    .slice(0, 20)
    .toSorted((left, right) => left - right);
  return previous?.state === current.state && previous.numbers.join(",") === numbers.join(",")
    ? previous
    : { numbers, state: current.state };
}

const STRUCTURAL_SESSION_REASONS = new Set<unknown>([
  "new",
  "reset",
  "branch-switch",
  "fork",
  "rewind",
]);

export type SessionPullRequestSnapshotStore = {
  watch: (
    owner: object,
    sessionKeys: readonly string[],
    options?: {
      foreground?: boolean;
      passive?: boolean;
      lingeringKeys?: readonly string[];
      automatic?: boolean;
    },
  ) => void;
  unwatch: (owner: object) => void;
  load: (
    owner: object,
    sessionKey: string,
  ) => Promise<ControlUiSessionPullRequestSnapshot | undefined>;
  refresh: (sessionKey: string, options?: { automatic?: boolean }) => boolean;
  get: (sessionKey: string) => ControlUiSessionPullRequestSnapshot | undefined;
  subscribe: (listener: () => void) => () => void;
};

const stores = new WeakMap<ApplicationGateway, SessionPullRequestSnapshotStore>();

function sameKeys(left: string[], right: string[]) {
  return left.length === right.length && left.every((key, index) => key === right[index]);
}

function readChangedSessions(
  payload: unknown,
): ControlUiSessionPullRequestsChanged["sessions"] | null {
  if (!payload || typeof payload !== "object" || !("sessions" in payload)) {
    return null;
  }
  const sessions = (payload as { sessions?: unknown }).sessions;
  return asNullableRecord(sessions) as ControlUiSessionPullRequestsChanged["sessions"] | null;
}

export function sessionPullRequestsForGateway(
  gateway: ApplicationGateway,
): SessionPullRequestSnapshotStore {
  const existing = stores.get(gateway);
  if (existing) {
    return existing;
  }
  const watchedByOwner = new Map<
    object,
    {
      keys: Set<string>;
      lingeringKeys: Set<string>;
      foreground: boolean;
      passive: boolean;
      explicit: boolean;
    }
  >();
  let watchedKeySet: Set<string> | undefined;
  let orderedRequestedKeys: string[] = [];
  let orderedPassiveKeys: string[] = [];
  const loadTokens = new WeakMap<object, object>();
  const snapshots = new Map<string, ControlUiSessionPullRequestSnapshot>();
  const listeners = new Set<() => void>();
  const waiters = new Map<
    string,
    Set<(snapshot: ControlUiSessionPullRequestSnapshot | undefined) => void>
  >();
  const pendingRefreshes = new Map<string, boolean>();
  const automaticRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const connection = createGatewayConnectionLifecycle(gateway.snapshot);
  let subscriptionMayExist = false;
  let declaredPassive = new Set<string>();
  let inFlight: {
    sessionKeys: string[];
    refreshing: Map<string, boolean>;
  } | null = null;
  let deferred: Promise<boolean> | undefined;
  // A reconnect can defer the replacement even after the current request is acknowledged.
  const retainedPassive = () => (inFlight || deferred ? declaredPassive : undefined);

  const canReadPullRequests = () =>
    canCallGatewayMethod(gateway.snapshot, SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD, "operator.read");
  const canReadAllPullRequests = () =>
    operatorScopeSatisfied("operator.read", gateway.snapshot.hello?.auth?.scopes ?? []);
  let broadRead = canReadAllPullRequests();

  const notify = () => Array.from(listeners).forEach((listener) => listener());

  const settle = (sessionKey: string, snapshot?: ControlUiSessionPullRequestSnapshot) => {
    const pending = waiters.get(sessionKey);
    if (!pending) {
      return;
    }
    waiters.delete(sessionKey);
    for (const resolve of pending) {
      resolve(snapshot);
    }
  };

  const clearSnapshotsAndWaiters = () => {
    const hadSnapshots = snapshots.size > 0;
    declaredPassive.clear();
    snapshots.clear();
    for (const key of waiters.keys()) {
      settle(key);
    }
    if (hadSnapshots) {
      notify();
    }
  };

  const matchesSession = (sessionKey: string, eventKey: string, agentId?: string | null) =>
    uiSessionEventMatches(
      {
        assistantAgentId: gateway.snapshot.assistantAgentId,
        hello: gateway.snapshot.hello,
        sessionKey,
      },
      eventKey,
      agentId,
    );

  const watchedKeys = () => {
    if (watchedKeySet) {
      return watchedKeySet;
    }
    const keys = new Map<string, number>();
    for (const watched of watchedByOwner.values()) {
      if (watched.passive && !canReadAllPullRequests()) {
        continue;
      }
      for (const key of watched.lingeringKeys) {
        keys.set(key, Math.max(keys.get(key) ?? 0, 0));
      }
      for (const key of watched.keys) {
        const priority = watched.passive ? 1 : watched.foreground ? 3 : 2;
        keys.set(key, Math.max(keys.get(key) ?? 0, priority));
      }
    }
    const ordered = [...keys]
      .toSorted(
        ([leftKey, leftPriority], [rightKey, rightPriority]) =>
          rightPriority - leftPriority || leftKey.localeCompare(rightKey),
      )
      .slice(0, CONTROL_UI_SESSION_PULL_REQUESTS_MAX_KEYS);
    watchedKeySet = new Set(ordered.map(([key]) => key));
    orderedRequestedKeys = ordered.filter(([, priority]) => priority > 1).map(([key]) => key);
    orderedPassiveKeys = ordered.filter(([, priority]) => priority <= 1).map(([key]) => key);
    return watchedKeySet;
  };

  const requestedKeys = () => {
    watchedKeys();
    return orderedRequestedKeys;
  };

  const pruneUnwatched = (previous: ReadonlySet<string>) => {
    const watched = watchedKeys();
    const requested = new Set(requestedKeys());
    let changed = false;
    for (const [key, timer] of automaticRefreshTimers) {
      if (!requested.has(key)) {
        clearTimeout(timer);
        automaticRefreshTimers.delete(key);
      }
    }
    for (const refreshes of [pendingRefreshes, inFlight?.refreshing]) {
      for (const key of refreshes?.keys() ?? []) {
        if (!requested.has(key)) {
          refreshes?.delete(key);
        }
      }
    }
    for (const key of waiters.keys()) {
      if (!requested.has(key)) {
        settle(key);
      }
    }
    for (const key of snapshots.keys()) {
      if (previous.has(key) !== watched.has(key)) {
        changed = true;
      }
      if (!watched.has(key) && !retainedPassive()?.has(key)) {
        snapshots.delete(key);
      }
    }
    if (changed) {
      notify();
    }
  };

  const isActive = () => watchedByOwner.size > 0 || listeners.size > 0 || waiters.size > 0;

  const rememberRefresh = (key: string, explicit: boolean) => {
    pendingRefreshes.set(key, explicit || pendingRefreshes.get(key) === true);
  };

  const retainRefreshIntent = (keys: readonly string[]) => {
    for (const [key, explicit] of inFlight?.refreshing ?? []) {
      if (keys.includes(key)) {
        rememberRefresh(key, explicit);
      }
    }
  };

  const retireConnection = () => {
    deferred = undefined;
    subscriptionMayExist = false;
    retainRefreshIntent(requestedKeys());
    for (const key of pendingRefreshes.keys()) {
      pendingRefreshes.set(key, false);
    }
    lifecycle.clearRequest();
    inFlight = null;
    clearSnapshotsAndWaiters();
  };

  const handleGatewaySnapshot = (snapshot: ApplicationGateway["snapshot"]) => {
    const changed = connection.transition(snapshot);
    const nextBroadRead = canReadAllPullRequests();
    const readScopeChanged = broadRead !== nextBroadRead;
    broadRead = nextBroadRead;
    if (changed || readScopeChanged) {
      watchedKeySet = undefined;
      retireConnection();
    }
    if (changed || readScopeChanged || snapshot.hello !== lifecycle.requestHello) {
      lifecycle.resetRetry();
      lifecycle.schedule();
    }
  };

  const handleGatewayEvent: Parameters<ApplicationGateway["subscribeEvents"]>[0] = (event) => {
    if (event.event === "agent" || event.event === "session.tool") {
      const payload = asNullableRecord(event.payload);
      const data = asNullableRecord(payload?.data);
      if (
        typeof payload?.sessionKey !== "string" ||
        !(
          (payload.stream === "tool" && data?.phase === "result") ||
          (payload.stream === "lifecycle" && (data?.phase === "end" || data?.phase === "error"))
        )
      ) {
        return;
      }
      for (const sessionKey of requestedKeys()) {
        if (
          matchesSession(
            sessionKey,
            payload.sessionKey,
            typeof payload.agentId === "string" ? payload.agentId : undefined,
          )
        ) {
          refresh(sessionKey, { automatic: true });
        }
      }
      return;
    }
    if (event.event === "sessions.changed") {
      const changed = readSessionChangedEvent(event.payload);
      const reason = asNullableRecord(event.payload)?.reason;
      if (
        !changed &&
        ["delete", "sharing", "profile-identity"].includes(String(reason)) &&
        !operatorScopeSatisfied("operator.read", gateway.snapshot.hello?.auth?.scopes ?? [])
      ) {
        clearSnapshotsAndWaiters();
        for (const key of requestedKeys()) {
          enqueueRefresh(key);
        }
        return;
      }
      if (!changed || !STRUCTURAL_SESSION_REASONS.has(reason)) {
        return;
      }
      const retained = new Set([...watchedKeys(), ...(retainedPassive() ?? [])]);
      const matchingKeys = [...retained].filter((sessionKey) =>
        matchesSession(sessionKey, changed.key, changed.agentId),
      );
      if (matchingKeys.length === 0) {
        return;
      }
      let removed = false;
      for (const sessionKey of matchingKeys) {
        removed = snapshots.delete(sessionKey) || removed;
        refresh(sessionKey, { automatic: true });
      }
      if (removed) {
        notify();
      }
      return;
    }
    if (event.event !== CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT) {
      return;
    }
    const changed = readChangedSessions(event.payload);
    if (!changed) {
      return;
    }
    const watched = watchedKeys();
    let updated = false;
    for (const [sessionKey, snapshot] of Object.entries(changed)) {
      if (!watched.has(sessionKey) && !retainedPassive()?.has(sessionKey)) {
        continue;
      }
      const current = snapshots.get(sessionKey);
      const repository = sessionGitHubRepository(snapshot);
      const currentRepository = sessionGitHubRepository(current);
      const currentBranch = current?.branch?.branch ?? current?.pullRequests[0]?.branch;
      const canRetainCurrent =
        (!repository ||
          (repository.owner === currentRepository?.owner &&
            repository.repo === currentRepository?.repo)) &&
        (!snapshot.branch || !currentBranch || snapshot.branch.branch === currentBranch);
      let next = snapshot;
      if (
        current &&
        !snapshot.discardPrevious &&
        canRetainCurrent &&
        (snapshot.branchRead === false ||
          snapshot.status === "rate-limited" ||
          snapshot.status === "unavailable") &&
        snapshot.pullRequests.length === 0
      ) {
        next = {
          ...snapshot,
          pullRequests: current.pullRequests,
          branch: snapshot.branch ?? current.branch,
          repository: snapshot.repository ?? current.repository,
        };
      }
      if (snapshot.branchRead === false && current?.taskPullRequests) {
        const retained = new Map(
          current.taskPullRequests.map((task) => [task.url, task.pullRequest]),
        );
        next = {
          ...next,
          taskPullRequests: snapshot.taskPullRequests?.map((task) => {
            const prior = retained.get(task.url);
            return Object.assign({}, task, {
              pullRequest:
                prior && prior.state === (task.pullRequest?.state ?? prior.state)
                  ? prior
                  : task.pullRequest,
            });
          }),
        };
      }
      snapshots.set(sessionKey, next);
      updated ||= watched.has(sessionKey);
      settle(sessionKey, next);
    }
    if (updated) {
      notify();
    }
  };

  const lifecycle = createGatewaySetSyncLifecycle(gateway, {
    sync,
    onSnapshot: handleGatewaySnapshot,
    onEvent: handleGatewayEvent,
    onAttach: () => {
      handleGatewaySnapshot(gateway.snapshot);
      lifecycle.clearRequest();
    },
    onDetach: () => {
      deferred = undefined;
      pendingRefreshes.clear();
      inFlight = null;
      declaredPassive.clear();
      snapshots.clear();
      for (const timer of automaticRefreshTimers.values()) {
        clearTimeout(timer);
      }
      automaticRefreshTimers.clear();
    },
  });

  function sync() {
    const snapshot = gateway.snapshot;
    const client = snapshot.client;
    if (!canReadPullRequests() || !client) {
      retainRefreshIntent(requestedKeys());
      lifecycle.clearRequest();
      inFlight = null;
      clearSnapshotsAndWaiters();
      if (!isActive()) {
        lifecycle.detach();
      }
      return;
    }
    const desiredKeys = requestedKeys();
    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    const sessionKeys = hidden ? [] : desiredKeys;
    const passiveSessionKeys = hidden ? [] : orderedPassiveKeys;
    const active = sessionKeys.toSorted();
    const signature = JSON.stringify([active, passiveSessionKeys.toSorted()]);
    const hasKeys = sessionKeys.length > 0 || passiveSessionKeys.length > 0;
    if (!hasKeys && !subscriptionMayExist) {
      if (!isActive()) {
        lifecycle.detach();
      }
      return;
    }
    const sameRequest = lifecycle.matchesRequest(signature);
    if (inFlight && !sameRequest) {
      if (
        hasKeys &&
        lifecycle.requestHello === snapshot.hello &&
        sameKeys(inFlight.sessionKeys, active) &&
        pendingRefreshes.size === 0
      ) {
        return;
      }
      retainRefreshIntent(desiredKeys);
    }
    const reply = pendingReconnectReply(client);
    const refreshSessionKeys = sessionKeys.filter((key) =>
      reply ? pendingRefreshes.get(key) : pendingRefreshes.has(key),
    );
    if (reply && hasKeys) {
      if (deferred !== reply) {
        deferred = reply;
        void reply.then((resume) => {
          if (deferred === reply) {
            deferred = undefined;
            if (resume && gateway.snapshot.client === client) {
              lifecycle.schedule();
            }
          }
        });
      }
      if (
        !refreshSessionKeys.length &&
        ![...watchedByOwner.values()].some((watch) => watch.explicit)
      ) {
        return;
      }
    }
    if (sameRequest && (inFlight || !refreshSessionKeys.length)) {
      if (!isActive()) {
        lifecycle.detach();
      }
      return;
    }
    const refreshing = new Map<string, boolean>();
    for (const key of declaredPassive) {
      if (!watchedKeys().has(key)) {
        snapshots.delete(key);
      }
    }
    declaredPassive = new Set(passiveSessionKeys);
    inFlight = hasKeys ? { sessionKeys: active, refreshing } : null;
    for (const key of refreshSessionKeys) {
      refreshing.set(key, pendingRefreshes.get(key) === true);
      pendingRefreshes.delete(key);
    }
    subscriptionMayExist ||= hasKeys;
    lifecycle.send(
      client,
      SESSION_PULL_REQUESTS_SUBSCRIBE_METHOD,
      {
        sessionKeys,
        ...(passiveSessionKeys.length > 0 ? { passiveSessionKeys } : {}),
        ...(refreshSessionKeys.length > 0 ? { refreshSessionKeys } : {}),
      },
      signature,
      {
        onSuccess: () => {
          subscriptionMayExist = hasKeys;
        },
        onError: () => {
          retainRefreshIntent(requestedKeys());
          lifecycle.scheduleRetry(() => {
            if (lifecycle.attached && isActive()) {
              lifecycle.schedule();
            }
          });
          for (const key of sessionKeys) {
            settle(key);
          }
        },
        onSettled: (acknowledged) => {
          inFlight = null;
          const sidebarChanged =
            !hidden &&
            (declaredPassive.size !== orderedPassiveKeys.length ||
              orderedPassiveKeys.some((key) => !declaredPassive.has(key)));
          if (sidebarChanged || (acknowledged && pendingRefreshes.size > 0)) {
            lifecycle.schedule();
          }
        },
      },
    );
    if (!isActive()) {
      lifecycle.detach();
    }
  }

  const watch = (
    owner: object,
    sessionKeys: readonly string[],
    options: {
      foreground?: boolean;
      passive?: boolean;
      lingeringKeys?: readonly string[];
      automatic?: boolean;
    } = {},
  ) => {
    const wasActive = isActive();
    const next = new Set(sessionKeys.map((key) => key.trim()).filter(Boolean));
    const lingering = new Set(
      (options.passive ? (options.lingeringKeys ?? []) : [])
        .map((key) => key.trim())
        .filter((key) => key && !next.has(key)),
    );
    const current = watchedByOwner.get(owner);
    const explicit = options.foreground === true && !options.automatic;
    const unchanged =
      current === undefined
        ? next.size === 0 && lingering.size === 0
        : current.keys.size === next.size &&
          current.lingeringKeys.size === lingering.size &&
          [...lingering].every((sessionKey) => current.lingeringKeys.has(sessionKey)) &&
          current.foreground === (options.foreground === true) &&
          current.explicit === explicit &&
          current.passive === (options.passive === true) &&
          [...next].every((sessionKey) => current.keys.has(sessionKey));
    if (unchanged) {
      return;
    }
    const previous = watchedKeys();
    if (next.size === 0 && lingering.size === 0) {
      watchedByOwner.delete(owner);
    } else {
      watchedByOwner.set(owner, {
        keys: next,
        lingeringKeys: lingering,
        foreground: options.foreground === true,
        explicit,
        passive: options.passive === true,
      });
    }
    watchedKeySet = undefined;
    lifecycle.resetRetry();
    pruneUnwatched(previous);
    if (isActive()) {
      if (!wasActive) {
        lifecycle.clearRequest();
      }
      lifecycle.attach();
      lifecycle.schedule();
    } else if (lifecycle.attached) {
      lifecycle.sync();
    }
  };

  function enqueueRefresh(key: string, explicit = false) {
    clearTimeout(automaticRefreshTimers.get(key));
    automaticRefreshTimers.delete(key);
    rememberRefresh(key, explicit);
    lifecycle.resetRetry();
    lifecycle.schedule();
  }

  function refresh(sessionKey: string, options: { automatic?: boolean } = {}): boolean {
    const key = sessionKey.trim();
    if (!key || !requestedKeys().includes(key)) {
      return false;
    }
    if (options.automatic) {
      clearTimeout(automaticRefreshTimers.get(key));
      automaticRefreshTimers.set(
        key,
        setTimeout(() => enqueueRefresh(key), 5_000),
      );
    } else {
      enqueueRefresh(key, true);
    }
    return true;
  }

  const store: SessionPullRequestSnapshotStore = {
    watch,
    unwatch: (owner) => {
      loadTokens.delete(owner);
      watch(owner, []);
    },
    load: async (owner, sessionKey) => {
      const key = sessionKey.trim();
      if (!key) {
        return undefined;
      }
      const loadToken = {};
      loadTokens.set(owner, loadToken);
      const alreadyRequested = requestedKeys().includes(key);
      watch(owner, [key], { foreground: true });
      try {
        if (!canReadPullRequests()) {
          return undefined;
        }
        const current = snapshots.get(key);
        if (current && alreadyRequested) {
          return current;
        }
        if (current) {
          refresh(key);
        }
        return await new Promise((resolve) => {
          const pending = waiters.get(key) ?? new Set();
          pending.add(resolve);
          waiters.set(key, pending);
          lifecycle.schedule();
        });
      } finally {
        const currentWatch = watchedByOwner.get(owner);
        if (
          loadTokens.get(owner) === loadToken &&
          currentWatch?.keys.size === 1 &&
          currentWatch.keys.has(key)
        ) {
          loadTokens.delete(owner);
          watch(owner, []);
        }
      }
    },
    refresh,
    get: (sessionKey) =>
      canReadPullRequests() && watchedKeys().has(sessionKey)
        ? snapshots.get(sessionKey)
        : undefined,
    subscribe: (listener) => {
      const wasActive = isActive();
      listeners.add(listener);
      if (!wasActive) {
        lifecycle.clearRequest();
      }
      lifecycle.attach();
      return () => {
        if (listeners.delete(listener)) {
          if (isActive()) {
            lifecycle.schedule();
          } else if (lifecycle.attached) {
            lifecycle.sync();
          }
        }
      };
    },
  };
  stores.set(gateway, store);
  return store;
}
