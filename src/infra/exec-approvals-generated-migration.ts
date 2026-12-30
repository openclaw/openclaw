import { existsSync } from "node:fs";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import type { ExecApprovalsFile } from "./exec-approvals-core.js";
import { ExecApprovalsMigrationRequiredError } from "./exec-approvals-migration-gate.js";
import {
  readExecApprovalsForMaintenance,
  updateExecApprovalsForMaintenance,
} from "./exec-approvals-store.js";
import type { ExecAllowlistEntry } from "./exec-approvals.types.js";
import { classifyExecAllowlistScope } from "./exec-command-resolution.js";
import { readOnlyOpenWouldCreateSqliteSidecars } from "./sqlite-files.js";

function isObsoleteGeneratedEntry(entry: ExecAllowlistEntry): boolean {
  return entry.source === "allow-always" && classifyExecAllowlistScope(entry) === "inactive";
}

export function countObsoleteGeneratedExecApprovalRules(
  rules: readonly ExecAllowlistEntry[],
): number {
  return rules.filter(isObsoleteGeneratedEntry).length;
}

export function countObsoleteGeneratedExecApprovals(file: ExecApprovalsFile): number {
  return Object.values(file.agents ?? {}).reduce(
    (count, agent) => count + countObsoleteGeneratedExecApprovalRules(agent.allowlist ?? []),
    0,
  );
}

function removeObsoleteGeneratedExecApprovals(file: ExecApprovalsFile): {
  file: ExecApprovalsFile;
  removed: number;
} {
  let removed = 0;
  const agents = Object.fromEntries(
    Object.entries(file.agents ?? {}).map(([agentId, agent]) => {
      const allowlist = (agent.allowlist ?? []).filter((entry) => {
        if (!isObsoleteGeneratedEntry(entry)) {
          return true;
        }
        removed += 1;
        return false;
      });
      return [agentId, { ...agent, allowlist }];
    }),
  );
  return removed === 0 ? { file, removed } : { file: { ...file, agents }, removed };
}

export function countStoredObsoleteGeneratedExecApprovals(): number {
  const file = readExecApprovalsForMaintenance();
  return file ? countObsoleteGeneratedExecApprovals(file) : 0;
}

export function repairObsoleteGeneratedExecApprovals(): number {
  const statePath = resolveOpenClawStateSqlitePath();
  try {
    if (
      !(existsSync(statePath) && readOnlyOpenWouldCreateSqliteSidecars(statePath)) &&
      countStoredObsoleteGeneratedExecApprovals() === 0
    ) {
      return 0;
    }
  } catch (error) {
    if (error instanceof ExecApprovalsMigrationRequiredError) {
      throw error;
    }
  }
  let removed = 0;
  updateExecApprovalsForMaintenance((file) => {
    const result = removeObsoleteGeneratedExecApprovals(file);
    removed = result.removed;
    return result.removed > 0 ? result.file : null;
  });
  return removed;
}
