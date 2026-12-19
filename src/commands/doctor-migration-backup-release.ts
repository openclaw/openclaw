import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatDiskSpaceBytes } from "../infra/disk-space.js";
import { inspectSessionSqliteRecovery } from "./doctor-session-sqlite-recovery-inventory.js";
import { retireOwnedSessionSqliteRecovery } from "./doctor-session-sqlite-retirement.js";

const SUPERSEDED_STARTUP_BACKUP_REASON = "superseded-by-newer-verified-backup";

/**
 * Remove Doctor startup-migration originals that a newer verified image of the same live
 * database superseded. Installs that never run `openclaw update` have no other trigger, so
 * without this every migration leaves a full database image behind for good. Only that one
 * kind is released here; anything else the inventory would offer waits for explicit cleanup.
 */
export async function releaseSupersededDoctorMigrationBackups(params: {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  authority: { assertCurrent(): void };
  log: (message: string) => void;
}): Promise<number> {
  params.authority.assertCurrent();
  const preview = await inspectSessionSqliteRecovery({ cfg: params.cfg, env: params.env });
  const superseded = new Set(
    preview.artifacts
      .filter(
        (item) => item.outcome === "candidate" && item.reason === SUPERSEDED_STARTUP_BACKUP_REASON,
      )
      .map((item) => item.path),
  );
  if (superseded.size === 0) {
    return 0;
  }
  params.authority.assertCurrent();
  const report = await retireOwnedSessionSqliteRecovery(
    {
      env: params.env,
      preview,
      readConfig: async () => params.cfg,
      // Any other candidate keeps its own consent path, so the whole release waits for it.
      confirm: async (verified) =>
        verified.artifacts.every(
          (item) =>
            item.outcome !== "candidate" || item.reason === SUPERSEDED_STARTUP_BACKUP_REASON,
        ),
      verifyHistorical: false,
    },
    params.authority,
  );
  let released = 0;
  for (const item of report.artifacts) {
    if (item.outcome === "removed" && superseded.has(item.path)) {
      released += 1;
      params.log(
        `Removed superseded pre-migration SQLite backup: ${item.path} (${formatDiskSpaceBytes(item.removedBytes ?? item.bytes)}); a newer verified backup of the same database is kept.`,
      );
    }
  }
  return released;
}
