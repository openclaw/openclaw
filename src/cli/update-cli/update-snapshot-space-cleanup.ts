import {
  inspectSessionSqliteRecovery,
  type RecoveryCleanupReport,
} from "../../commands/doctor-session-sqlite-recovery-inventory.js";
import { retireOwnedSessionSqliteRecovery } from "../../commands/doctor-session-sqlite-retirement.js";
import { createConfigIO } from "../../config/io.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { formatDiskSpaceBytes } from "../../infra/disk-space.js";
import { formatErrorMessage } from "../../infra/errors.js";
import type { UpdateSnapshotSpaceAssessment } from "../../infra/update-candidate-snapshot.js";
import type { UpdateStepResult } from "../../infra/update-step-result.js";
import { runWithLocalStateOwner } from "../local-state-owner.js";
import { withOwnedManagedUpdateEnv } from "./update-command-service-env.js";

type CleanupOfferOptions = {
  json?: boolean;
  yes?: boolean;
  prompt?: boolean;
  env?: NodeJS.ProcessEnv;
  print: (line: string) => void;
};

export function canPromptForSpaceCleanup(options: { json?: boolean; yes?: boolean }): boolean {
  return !options.json && !options.yes && process.stdin.isTTY && process.stderr.isTTY;
}

function readCleanupConfig(env: NodeJS.ProcessEnv) {
  const io = createConfigIO({ env, observe: false, pluginValidation: "core-only" });
  return () => io.readSourceConfigBestEffort();
}

function retireRecoveryCopies(env: NodeJS.ProcessEnv): Promise<RecoveryCleanupReport> {
  return withOwnedManagedUpdateEnv(env, () =>
    runWithLocalStateOwner({
      method: "update.recovery.cleanup",
      params: { dryRun: false },
      target: "retirable update recovery copies",
      recoveryCommand: "openclaw update cleanup --dry-run",
      timeoutMs: resolveTimeoutMs("cli.update-snapshot-space-cleanup", 10 * 60_000),
      runLocal: async ({ env: selectedEnv, assertCurrent }) => {
        const readConfig = readCleanupConfig(selectedEnv);
        const preview = await inspectSessionSqliteRecovery({
          cfg: await readConfig(),
          env: selectedEnv,
        });
        assertCurrent();
        return retireOwnedSessionSqliteRecovery(
          { env: selectedEnv, preview, readConfig, confirm: async () => true },
          { assertCurrent },
        );
      },
    }),
  );
}

export async function assessSnapshotCapacityOfferingCleanup(
  assess: () => Promise<UpdateSnapshotSpaceAssessment>,
  options: CleanupOfferOptions,
): Promise<UpdateStepResult> {
  const { step: result, shortfall } = await assess();
  if (!shortfall) {
    return result;
  }
  const env = options.env ?? process.env;
  let preview: RecoveryCleanupReport;
  try {
    preview = await inspectSessionSqliteRecovery({ cfg: await readCleanupConfig(env)(), env });
  } catch {
    return result;
  }
  const candidates = preview.artifacts.filter((item) => item.outcome === "candidate");
  if (candidates.length === 0 || preview.totals.candidateBytes <= 0) {
    return result;
  }
  const size = formatDiskSpaceBytes(preview.totals.candidateBytes);
  const summary = `${candidates.length} recovery ${candidates.length === 1 ? "copy" : "copies"} from earlier updates use ${size} and can be removed.`;
  if (options.prompt === false || !canPromptForSpaceCleanup(options)) {
    const removal =
      "Run openclaw update in a terminal to be offered their removal, or stop the Gateway and run openclaw update cleanup";
    return result.exitCode === 0
      ? {
          ...result,
          warnings: [
            ...(result.warnings ?? []),
            `${summary} ${removal} to keep a pre-migration image on the next update.`,
          ],
        }
      : {
          ...result,
          stderrTail: [result.stderrTail, `${summary} ${removal}, then retry.`]
            .filter(Boolean)
            .join("\n"),
        };
  }
  options.print(summary);
  for (const item of candidates) {
    options.print(`  ${item.path} (${formatDiskSpaceBytes(item.bytes)}; ${item.reason})`);
  }
  const { confirm, isCancel } = await import("@clack/prompts");
  const { stylePromptMessage } =
    await import("../../../packages/terminal-core/src/prompt-style.js");
  const answer = await confirm({
    message: stylePromptMessage(
      `Permanently remove these recovery copies (${size}) and check space again?`,
    ),
    initialValue: false,
    output: process.stderr,
  });
  if (isCancel(answer) || !answer) {
    return result;
  }
  try {
    const report = await retireRecoveryCopies(env);
    options.print(
      `Removed ${report.totals.removedFiles} recovery files (${formatDiskSpaceBytes(report.totals.removedBytes)}).`,
    );
  } catch (error) {
    options.print(`Recovery cleanup did not finish: ${formatErrorMessage(error)}`);
  }
  return (await assess()).step;
}
