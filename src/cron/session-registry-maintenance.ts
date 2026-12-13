import { formatCliCommand } from "../cli/command-format.js";
import { getRuntimeConfig } from "../config/config.js";
import {
  resolveConfiguredAgentDatabaseTargets,
  runSessionRegistryMaintenanceForStore,
} from "../config/sessions.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { resolveSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target.js";
import { resolveAllAgentSessionStoreTargetsAsync } from "../config/sessions/targets-runtime.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  listAgentDatabaseAdmissionRefusals,
  readAgentDatabaseAdmissionRefusal,
  type AgentDatabaseAdmissionRefusal,
} from "../state/agent-database-admission.js";
import { createRetainedAgentDatabaseMatcherFromSnapshot } from "../state/agent-deletion-discovery.js";
import { prepareAgentDatabaseDeletionSnapshotRead } from "../state/agent-deletion-journal.read.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import { listClosingAgentDatabaseTargets } from "../state/openclaw-agent-db-resources.js";
import { resolveCronSessionRetentionMs } from "./session-retention.js";
import { loadCronJobsStoreWithConfigJobsReadOnly } from "./store/read-only.js";

const log = createSubsystemLogger("cron/maintenance");

/** Backstop window when `cron.sessionRetention` is unset; configured values extend it (minimum 7 days). */
const SESSION_REGISTRY_RETENTION_MS = 7 * 24 * 60 * 60_000;

type SessionRegistryMaintenanceStoreIdentity = {
  agentId: string;
  storePath: string;
};

type SessionRegistryMaintenanceStoreSummary =
  | (SessionRegistryMaintenanceStoreIdentity & {
      pruned: number;
      preservedRunning: number;
      nextSweepAtMs: number | null;
    })
  | (SessionRegistryMaintenanceStoreIdentity & {
      skippedReason:
        | "agent-deletion-pending"
        | "agent-deletion-complete"
        | "agent-database-closing"
        | AgentDatabaseAdmissionRefusal["code"];
    })
  | (SessionRegistryMaintenanceStoreIdentity & {
      skippedReason: "agent-store-held";
      warning: string;
    });

type SessionRegistryMaintenanceSummary = {
  /** Effective cron run-session retention; `null` when pruning is disabled. */
  retentionMs: number | null;
  runningCronJobs: number;
  pruned: number;
  skippedStores: number;
  stores: SessionRegistryMaintenanceStoreSummary[];
  nextSweepAtMs: number | null;
  /** Set when missing cron or child inventory facts prevent safe pruning. */
  skippedReason?: string;
};

function resolveExplicitCronSessionSegment(sessionKey: string | undefined): string | undefined {
  const match = /^(?:agent:[^:]+:)?cron:([^:]+)$/u.exec(sessionKey?.trim() ?? "");
  return match?.[1]?.toLowerCase();
}

type RunningCronJobIds =
  | { ok: true; ids: Set<string>; count: number }
  | { ok: false; reason: string };

async function readRunningCronJobIds(cronStorePath: string): Promise<RunningCronJobIds> {
  try {
    const runningJobs = (
      await loadCronJobsStoreWithConfigJobsReadOnly(cronStorePath)
    ).store.jobs.filter((job) => typeof job.state?.runningAtMs === "number");
    // A running detached job may have been retargeted after its session was created. Keep its
    // explicit session segment because the registry has no producer metadata for the transcript.
    const ids = new Set<string>();
    for (const job of runningJobs) {
      ids.add(job.id.toLowerCase());
      if (job.sessionTarget === "main") {
        continue;
      }
      const explicitSessionSegment = resolveExplicitCronSessionSegment(job.sessionKey);
      if (explicitSessionSegment) {
        ids.add(explicitSessionSegment);
      }
    }
    return {
      ok: true,
      ids,
      count: runningJobs.length,
    };
  } catch (err) {
    // An unreadable cron store must not look like "no running jobs": the
    // session sweep would then archive transcripts of jobs that are running.
    return { ok: false, reason: formatErrorMessage(err) };
  }
}

export async function runSessionRegistryMaintenance(params: {
  apply: boolean;
  cronStorePath: string;
  assertCurrent?: () => void;
}): Promise<SessionRegistryMaintenanceSummary> {
  params.assertCurrent?.();
  const cfg = getRuntimeConfig();
  const configuredRetentionMs = resolveCronSessionRetentionMs(
    cfg.cron,
    SESSION_REGISTRY_RETENTION_MS,
  );
  // The reaper applies shorter windows with its pending-media and continuation checks; this backstop
  // never prunes before seven days, but waits longer when the configured retention is longer.
  const retentionMs =
    configuredRetentionMs === null
      ? null
      : Math.max(SESSION_REGISTRY_RETENTION_MS, configuredRetentionMs);
  const runningCronJobs = await readRunningCronJobIds(params.cronStorePath);
  params.assertCurrent?.();
  if (!runningCronJobs.ok) {
    return {
      retentionMs,
      runningCronJobs: 0,
      pruned: 0,
      skippedStores: 0,
      stores: [],
      nextSweepAtMs: Date.now() + 60_000,
      skippedReason: `cron store unreadable: ${runningCronJobs.reason}`,
    };
  }
  if (retentionMs === null) {
    // Pruning is disabled: skip store discovery entirely, but re-read the setting
    // hourly so re-enabling cron.sessionRetention applies without a Gateway restart.
    return {
      retentionMs,
      runningCronJobs: runningCronJobs.count,
      pruned: 0,
      skippedStores: 0,
      stores: [],
      nextSweepAtMs: Date.now() + 60 * 60_000,
    };
  }
  const env = process.env;
  return await prepareAgentDatabaseDeletionSnapshotRead({
    env,
  }).withCurrentSnapshot(async (snapshot, assertSnapshotCurrent) => {
    const stores: SessionRegistryMaintenanceStoreSummary[] = listAgentDatabaseAdmissionRefusals({
      env,
    })
      .filter((refusal) => readAgentDatabaseAdmissionRefusal(refusal.agentId, { env }))
      .flatMap((refusal) =>
        refusal.paths.map((storePath) => ({
          agentId: refusal.agentId,
          storePath,
          skippedReason: refusal.code,
        })),
      );
    const assertCurrent = () => {
      params.assertCurrent?.();
      assertSnapshotCurrent();
    };
    assertCurrent();
    const registeredDatabases = (snapshot?.registeredAgentDatabases ?? []).filter(
      (entry) => entry.schemaVersion >= OPENCLAW_AGENT_SCHEMA_VERSION,
    );
    const isRetained = createRetainedAgentDatabaseMatcherFromSnapshot(
      env,
      () =>
        resolveConfiguredAgentDatabaseTargets(cfg, {
          env,
          registeredDatabases,
        }),
      snapshot,
    );
    const deletedAgents = new Map(
      snapshot?.deletedAgents.map(({ agentId, status }) => [agentId, status]),
    );
    const closing = listClosingAgentDatabaseTargets();
    if (closing.hasGlobalFence || closing.rootPaths.size > 0) {
      return {
        nextSweepAtMs: Date.now() + 60_000,
        skippedReason: "agent database closing",
        retentionMs,
        runningCronJobs: runningCronJobs.count,
        pruned: 0,
        skippedStores: stores.length,
        stores,
      };
    }
    const excludeAgentIds = new Set<string>([...deletedAgents.keys(), ...closing.agentIds]);
    const excludeDatabasePaths = new Set<string>(closing.paths);
    for (const [agentId, status] of deletedAgents) {
      if (status === "pending") {
        stores.push({
          agentId,
          storePath: resolveSessionStorePathCore(cfg.session?.store, {
            agentId,
            env,
          }),
          skippedReason: "agent-deletion-pending",
        });
      }
    }
    for (const agentId of closing.agentIds) {
      if (!deletedAgents.has(agentId)) {
        stores.push({
          agentId,
          storePath: resolveSessionStorePathCore(cfg.session?.store, {
            agentId,
            env,
          }),
          skippedReason: "agent-database-closing",
        });
      }
    }
    const targets = await resolveAllAgentSessionStoreTargetsAsync(cfg, {
      env,
      registeredDatabases,
      excludeAgentIds,
      excludeDatabasePaths,
      assertCurrent,
    });
    const eligibleTargets: typeof targets = [];
    for (const target of targets) {
      assertCurrent();
      const deletion = deletedAgents.get(target.agentId) ?? "absent";
      const databasePath =
        deletion !== "absent"
          ? target.storePath
          : resolveSqliteTargetFromSessionStorePath(target.storePath, {
              agentId: target.agentId,
              env,
              registeredDatabases,
            }).path;
      const retained = deletion === "absent" ? isRetained(databasePath, target.agentId) : undefined;
      if (deletion !== "absent" || typeof retained === "object") {
        // Deletion owns these stores until cleanup settles and retains its tombstone afterward.
        stores.push({
          ...target,
          skippedReason:
            deletion === "pending" ? "agent-deletion-pending" : "agent-deletion-complete",
        });
        continue;
      }
      if (retained) {
        const reason =
          retained === "held" ? "deletion journal reconstruction" : "deletion journal unavailable";
        const warning = `Held agent ${target.agentId} database ${databasePath} (${reason}); skipped session retention. Run "${formatCliCommand("openclaw doctor --fix", env)}" for explicit restoration guidance.`;
        log.warn(warning);
        stores.push({ ...target, skippedReason: "agent-store-held", warning });
        continue;
      }
      eligibleTargets.push(target);
    }
    // Unavailable stores can still own live children of otherwise eligible parents.
    const incompleteInventory =
      closing.pathOnlyPaths.size > 0 ||
      stores.some(
        (store) =>
          "skippedReason" in store &&
          store.skippedReason !== "agent-deletion-pending" &&
          store.skippedReason !== "agent-deletion-complete" &&
          !deletedAgents.has(store.agentId),
      );
    for (const target of incompleteInventory ? [] : eligibleTargets) {
      assertCurrent();
      const result = await runSessionRegistryMaintenanceForStore({
        ...target,
        apply: params.apply,
        retentionMs,
        runningCronJobIds: runningCronJobs.ids,
        childStores: eligibleTargets,
        assertCurrent,
      });
      assertCurrent();
      stores.push({
        agentId: target.agentId,
        storePath: target.storePath,
        pruned: result.pruned,
        preservedRunning: result.preservedRunning,
        nextSweepAtMs: result.nextSweepAtMs,
      });
    }
    const deadlines = stores.flatMap((store) =>
      "nextSweepAtMs" in store
        ? store.nextSweepAtMs === null
          ? []
          : [store.nextSweepAtMs]
        : store.skippedReason === "agent-deletion-pending"
          ? [Date.now() + 60_000]
          : [],
    );
    if (incompleteInventory) {
      deadlines.push(Date.now() + 60_000);
    }
    return {
      nextSweepAtMs: deadlines.length > 0 ? Math.min(...deadlines) : null,
      ...(incompleteInventory ? { skippedReason: "session child inventory incomplete" } : {}),
      retentionMs,
      runningCronJobs: runningCronJobs.count,
      pruned: stores.reduce((total, store) => total + ("pruned" in store ? store.pruned : 0), 0),
      skippedStores: stores.filter((store) => "skippedReason" in store).length,
      stores,
    };
  });
}
