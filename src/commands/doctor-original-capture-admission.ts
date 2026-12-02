import { measureGatewayBootstrapStep } from "../cli/startup-trace.js";
import { withDoctorProgress } from "../flows/doctor-health-startup.js";
import type { HealthFinding } from "../flows/health-checks.js";
import { formatDoctorProgressPhase } from "../infra/doctor-progress.js";
import { DoctorMaintenanceRefusalError } from "../infra/update-doctor-result.js";
import { resolveUpdateRehearsalRoot } from "../infra/update-rehearsal-paths.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { RuntimeEnv } from "../runtime.js";
import type { DoctorMaintenanceParams } from "./doctor-maintenance-types.js";
import type { preserveDoctorOriginalState } from "./doctor-original-capture.js";

/** The admitted owner checks deferred schemas before original capture or repair effects. */
export function createDoctorOriginalCaptureHook(
  params: Pick<
    Parameters<typeof preserveDoctorOriginalState>[0],
    "root" | "writeAuthority" | "fullIntegrityCheck"
  > & {
    runtime: RuntimeEnv;
    rehearsalRoot?: string;
    json?: boolean;
    reportFindings: (findings: readonly HealthFinding[], warnings?: readonly string[]) => void;
  },
) {
  let capture: Awaited<ReturnType<typeof preserveDoctorOriginalState>>["originalCapture"];
  const beforeStateMutation: NonNullable<DoctorMaintenanceParams["beforeStateMutation"]> = async ({
    env,
    signal,
  }) => {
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
        // Namespace flags selected read-only deferral, never writer authority.
        // Reject uncovered agent paths under the actual owner before capture
        // or prepareRepair can relocate state or admit live authority reads.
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
        // Canary state is disposable; external plugin data is deferred by its resource owner.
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
    // Restore remount-broadened stores only after repair admission, but before
    // recovery capture reads them. Diagnostic startup must not change modes.
    restorePrivateStateStoreModes(env);
    const result = await withDoctorProgress(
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
          }),
        ),
      params.json !== true,
    );
    capture = result.originalCapture;
    params.reportFindings(result.findings, result.warnings);
  };
  return {
    beforeStateMutation,
    async readOriginalConfigBackupPath(this: void, writtenIncludePath?: string) {
      if (!capture) {
        return undefined;
      }
      try {
        const { readVerifiedOriginalConfigPath } =
          await import("../infra/update-recovery-backup-reader.js");
        return await readVerifiedOriginalConfigPath(capture, writtenIncludePath);
      } catch (error) {
        createSubsystemLogger("doctor").debug(
          `Original config backup unavailable: ${String(error)}`,
        );
        return undefined;
      }
    },
  };
}
