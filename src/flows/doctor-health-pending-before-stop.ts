// Doctor `--fix` takes a few read-only `pending` answers here, before it stops the Gateway,
// beside the serving Gateway that holds the stores open (a store nobody holds answers
// undecidable, see `decideDoctorPendingFromLiveStores`). The stop still runs every step as
// before; it receives these answers and does not decide them again. Every other decision is
// taken inside the stop.
//
// A step is decided here only if it is on DOCTOR_PENDING_BEFORE_STOP: every store its check
// opens goes through the live-store guard, with no plugin-owned or self-opened store, and it
// reads the same inputs the stop's own check reads. The steps the stop runs before the agent
// database input can change those inputs when they have work, so once one of them answers
// anything but none, nothing after it is decided here.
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
import { withSqliteReadOnlyWorkerScope } from "../infra/sqlite-readonly-worker.js";
import { resolveCommandProcessSignal, withCommandProcessScope } from "../process/exec-spawn.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";

/**
 * The only steps decided before the stop, in the order the stop reaches them. The agent
 * database input (its integrity read is most of the outage's checks on a large store) is the
 * reason; the four before it are the repairs the stop runs first, whose `none` keeps its
 * inputs the stop's own.
 */
export const DOCTOR_PENDING_BEFORE_STOP = [
  "legacy-state-dir",
  "state-database-repair",
  "database-migrations",
  "state-schema",
  "config-flow.agent-databases",
] as const;

type Decide = (step: string, check: DoctorMaintenancePendingCheck) => Promise<boolean>;

async function decideAllowedSteps(params: {
  preflight: DoctorDatabasePreflight;
  automaticHeartbeatRepair: boolean;
  decide: Decide;
}): Promise<string | undefined> {
  const { preflight: schemas, decide } = params;
  const env = process.env;
  const [
    { resolvePendingLegacyStateDirMigrationPaths },
    startup,
    { checkDoctorDatabaseMigrationsPending },
    { decideDoctorPendingFromLiveStores },
    { resolveOpenClawStateSqlitePath, resolveQuarantineStorePath },
    { checkConfigFlowPendingInput },
  ] = await Promise.all([
    import("../infra/state-migrations.state-dir.js"),
    import("./doctor-health-startup.js"),
    import("../commands/doctor-heartbeat-migration-backup.js"),
    import("../commands/doctor-live-store-pending.js"),
    import("../state/openclaw-state-db.paths.js"),
    import("../commands/doctor-config-flow-pending.js"),
  ]);
  const repairs: [string, DoctorMaintenancePendingCheck][] = [
    [
      "legacy-state-dir",
      () => (resolvePendingLegacyStateDirMigrationPaths({ env }) ? "work" : "none"),
    ],
    [
      "state-database-repair",
      // The check reads the state database and its record in the quarantine store.
      () =>
        decideDoctorPendingFromLiveStores(
          [resolveOpenClawStateSqlitePath(env), resolveQuarantineStorePath(env)],
          () => startup.checkDoctorStateDatabaseRepairPending("quick"),
        ),
    ],
    [
      "database-migrations",
      () =>
        checkDoctorDatabaseMigrationsPending({
          schemas,
          env,
          automaticRepair: params.automaticHeartbeatRepair,
        }),
    ],
    ["state-schema", () => startup.checkDoctorStateSchemaPending(schemas)],
  ];
  for (const [step, check] of repairs) {
    if (await decide(step, check)) {
      return step;
    }
  }
  // The stop's runtime checks repair an unusable agent deletion journal and prepare the
  // preflight again, which changes the agent databases the input below reads.
  if (schemas.agentDatabaseMigrationDiscovery?.discovery.deletionJournal.status === "unavailable") {
    return "agent-deletion-journal";
  }
  await decide("config-flow.agent-databases", () =>
    checkConfigFlowPendingInput("agent-databases", {
      env,
      integrityCheck: "quick",
      agentDatabaseMigrationDiscovery: schemas.agentDatabaseMigrationDiscovery,
    }),
  );
  return undefined;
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
 * Decides the steps on {@link DOCTOR_PENDING_BEFORE_STOP} before the stop, into `decisions`
 * (which may already hold earlier pre-stop decisions), and traces one summary,
 * `doctor.pending-before-stop`, with counts by answer, every decision that is not none, and
 * `deferredAfter`, the step after which the rest were left to the stop. A full integrity check
 * or a missing archive preflight leaves every decision to the stop. Outside JSON output the
 * phase reports progress like Doctor's other phases. A failure is traced and never blocks the
 * stop.
 */
export async function decideDoctorPendingBeforeStop(params: {
  options: DoctorOptions;
  preflight: DoctorDatabasePreflight | undefined;
  automaticHeartbeatRepair: boolean;
  decisions: DoctorPendingDecisions;
}): Promise<void> {
  const { decisions, preflight } = params;
  const decide: Decide = (step, check) => traceDoctorMaintenancePending(step, check, decisions);
  const signal = resolveCommandProcessSignal(getAsyncWorkSignal());
  let failure: string | undefined;
  let deferredAfter: string | undefined;
  const readStores = new Set<string>(
    preflight?.agentDatabaseMigrationDiscovery?.discovery.targets.map((target) => target.path),
  );
  const { withDoctorProgress } = await import("./doctor-health-startup.js");
  await withDoctorProgress(
    formatDoctorProgressPhase("doctor.pending-before-stop"),
    () =>
      measureGatewayBootstrapStep(
        "doctor.pending-before-stop",
        async () => {
          // Archive preparation could not read the preflight and said so; the stop prepares
          // its own, so preparing it again here would repeat that cost.
          if (!preflight) {
            failure = "no-archive-preflight";
            return;
          }
          // The full scan can record damage it finds; it stays inside the stop.
          if (params.options.fullIntegrityCheck) {
            failure = "full-integrity-check";
            return;
          }
          try {
            const { collectDoctorLiveStoreReads } =
              await import("../commands/doctor-live-store-pending.js");
            await withCommandProcessScope(
              () =>
                withSqliteReadOnlyWorkerScope(
                  () =>
                    // Every store a check read went through the guard; its readers close below,
                    // including an agent database the serving Gateway registered since.
                    collectDoctorLiveStoreReads(readStores, async () => {
                      deferredAfter = await decideAllowedSteps({
                        preflight,
                        automaticHeartbeatRepair: params.automaticHeartbeatRepair,
                        decide,
                      });
                    }),
                  // Its own scope, closed here rather than when the command exits.
                  { signal: signal ?? new AbortController().signal, deadlineOwnedByCaller: false },
                ),
              signal,
            );
          } catch (error) {
            signal?.throwIfAborted();
            failure = formatErrorMessage(error).replace(/\s+/gu, "_").slice(0, 200);
          } finally {
            // This process's retained shared-state and agent-database readers outlive the
            // checks (idle TTL 30 minutes). Holding a store's WAL sidecars across the stop would
            // change how the stop reads it, so none may stay open; a later read reopens them.
            await closeReadersBeforeStop([...readStores]).catch((error: unknown) => {
              failure ??= `reader-retirement:${formatErrorMessage(error).replace(/\s+/gu, "_").slice(0, 160)}`;
            });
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
