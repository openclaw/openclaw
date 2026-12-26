import { note } from "../../packages/terminal-core/src/note.js";
import { hasFlag } from "../cli/argv.js";
import { formatConfigSourceRepairHint } from "../cli/config-recovery-hints.js";
import { isDoctorMachineOutput } from "../cli/doctor-output-mode.js";
import { ExpectedCliError, throwExpectedCliError } from "../cli/expected-cli-error.js";
import { npxSetupHint } from "../cli/install-completeness.js";
import { runWithLocalStateOwner } from "../cli/local-state-owner.js";
import { formatInvalidConfigDetails } from "../config/io.invalid-config.js";
import type { ConfigFileSnapshot } from "../config/types.js";
import { withConfigWriteLock } from "../config/write-lock.js";
import { showDoctorIntro, showDoctorOutro } from "../flows/doctor-health-startup.js";
import { isTruthyEnvValue } from "../infra/env.js";
import { formatErrorMessage } from "../infra/errors.js";
import { defaultRuntime, writeRuntimeJson } from "../runtime.js";
import { prepareDoctorConfigRecovery } from "./doctor-config-preflight-legacy-config.js";
import { formatDoctorLintFailure } from "./doctor-lint-output.js";
import { sanitizeDoctorNote } from "./doctor/emit-notes.js";

function requestsConfigRecovery(argv: string[]): boolean {
  return (
    !hasFlag(argv, "--lint") &&
    !hasFlag(argv, "--json") &&
    ["--fix", "--repair", "--yes"].some((flag) => hasFlag(argv, flag))
  );
}

export async function prepareDoctorEngineSelection(params: {
  argv: string[];
  snapshot: ConfigFileSnapshot;
  readSnapshot: () => Promise<ConfigFileSnapshot>;
}): Promise<ConfigFileSnapshot> {
  if (!requestsConfigRecovery(params.argv)) {
    return params.snapshot;
  }
  if (!isTruthyEnvValue(process.env.OPENCLAW_UPDATE_IN_PROGRESS)) {
    const hint = await npxSetupHint(import.meta.url);
    if (hint) {
      throwExpectedCliError(`Doctor left the config file unchanged.\n${hint}`);
    }
  }
  return runWithLocalStateOwner({
    method: "doctor.config.recover",
    target: params.snapshot.path,
    params: {},
    databaseAccess: "none",
    onForeignOwner: "refuse",
    runLocal: ({ env, assertCurrent }) =>
      withConfigWriteLock(
        params.snapshot.path,
        async () => {
          const snapshot = await params.readSnapshot();
          assertCurrent();
          const repaired = await prepareDoctorConfigRecovery({
            enabled: true,
            databaseAccess: "none",
            stateMigrationsRequested: false,
            snapshotRead: { snapshot },
            planRepair: async () => null,
            readSnapshot: async () => ({ snapshot: await params.readSnapshot() }),
          });
          return repaired.snapshotRead.snapshot;
        },
        env,
        assertCurrent,
      ),
  });
}

export function reportDoctorUnresolvedEngine(
  snapshot: ConfigFileSnapshot,
  argv: string[],
  error?: unknown,
): void {
  process.exitCode = 2;
  const machineOutput = isDoctorMachineOutput({ argv, stdoutIsTTY: process.stdout.isTTY });
  // Admission refusals already explain how to proceed. A config repair hint
  // would send the user back through the same blocked command.
  if (error instanceof ExpectedCliError) {
    if (machineOutput) {
      writeRuntimeJson(defaultRuntime, formatDoctorLintFailure(error));
    } else if (!error.humanOutputWritten) {
      note(sanitizeDoctorNote(error.humanOutput), "Doctor blocked");
    }
    return;
  }
  const recoveryFailed = !error && requestsConfigRecovery(argv);
  const sourceHint = formatConfigSourceRepairHint(snapshot, recoveryFailed);
  const message = sourceHint
    ? "Unknown. Fix the config file, then run Doctor again."
    : "unknown: database target could not be resolved; fix database settings or credentials, then rerun";
  const sections = ["Shared state", "Agent state", "Sessions", "Credentials", "Cron"];
  const details = sanitizeDoctorNote(
    [formatInvalidConfigDetails(snapshot.issues), error ? formatErrorMessage(error) : ""]
      .filter(Boolean)
      .join("\n"),
  );
  const nextStep = sourceHint
    ? recoveryFailed
      ? `Doctor cannot repair this file automatically. It remains unchanged. ${sourceHint}`
      : sourceHint
    : "Fix database settings or supply the referenced credentials, then rerun `openclaw doctor`.";
  const lint = hasFlag(argv, "--lint");
  if (lint || machineOutput) {
    const failure = new Error([message, details, nextStep].filter(Boolean).join("\n"));
    if (machineOutput) {
      writeRuntimeJson(defaultRuntime, formatDoctorLintFailure(failure));
    } else {
      defaultRuntime.error(failure.message);
    }
    return;
  }
  showDoctorIntro("OpenClaw doctor");
  note(
    [
      sourceHint
        ? "Doctor can’t check your settings until you fix the config file."
        : "Config recovered; the database target remains unresolved.",
      snapshot.path,
      details,
      nextStep,
    ].join("\n"),
    "Config",
  );
  for (const section of sections) {
    note(message, section);
  }
  showDoctorOutro(
    "Doctor blocked. Database checks remain unknown; no state migrations were performed.",
  );
}
