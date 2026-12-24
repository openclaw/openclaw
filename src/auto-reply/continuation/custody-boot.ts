import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { readAgentStorePathsFromConfig } from "../../config/agent-store-source.js";
import { getRuntimeConfig } from "../../config/config.js";
import { resolveStateDir } from "../../config/paths.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
// Gateway boot for continuation custody (RFC docs/design/continue-work-signal-v2.md
// §5.4.4 crash-boundary table, §5.4.6). The order is fixed: custody readiness
// (phase A: the projection from one read), then subagent registry activation,
// then custody recovery (phase B). Phase A also runs on demand under the first
// custody mutation, so a turn admitted before this boot runs reads committed
// custody.
import type { GatewayContextResolver } from "../../gateway/server-methods/types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { abortAbandonedSessionTransitions } from "../../state/continuation-lineage-adoption.js";
import {
  allocateGatewayContinuationBootEpoch,
  completeContinuationBootFenceGate,
  enqueueTransferredNotSentEntries,
  failContinuationBootFenceGate,
  reconcilePendingReelectedReplacements,
  runAgentContinuationCustodyBoot,
} from "../../state/continuation-settlement-boot.js";
import { agentEngineInput } from "../../state/openclaw-agent-db-engine.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { runOpenClawAgentWriteAdmissions } from "../../state/openclaw-agent-write-admission.js";
import { stateEngineInput } from "../../state/openclaw-state-db-engine-input.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { reapOrphanedContinuationCustody } from "./custody-orphan-reaper.js";
import {
  pruneContinuationRecords,
  pruneOrphanContinuationFoldCohorts,
  whenContinuationCustodyReady,
} from "./custody/custody-store.js";
import { reconcileContinuationFoldPayments } from "./delegate-fold-payment.js";

const log = createSubsystemLogger("continuation/custody-boot");

/** Terminal records are retained this long unless they still owe a notice (§5.4.6). */
const CONTINUATION_CUSTODY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export type ContinuationCustodyBootSummary = {
  pruned: number;
  orphansReaped: number;
  delegates: { sessions: number; dispatched: number; rejected: number };
  awaitingNextCompactionRequeued: number;
  postCompaction: { sessions: number; dispatched: number; failed: number };
  work: {
    sessions: number;
    dispatched: number;
    failed: number;
    reaped: number;
    terminalNotices: number;
  };
};

/** Retention: prune terminal records past the window that owe no notice. */
async function pruneExpiredContinuationCustody(now = Date.now()): Promise<number> {
  const { deletedRecordIds } = await pruneContinuationRecords({
    endedBefore: now - CONTINUATION_CUSTODY_RETENTION_MS,
  });
  return deletedRecordIds.length;
}

/**
 * Periodic custody upkeep: prune expired terminal records, then fail queued
 * records nothing will dispatch (#1469). Reaped records become terminal, so
 * the next pass prunes them once retention expires. `aliveSince` is the boot
 * cutoff, so time the Gateway was down never counts as overdue.
 */
export async function maintainContinuationCustody(params: {
  aliveSince: number;
  now?: number;
}): Promise<{ pruned: number; orphansReaped: number }> {
  const now = params.now ?? Date.now();
  const pruned = await pruneExpiredContinuationCustody(now);
  const { reaped } = await reapOrphanedContinuationCustody({ aliveSince: params.aliveSince, now });
  const store = getRuntimeConfig().session?.store;
  await reconcileContinuationFoldPayments({
    resolveScope: (sessionKey, targetAgentId) => {
      const resolvedAgentId = targetAgentId ?? parseAgentSessionKey(sessionKey)?.agentId;
      return {
        ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
        sessionKey,
        storePath: resolveSessionStorePathCore(store, {
          agentId: resolvedAgentId,
        }),
      };
    },
    unpaidCreatedAtOrBefore: params.aliveSince,
  });
  const { dropped } = await pruneOrphanContinuationFoldCohorts({
    unpaidCreatedBefore: params.aliveSince,
    heldUpdatedBefore: now - CONTINUATION_CUSTODY_RETENTION_MS,
  });
  for (const cohort of dropped) {
    if (cohort.state !== "paid") {
      log.warn(
        `[continuation:fold-cohort-dropped] cohort=${cohort.cohortId} session=${cohort.ownerSessionKey} amount=${cohort.amount} state=${cohort.state}: no live delegate carries this chain cost any longer, so nothing can charge it`,
      );
    }
  }
  return { pruned, orphansReaped: reaped };
}

/**
 * Run continuation custody recovery for one Gateway boot.
 *
 * `armedAt` is the boot-time cutoff captured before any live dispatch could
 * claim a record: only records claimed at or before it belonged to the
 * previous process.
 */
export async function runContinuationCustodyBoot(params: {
  armedAt: number;
  /**
   * The booting Gateway; recovered operator delegates restore their grants on it, and recovered
   * work wakes run under it.
   */
  resolveGatewayContext?: GatewayContextResolver;
  whenSubagentRegistryActivated: () => Promise<void>;
  /**
   * Runs one custody step under the caller's work admission. The registry
   * activation wait is deliberately outside it, so an activation that never
   * comes cannot hold an admission open.
   */
  admit?: <T>(step: () => Promise<T>) => Promise<T>;
}): Promise<ContinuationCustodyBootSummary> {
  const admit = params.admit ?? (<T>(step: () => Promise<T>) => step());
  try {
    // 1. Phase A: hydrate the projection from one committed read, unless a
    //    custody mutation already ran it.
    await admit(() => whenContinuationCustodyReady());
    // 1b. Allocate ONE durable shared boot epoch for this Gateway start and fence/transfer
    //     pre-restart custody across EVERY agent store BEFORE releasing recovered outbound handoff.
    //     Fail CLOSED on any boot error or missing state DB when agent adoptions exist!
    await runAdmittedGatewayAgentContinuationCustodyBoot(process.env);
  } catch (err) {
    failContinuationBootFenceGate(err);
    throw err;
  }
  // 2. Registry activation settles delegates an earlier lifecycle left running first.
  await params.whenSubagentRegistryActivated();
  // 3. Phase B: custody recovery. It never re-hydrates: phase A's projection
  //    has been kept current by every commit since, and a late re-read would
  //    overwrite newer committed facts.
  return await admit(() =>
    recoverContinuationCustody(params.armedAt, params.resolveGatewayContext),
  );
}

type DiscoveredAgentStore = { agentId: string; dbPath: string };

function discoverAgentStoresForContinuationBoot(
  env: NodeJS.ProcessEnv,
  stateDb?: DatabaseSync,
): DiscoveredAgentStore[] {
  const byPath = new Map<string, DiscoveredAgentStore>();
  const addStore = (agentId: string, dbPath: string) => {
    const resolved = path.resolve(dbPath);
    if (!byPath.has(resolved) && fs.existsSync(resolved)) {
      byPath.set(resolved, { agentId, dbPath: resolved });
    }
  };
  const sampleAgentPath = resolveOpenClawAgentSqlitePath({ agentId: "main", env });
  const agentsDir = path.dirname(path.dirname(path.dirname(sampleAgentPath)));
  if (fs.existsSync(agentsDir)) {
    for (const entry of fs.readdirSync(agentsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      addStore(entry.name, resolveOpenClawAgentSqlitePath({ agentId: entry.name, env }));
    }
  }
  const stateDir = resolveStateDir(env);
  if (stateDb) {
    try {
      // SAFETY: SQLite prepared statement projection matches the declared column list.
      const rows = stateDb.prepare(`SELECT agent_id, path FROM agent_databases`).all() as Array<{
        agent_id: string;
        path?: string | null;
      }>;
      for (const r of rows) {
        if (!r.agent_id) {
          continue;
        }
        const resolvedPath = r.path
          ? path.isAbsolute(r.path)
            ? r.path
            : path.resolve(stateDir, r.path)
          : resolveOpenClawAgentSqlitePath({ agentId: r.agent_id, env });
        addStore(r.agent_id, resolvedPath);
      }
    } catch {
      // Registry table may not exist on minimal test fixtures; disk & config scans cover all stores.
    }
  }
  for (const configuredPath of readAgentStorePathsFromConfig(env, stateDir)) {
    const agentId = path.basename(path.dirname(path.dirname(configuredPath))) || "main";
    addStore(agentId, configuredPath);
  }
  return [...byPath.values()].toSorted((a, b) => a.dbPath.localeCompare(b.dbPath));
}

function hasSqliteStateStore(env: NodeJS.ProcessEnv): boolean {
  return !stateEngineInput() && fs.existsSync(resolveOpenClawStateSqlitePath(env));
}

/**
 * Boots the agent stores under their writer admissions. Adoption is only recorded in SQLite agent
 * stores, so a Gateway with PostgreSQL agent stores has nothing to fence and releases its handoffs. Opening a store on the Gateway thread
 * replaces the handle that an admitted session read pins, so an unadmitted boot fails that turn.
 */
async function runAdmittedGatewayAgentContinuationCustodyBoot(
  env: NodeJS.ProcessEnv,
): Promise<void> {
  if (agentEngineInput()) {
    completeContinuationBootFenceGate();
    return;
  }
  let stateDb: DatabaseSync | undefined;
  if (hasSqliteStateStore(env)) {
    // SAFETY: SQLite continuation custody operates only on SQLite database connections.
    stateDb = openOpenClawStateDatabase({ env }).db as DatabaseSync;
  }
  const stores = discoverAgentStoresForContinuationBoot(env, stateDb);
  await runOpenClawAgentWriteAdmissions(
    stores.map(({ agentId, dbPath }) => ({ agentId, path: dbPath, env })),
    () => void runGatewayAgentContinuationCustodyBoot(env, stores),
  );
}

/** @internal Directly tested; production calls via runContinuationCustodyBoot. */
export function runGatewayAgentContinuationCustodyBoot(
  env: NodeJS.ProcessEnv = process.env,
  admittedStores?: readonly DiscoveredAgentStore[],
): {
  bootEpoch: number | null;
  processedAgentIds: string[];
  processedStorePaths: string[];
} {
  try {
    const stateDbPath = resolveOpenClawStateSqlitePath(env);
    if (!hasSqliteStateStore(env)) {
      const diskStores = admittedStores ?? discoverAgentStoresForContinuationBoot(env);
      for (const store of diskStores) {
        const agentDb = openOpenClawAgentDatabase({
          agentId: store.agentId,
          path: store.dbPath,
          env,
          // SAFETY: SQLite continuation custody operates only on SQLite database connections.
        }).db as DatabaseSync;
        const hasAdoptions = agentDb
          .prepare(`SELECT 1 FROM agent_delivery_adoptions LIMIT 1`)
          .get();
        if (hasAdoptions) {
          throw new Error(
            `Continuation boot held: state database missing at ${stateDbPath} while agent "${store.agentId}" has durable adoptions`,
          );
        }
        abortAbandonedSessionTransitions(agentDb);
      }
      completeContinuationBootFenceGate();
      return { bootEpoch: null, processedAgentIds: [], processedStorePaths: [] };
    }

    // SAFETY: SQLite continuation custody operates only on SQLite database connections.
    const stateDb = openOpenClawStateDatabase({ env }).db as DatabaseSync;
    const currentBootEpoch = allocateGatewayContinuationBootEpoch(stateDb);
    const stores = admittedStores ?? discoverAgentStoresForContinuationBoot(env, stateDb);
    for (const store of stores) {
      const agentDb = openOpenClawAgentDatabase({
        agentId: store.agentId,
        path: store.dbPath,
        env,
        // SAFETY: SQLite continuation custody operates only on SQLite database connections.
      }).db as DatabaseSync;
      const bootResult = runAgentContinuationCustodyBoot(agentDb, { currentBootEpoch });
      enqueueTransferredNotSentEntries(agentDb, stateDb, bootResult.transferredEntries);
      reconcilePendingReelectedReplacements(agentDb, stateDb);
    }
    completeContinuationBootFenceGate();
    return {
      bootEpoch: currentBootEpoch,
      processedAgentIds: stores.map((s) => s.agentId),
      processedStorePaths: stores.map((s) => s.dbPath),
    };
  } catch (err) {
    // Fail CLOSED: keep recovered outbound handoff held on any boot failure!
    failContinuationBootFenceGate(err);
    throw err;
  }
}

async function recoverContinuationCustody(
  armedAt: number,
  resolveGatewayContext: GatewayContextResolver | undefined,
): Promise<ContinuationCustodyBootSummary> {
  await whenContinuationCustodyReady();
  const [delegateRecovery, workModule, workAuthority] = await Promise.all([
    import("./delegate-dispatch-recovery.js"),
    import("./work-dispatch.js"),
    import("./work-recipient-authority.js"),
  ]);
  // Delegate recovery runs before same-session work recovery to preserve the
  // normal post-turn order when both were queued in the same turn.
  const delegates = await delegateRecovery.recoverPendingContinuationDelegates({
    queuedCreatedAtOrBefore: armedAt,
    includeRunningUpdatedAtOrBefore: armedAt,
    ...(resolveGatewayContext ? { ctx: { resolveGatewayContext } } : {}),
  });
  const { requeued: awaitingNextCompactionRequeued } =
    await delegateRecovery.requeueAwaitingNextCompactionDelegates({
      runningUpdatedAtOrBefore: armedAt,
    });
  const postCompaction = await delegateRecovery.recoverAndReleaseStagedPostCompactionDelegates({
    runningUpdatedAtOrBefore: armedAt,
  });
  // The replay boundary: a kept wake whose recipient authority moved while the Gateway was down is
  // refused before recovery can drive it. A failed sweep costs only its early refusal: the
  // dispatcher's handoff checks each wake again before it runs.
  try {
    await workAuthority.refuseStaleContinuationWorkAtReplay();
  } catch (err) {
    log.warn(`[continuation:work-replay-refusal-failed] error=${formatErrorMessage(err)}`);
  }
  const work = await workModule.recoverPendingContinuationWork({ resolveGatewayContext });
  // Upkeep runs after recovery: the backlog recovery dispatches after an
  // outage is not orphaned. What is left (a missing owner, or a row nothing
  // took) is reaped here. Upkeep is best effort: a failed sweep is logged and
  // costs the boot nothing.
  let upkeep = { pruned: 0, orphansReaped: 0 };
  try {
    upkeep = await maintainContinuationCustody({ aliveSince: armedAt });
  } catch (err) {
    log.warn(`[continuation:custody-upkeep-failed] error=${formatErrorMessage(err)}`);
  }
  const { pruned, orphansReaped } = upkeep;
  return {
    pruned,
    orphansReaped,
    delegates,
    awaitingNextCompactionRequeued,
    postCompaction,
    work,
  };
}
