import { AsyncLocalStorage } from "node:async_hooks";
import { scheduler } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { readResolvedSessionStoreTargetsInWorker } from "../../config/sessions/session-accessor.entry-read-runtime.js";
import type { ResolvedSessionEntryStoreTarget } from "../../config/sessions/session-accessor.types.js";
import { getSessionMaintenanceActivityAt } from "../../config/sessions/store-maintenance-activity.js";
import { isTerminalSessionStatus, type SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  resolveSessionWorkerPlacementContext,
  type SessionWorkerPlacementContext,
} from "../../gateway/session-worker-placement-context.js";
import type { WorkerSessionPlacementRecord } from "../../gateway/worker-environments/placement-record.js";
import { resolveSessionWorkerPlacementMutationError } from "../../gateway/worker-environments/session-placement-lifecycle.js";
import {
  isSessionMutationActive,
  isSessionControllerWorkActive,
  runSessionMutation,
} from "../../sessions/session-controller.lifecycle.js";
import {
  sessionChanges,
  sessionChangeScopeAffectsStoredRows,
} from "../../sessions/session-row-changes.js";
import { keepForHiddenSession } from "../../state/agent-database-admission.js";
import { captureOpenClawStateDatabaseReadAdmission } from "../../state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { WorktreeRemovalLockError } from "./removal-errors.js";
import { IDLE_GC_MS } from "./retention.js";
import type {
  ManagedWorktreeOwnerKind,
  ManagedWorktreeRecord,
  WorktreeCleanupOwnerPolicy,
} from "./types.js";

export type WorktreeOwnerCleanup = { terminalBefore: number };

function prepareConditionalPlacements(statePath: string, env?: NodeJS.ProcessEnv) {
  const admission = captureOpenClawStateDatabaseReadAdmission(statePath);
  const matches = (path: string) => {
    if (path === statePath) {
      return true;
    }
    const identity = captureOpenClawStateDatabaseReadAdmission(path).identity;
    return (
      identity.key === admission.identity.key && identity.birthtime === admission.identity.birthtime
    );
  };
  const scopeChanged = () =>
    !matches(resolveOpenClawStateSqlitePath()) || !matches(resolveOpenClawStateSqlitePath(env));
  if (scopeChanged()) {
    throw new WorktreeRemovalLockError("busy", "worker placement state directory differs");
  }
  const context = resolveSessionWorkerPlacementContext();
  const store = context.workerSessionPlacementService;
  const hasChanged = () => {
    admission.assertCurrent();
    return scopeChanged() || !store?.usesMaintenanceDatabase?.(admission.identity);
  };
  if (hasChanged()) {
    throw new WorktreeRemovalLockError("busy", "worker placement database differs");
  }
  return { context, hasChanged };
}

export function createManagedWorktreeOwnerPolicy(
  cfg: OpenClawConfig,
  conditional?: WorktreeOwnerCleanup,
  env?: NodeJS.ProcessEnv,
): Required<
  Pick<WorktreeCleanupOwnerPolicy, "prepareOwners" | "readOwnerState" | "withOwnerCleanup">
> {
  const statePath = conditional ? resolveOpenClawStateSqlitePath(env) : undefined;
  type PlacementFacts = {
    context: SessionWorkerPlacementContext;
    current: (target: ResolvedSessionEntryStoreTarget) => Iterable<WorkerSessionPlacementRecord>;
  };
  let preparedOwners = new Map<string, ResolvedSessionEntryStoreTarget>();
  const cleanupOwner = new AsyncLocalStorage<{
    ownerId: string;
    record: ManagedWorktreeRecord;
    scope: string;
    entry?: Pick<SessionEntry, "sessionId" | "lifecycleRevision" | "archivedAt" | "worktree">;
    target: ResolvedSessionEntryStoreTarget;
    hasChanged: () => boolean;
    lifecycleHeld?: boolean;
    placements: PlacementFacts;
  }>();
  const state = (
    ownerKind: ManagedWorktreeOwnerKind,
    ownerId: string,
    prepared?: {
      target: ResolvedSessionEntryStoreTarget;
      placements: PlacementFacts;
    },
  ) => {
    if (ownerKind !== "session") {
      return "other";
    }
    try {
      const cleanup = cleanupOwner.getStore();
      const ownsCleanup = cleanup?.ownerId === ownerId;
      const target = prepared?.target ?? (ownsCleanup ? cleanup.target : undefined);
      // Outside a prepared census or cleanup lifetime there are no current owner facts.
      if (!target || (ownsCleanup && cleanup.hasChanged())) {
        return "active";
      }
      const entry = target.entry;
      const activityAt = Math.max(entry?.lastInteractionAt ?? 0, entry?.updatedAt ?? 0);
      if (conditional) {
        const record = ownsCleanup ? cleanup.record : undefined;
        const binding = entry?.worktree;
        const lastActivity = Math.max(
          getSessionMaintenanceActivityAt(entry),
          entry?.endedAt ?? 0,
          entry?.archivedAt ?? 0,
        );
        if (
          !record ||
          !entry ||
          !isTerminalSessionStatus(entry.status) ||
          (entry.endedAt !== undefined && !Number.isFinite(entry.endedAt)) ||
          !Number.isFinite(lastActivity) ||
          lastActivity <= 0 ||
          lastActivity > conditional.terminalBefore ||
          !Number.isFinite(record.lastActiveAt) ||
          record.lastActiveAt <= 0 ||
          record.lastActiveAt > conditional.terminalBefore ||
          binding?.id !== record.id ||
          binding.branch !== record.branch ||
          binding.repoRoot !== record.repoRoot
        ) {
          return "active";
        }
      }
      if (
        entry?.archivedAt === undefined &&
        !(conditional && isTerminalSessionStatus(entry?.status)) &&
        activityAt > 0 &&
        Date.now() - activityAt <= IDLE_GC_MS
      ) {
        return "active";
      }
      const scope = resolveSessionStorePathCore(cfg.session?.store, {
        agentId: target.agentId,
        env,
      });
      const identities = [target.canonicalKey, ownerId, entry?.sessionId];
      if (
        ownsCleanup &&
        (cleanup.scope !== scope ||
          cleanup.entry?.sessionId !== entry?.sessionId ||
          cleanup.entry?.lifecycleRevision !== entry?.lifecycleRevision ||
          cleanup.entry?.archivedAt !== entry?.archivedAt ||
          !isDeepStrictEqual(cleanup.entry?.worktree, entry?.worktree))
      ) {
        return "active";
      }
      if (
        isSessionControllerWorkActive(scope, identities) ||
        (!(ownsCleanup && cleanup.lifecycleHeld) && isSessionMutationActive(scope, identities))
      ) {
        return "active";
      }
      const placements = prepared?.placements ?? (ownsCleanup ? cleanup.placements : undefined);
      if (!placements) {
        return "active";
      }
      // Missing session metadata cannot erase a durable remote worker's ownership.
      for (const placement of placements.current(target)) {
        if (
          placement.sessionKey !== target.canonicalKey &&
          placement.sessionId !== entry?.sessionId
        ) {
          continue;
        }
        if (
          placement.turnClaim ||
          resolveSessionWorkerPlacementMutationError({
            action: "fork",
            context: {
              ...placements.context,
              workerSessionPlacementService: {
                getMany: () => new Map([[placement.sessionId, placement]]),
              },
            },
            key: target.canonicalKey,
            sessionId: placement.sessionId,
          })
        ) {
          return "active";
        }
      }
      if (!entry && keepForHiddenSession(cfg, "worktrees", target.canonicalKey)) {
        return "active";
      }
      return !entry || entry.archivedAt !== undefined ? "retired" : "idle";
    } catch {
      // GC is destructive. Unknown session state must defer cleanup instead of
      // turning a transient owner lookup failure into worktree removal.
      return "active";
    }
  };
  // Census facts are advisory; cleanup retains receipt-invalidated facts through the mutation.
  return {
    prepareOwners: async (records) => {
      preparedOwners = new Map();
      const ownerIds = [
        ...new Set(
          records.flatMap((record) =>
            record.removedAt === undefined && record.ownerKind === "session" && record.ownerId
              ? [record.ownerId]
              : [],
          ),
        ),
      ];
      const states = new Map<string, ReturnType<typeof state>>();
      const census: Pick<WorktreeCleanupOwnerPolicy, "readOwnerState"> = {
        readOwnerState: (kind, id) => (kind === "session" ? (states.get(id) ?? "active") : "other"),
      };
      if (ownerIds.length === 0) {
        return census;
      }
      try {
        const context = resolveSessionWorkerPlacementContext();
        if (!context.workerSessionPlacementService?.listAsync) {
          throw new Error("Worker placement census is unavailable");
        }
        const [targets, placements] = await Promise.all([
          readResolvedSessionStoreTargetsInWorker({ cfg, sessionKeys: ownerIds }, "worktree"),
          context.workerSessionPlacementService.listAsync(),
        ]);
        preparedOwners = targets;
        const placementsByKey = new Map<string, WorkerSessionPlacementRecord[]>();
        const placementsById = new Map<string, WorkerSessionPlacementRecord>();
        for (const placement of placements) {
          const matches = placementsByKey.get(placement.sessionKey);
          if (matches) {
            matches.push(placement);
          } else {
            placementsByKey.set(placement.sessionKey, [placement]);
          }
          placementsById.set(placement.sessionId, placement);
        }
        const prepared = {
          placements: {
            context,
            // Index census records, not safety decisions: environment authority stays live.
            *current(target: ResolvedSessionEntryStoreTarget) {
              yield* placementsByKey.get(target.canonicalKey) ?? [];
              const placement = placementsById.get(target.entry?.sessionId ?? "");
              if (placement && placement.sessionKey !== target.canonicalKey) {
                yield placement;
              }
            },
          },
        };
        for (const [index, id] of ownerIds.entries()) {
          if (index % 32 === 0) {
            await scheduler.yield();
          }
          const target = targets.get(id);
          states.set(id, target ? state("session", id, { ...prepared, target }) : "active");
        }
      } catch {
        // A failed census supplies no authority to remove a session-owned checkout.
      }
      return census;
    },
    readOwnerState: (kind, id) => state(kind, id),
    withOwnerCleanup: async (record, run, signal) => {
      if (record.ownerKind !== "session" || !record.ownerId) {
        if (conditional) {
          throw new WorktreeRemovalLockError(
            "busy",
            "conditional cleanup requires a terminal session owner",
          );
        }
        return await run((mutation) => mutation());
      }
      const guarded = statePath ? prepareConditionalPlacements(statePath, env) : undefined;
      const ownerId = record.ownerId;
      const expected = preparedOwners.get(ownerId);
      let target = expected;
      let changed = false;
      const stop = sessionChanges.subscribeFacts((change) => {
        if (
          sessionChangeScopeAffectsStoredRows(change) &&
          ("all" in change ||
            !target ||
            change.sessionKey === ownerId ||
            change.sessionKey === target.canonicalKey)
        ) {
          changed = true;
        }
      });
      try {
        target = (
          await readResolvedSessionStoreTargetsInWorker(
            { cfg, env, sessionKeys: [ownerId] },
            conditional ? "worktree-terminal" : "worktree",
          )
        ).get(ownerId);
        signal?.throwIfAborted();
        if (!target) {
          throw new WorktreeRemovalLockError(
            "busy",
            "worktree owner could not be read for cleanup",
          );
        }
        const initial = expected ?? target;
        const scope = resolveSessionStorePathCore(cfg.session?.store, {
          agentId: initial.agentId,
          env,
        });
        const entry = initial.entry;
        const owner = {
          ownerId,
          record,
          scope,
          target,
          hasChanged: () => changed || (guarded?.hasChanged() ?? false),
          entry: entry && { ...entry, worktree: entry.worktree && { ...entry.worktree } },
        };
        const identities = [target.canonicalKey, ownerId, owner.entry?.sessionId];
        const context = guarded?.context ?? resolveSessionWorkerPlacementContext();
        const store = context.workerSessionPlacementService;
        if (!store?.prepareMaintenancePlacements || !store.prepareSessionPlacement) {
          throw new WorktreeRemovalLockError("busy", "worker placement preparation is unavailable");
        }
        const inventory = await store.prepareMaintenancePlacements();
        let sessionPlacement: Awaited<ReturnType<typeof store.prepareSessionPlacement>> | undefined;
        try {
          if (entry?.sessionId) {
            sessionPlacement = await store.prepareSessionPlacement(entry.sessionId);
          }
          const placements: PlacementFacts = {
            context,
            current: () => {
              inventory.assertCurrent();
              const current = sessionPlacement?.current();
              return current ? [...inventory.placements, current] : inventory.placements;
            },
          };
          // The registry claim protects Git work; final guards consume receipt-invalidated facts.
          return await cleanupOwner.run({ ...owner, placements }, () =>
            run((mutation, options) =>
              runSessionMutation({
                diagnosticLabel: "worktree-cleanup",
                policy: "wait",
                scope,
                identities,
                signal: options?.settle ? undefined : signal,
                run: () =>
                  cleanupOwner.run({ ...owner, placements, lifecycleHeld: true }, mutation),
              }),
            ),
          );
        } finally {
          sessionPlacement?.release();
          inventory.release();
        }
      } finally {
        stop();
      }
    },
  };
}
