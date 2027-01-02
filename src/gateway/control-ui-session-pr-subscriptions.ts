import pLimit from "p-limit";
import { readPreparedSessionSharingChange } from "../config/sessions/session-accessor.sqlite-entry-cache-publication.js";
import type { GatewayScheduler, GatewayScheduledJob } from "../infra/gateway-scheduler.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import {
  sessionChanges,
  sessionChangeScopeAffectsStoredRows,
} from "../sessions/session-row-changes.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { githubPublicationReceipts } from "../state/github-publication-receipts.js";
import type {
  ControlUiSessionPullRequestSnapshot,
  ControlUiSessionPullRequestsChanged,
} from "./control-ui-contract.js";
import {
  CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT,
  CONTROL_UI_SESSION_PULL_REQUESTS_MAX_KEYS,
} from "./control-ui-contract.js";
import {
  enqueuePrDelivery,
  invalidatePrReader,
  isEmptyPrReceiptSnapshot,
} from "./control-ui-session-pr-delivery.js";
import { recordSessionPrDiagnostic } from "./control-ui-session-pr-diagnostics.js";
import {
  createControlUiSessionPrPreparedRead,
  addControlUiSessionPrMembership,
  type WatchedKeyState,
  loadSessionPullRequests,
  pushedSnapshot,
  removeControlUiSessionPrMembership,
  retainControlUiSessionPrBranchSnapshot,
  staleReceiptsOnlyCell,
  UNAVAILABLE_SNAPSHOT,
} from "./control-ui-session-pr-prepared-read.js";
import type {
  ControlUiSessionPrRead,
  ControlUiSessionPrTarget,
} from "./control-ui-session-pr-read.js";
import {
  withControlUiSessionPrSource,
  withControlUiSessionPrSourceBatch,
} from "./control-ui-session-pr-source.js";
import type { ControlUiSessionPullRequestsParams } from "./control-ui-session-prs.js";
import type { GatewayBroadcastToConnIdsFn } from "./server-broadcast-types.js";
import { yieldSessionListWork } from "./session-projection-work.js";
import type { SessionRowProjection } from "./session-row-projection.js";

const CONTROL_UI_SESSION_PR_POLL_INTERVAL_MS = 60_000;
const CONTROL_UI_SESSION_PR_REFRESH_INTERVAL_MS = 10_000;
const CONTROL_UI_SESSION_PR_LOAD_CONCURRENCY = 4;

type SubscriptionDeps = {
  broadcastToConnIds: GatewayBroadcastToConnIdsFn;
  prepareRead: (
    connId: string,
    session: Pick<ControlUiSessionPullRequestsParams, "sessionKey" | "agentId"> & {
      taskReceiptsOnly: boolean;
    },
  ) => Promise<ControlUiSessionPrRead | undefined>;
  isConnectionActive?: (connId: string) => boolean;
  scheduler: GatewayScheduler;
  getSessionRowProjection?: () => SessionRowProjection | undefined;
};

export { parseControlUiSessionPullRequestsSubscribeParams } from "./control-ui-session-pr-subscription-params.js";

export function createControlUiSessionPullRequestSubscriptions(deps: SubscriptionDeps) {
  type Watched = {
    readCurrent: ControlUiSessionPrRead;
    target: ControlUiSessionPrTarget;
    deliveredHash?: string;
    refreshPending?: boolean;
  };
  const subscriptions = new Map<string, Map<string, Watched>>();
  const pendingClears = new Map<string, Set<string> | "all">();
  const rememberPendingClear = (connId: string, sessionKey: string) => {
    const keys = pendingClears.get(connId) ?? new Set<string>();
    if (keys !== "all") {
      keys.add(sessionKey);
      pendingClears.set(
        connId,
        keys.size > CONTROL_UI_SESSION_PULL_REQUESTS_MAX_KEYS ? "all" : keys,
      );
    }
  };
  const replacements = new Set<Promise<unknown>>();
  type Replacement = { refreshSessionKeys?: ReadonlySet<string> };
  const replacementGenerations = new Map<string, Replacement>();
  const keyStates = new Map<string, WatchedKeyState>();
  const inflight = new Map<
    string,
    {
      promise: Promise<ControlUiSessionPullRequestSnapshot>;
      refresh: boolean;
      state: WatchedKeyState;
    }
  >();
  const scheduler = deps.scheduler.scope();
  const limit = pLimit(CONTROL_UI_SESSION_PR_LOAD_CONCURRENCY);
  const limitReads = pLimit(CONTROL_UI_SESSION_PR_LOAD_CONCURRENCY);
  const withSource = <T>(
    target: ControlUiSessionPrTarget,
    operation: (assertCurrent: () => void, sourceIdentity: string) => Promise<T>,
  ) => withControlUiSessionPrSource(target.readSource, operation);
  let pollJob: GatewayScheduledJob | undefined;
  const pendingLineageKeys = new Set<string>();
  let lineageDrain: Promise<void> | undefined;
  const scope = new AsyncWorkScope();
  let stopPromise: Promise<void> | undefined;

  const removeMembership = (
    state: WatchedKeyState | undefined,
    connId: string,
    sessionKey: string,
  ) => removeControlUiSessionPrMembership(state, connId, sessionKey, keyStates);

  const removeMemberships = (
    connId: string,
    previous: ReadonlyMap<string, Watched> | undefined,
    retained?: ReadonlyMap<string, Watched>,
  ) => {
    for (const [key, { target: oldTarget }] of previous ?? []) {
      if (retained?.get(key)?.target.identity !== oldTarget.identity) {
        removeMembership(keyStates.get(oldTarget.identity), connId, key);
      }
    }
  };

  const stateForTarget = (
    target: ControlUiSessionPrTarget,
    sourceIdentity?: string,
    retained?: WatchedKeyState,
  ) => {
    const { assertCurrent: _assertCurrent, ...preparedTarget } = target;
    const previous = keyStates.get(target.identity);
    if (
      previous?.target.identity === target.identity &&
      (sourceIdentity === undefined ||
        previous.sourceIdentity === undefined ||
        previous.sourceIdentity === sourceIdentity)
    ) {
      previous.target = preparedTarget;
      previous.sourceIdentity ??= sourceIdentity;
      retainControlUiSessionPrBranchSnapshot(previous, retained);
      return previous;
    }
    previous?.cancelRefresh?.();
    previous?.cacheLifetime.abort(null);
    const state: WatchedKeyState = {
      connIds: new Set(previous?.connIds),
      sessionKeysByConnId: new Map(previous?.sessionKeysByConnId),
      target: preparedTarget,
      prepared: previous?.prepared,
      sourceIdentity,
      cacheLifetime: new AbortController(),
    };
    retainControlUiSessionPrBranchSnapshot(state, retained);
    keyStates.set(target.identity, state);
    return state;
  };

  const prepared = createControlUiSessionPrPreparedRead({
    scope,
    limit,
    withSource,
    load: loadSessionPullRequests,
    keyStates,
    stateForTarget,
    getSessionRowProjection: deps.getSessionRowProjection,
  });

  const reconcileWatcher = (
    connId: string,
    sessionKey: string,
    watched: Watched | undefined,
    target: ControlUiSessionPrTarget | undefined,
  ) => {
    const subscription = subscriptions.get(connId);
    if (scope.isClosing || subscription?.get(sessionKey) !== watched) {
      return undefined;
    }
    if (deps.isConnectionActive?.(connId) === false) {
      unsubscribe(connId);
      return undefined;
    }
    if (!watched || !target) {
      if (watched?.target.ownGitHubProfileId && deps.isConnectionActive?.(connId) !== false) {
        invalidatePrReader(connId, deps.broadcastToConnIds);
      }
      subscription?.delete(sessionKey);
      removeMembership(watched && keyStates.get(watched.target.identity), connId, sessionKey);
      if (subscription?.size === 0) {
        subscriptions.delete(connId);
        if (subscriptions.size === 0) {
          pollJob?.cancel();
          pollJob = undefined;
        }
      }
      return undefined;
    }
    if (watched.target.identity === target.identity) {
      watched.target = target;
      return target;
    }
    const previous = keyStates.get(watched.target.identity);
    const state = stateForTarget(target, undefined, previous);
    if (
      watched.target.ownGitHubIdentity &&
      watched.target.ownGitHubIdentity !== target.ownGitHubIdentity
    ) {
      invalidatePrReader(connId, deps.broadcastToConnIds);
    }
    removeMembership(previous, connId, sessionKey);
    if (!watched.deliveredHash) {
      rememberPendingClear(connId, sessionKey);
    }
    watched.deliveredHash = undefined;
    watched.target = target;
    addControlUiSessionPrMembership(state, connId, sessionKey);
    const replacement = scope.track(() => loadSnapshot(target.identity)).catch(() => {});
    replacements.add(replacement);
    void replacement.finally(() => replacements.delete(replacement));
    return target;
  };

  const currentWatcher = (connId: string, sessionKey: string) => {
    const watched = subscriptions.get(connId)?.get(sessionKey);
    let target: ControlUiSessionPrTarget | undefined;
    if (watched && deps.isConnectionActive?.(connId) !== false) {
      try {
        watched.target.assertCurrent?.();
        target = watched.target.assertCurrent ? watched.target : undefined;
      } catch {}
      if (!target) {
        return limitReads(watched.readCurrent).then((current) =>
          reconcileWatcher(connId, sessionKey, watched, current),
        );
      }
    }
    return reconcileWatcher(connId, sessionKey, watched, target);
  };

  const currentKeyState = async (cacheKey: string) => {
    const state = keyStates.get(cacheKey);
    for (const [connId, keys] of state?.sessionKeysByConnId ?? []) {
      for (const key of keys) {
        const current = currentWatcher(connId, key);
        if (current instanceof Promise) {
          await current;
        }
      }
    }
    return keyStates.get(cacheKey);
  };

  const loadSnapshot = async (
    cacheKey: string,
    refresh = false,
  ): Promise<ControlUiSessionPullRequestSnapshot> => {
    const targetState = await currentKeyState(cacheKey);
    if (scope.isClosing || !targetState?.connIds.size) {
      return UNAVAILABLE_SNAPSHOT;
    }
    return withSource(targetState.target, async (assertSourceCurrent, sourceIdentity) => {
      const state = stateForTarget(targetState.target, sourceIdentity);
      const pending = inflight.get(cacheKey);
      if (pending) {
        if (pending.state === state && (!refresh || pending.refresh)) {
          return pending.promise;
        }
        await pending.promise;
        assertSourceCurrent();
        return loadSnapshot(cacheKey, refresh);
      }
      const promise = scope
        .track(async () => {
          const delay = refresh
            ? (state.refreshedAt ?? -Infinity) +
              CONTROL_UI_SESSION_PR_REFRESH_INTERVAL_MS -
              scheduler.now()
            : 0;
          if (delay > 0) {
            await new Promise<void>((resolve) => {
              const refreshJob = scheduler.schedule({
                id: `control-ui-session-pr-refresh:${cacheKey}`,
                delayMs: delay,
                run: resolve,
              });
              state.cancelRefresh = () => {
                refreshJob.cancel();
                resolve();
              };
            });
            state.cancelRefresh = undefined;
          }
          return await limit(async () => {
            if ((await currentKeyState(cacheKey)) !== state || state.connIds.size === 0) {
              return UNAVAILABLE_SNAPSHOT;
            }
            if (refresh) {
              state.refreshedAt = scheduler.now();
            }
            const assertReadCurrent = () => {
              assertSourceCurrent();
              if (scope.isClosing || keyStates.get(state.target.identity) !== state) {
                throw new Error("Session pull-request watchers changed");
              }
              for (const [connId, keys] of state.sessionKeysByConnId) {
                if (deps.isConnectionActive?.(connId) === false) {
                  continue;
                }
                for (const key of keys) {
                  const watched = subscriptions.get(connId)?.get(key);
                  if (!watched || watched.target.identity !== state.target.identity) {
                    continue;
                  }
                  try {
                    watched.target.assertCurrent?.();
                    return;
                  } catch {}
                }
              }
              throw new Error("Session pull-request watchers changed");
            };
            let assertReadAuthority: (() => void) | undefined;
            const snapshot = await loadSessionPullRequests(
              { ...state.target.params, ...(refresh ? { refresh: true } : {}) },
              state.cacheLifetime.signal,
              {
                target: state.target,
                sourceIdentity,
                branchSnapshot: state.branchSnapshot,
                onBranchRead: (branch) => {
                  assertReadCurrent();
                  prepared.publishBranchSnapshot(state.target, pushedSnapshot(branch));
                },
                assertCurrent: assertReadCurrent,
                retainReadAuthority: (guard) => {
                  assertReadAuthority = guard;
                },
              },
            )
              .then(pushedSnapshot)
              .catch(() => ({ ...UNAVAILABLE_SNAPSHOT }));
            if (keyStates.get(cacheKey) === state) {
              assertSourceCurrent();
              prepared.publishSnapshot(state, snapshot, assertReadAuthority);
              await push(new Set(state.connIds), state, snapshot, assertSourceCurrent, refresh);
              const stalePassiveKey = staleReceiptsOnlyCell(keyStates, state, snapshot);
              if (stalePassiveKey) {
                void loadSnapshot(stalePassiveKey);
              }
            }
            return snapshot;
          });
        })
        .catch(() => UNAVAILABLE_SNAPSHOT)
        .finally(() => {
          if (inflight.get(cacheKey)?.promise === promise) {
            inflight.delete(cacheKey);
          }
        });
      inflight.set(cacheKey, {
        promise,
        refresh,
        state,
      });
      return promise;
    }).catch(() => UNAVAILABLE_SNAPSHOT);
  };

  const push = (
    connIds: ReadonlySet<string>,
    state: WatchedKeyState,
    snapshot: ControlUiSessionPullRequestSnapshot,
    assertSourceCurrent: () => void,
    refresh = false,
    requestedKey?: string,
  ): Promise<void> => {
    if (connIds.size === 0 || (state.target.ownGitHubProfileId && state.snapshot !== snapshot)) {
      return Promise.resolve();
    }
    const assertReadAuthority = state.assertReadAuthority;
    const hash = JSON.stringify(snapshot);
    const isDelivered = (watched: Watched) =>
      !(refresh && watched.refreshPending) && watched.deliveredHash === hash;
    return enqueuePrDelivery(state, async () => {
      for (const connId of connIds) {
        const keys = requestedKey
          ? [requestedKey]
          : [...(state.sessionKeysByConnId.get(connId) ?? [])];
        for (const sessionKey of keys) {
          const watched = subscriptions.get(connId)?.get(sessionKey);
          if (!watched || isDelivered(watched)) {
            continue;
          }
          const pending = currentWatcher(connId, sessionKey);
          const current = pending instanceof Promise ? await pending : pending;
          if (
            !current ||
            scope.isClosing ||
            current.identity !== state.target.identity ||
            subscriptions.get(connId)?.get(sessionKey) !== watched ||
            deps.isConnectionActive?.(connId) === false ||
            keyStates.get(state.target.identity) !== state ||
            isDelivered(watched)
          ) {
            continue;
          }
          assertSourceCurrent();
          try {
            if (pending instanceof Promise) {
              current.assertCurrent?.();
            }
            assertReadAuthority?.();
          } catch {
            if (current.ownGitHubProfileId) {
              if (state.snapshot === snapshot) {
                state.snapshot = undefined;
              }
              invalidatePrReader(connId, deps.broadcastToConnIds);
            }
            continue;
          }
          const pendingClear = pendingClears.get(connId);
          if (
            current.taskReceiptsOnly &&
            isEmptyPrReceiptSnapshot(snapshot) &&
            pendingClear !== "all" &&
            !pendingClear?.has(sessionKey)
          ) {
            watched.deliveredHash = hash;
            continue;
          }
          const sessions = Object.create(null) as ControlUiSessionPullRequestsChanged["sessions"];
          sessions[sessionKey] = snapshot;
          recordSessionPrDiagnostic("broadcast", state.target);
          deps.broadcastToConnIds(
            CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT,
            { sessions },
            new Set([connId]),
            {
              sessionKeys: [state.target.params.sessionKey],
              agentId: state.target.params.agentId,
            },
          );
          if (subscriptions.get(connId)?.get(sessionKey) === watched) {
            watched.deliveredHash = hash;
            if (
              snapshot.status !== "ready" ||
              snapshot.taskPullRequestCount ||
              snapshot.taskPullRequests?.length
            ) {
              rememberPendingClear(connId, sessionKey);
            } else if (snapshot.taskPullRequestCount === 0 && pendingClear !== "all") {
              pendingClear?.delete(sessionKey);
            }
            if (refresh) {
              delete watched.refreshPending;
            }
          }
        }
      }
    });
  };

  const pollNow = (): Promise<void> => {
    if (scope.isClosing) {
      return Promise.resolve();
    }
    return scope.track(async () => {
      const loads = withControlUiSessionPrSourceBatch(() => {
        const nextLoads = [];
        for (const [sessionKey, state] of keyStates) {
          if (state.connIds.size > 0 && !state.target.taskReceiptsOnly) {
            nextLoads.push(loadSnapshot(sessionKey));
          }
        }
        return nextLoads;
      });
      await Promise.all([Promise.allSettled(replacements), prepared.settle(), ...loads]);
      await Promise.allSettled(replacements);
    });
  };

  const stopLineage = sessionChanges.subscribeFacts((change) => {
    const facts = "facts" in change ? change.facts?.kind : undefined;
    const ownAuthorityChanged =
      "all" in change &&
      (change.scope === "profiles" ||
        change.scope === "config" ||
        change.scope === "config-profiles");
    if (
      keyStates.size === 0 ||
      (!ownAuthorityChanged && !sessionChangeScopeAffectsStoredRows(change)) ||
      (!change.factsInvalidated &&
        (("sessionKey" in change && !facts) ||
          facts === "unchanged" ||
          facts === "participants" ||
          facts === "category")) ||
      change.factsInvalidated === "category"
    ) {
      return;
    }
    const unchanged =
      !change.factsInvalidated && readPreparedSessionSharingChange(change) === "unchanged";
    const keyedChange = "sessionKey" in change;
    const changeSessionKey = keyedChange ? change.sessionKey : undefined;
    // Keyed removed/acp changes on an unrelated session outside the target's known lineage cannot
    // attach a new descendant. Other keyed changes (entry/replacement/owner/member/factsInvalidated)
    // and global ("all") changes keep the broad path because they can attach or expose a descendant.
    const narrowToKnownLineage = keyedChange && (facts === "removed" || facts === "acp");
    for (const [key, state] of keyStates) {
      const matchesRoot = changeSessionKey === state.target.params.sessionKey;
      const removedRoot = matchesRoot && facts === "removed";
      if (
        removedRoot ||
        (unchanged && !matchesRoot) ||
        (ownAuthorityChanged && !state.target.ownGitHubProfileId) ||
        (!state.target.taskReceipts && !state.target.ownGitHubProfileId) ||
        state.connIds.size === 0
      ) {
        continue;
      }
      if (
        narrowToKnownLineage &&
        !matchesRoot &&
        !state.target.taskReceipts?.sessions.some(
          (session) => session.sessionKey === changeSessionKey,
        )
      ) {
        continue;
      }
      pendingLineageKeys.add(key);
    }
    if (pendingLineageKeys.size > 0 && !lineageDrain && !scope.isClosing) {
      lineageDrain = scope
        .track(async () => {
          try {
            while (pendingLineageKeys.size > 0 && !scope.isClosing) {
              await yieldSessionListWork();
              if (scope.isClosing || pendingLineageKeys.size === 0) {
                break;
              }
              const batch = [...pendingLineageKeys];
              pendingLineageKeys.clear();
              await Promise.allSettled(batch.map(currentKeyState));
            }
          } finally {
            lineageDrain = undefined;
          }
        })
        .catch(() => {});
    }
  });

  const stopReceipts = githubPublicationReceipts.subscribeFacts((change) => {
    if (change.kind !== "committed" && change.kind !== "unknown") {
      return;
    }
    for (const [key, state] of keyStates) {
      if (!state.target.taskReceipts) {
        continue;
      }
      state.snapshot = undefined;
      if (state.prepared) {
        sessionChanges.emit({ ...state.target.params, scope: "runtime" });
      }
      if (state.connIds.size) {
        void scope
          .track(async () => {
            await inflight.get(key)?.promise;
            await loadSnapshot(key);
          })
          .catch(() => {});
      }
    }
  });

  const replace = (
    connId: string,
    sessionKeys: readonly string[],
    requestedRefreshSessionKeys: ReadonlySet<string> = new Set(),
    passiveSessionKeys: ReadonlySet<string> = new Set(),
  ) => {
    let refreshSessionKeys = requestedRefreshSessionKeys;
    const activeKeys = new Set(sessionKeys);
    const watchedKeys = new Set([...activeKeys, ...passiveSessionKeys]);
    if (scope.isClosing) {
      return Promise.resolve();
    }
    const normalizedConnId = connId.trim();
    if (!normalizedConnId || deps.isConnectionActive?.(normalizedConnId) === false) {
      unsubscribe(normalizedConnId);
      return Promise.resolve();
    }
    const pendingRefresh = replacementGenerations.get(normalizedConnId)?.refreshSessionKeys;
    const generation: Replacement = {
      refreshSessionKeys: pendingRefresh?.size
        ? new Set([
            ...refreshSessionKeys,
            ...[...pendingRefresh].filter((key) => activeKeys.has(key)),
          ])
        : refreshSessionKeys,
    };
    replacementGenerations.set(normalizedConnId, generation);
    for (const key of watchedKeys) {
      const watched = subscriptions.get(normalizedConnId)?.get(key);
      if (watched && refreshSessionKeys.has(key)) {
        watched.refreshPending = true;
      }
    }
    const replacement = scope.track(async () => {
      const previousSubscription = subscriptions.get(normalizedConnId);
      const subscription = new Map<string, Watched>();
      for (const key of watchedKeys) {
        const parsed = parseAgentSessionKey(key);
        const session =
          parsed?.rest === "global"
            ? { sessionKey: "global", agentId: parsed.agentId }
            : { sessionKey: key };
        const previous = previousSubscription?.get(key);
        const receiptOnly = !activeKeys.has(key);
        const existingMode = previous?.target.taskReceiptsOnly === true;
        let readCurrent = existingMode === receiptOnly ? previous?.readCurrent : undefined;
        let target = await readCurrent?.();
        if (!target) {
          readCurrent = await deps.prepareRead(normalizedConnId, {
            ...session,
            taskReceiptsOnly: receiptOnly,
          });
          target = await readCurrent?.();
        }
        if (!readCurrent || !target) {
          continue;
        }
        const next =
          previous?.target.identity === target.identity && readCurrent === previous.readCurrent
            ? previous
            : { readCurrent, target };
        if (next !== previous && generation.refreshSessionKeys?.has(key)) {
          next.refreshPending = true;
          if (!refreshSessionKeys.has(key)) {
            refreshSessionKeys = new Set([...refreshSessionKeys, key]);
          }
        }
        subscription.set(key, next);
      }
      const currentReplacement =
        !scope.isClosing && replacementGenerations.get(normalizedConnId) === generation;
      if (!currentReplacement) {
        const current = subscriptions.get(normalizedConnId);
        for (const [key, watched] of subscription) {
          if (
            !refreshSessionKeys.has(key) ||
            current?.get(key) !== watched ||
            !watched.refreshPending
          ) {
            subscription.delete(key);
          }
        }
      }
      if (subscription.size === 0) {
        if (currentReplacement) {
          clearWatches(normalizedConnId);
        }
        return;
      }
      if (currentReplacement) {
        subscriptions.set(normalizedConnId, subscription);
        generation.refreshSessionKeys = undefined;
        for (const [key, watched] of subscription) {
          const previous = previousSubscription?.get(key);
          const retained = previous && keyStates.get(previous.target.identity);
          addControlUiSessionPrMembership(
            stateForTarget(watched.target, undefined, retained),
            normalizedConnId,
            key,
          );
        }
        removeMemberships(normalizedConnId, previousSubscription, subscription);
        if (!pollJob) {
          pollJob = scheduler.schedule({
            id: "control-ui-session-pr-poll",
            atMs: scheduler.now() + CONTROL_UI_SESSION_PR_POLL_INTERVAL_MS,
            everyMs: CONTROL_UI_SESSION_PR_POLL_INTERVAL_MS,
            run: pollNow,
          });
        }
      }

      await withControlUiSessionPrSourceBatch(() =>
        Promise.all(
          Array.from(subscription, async ([sessionKey, watched]) => {
            const cacheKey = watched.target.identity;
            const targetState = keyStates.get(cacheKey);
            if (!targetState) {
              return;
            }
            return withSource(targetState.target, async (assertSourceCurrent, sourceIdentity) => {
              const state = stateForTarget(targetState.target, sourceIdentity);
              const isCurrent = () =>
                subscriptions.get(normalizedConnId)?.get(sessionKey) === watched;
              const refresh = refreshSessionKeys.has(sessionKey);
              const cached = refresh ? undefined : state.snapshot;
              if (cached) {
                if (!watched.deliveredHash) {
                  await push(
                    new Set([normalizedConnId]),
                    state,
                    cached,
                    assertSourceCurrent,
                    false,
                    sessionKey,
                  );
                }
                return;
              }
              const snapshot = await loadSnapshot(cacheKey, refresh);
              assertSourceCurrent();
              if (isCurrent() && (refresh ? watched.refreshPending : !watched.deliveredHash)) {
                await push(
                  new Set([normalizedConnId]),
                  state,
                  snapshot,
                  assertSourceCurrent,
                  refresh,
                  sessionKey,
                );
              }
            }).catch(() => {});
          }),
        ),
      );
    });
    replacements.add(replacement);
    const releaseReplacement = () => {
      replacements.delete(replacement);
      if (replacementGenerations.get(normalizedConnId) === generation) {
        replacementGenerations.delete(normalizedConnId);
      }
    };
    void replacement.then(releaseReplacement, releaseReplacement);
    return replacement;
  };

  const clearWatches = (normalizedConnId: string) => {
    replacementGenerations.delete(normalizedConnId);
    removeMemberships(normalizedConnId, subscriptions.get(normalizedConnId));
    subscriptions.delete(normalizedConnId);
    if (subscriptions.size === 0) {
      pollJob?.cancel();
      pollJob = undefined;
    }
  };

  const unsubscribe = (connId: string) => {
    const normalizedConnId = connId.trim();
    if (normalizedConnId) {
      pendingClears.delete(normalizedConnId);
      clearWatches(normalizedConnId);
    }
  };

  const stop = (): Promise<void> => {
    if (stopPromise) {
      return stopPromise;
    }
    scope.beginClose();
    scheduler.beginClose();
    prepared.stop();
    stopReceipts();
    stopLineage();
    pendingLineageKeys.clear();
    subscriptions.clear();
    pendingClears.clear();
    replacementGenerations.clear();
    replacements.clear();
    for (const state of keyStates.values()) {
      state.cancelRefresh?.();
      state.cacheLifetime.abort(null);
    }
    keyStates.clear();
    stopPromise = Promise.all([scope.drain(), scheduler.stop()]).then(() => inflight.clear());
    return stopPromise;
  };

  return {
    read: prepared.read,
    readPrepared: prepared.readPrepared,
    replace,
    unsubscribe,
    pollNow,
    stop,
  };
}
