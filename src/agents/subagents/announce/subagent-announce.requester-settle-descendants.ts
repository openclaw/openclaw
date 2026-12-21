import { getRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import {
  createSubagentReadRequesterResolver,
  resolveRecordedRequester,
  resolveSubagentChildAgentId,
  resolveSubagentSessionAddress,
} from "../registry/subagent-child-owner-match.js";
import {
  getCurrentSubagentRunOwner,
  getSubagentRunsForRequesterSession,
  subagentRuns,
} from "../registry/subagent-registry-memory.js";
import { getSubagentRegistryPublicationRevision } from "../registry/subagent-registry-publication.js";
import { buildScopedSubagentRunReadIndexFromRuns } from "../registry/subagent-registry-queries.js";
import type { SubagentRunReadRecord } from "../registry/subagent-registry-read.types.js";
import {
  getSubagentSessionListReadSnapshotIdentity,
  getSubagentSessionListRunsSnapshotForSessions,
  prepareSubagentSessionListReadCache,
} from "../registry/subagent-registry-state.js";
import type { SubagentRunRecord } from "../registry/subagent-registry.types.js";
import { getSubagentRunStaleAt } from "../registry/subagent-run-liveness.js";
import { SubagentSessionReadLookup } from "../registry/subagent-session-read-scope.js";

type DescendantFacts = { unsettled: boolean; active: number; deliveryWaitUntil?: number };

type RequesterSnapshot = {
  cfg: ReturnType<typeof getRuntimeConfigSnapshot>;
  memoryRevision: number;
  publicationRevision: number;
  runs: Map<string, SubagentRunReadRecord>;
  lookup?: SubagentSessionReadLookup;
  checks: WeakMap<
    SubagentRunRecord,
    {
      batch: string;
      settledBefore: number;
      now: number;
      validThrough: number;
      facts: DescendantFacts;
    }
  >;
};

// A live requester can outlast many full registry replacements. Neither owner should
// keep the other alive just to reuse descendant facts.
const snapshotsByRegistry = new WeakMap<
  object,
  WeakMap<Iterable<SubagentRunRecord>, Map<string, RequesterSnapshot>>
>();

export function createRequesterDescendantReader(params: {
  requesterSessionKey: string;
  requesterAgentId?: string;
  requesterStorePath: string | null;
  settledEntry: SubagentRunRecord;
  settledBefore: number;
  rootRunIds?: ReadonlySet<string>;
  signal?: AbortSignal;
  isSourceCurrent: () => boolean;
}) {
  const rearmGeneration = params.settledEntry.requesterSettleWake?.rearmGeneration;
  const isCurrent = () => {
    if (params.signal?.aborted || !params.isSourceCurrent()) {
      return false;
    }
    const current = getCurrentSubagentRunOwner(subagentRuns, params.settledEntry);
    return (
      current?.requesterSettleWake !== undefined &&
      current.requesterSessionKey === params.requesterSessionKey.trim() &&
      (!params.requesterAgentId || resolveRecordedRequester(current) === params.requesterAgentId) &&
      (current.requesterStorePath ?? null) === params.requesterStorePath &&
      current.requesterSettleWake.rearmGeneration === rearmGeneration
    );
  };
  return async () => {
    if (!isCurrent()) {
      return undefined;
    }
    await prepareSubagentSessionListReadCache();
    if (!isCurrent()) {
      return undefined;
    }
    const cfg = getRuntimeConfigSnapshot({ capture: true });
    const identity = getSubagentSessionListReadSnapshotIdentity();
    const memoryRevision = subagentRuns.mutationRevision;
    const publicationRevision = getSubagentRegistryPublicationRevision();
    const requester = getSubagentRunsForRequesterSession(params.requesterSessionKey.trim());
    let requesterSnapshots = identity && snapshotsByRegistry.get(identity);
    if (!requesterSnapshots) {
      requesterSnapshots = new WeakMap();
      if (identity) {
        snapshotsByRegistry.set(identity, requesterSnapshots);
      }
    }
    let snapshots = requesterSnapshots.get(requester);
    if (!snapshots) {
      snapshots = new Map();
      requesterSnapshots.set(requester, snapshots);
    }
    const scope = JSON.stringify([
      params.requesterSessionKey,
      params.requesterAgentId,
      params.requesterStorePath,
    ]);
    const context = { cfg, requesterAgentId: params.requesterAgentId };
    let snapshot = snapshots.get(scope);
    const sameConfig = snapshot && snapshot.cfg === cfg;
    if (
      !snapshot ||
      !sameConfig ||
      snapshot.memoryRevision !== memoryRevision ||
      snapshot.publicationRevision !== publicationRevision
    ) {
      const runs = getSubagentSessionListRunsSnapshotForSessions(
        subagentRuns,
        [params.requesterSessionKey],
        context,
      );
      for (const runId of runs.keys()) {
        const live = subagentRuns.get(runId);
        if (live) {
          runs.set(runId, live);
        }
      }
      const previous = snapshot?.runs.values();
      if (
        !snapshot ||
        !sameConfig ||
        snapshot.runs.size !== runs.size ||
        !Array.from(runs.values()).every((run) => run === previous?.next().value)
      ) {
        snapshot = {
          cfg,
          memoryRevision,
          publicationRevision,
          runs,
          checks: new WeakMap(),
        };
        snapshots.set(scope, snapshot);
      } else {
        snapshot.memoryRevision = memoryRevision;
        snapshot.publicationRevision = publicationRevision;
      }
    }
    const now = Date.now();
    const batch = params.rootRunIds ? JSON.stringify([...params.rootRunIds]) : "";
    const checked = snapshot.checks.get(params.settledEntry);
    if (
      checked &&
      checked.batch === batch &&
      checked.settledBefore === params.settledBefore &&
      checked.now <= now &&
      now <= checked.validThrough
    ) {
      return checked.facts;
    }
    const allRuns = snapshot.runs;
    let runs = allRuns;
    if (params.rootRunIds) {
      const rootChildren = [...params.rootRunIds].flatMap((runId) => {
        const run = allRuns.get(runId);
        return run
          ? [
              run.childSessionKey,
              resolveSubagentSessionAddress(run.childSessionKey, resolveSubagentChildAgentId(run)),
            ]
          : [];
      });
      const lookup = (snapshot.lookup ??= new SubagentSessionReadLookup(runs));
      runs = new Map(
        lookup
          .selectSessions(rootChildren, lookup, context)
          .cacheKeys.map((runId) => [runId, allRuns.get(runId)!]),
      );
    }
    const index = buildScopedSubagentRunReadIndexFromRuns(
      runs,
      params.requesterSessionKey,
      params.requesterAgentId,
      params.requesterStorePath,
      params.rootRunIds,
      {
        now,
        ...(cfg ? { resolveRequesterAgentId: createSubagentReadRequesterResolver(cfg) } : {}),
      },
    );
    const unsettled = index.hasDescendantRunAwaitingSettle(
      params.requesterSessionKey,
      params.settledEntry.runId,
      params.settledBefore,
    );
    const active = index.countActiveDescendantRuns(params.requesterSessionKey);
    const deliveryWaitUntil =
      unsettled && active === 0
        ? index
            .listDescendantRunsForRequester(params.requesterSessionKey)
            .reduce(
              (latest, run) => Math.max(latest, run.execution.endedAt ?? 0),
              params.settledEntry.execution.endedAt ?? 0,
            ) +
          5 * 60_000
        : undefined;
    const facts = {
      unsettled,
      active,
      ...(deliveryWaitUntil !== undefined ? { deliveryWaitUntil } : {}),
    };
    if (unsettled) {
      let validThrough = Infinity;
      for (const run of runs.values()) {
        validThrough = Math.min(validThrough, getSubagentRunStaleAt(run));
      }
      snapshot.checks.set(params.settledEntry, {
        batch,
        settledBefore: params.settledBefore,
        now,
        validThrough,
        facts,
      });
    }
    return facts;
  };
}
