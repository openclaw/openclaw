import type { DoctorDatabasePreflight } from "../commands/doctor-database-preflight.js";
import { getFlagValue } from "./argv.js";

type DoctorCliStartup =
  | { handled: true }
  | { handled: false; preflight: DoctorDatabasePreflight | undefined };

export async function prepareDoctorCliStartup(
  argv: string[],
  options: { json: boolean },
): Promise<DoctorCliStartup> {
  if (process.env.OPENCLAW_UPDATE_POST_INSTALL_DOCTOR_RESULT_PATH?.trim() === "-") {
    const { tryRunDoctorResultBridge } = await import("./run-main-doctor-result.js");
    if (await tryRunDoctorResultBridge(argv)) {
      return { handled: true };
    }
  }
  const { preflightUpdateDoctorCli } = await import("../commands/doctor-update-schema-guard.js");
  return {
    handled: false,
    preflight: await preflightUpdateDoctorCli({
      ...options,
      clientCredentials: getFlagValue(argv, "--client-credentials") !== undefined,
      fullIntegrityCheck: argv.includes("--full-integrity-check"),
    }),
  };
}
