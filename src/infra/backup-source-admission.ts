import { isPathInside } from "@openclaw/fs-safe/path";
import type { BackupResourcePlan } from "../commands/backup-resource-inventory.js";
import { resolveGatewayLockDir } from "../config/paths.js";
import { isLegacyAuditMigrationBackupPath } from "./backup-audit-paths.js";
import { isUpdateCapturePath } from "./update-capture-paths.js";

export type BackupSourceEntryKind = "directory" | "symlink" | "file";

/**
 * Archive inclusion rules that do not depend on database capture. `admits` applies
 * the resource policy, and `excludes` the fixed paths no archive carries.
 */
export function createBackupSourceAdmission(params: {
  stateDir: string;
  policy?: Pick<BackupResourcePlan, "stateDir" | "isIncluded" | "isTraversable">;
  stateSourcePath?: string;
  onlyConfig?: boolean;
}) {
  const gatewayLockDir = resolveGatewayLockDir(params.stateDir);
  const checkConfiguredCaptureRoot =
    params.onlyConfig === true || params.stateDir !== params.policy?.stateDir;
  return {
    admits(inventoryPath: string, kind: BackupSourceEntryKind): boolean {
      if (checkConfiguredCaptureRoot && isUpdateCapturePath(inventoryPath, params.stateDir)) {
        return false;
      }
      return (
        params.onlyConfig === true ||
        !params.policy ||
        (kind === "file"
          ? params.policy.isIncluded(inventoryPath)
          : params.policy.isTraversable(inventoryPath))
      );
    },
    excludes(resolvedEntryPath: string): boolean {
      return (
        isPathInside(gatewayLockDir, resolvedEntryPath) ||
        (params.stateSourcePath !== undefined &&
          isLegacyAuditMigrationBackupPath(resolvedEntryPath, params.stateSourcePath))
      );
    },
  };
}
