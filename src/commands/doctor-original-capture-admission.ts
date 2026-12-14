import { measureGatewayBootstrapStep } from "../cli/startup-trace.js";
import { withDoctorProgress } from "../flows/doctor-health-startup.js";
import type { HealthFinding } from "../flows/health-checks.js";
import { formatDoctorProgressPhase } from "../infra/doctor-progress.js";
import { DoctorMaintenanceRefusalError } from "../infra/update-doctor-result.js";
import { resolveUpdateRehearsalRoot } from "../infra/update-rehearsal-paths.js";
import type { RuntimeEnv } from "../runtime.js";
import type { DoctorRepairEvidenceSink } from "./doctor-externally-managed-repair.js";
import type { DoctorMaintenanceParams } from "./doctor-maintenance-types.js";
import type { preserveDoctorOriginalState } from "./doctor-original-capture.js";

export function createDoctorOriginalCaptureHook(
  params: Pick<
    Parameters<typeof preserveDoctorOriginalState>[0],
    "root" | "writeAuthority" | "fullIntegrityCheck" | "recovery"
  > & {
    runtime: RuntimeEnv;
    repairEvidence?: DoctorRepairEvidenceSink;
    rehearsalRoot?: string;
    json?: boolean;
    reportFindings: (findings: readonly HealthFinding[], warnings?: readonly string[]) => void;
  },
): NonNullable<DoctorMaintenanceParams["beforeStateMutation"]> {
  return async ({ env, signal }) => {
    const [{ preserveDoctorOriginalState }, { getOpenClawDatabaseMaintenanceScope }] =
      await Promise.all([
        import("./doctor-original-capture.js"),
        import("../state/openclaw-state-db-async-lifecycle.js"),
      ]);
    const scope = getOpenClawDatabaseMaintenanceScope();
    if (!scope) {
      throw new Error("Original state capture requires Doctor's admitted maintenance scope.");
    }
    if (params.rehearsalRoot !== undefined) {
      try {
        if (resolveUpdateRehearsalRoot(env) !== params.rehearsalRoot) {
          throw new Error("Disposable Doctor namespace changed before maintenance admission.");
        }
        const { guardUpdateDoctorSchemaUpgrade } = await import("./doctor-update-schema-guard.js");
        scope.assertOwnerCurrent();
        if (resolveUpdateRehearsalRoot(process.env) !== params.rehearsalRoot) {
          throw new Error("Disposable Doctor namespace changed before maintenance admission.");
        }
        const guarded = await guardUpdateDoctorSchemaUpgrade({
          runtime: params.runtime,
          json: params.json,
          preserveSourceArtifacts: params.writeAuthority?.databaseGenerations ? true : undefined,
        });
        scope.assertOwnerCurrent();
        if (guarded?.updateSchemaRehearsal) {
          throw new Error(
            "Deferred schema rehearsal cannot authorize repair of agents outside this disposable namespace.",
          );
        }
        return;
      } catch (cause) {
        throw new DoctorMaintenanceRefusalError(
          `Doctor rehearsal admission refused: ${cause instanceof Error ? cause.message : String(cause)}`,
          { kind: "data-at-risk", reason: "incomplete-migration" },
          { cause },
        );
      }
    }
    const { restorePrivateStateStoreModes } =
      await import("../state/openclaw-state-db-permissions.js");
    signal.throwIfAborted();
    scope.assertOwnerCurrent();
    restorePrivateStateStoreModes(env);
    const { findings, warnings } = await withDoctorProgress(
      formatDoctorProgressPhase("Preserve original state"),
      () =>
        measureGatewayBootstrapStep("doctor.maintenance.preserve-original-state", () =>
          preserveDoctorOriginalState({
            root: params.root,
            env,
            signal,
            assertCurrent: () => scope.assertOwnerCurrent(),
            writeAuthority: params.writeAuthority,
            fullIntegrityCheck: params.fullIntegrityCheck,
            recovery: params.recovery,
          }),
        ),
      params.json !== true,
    );
    params.repairEvidence?.migration("original-state-capture", {
      changes: [],
      warnings: [...warnings],
      warningDisposition: "recoverable",
    });
    params.reportFindings(findings, warnings);
  };
}
