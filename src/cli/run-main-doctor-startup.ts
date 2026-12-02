import type { DoctorDatabasePreflight } from "../commands/doctor-database-preflight.js";
import { hasDoctorUpdatePhaseOptions } from "./doctor-output-mode.js";

type DoctorCliStartup =
  | { handled: true }
  | { handled: false; preflight: DoctorDatabasePreflight | undefined };

export async function prepareDoctorCliStartup(
  argv: string[],
  options: { json: boolean },
): Promise<DoctorCliStartup> {
  // The parsed update-phase action owns its receipt before any legacy Doctor admission.
  if (hasDoctorUpdatePhaseOptions(argv)) {
    return { handled: false, preflight: undefined };
  }
  if (process.env.OPENCLAW_UPDATE_POST_INSTALL_DOCTOR_RESULT_PATH?.trim() === "-") {
    // The native transport parent must not admit writers before its child owns Doctor.
    const { tryRunDoctorResultBridge } = await import("./run-main-doctor-result.js");
    if (await tryRunDoctorResultBridge(argv)) {
      return { handled: true };
    }
  }
  // Debug capture can migrate shared state before Commander reaches Doctor.
  // Resolve the update guard after selectors settle, before any bootstrap writer.
  const { preflightUpdateDoctorCli } = await import("../commands/doctor-update-schema-guard.js");
  return {
    handled: false,
    preflight: await preflightUpdateDoctorCli({
      ...options,
      fullIntegrityCheck: argv.includes("--full-integrity-check"),
    }),
  };
}
