import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { formatCliCommand } from "../cli/command-format.js";
import {
  isPrimarySessionTranscriptFileName,
  resolveTrajectoryPath,
  resolveTrajectoryPointerPath,
} from "../config/sessions/artifacts.js";
import {
  isLegacySessionRecordOwnedByTarget,
  readLegacySessionStoreEntries,
  resolveLegacyTranscriptPaths,
  shouldFilterLegacySessionRecordsByTarget,
  type LegacySessionStoreTarget,
} from "../config/sessions/legacy-store-inspection.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { sha256Hex } from "./crypto-digest.js";
import { recoverEmptyRetainedTranscript } from "./deferred-plugin-session-empty.js";
import {
  readMigrationArtifactIdentity,
  type MigrationArtifactIdentity,
} from "./session-sqlite-migration-artifact.js";
import { canonicalMigrationFilePath } from "./session-sqlite-migration-manifest.js";
import {
  type TranscriptFileFingerprint,
  readLegacyPrimaryTranscriptIdentity,
  readOnlySqliteDbStats,
  readOnlySqliteValidationSnapshot,
} from "./session-sqlite-migration-readers.js";
import { verifyCanonicalSessionTranscriptSources } from "./session-sqlite-transcript-verification.js";
import { runSqliteReadOnlyOperation } from "./sqlite-readonly-worker.js";
import { readDatabasePathIdentitySync } from "./sqlite-worker-identity.js";

export function captureDeferredPluginSessionSources(params: {
  storePath: string;
  indexIdentity?: MigrationArtifactIdentity;
  records: readonly { transcriptPath?: string; sourceFingerprint?: TranscriptFileFingerprint }[];
  unreferencedJsonlFiles: readonly string[];
  referencedPaths?: ReadonlySet<string>;
}): Array<{ path: string; identity: MigrationArtifactIdentity }> {
  const sources = new Map<string, MigrationArtifactIdentity>(
    params.indexIdentity ? [[path.resolve(params.storePath), params.indexIdentity]] : [],
  );
  for (const file of params.unreferencedJsonlFiles) {
    if (!params.referencedPaths?.has(canonicalMigrationFilePath(file))) {
      sources.set(path.resolve(file), readMigrationArtifactIdentity(file));
    }
  }
  for (const record of params.records) {
    if (!record.transcriptPath || !record.sourceFingerprint) {
      continue;
    }
    sources.set(
      path.resolve(record.transcriptPath),
      readMigrationArtifactIdentity(record.transcriptPath, 1n, record.sourceFingerprint),
    );
    for (const file of [
      resolveTrajectoryPath(record.transcriptPath),
      resolveTrajectoryPointerPath(record.transcriptPath),
    ]) {
      if (file && fs.existsSync(file)) {
        sources.set(path.resolve(file), readMigrationArtifactIdentity(file));
      }
    }
  }
  return [...sources].map(([sourcePath, identity]) => ({ path: sourcePath, identity }));
}

export function deferredSessionDatabaseIntegrityOk(
  target: Parameters<typeof readOnlySqliteDbStats>[0],
  check: "quick" | "full",
): boolean {
  const stats = readOnlySqliteDbStats(target, check);
  return stats.ok && stats.stats.integrityCheck === "ok";
}

export async function verifyDeferredSessionDatabase(params: {
  cfg: OpenClawConfig;
  target: LegacySessionStoreTarget;
  sqlitePath: string;
  env: NodeJS.ProcessEnv;
  sources: Array<{ path: string; originalPath: string }>;
  requireCompleteTranscript?: boolean;
  verifiedSourcePaths?: ReadonlySet<string>;
  onEmptySource?: (sourcePath: string, reason: string) => void;
  assertCurrent: () => void;
  integrityCheck?: "quick" | "full";
  integrityOk?: boolean;
}): Promise<void> {
  const target = { ...params.target, sqlitePath: params.sqlitePath };
  const snapshot = readOnlySqliteValidationSnapshot(target);
  const integrityOk =
    params.integrityOk ??
    (!params.integrityCheck || deferredSessionDatabaseIntegrityOk(target, params.integrityCheck));
  if (!snapshot.ok || !integrityOk) {
    throw new Error(
      `Cannot verify retained session history against ${params.sqlitePath}; inspect SQLite integrity with ${formatCliCommand("openclaw doctor --session-sqlite validate", params.env)}. Sources remain protected.`,
    );
  }
  const resolved = new Map(params.sources.map((source) => [source.originalPath, source.path]));
  const verifiedSourcePaths = params.verifiedSourcePaths ?? new Set(resolved.keys());
  const indexPath = resolved.get(path.resolve(target.storePath));
  const issues: Array<{ code: string; message: string }> = [];
  const records = (
    indexPath
      ? readLegacySessionStoreEntries(target, issues, { sourcePath: indexPath }).entries.map(
          ({ entry, sessionKey }) => ({
            entry,
            sessionKey,
            transcriptPath: resolveLegacyTranscriptPaths(target, entry, verifiedSourcePaths)
              .transcriptPath,
          }),
        )
      : []
  ).filter(
    ({ sessionKey }) =>
      !shouldFilterLegacySessionRecordsByTarget(target) ||
      isLegacySessionRecordOwnedByTarget(params.cfg, target, sessionKey),
  );
  if (issues.some((issue) => issue.code !== "entry_invalid")) {
    throw new Error(
      `Cannot verify retained session index ${target.storePath}: ${issues.map((issue) => issue.message).join("; ")}`,
    );
  }
  for (const record of records) {
    if (
      snapshot.snapshot.sessionKeysBySessionId.get(record.entry.sessionId) !== record.sessionKey
    ) {
      throw new Error(
        `Retained session ${record.sessionKey} is not present in ${params.sqlitePath}; sources remain protected. Preserve ${record.transcriptPath ?? target.storePath} and its backups. Restore the intended session from a verified backup to ${params.sqlitePath}, then run ${formatCliCommand("openclaw doctor --session-sqlite recover --session-sqlite-all-agents", params.env)} against the same state directory. Canonical edits and deletions were not replayed.`,
      );
    }
  }
  for (const source of params.sources) {
    if (!isPrimarySessionTranscriptFileName(path.basename(source.originalPath))) {
      continue;
    }
    const sourcePath = resolved.get(source.originalPath);
    const indexed = records.filter((candidate) => candidate.transcriptPath === source.originalPath);
    if (sourcePath && readMigrationArtifactIdentity(sourcePath).size === 0) {
      const reason = await recoverEmptyRetainedTranscript({
        source,
        target,
        env: params.env,
        sessionIds: indexed.map((record) => record.entry.sessionId),
        assertCurrent: params.assertCurrent,
      });
      params.onEmptySource?.(source.path, reason);
      continue;
    }
    if (params.requireCompleteTranscript && indexed.length === 0) {
      throw new Error(`Changed retained transcript has no verified indexed owner: ${source.path}`);
    }
    const sessionIds = indexed.length
      ? indexed.map((record) => record.entry.sessionId)
      : [
          sourcePath &&
            readLegacyPrimaryTranscriptIdentity(sourcePath, source.originalPath)?.sessionId,
        ];
    if (
      !sourcePath ||
      sessionIds.some((sessionId) => {
        if (!sessionId || !snapshot.snapshot.sessionKeysBySessionId.has(sessionId)) {
          return true;
        }
        const verified = verifyCanonicalSessionTranscriptSources({
          target,
          sources: [{ path: sourcePath, originalPath: source.originalPath, sessionId }],
          env: params.env,
        });
        return (
          !verified ||
          (params.requireCompleteTranscript &&
            verified.events !== snapshot.snapshot.transcriptEventCountsBySessionId.get(sessionId))
        );
      })
    ) {
      throw new Error(
        `Retained transcript ${source.path} is not complete in ${params.sqlitePath}; source remains protected. Compare a verified database backup before retrying recovery; canonical history was not overwritten.`,
      );
    }
  }
}

export function preservesRecordedIndexValue(
  bytes: Buffer,
  identity: MigrationArtifactIdentity,
): boolean {
  const value: unknown = JSON.parse(bytes.toString("utf8"));
  const pretty = JSON.stringify(value, null, 2);
  const candidates = [
    bytes.subarray(0, identity.size),
    bytes.subarray(-identity.size),
    ...[JSON.stringify(value), pretty, pretty.replaceAll("\n", "\r\n")].flatMap((encoded) =>
      ["", "\n", "\r\n"].map((ending) => Buffer.from(encoded + ending)),
    ),
  ];
  return candidates.some(
    (original) =>
      original.length === identity.size &&
      sha256Hex(original) === identity.sha256 &&
      isDeepStrictEqual(JSON.parse(original.toString("utf8")), value),
  );
}

export async function verifyMissingDeferredSessionTranscript(params: {
  target: { agentId: string; sqlitePath: string };
  sessionId: string;
  identity: MigrationArtifactIdentity;
  env: NodeJS.ProcessEnv;
}): Promise<boolean> {
  if (params.identity.size === 0) {
    return false;
  }
  return await runSqliteReadOnlyOperation(
    params.target.sqlitePath,
    {
      type: "deferredSessionImport.verifyMissingTranscript",
      input: {
        sessionId: params.sessionId,
        identity: params.identity,
      },
    },
    {
      source: "canonical",
      expectedIdentity: readDatabasePathIdentitySync(params.target.sqlitePath).key,
      artifactPreserving: true,
      env: params.env,
    },
  );
}
