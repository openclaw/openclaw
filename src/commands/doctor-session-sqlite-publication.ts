import { reconcileSessionSqliteMigrationPublications } from "./doctor-session-sqlite-restore.js";
import {
  assertDoctorSessionSqliteTargetsNotAliased,
  createMigrationTargetInput,
  resolveDoctorSessionSqliteConfig,
  resolveDoctorSessionSqliteTargets,
} from "./doctor-session-sqlite-targets.js";
import type { DoctorSessionSqliteOptions } from "./doctor-session-sqlite-types.js";

/** Called only under the public maintenance lock, before its strict alias recheck. */
export async function reconcileDoctorSessionSqlitePublication(
  options: DoctorSessionSqliteOptions,
  sourcePath: string,
): Promise<void> {
  const env = options.env ?? process.env;
  const cfg = resolveDoctorSessionSqliteConfig(options);
  const resolved = resolveDoctorSessionSqliteTargets({ ...options, cfg, env });
  assertDoctorSessionSqliteTargetsNotAliased({ ...options, ...resolved, env });
  await reconcileSessionSqliteMigrationPublications({
    env,
    sourcePath,
    trustedTargets: resolved.targets.map(createMigrationTargetInput),
  });
}
