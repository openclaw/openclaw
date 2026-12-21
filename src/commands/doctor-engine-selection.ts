import { note } from "../../packages/terminal-core/src/note.js";
import { hasFlag } from "../cli/argv.js";
import { formatCliCommand } from "../cli/command-format.js";
import {
  formatConfigSourceRepairHint,
  formatUnparseableConfigNextSteps,
} from "../cli/config-recovery-hints.js";
import { isDoctorMachineOutput } from "../cli/doctor-output-mode.js";
import { runWithLocalStateOwner } from "../cli/local-state-owner.js";
import { formatInvalidConfigDetails } from "../config/io.invalid-config.js";
import { findJsonRootSuffix } from "../config/io.recovery.js";
import type { ConfigFileSnapshot } from "../config/types.js";
import { withConfigWriteLock } from "../config/write-lock.js";
import { showDoctorIntro, showDoctorOutro } from "../flows/doctor-health-startup.js";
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
  const unparseable = snapshot.issues.some((issue) => issue.errorCode === "CONFIG_SOURCE_INVALID");
  const recoveryFailed = unparseable && !error && requestsConfigRecovery(argv);
  const message = unparseable
    ? "Unknown. Fix the config file, then run Doctor again."
    : "unknown: database target could not be resolved; fix database settings or credentials, then rerun";
  const sections = ["Shared state", "Agent state", "Sessions", "Credentials", "Cron"];
  const details = sanitizeDoctorNote(
    [formatInvalidConfigDetails(snapshot.issues), error ? formatErrorMessage(error) : ""]
      .filter(Boolean)
      .join("\n"),
  );
  let nextStep =
    "Fix database settings or supply the referenced credentials, then rerun `openclaw doctor`.";
  if (recoveryFailed) {
    nextStep = `Doctor cannot repair this file automatically. It remains unchanged. ${formatUnparseableConfigNextSteps()}`;
  } else if (unparseable) {
    nextStep =
      snapshot.raw && findJsonRootSuffix(snapshot.raw)
        ? `Try ${formatCliCommand("openclaw doctor --fix")} to remove the extra text before the config.`
        : formatConfigSourceRepairHint();
  }
  const lint = hasFlag(argv, "--lint");
  process.exitCode = 2;
  const machineOutput = isDoctorMachineOutput({ argv, stdoutIsTTY: process.stdout.isTTY });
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
      unparseable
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
