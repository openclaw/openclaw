import os from "node:os";
import { note, noteCommandBlock } from "../../packages/terminal-core/src/note.js";
import { formatRecoveryCommand } from "../cli/command-format.js";
import { resolveLegacyConfigAuditLogPath, scrubConfigAuditLog } from "../config/io.audit.js";
import type { HealthFinding, HealthRepairEffect } from "../flows/health-checks.js";

const NOTE_TITLE = "Config audit";
const CONFIG_AUDIT_SCRUB_CHECK_ID = "core/doctor/config-audit-scrub";

function formatEntryCount(count: number): string {
  return `${count} ${count === 1 ? "entry" : "entries"}`;
}

export async function detectConfigAuditScrubIssue(params?: {
  env?: NodeJS.ProcessEnv;
  homedir?: () => string;
}): Promise<Awaited<ReturnType<typeof scrubConfigAuditLog>> & { auditPath: string }> {
  const env = params?.env ?? process.env;
  const homedir = params?.homedir ?? os.homedir;
  const result = await scrubConfigAuditLog({
    env,
    homedir,
    dryRun: true,
  });
  return {
    ...result,
    auditPath: resolveLegacyConfigAuditLogPath(env, homedir),
  };
}

export function configAuditScrubToHealthFinding(
  result: Awaited<ReturnType<typeof scrubConfigAuditLog>> & { auditPath: string },
): HealthFinding {
  return {
    checkId: CONFIG_AUDIT_SCRUB_CHECK_ID,
    severity: "warning",
    category: "fix-now",
    docsUrl: "https://docs.openclaw.ai/gateway/audit",
    message: `${formatEntryCount(result.rewritten)} in config-audit.jsonl still contain pre-redactor argv values.`,
    path: result.auditPath,
    fixHint: `Run \`${formatRecoveryCommand("openclaw doctor --fix")}\` to rewrite argv/execArgv fields through the current redactor.`,
  };
}

export function configAuditScrubToRepairEffect(
  result: Awaited<ReturnType<typeof scrubConfigAuditLog>> & { auditPath: string },
): HealthRepairEffect {
  return {
    kind: "file",
    action: "would-scrub-config-audit-log",
    target: result.auditPath,
  };
}

export async function maybeScrubConfigAuditLog(params: {
  shouldRepair: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const env = params.env ?? process.env;

  try {
    const result = await scrubConfigAuditLog({
      env,
      homedir: os.homedir,
      ...(!params.shouldRepair ? { dryRun: true } : {}),
    });
    if (params.shouldRepair && result.aborted) {
      note(
        "Config audit scrub was aborted because new entries were appended to config-audit.jsonl during the rewrite. No records were modified. Stop the gateway (or wait until it is idle) and rerun:",
        NOTE_TITLE,
      );
      noteCommandBlock(formatRecoveryCommand("openclaw doctor --fix", env));
      return;
    }
    if (result.rewritten > 0) {
      const count = formatEntryCount(result.rewritten);
      if (params.shouldRepair) {
        note(
          `Scrubbed ${count} in config-audit.jsonl that still contained pre-redactor argv values. Rotate any credentials that may have been written to the log before the forward redactor shipped.`,
          NOTE_TITLE,
        );
      } else {
        note(
          `${count} in config-audit.jsonl still contain pre-redactor argv values (likely plaintext credentials at rest). Run the following command to rewrite the argv/execArgv fields through the same redactor used for new entries:`,
          NOTE_TITLE,
        );
        noteCommandBlock(formatRecoveryCommand("openclaw doctor --fix", env));
      }
    }
  } catch (err) {
    note(
      `Config audit scrub failed: ${err instanceof Error ? err.message : String(err)}`,
      NOTE_TITLE,
    );
  }
}
