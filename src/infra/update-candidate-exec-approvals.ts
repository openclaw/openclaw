import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { root } from "@openclaw/fs-safe";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { DB } from "../state/openclaw-state-db.generated.js";
import { ignoreMissingPath as ignoreMissingUpdateCandidateFile } from "./errno.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "./kysely-sync.js";
import {
  detectLegacyExecApprovals,
  DOCTOR_CLAIM_SUFFIX,
  MAX_LEGACY_EXEC_APPROVALS_BYTES,
} from "./state-migrations.exec-approvals.js";
import { resolveLegacyMigrationSourceKey } from "./state-migrations.receipts.js";

export function createUpdateCandidateExecApprovalsProjection(
  sourceRoot: string,
  targetPath: (source: string) => string,
) {
  const { sourcePath: legacySourcePath } = detectLegacyExecApprovals({ stateDir: sourceRoot });
  return {
    rebaseReceipt(db: DatabaseSync): void {
      if (!tableExists(db, "migration_sources")) {
        return;
      }
      const queries = getNodeSqliteKysely<Pick<DB, "migration_sources">>(db);
      executeSqliteQuerySync(
        db,
        queries
          .updateTable("migration_sources")
          .set({
            source_key: resolveLegacyMigrationSourceKey(
              "exec-approvals-json",
              targetPath(legacySourcePath),
            ),
            source_path: targetPath(legacySourcePath),
          })
          .where(
            "source_key",
            "=",
            resolveLegacyMigrationSourceKey("exec-approvals-json", legacySourcePath),
          )
          .where("migration_kind", "=", "legacy-exec-approvals-json"),
      );
    },
    async copySources(): Promise<void> {
      for (const source of [legacySourcePath, `${legacySourcePath}${DOCTOR_CLAIM_SUFFIX}`]) {
        const exists = await fs.lstat(source).then(
          () => true,
          (error: unknown) => ignoreMissingUpdateCandidateFile(error) ?? false,
        );
        if (!exists) {
          continue;
        }
        const sourceRootHandle = await root(sourceRoot);
        const opened = await sourceRootHandle.read(path.relative(sourceRoot, source), {
          hardlinks: "reject",
          symlinks: "reject",
          maxBytes: MAX_LEGACY_EXEC_APPROVALS_BYTES,
        });
        const target = targetPath(source);
        await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        await fs.writeFile(target, opened.buffer, { mode: 0o600, flag: "wx" });
      }
    },
  };
}
