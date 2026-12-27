export type DoctorMigrationBackupFormat = "full" | "scoped" | "postgres" | "restart-recovery";

const PREFIX = ".pre-startup-migration-";
const RESTART_RECOVERY = "restart-recovery-";
const NAME_PATTERN = /^(restart-recovery-)?[a-f0-9-]{36}(\.scoped|\.postgres)?\.bak$/;
const STAGED_POSTGRES_PATTERN =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.postgres\.bak\.retiring-restore_[a-f0-9]{32}$/;
const NAMES: Record<DoctorMigrationBackupFormat, (backupId: string) => string> = {
  full: (backupId) => `${backupId}.bak`,
  scoped: (backupId) => `${backupId}.scoped.bak`,
  postgres: (backupId) => `${backupId}.postgres.bak`,
  "restart-recovery": (backupId) => `${RESTART_RECOVERY}${backupId}.bak`,
};

export function doctorMigrationBackupPath(
  databasePath: string,
  backupId: string,
  format: DoctorMigrationBackupFormat,
): string {
  return `${databasePath}${PREFIX}${NAMES[format](backupId)}`;
}

export function classifyDoctorMigrationBackupPath(
  databasePath: string,
  candidatePath: string,
): DoctorMigrationBackupFormat | undefined {
  const prefix = `${databasePath}${PREFIX}`;
  if (!candidatePath.startsWith(prefix)) {
    return undefined;
  }
  const match = NAME_PATTERN.exec(candidatePath.slice(prefix.length));
  if (!match) {
    return undefined;
  }
  if (match[1]) {
    return match[2] ? undefined : "restart-recovery";
  }
  return match[2] === ".scoped" ? "scoped" : match[2] === ".postgres" ? "postgres" : "full";
}

export function isDoctorMigrationBackupPath(databasePath: string, candidatePath: string): boolean {
  if (classifyDoctorMigrationBackupPath(databasePath, candidatePath) !== undefined) {
    return true;
  }
  const prefix = `${databasePath}${PREFIX}`;
  return (
    candidatePath.startsWith(prefix) &&
    STAGED_POSTGRES_PATTERN.test(candidatePath.slice(prefix.length))
  );
}
