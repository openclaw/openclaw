// Doctor `--fix` decides the costly read-only `pending` answers of its first steps here,
// before it stops the Gateway, beside the serving Gateway that holds the stores open (a store
// nobody holds answers undecidable, see `decideDoctorPendingFromLiveStores`). The stop still runs
// every step as before; it receives these decisions and does not decide them again.
//
// An answer taken here stands for the stop only when it reads the same inputs the stop's own
// check would read. Each step below reads the stores and the config on disk, which the steps
// before it change only when they have work. So once a step that repairs answers anything but
// none, the decisions after it are left to the stop, which takes them on the repaired state.
// Contributions and the steps after the config flow read the config flow's result and earlier
// repairs, which exist only inside the stop, so they are always decided there.
import { measureGatewayBootstrapStep } from "../cli/startup-trace.js";
import type { DoctorDatabasePreflight } from "../commands/doctor-database-preflight.js";
import {
  traceDoctorMaintenancePending,
  type DoctorMaintenancePending,
  type DoctorMaintenancePendingCheck,
  type DoctorPendingDecisions,
} from "../commands/doctor-maintenance-pending.js";
import type { DoctorOptions } from "../commands/doctor-prompter.js";
import { formatDoctorProgressPhase } from "../infra/doctor-progress.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  retireIdleSqliteReadOnlyWorkers,
  withSqliteReadOnlyWorkerScope,
} from "../infra/sqlite-readonly-worker.js";
import { resolveCommandProcessSignal, withCommandProcessScope } from "../process/exec-spawn.js";
import type { RuntimeEnv } from "../runtime.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";

// Steps whose repair, when it has work, changes what the later decisions read: the state
// directory, the state database and its schema, and migration backups. `client-credentials`
// is not one: it only prepares PostgreSQL client-credential custody. Of the runtime checks,
// only the agent deletion journal does (its repair refreshes the preflight); the UI and
// launcher repairs touch neither stores nor config.
const REPAIRING_STEPS = new Set([
  "legacy-state-dir",
  "state-database-repair",
  "database-migrations",
  "state-schema",
]);

type Decide = (step: string, check?: DoctorMaintenancePendingCheck) => Promise<boolean>;

async function decideSteps(params: {
  options: DoctorOptions;
  runtime: RuntimeEnv;
  root: string | null;
  preflight: DoctorDatabasePreflight;
  automaticHeartbeatRepair: boolean;
  decide: Decide;
  /** Leaves every later decision to the stop. */
  deferAfter: (step: string) => void;
}): Promise<void> {
  const { options, preflight: schemas, decide } = params;
  const env = process.env;
  const integrityCheck = options.fullIntegrityCheck ? "full" : "quick";
  const [
    { resolvePendingLegacyStateDirMigrationPaths },
    startup,
    { checkDoctorDatabaseMigrationsPending },
    { createDoctorPrompter },
    { checkDoctorAgentDeletionJournalPending },
  ] = await Promise.all([
    import("../infra/state-migrations.state-dir.js"),
    import("./doctor-health-startup.js"),
    import("../commands/doctor-heartbeat-migration-backup.js"),
    import("../commands/doctor-prompter.js"),
    import("../commands/doctor-agent-deletion-journal.js"),
  ]);
  await decide("legacy-state-dir", () =>
    resolvePendingLegacyStateDirMigrationPaths({ env }) ? "work" : "none",
  );
  await decide("client-credentials");
  await decide("state-database-repair", () =>
    startup.checkDoctorStateDatabaseRepairPending(integrityCheck),
  );
  await decide("database-migrations", () =>
    checkDoctorDatabaseMigrationsPending({
      schemas,
      env,
      automaticRepair: params.automaticHeartbeatRepair,
    }),
  );
  await decide("state-schema", () => startup.checkDoctorStateSchemaPending(schemas));
  // The check reads only the prompter's repair mode, which follows from the same options.
  const prompter = createDoctorPrompter({ runtime: params.runtime, options });
  if (
    (await decide("runtime-checks", () =>
      startup.checkDoctorRuntimeChecksPending(schemas, params.root, prompter),
    )) &&
    checkDoctorAgentDeletionJournalPending({ preflight: schemas, env }) !== "none"
  ) {
    params.deferAfter("runtime-checks");
  }
  // The stop traces every config-flow input before the config flow runs, so they share inputs.
  await startup.traceDoctorConfigFlowPending(decide, options, schemas);
}

async function closeReadersBeforeStop(agentDatabasePaths: readonly string[]): Promise<void> {
  const [
    { captureRetainedNativeWorkerSource },
    { retireIdleOpenClawStateReadWorkers },
    { closeRetainedOpenClawStateReadConnections },
    { closeAgentDatabaseReaders },
  ] = await Promise.all([
    import("../infra/worker-native-lifecycle.js"),
    import("../state/openclaw-state-read-worker.js"),
    import("../state/openclaw-state-db-read-connection.js"),
    import("../state/openclaw-agent-db-readers.js"),
  ]);
  const outcomes = await Promise.allSettled([
    retireIdleSqliteReadOnlyWorkers(),
    retireIdleOpenClawStateReadWorkers(captureRetainedNativeWorkerSource()),
    Promise.resolve().then(() => closeRetainedOpenClawStateReadConnections()),
    closeAgentDatabaseReaders(agentDatabasePaths),
  ]);
  const failed = outcomes.find((outcome) => outcome.status === "rejected");
  if (failed) {
    throw failed.reason;
  }
}

function summarize(decisions: DoctorPendingDecisions, deferredAfter: string | undefined) {
  const counts: Record<DoctorMaintenancePending, number> = { none: 0, work: 0, undecidable: 0 };
  const notNone: string[] = [];
  for (const [step, answer] of decisions) {
    counts[answer] += 1;
    if (answer !== "none") {
      notNone.push(`${step}:${answer}`);
    }
  }
  return {
    decisions: decisions.size,
    ...counts,
    notNone: notNone.join(",") || "-",
    ...(deferredAfter ? { deferredAfter } : {}),
  };
}

/**
 * Decides, before the stop, the steps Doctor's `--fix` reaches before its config flow, in that
 * order, into `decisions` (which may already hold earlier pre-stop decisions), and traces one
 * summary, `doctor.pending-before-stop`, with counts by answer, every decision that is not none,
 * and `deferredAfter`, the repairing step after which the rest were left to the stop. Outside
 * JSON output the phase reports progress like Doctor's other phases. A failure here is traced
 * and never blocks the stop.
 */
export async function decideDoctorPendingBeforeStop(params: {
  options: DoctorOptions;
  runtime: RuntimeEnv;
  root: string | null;
  preflight: DoctorDatabasePreflight | undefined;
  automaticHeartbeatRepair: boolean;
  decisions: DoctorPendingDecisions;
}): Promise<void> {
  const { decisions } = params;
  let deferredAfter: string | undefined;
  const decide: Decide = async (step, check) => {
    if (deferredAfter) {
      return true;
    }
    const work = await traceDoctorMaintenancePending(step, check, decisions);
    if (work && REPAIRING_STEPS.has(step)) {
      deferredAfter = step;
    }
    return work;
  };
  const signal = resolveCommandProcessSignal(getAsyncWorkSignal());
  let failure: string | undefined;
  let agentDatabasePaths: string[] = [];
  const readStores = new Set<string>();
  const { withDoctorProgress } = await import("./doctor-health-startup.js");
  await withDoctorProgress(
    formatDoctorProgressPhase("doctor.pending-before-stop"),
    () =>
      measureGatewayBootstrapStep(
        "doctor.pending-before-stop",
        async () => {
          try {
            await withCommandProcessScope(
              () =>
                withSqliteReadOnlyWorkerScope(
                  async () => {
                    // Archive preparation could not read the preflight and said so; the stop
                    // prepares its own, so preparing it again here would repeat that cost.
                    const { preflight } = params;
                    if (!preflight) {
                      failure = "no-archive-preflight";
                      return;
                    }
                    agentDatabasePaths =
                      preflight.agentDatabaseMigrationDiscovery?.discovery.targets.map(
                        (target) => target.path,
                      ) ?? [];
                    const { collectDoctorLiveStoreReads } =
                      await import("../commands/doctor-live-store-pending.js");
                    // A check may read an agent database the preflight did not list, one the
                    // serving Gateway registered since; its readers close with the rest.
                    await collectDoctorLiveStoreReads(readStores, () =>
                      decideSteps({
                        ...params,
                        preflight,
                        decide,
                        deferAfter: (step) => {
                          deferredAfter ??= step;
                        },
                      }),
                    );
                  },
                  // Its own scope, closed here rather than when the command exits.
                  { signal: signal ?? new AbortController().signal, deadlineOwnedByCaller: false },
                ),
              signal,
            );
          } catch (error) {
            signal?.throwIfAborted();
            failure = formatErrorMessage(error).replace(/\s+/gu, "_").slice(0, 200);
          } finally {
            // Readers the checks open outlive them: pooled reader processes, and this process's
            // retained shared-state and agent-database readers (idle TTL 30 minutes). Holding a
            // store's WAL sidecars across the stop would change how the stop reads it, so none
            // may stay open; a later read reopens what it needs.
            await closeReadersBeforeStop([...agentDatabasePaths, ...readStores]).catch(
              (error: unknown) => {
                failure ??= `reader-retirement:${formatErrorMessage(error).replace(/\s+/gu, "_").slice(0, 160)}`;
              },
            );
          }
        },
        () => ({
          ...summarize(decisions, deferredAfter),
          ...(failure ? { failed: failure } : {}),
        }),
      ),
    params.options.json !== true,
  );
}
