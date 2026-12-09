export const UPGRADE_DATABASE_COMPANIONS = ["-wal", "-shm", "-journal", ".seal"] as const;

export function stripUpgradeDatabaseCompanionSuffix(name: string): string {
  const suffix = UPGRADE_DATABASE_COMPANIONS.find((candidate) => name.endsWith(candidate));
  return suffix ? name.slice(0, -suffix.length) : name;
}

export function hasUpgradeDatabaseCompanionSuffix(name: string): boolean {
  return stripUpgradeDatabaseCompanionSuffix(name) !== name;
}

export function isExcludedUpgradeBackupArtifact(name: string): boolean {
  return /\.pre-startup-migration-|\.scoped\.bak$|\.sqlite[^/]*\.bak$|^openclaw-media-persistence-recovery-/u.test(
    name,
  );
}

export function isExcludedUpgradeArtifact(name: string): boolean {
  return isExcludedUpgradeBackupArtifact(name) || hasUpgradeDatabaseCompanionSuffix(name);
}
