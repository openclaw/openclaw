import path from "node:path";
import { normalizeProfileName } from "../cli/profile-utils.js";
import { resolveExecApprovalsPath } from "./exec-approvals-config.js";
import { pathMayExistSync } from "./path-existence.js";
import { formatDoctorStateRepairFailure } from "./state-repair-message.js";

const DOCTOR_CLAIM_SUFFIX = ".doctor-importing";
const legacyAbsenceCache = new Set<string>();

function doctorFixInstruction(filePath: string, env: NodeJS.ProcessEnv): string {
  const command = "Run `openclaw doctor --fix`";
  if (filePath.endsWith("#exec_approvals_config")) {
    return `${command} with OPENCLAW_STATE_DIR set to ${path.dirname(path.dirname(filePath))}`;
  }
  return env.OPENCLAW_STATE_DIR?.trim() || normalizeProfileName(env.OPENCLAW_PROFILE)
    ? `${command} with OPENCLAW_STATE_DIR set to ${path.dirname(filePath)}`
    : command;
}

export class ExecApprovalsMigrationRequiredError extends Error {
  constructor(
    filePath: string,
    operation?: "doctor",
    problem = "Legacy exec approvals exist",
    env: NodeJS.ProcessEnv = process.env,
  ) {
    super(
      operation === "doctor"
        ? formatDoctorStateRepairFailure(
            `${problem} at ${filePath}`,
            problem.startsWith("Conflicting legacy exec approvals")
              ? "Inspect with `openclaw approvals reconcile` in this same profile. To preserve SQLite policy, stop the Gateway and node hosts, then reconcile this file with `openclaw approvals reconcile --keep-current`; the legacy file is archived."
              : "Stop the Gateway and node hosts, then reconcile this file with a verified copy of the intended exec policy; preserve existing SQLite policy.",
          )
        : `${problem} at ${filePath}. ${doctorFixInstruction(filePath, env)} before using exec approvals.`,
    );
    this.name = "ExecApprovalsMigrationRequiredError";
  }
}

export function assertNoPendingLegacyExecApprovals(
  options: {
    pathMayExist?: (filePath: string) => boolean;
    operation?: "doctor";
    env?: NodeJS.ProcessEnv;
  } = {},
): void {
  const sourcePath = resolveExecApprovalsPath(options.env);
  if (legacyAbsenceCache.has(sourcePath)) {
    return;
  }
  const probe = options.pathMayExist ?? pathMayExistSync;
  const sourceBefore = probe(sourcePath);
  const claim = probe(`${sourcePath}${DOCTOR_CLAIM_SUFFIX}`);
  const sourceAfter = probe(sourcePath);
  if (sourceBefore || claim || sourceAfter) {
    throw new ExecApprovalsMigrationRequiredError(
      options.operation === "doctor" && !sourceBefore && !sourceAfter
        ? `${sourcePath}${DOCTOR_CLAIM_SUFFIX}`
        : sourcePath,
      options.operation,
      undefined,
      options.env,
    );
  }
  legacyAbsenceCache.add(sourcePath);
}

export function resetExecApprovalsMigrationGateForTest(): void {
  legacyAbsenceCache.clear();
}
