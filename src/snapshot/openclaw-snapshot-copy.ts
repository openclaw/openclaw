import assert from "node:assert/strict";
import path from "node:path";
import { containsAsciiControlCharacter } from "@openclaw/normalization-core/string-normalization";
import { resolveStateDir } from "../config/paths.js";
import { prepareSessionArchiveSnapshot } from "../config/sessions/session-cold-storage-backup.js";
import { withSessionColdBackupCustody } from "../infra/session-cold-backup-custody.js";
import {
  createVerifiedSqliteSnapshot,
  type SqliteSnapshotValidator,
} from "../infra/sqlite-snapshot.js";
import { assertNotUpdateCapturePath } from "../infra/update-capture-paths.js";
import { isValidAgentId, normalizeAgentId } from "../routing/session-key.js";
import {
  assertOpenClawAgentDatabaseForMaintenance,
  assertOpenClawAgentDatabaseOwner,
} from "../state/openclaw-agent-db-maintenance.js";
import { assertSupportedAgentSchemaVersion } from "../state/openclaw-agent-db-schema-read.js";
import {
  assertOpenClawStateDatabaseForMaintenance,
  assertOpenClawStateDatabaseOwner,
} from "../state/openclaw-state-db-maintenance.js";
import { assertSupportedStateSchemaVersion } from "../state/openclaw-state-db-schema-version.js";
import {
  sanitizeOpenClawGlobalStateSnapshot,
  sanitizeOpenClawStateLeaseRows,
} from "../state/openclaw-state-snapshot-sanitizer.js";
import type { SnapshotDatabaseIdentity, SnapshotDatabaseRef } from "./snapshot-provider.js";

export function normalizeSnapshotIdentity(
  identity: SnapshotDatabaseIdentity,
): SnapshotDatabaseIdentity {
  if (identity.role === "global") {
    return { role: "global" };
  }
  if (identity.role === "agent") {
    const agentId = normalizeAgentId(identity.agentId);
    if (!isValidAgentId(identity.agentId) || agentId !== identity.agentId) {
      throw new Error(`SQLite snapshot agent id must be canonical: ${identity.agentId}`);
    }
    return { role: "agent", agentId };
  }
  const id = identity.id.trim();
  if (!id || id !== identity.id || id.length > 256 || containsAsciiControlCharacter(id)) {
    throw new Error("SQLite snapshot generic database id is invalid.");
  }
  return { role: "generic", id };
}

export function buildSnapshotValidator(
  identity: SnapshotDatabaseIdentity,
): SqliteSnapshotValidator {
  return (database, pathname) => {
    if (identity.role === "global") {
      const version = assertSupportedStateSchemaVersion(database, pathname);
      const owner = assertOpenClawStateDatabaseOwner(database, { pathname });
      assert(version > 0 && owner.schema_version === version, "Invalid snapshot schema version.");
    } else if (identity.role === "agent") {
      const version = assertSupportedAgentSchemaVersion(database, pathname);
      const owner = assertOpenClawAgentDatabaseOwner(database, {
        pathname,
        agentId: identity.agentId,
      });
      assert(version > 0 && owner.schemaVersion === version, "Invalid snapshot schema version.");
    }
  };
}

export async function createOpenClawSnapshotCopy(params: {
  database: SnapshotDatabaseRef;
  targetPath: string;
}) {
  assertNotUpdateCapturePath(params.database.path, resolveStateDir());
  const identity = normalizeSnapshotIdentity(params.database.identity);
  await using embed = await prepareSessionArchiveSnapshot(
    params.database.path,
    path.dirname(params.targetPath),
  );
  let canReuseIntegrity = false;
  const result = await withSessionColdBackupCustody(() =>
    createVerifiedSqliteSnapshot({
      sourcePath: params.database.path,
      targetPath: params.targetPath,
      requireNonEmptySource: identity.role !== "generic",
      captureSource: embed,
      transform: async (database) => {
        if (identity.role === "global") {
          sanitizeOpenClawGlobalStateSnapshot(database);
        } else if (identity.role === "agent") {
          sanitizeOpenClawStateLeaseRows(database);
        }
        await embed.embed(database);
      },
      validate(database, pathname) {
        if (identity.role === "global") {
          assertOpenClawStateDatabaseForMaintenance(database, { pathname });
        } else if (identity.role === "agent") {
          assertOpenClawAgentDatabaseForMaintenance(database, {
            pathname,
            agentId: identity.agentId,
          });
        }
        if (pathname === params.targetPath) {
          buildSnapshotValidator(identity)(database, pathname);
          canReuseIntegrity = !database
            .prepare(
              "SELECT 1 FROM sqlite_schema WHERE type='table' AND rootpage=0 AND instr(lower(sql),'vec')>0 LIMIT 1",
            )
            .get();
        }
      },
    }),
  );
  return {
    identity,
    ...result,
    canReuseIntegrity: canReuseIntegrity && !result.deferredContentCheck,
  };
}
