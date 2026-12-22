import { type SnapshotArtifactDigest } from "./manifest.js";
import { type SnapshotDatabaseIdentity, type SnapshotManifest } from "./snapshot-provider.js";
export function assertArtifactMatchesManifest(
  artifactPath: string,
  artifact: SnapshotArtifactDigest,
  manifest: SnapshotManifest,
): void {
  if (artifact.sizeBytes !== manifest.artifact.sizeBytes) {
    throw new Error(
      `Snapshot artifact size mismatch for ${artifactPath}: expected ${manifest.artifact.sizeBytes}, got ${artifact.sizeBytes}`,
    );
  }
  if (artifact.sha256 !== manifest.artifact.sha256) {
    throw new Error(
      `Snapshot artifact hash mismatch for ${artifactPath}: expected ${manifest.artifact.sha256}, got ${artifact.sha256}`,
    );
  }
}

export function assertAllowedDatabaseRole(
  manifest: SnapshotManifest,
  allowedRoles: readonly SnapshotDatabaseIdentity["role"][] | undefined,
): void {
  if (!allowedRoles || allowedRoles.includes(manifest.database.role)) {
    return;
  }
  throw new Error(
    `SQLite snapshot database role ${manifest.database.role} is not allowed for this operation.`,
  );
}
