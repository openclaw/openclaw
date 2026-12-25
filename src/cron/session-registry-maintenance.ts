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
import { loadCronJobsStoreWithConfigJobsReadOnly } from "./store/read-only.js";

const log = createSubsystemLogger("cron/maintenance");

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
  retentionMs: number;
  runningCronJobs: number;
  pruned: number;
  skippedStores: number;
  stores: SessionRegistryMaintenanceStoreSummary[];
  nextSweepAtMs: number | null;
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
    return { ok: false, reason: formatErrorMessage(err) };
  }
}

type CronStoreInventory = {
  stores: SessionRegistryMaintenanceStoreSummary[];
  eligibleTargets: SessionRegistryMaintenanceStoreIdentity[];
  incompleteInventory: boolean;
  closing?: boolean;
  deletedAgents: ReadonlyMap<string, string>;
  assertCurrent: () => void;
};

export async function withCronStoreInventory<T>(
  params: {
    env: NodeJS.ProcessEnv;
    cfg: ReturnType<typeof getRuntimeConfig>;
    assertCurrent?: () => void;
    requireComplete?: boolean;
  },
  consume: (inventory: CronStoreInventory) => Promise<T>,
) {
  const { env, cfg } = params;
  return await prepareAgentDatabaseDeletionSnapshotRead({ env }).withCurrentSnapshot(
    async (snapshot, assertSnapshotCurrent) => {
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
        () => resolveConfiguredAgentDatabaseTargets(cfg, { env, registeredDatabases }),
        snapshot,
      );
      const deletedAgents = new Map(
        snapshot?.deletedAgents.map(({ agentId, status }) => [agentId, status]),
      );
      const closing = listClosingAgentDatabaseTargets();
      if (closing.hasGlobalFence || closing.rootPaths.size > 0) {
        return consume({
          stores,
          eligibleTargets: [],
          incompleteInventory: true,
          deletedAgents,
          assertCurrent,
          closing: true,
        });
      }
      const excludeAgentIds = new Set<string>([...deletedAgents.keys(), ...closing.agentIds]);
      const excludeDatabasePaths = new Set<string>(closing.paths);
      for (const [agentId, status] of deletedAgents) {
        if (status === "pending") {
          stores.push({
            agentId,
            storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId, env }),
            skippedReason: "agent-deletion-pending",
          });
        }
      }
      for (const agentId of closing.agentIds) {
        if (!deletedAgents.has(agentId)) {
          stores.push({
            agentId,
            storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId, env }),
            skippedReason: "agent-database-closing",
          });
        }
      }
      const targets = await resolveAllAgentSessionStoreTargetsAsync(cfg, {
        env,
        registeredDatabases,
        excludeAgentIds,
        excludeDatabasePaths,
        requireComplete: params.requireComplete,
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
        const retained =
          deletion === "absent" ? isRetained(databasePath, target.agentId) : undefined;
        if (deletion !== "absent" || typeof retained === "object") {
          stores.push({
            ...target,
            skippedReason:
              deletion === "pending" ? "agent-deletion-pending" : "agent-deletion-complete",
          });
          continue;
        }
        if (retained) {
          const reason =
            retained === "held"
              ? "deletion journal reconstruction"
              : "deletion journal unavailable";
          const warning = `Held agent ${target.agentId} database ${databasePath} (${reason}); skipped session retention. Run "${formatCliCommand("openclaw doctor --fix", env)}" for explicit restoration guidance.`;
          log.warn(warning);
          stores.push({ ...target, skippedReason: "agent-store-held", warning });
          continue;
        }
        eligibleTargets.push(target);
      }
      const incompleteInventory =
        closing.pathOnlyPaths.size > 0 ||
        stores.some(
          (store) =>
            "skippedReason" in store &&
            store.skippedReason !== "agent-deletion-pending" &&
            store.skippedReason !== "agent-deletion-complete" &&
            !deletedAgents.has(store.agentId),
        );
      return consume({
        stores,
        eligibleTargets,
        incompleteInventory,
        deletedAgents,
        assertCurrent,
      });
    },
  );
}

export async function runSessionRegistryMaintenance(params: {
  apply: boolean;
  cronStorePath: string;
  assertCurrent?: () => void;
}): Promise<SessionRegistryMaintenanceSummary> {
  params.assertCurrent?.();
  const cfg = getRuntimeConfig();
  const runningCronJobs = await readRunningCronJobIds(params.cronStorePath);
  params.assertCurrent?.();
  if (!runningCronJobs.ok) {
    return {
      retentionMs: SESSION_REGISTRY_RETENTION_MS,
      runningCronJobs: 0,
      pruned: 0,
      skippedStores: 0,
      stores: [],
      nextSweepAtMs: Date.now() + 60_000,
      skippedReason: `cron store unreadable: ${runningCronJobs.reason}`,
    };
  }
  return withCronStoreInventory(
    { env: process.env, cfg, assertCurrent: params.assertCurrent },
    async ({ stores, eligibleTargets, incompleteInventory, closing, assertCurrent }) => {
      for (const target of incompleteInventory ? [] : eligibleTargets) {
        assertCurrent();
        const result = await runSessionRegistryMaintenanceForStore({
          ...target,
          apply: params.apply,
          retentionMs: SESSION_REGISTRY_RETENTION_MS,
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
        ...(incompleteInventory
          ? {
              skippedReason: closing
                ? "agent database closing"
                : "session child inventory incomplete",
            }
          : {}),
        retentionMs: SESSION_REGISTRY_RETENTION_MS,
        runningCronJobs: runningCronJobs.count,
        pruned: stores.reduce((total, store) => total + ("pruned" in store ? store.pruned : 0), 0),
        skippedStores: stores.filter((store) => "skippedReason" in store).length,
        stores,
      };
    },
  );
}
