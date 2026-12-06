// Doctor-only import for retired core JSONL audit stores.
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  CONFIG_AUDIT_MAX_ENTRIES,
  CONFIG_AUDIT_SCOPE,
  type ConfigAuditRecord,
} from "../config/io.audit.js";
import {
  SYSTEM_AGENT_AUDIT_MAX_ENTRIES,
  SYSTEM_AGENT_AUDIT_SCOPE,
  type SystemAgentAuditEntry,
} from "../system-agent/audit.js";
import { syncDirectoryIfSupported } from "./directory-durability.js";
import { root as createFsSafeRoot } from "./fs-safe.js";
import { acquireGatewayLock } from "./gateway-lock.js";
import { pathMayExistSync } from "./path-existence.js";
import { createSqliteAuditRecordStore } from "./sqlite-audit-record-store.js";
import {
  hasLegacyAuditRawCheckpointCapacity,
  legacyAuditSourceGenerationKey,
} from "./state-migrations.audit-checkpoints.js";
import { withLegacyAuditMigrationLease } from "./state-migrations.audit-coordination.js";
import type {
  LegacyAuditLogSource,
  LegacyAuditLogsDetection,
} from "./state-migrations.audit-logs.types.js";
import {
  formatLegacyAuditMoveWarning,
  legacyAuditMoveCandidates,
  legacyAuditClaimPathForArchive,
  resolveAuditArchiveRelativePaths,
  type AuditArchiveRelativePaths,
} from "./state-migrations.audit-moves.js";
import {
  prepareLegacyAuditRecords,
  serializePreparedAuditRecords,
} from "./state-migrations.audit-records.js";
import {
  auditRecoveryCheckpointPrefixMatches,
  finalizeLegacyAuditRecoveryArchive,
  findPreviousLegacyAuditRawCheckpoint,
  readLegacyAuditSourceSnapshot,
  recordLegacyAuditRawCheckpoint,
  restoreInterruptedAuditRecoveryArchive,
  scrubLegacyAuditRecoveryArchive,
  type AuditMigrationRoot,
  type LegacyAuditSourceSnapshot,
} from "./state-migrations.audit-recovery.js";
import {
  secureAuditArchiveFile,
  writeRecoveredSanitizedAuditArchive,
} from "./state-migrations.audit-sanitized.js";
import {
  moveLegacyMigrationFileNoReplace,
  recoverLegacyMigrationLinkedMove,
  LegacyMigrationMoveUnavailableError,
} from "./state-migrations.no-replace-move.js";
import type { MigrationMessages } from "./state-migrations.types.js";
import { decodeUtf8Input, Utf8InputError } from "./utf8-input.js";

export { detectLegacyAuditLogs } from "./state-migrations.audit-checkpoints.js";

type AuditLogMigrationResult = Pick<MigrationMessages, "changes" | "warnings"> & {
  outcome: "completed" | "skipped" | "refused" | "quarantined";
};

const AUDIT_SKIP_RECOVERY_GUIDANCE =
  "Preserve the legacy source and any sanitized companion for recovery; see https://docs.openclaw.ai/cli/update/repair-and-recovery#skipped-legacy-audit-recovery. Other repairs can continue; this warning repeats until the archive is resolved.";

async function archiveLegacyAuditClaim(params: {
  source: LegacyAuditLogSource;
  claimRelativePath: string;
  archivePaths: AuditArchiveRelativePaths;
  snapshot: LegacyAuditSourceSnapshot;
  sanitizedJsonl: string;
  root: AuditMigrationRoot;
  changes: string[];
  warnings: string[];
}): Promise<{
  moved: boolean;
  rawRelativePath?: string;
  scrubbedSnapshot?: LegacyAuditSourceSnapshot;
}> {
  let moved = false;
  let sanitizedCreated = false;
  const archivePaths = params.archivePaths;
  try {
    if (archivePaths.resumeSanitized) {
      await params.root.write(archivePaths.sanitized, params.sanitizedJsonl, {
        mkdir: false,
        mode: 0o600,
      });
    } else {
      await params.root.create(archivePaths.sanitized, params.sanitizedJsonl, { mode: 0o600 });
    }
    sanitizedCreated = true;
    if (
      !(await secureAuditArchiveFile({
        root: params.root,
        relativePath: archivePaths.sanitized,
        label: `sanitized ${params.source.label}`,
        warnings: params.warnings,
      }))
    ) {
      return { moved: false };
    }
    // Keep the claimed inode intact. A predecessor CLI may already hold an append
    // descriptor across the claim; moving that inode to a named migration backup
    // preserves any late write while the sanitized sibling remains safe to inspect.
    await moveLegacyMigrationFileNoReplace(params.root, params.claimRelativePath, archivePaths.raw);
    if (
      !(await secureAuditArchiveFile({
        root: params.root,
        relativePath: archivePaths.raw,
        label: `raw archived ${params.source.label}`,
        warnings: params.warnings,
      }))
    ) {
      try {
        await moveLegacyMigrationFileNoReplace(
          params.root,
          archivePaths.raw,
          params.claimRelativePath,
        );
      } catch (error) {
        params.warnings.push(
          `Failed restoring unsecured ${params.source.label} legacy source: ${String(error)}`,
        );
      }
      return { moved: false };
    }
    moved = true;
    const scrubbedSnapshot = await scrubLegacyAuditRecoveryArchive({
      root: params.root,
      relativePath: archivePaths.raw,
      expectedSnapshot: params.snapshot,
      label: params.source.label,
      warnings: params.warnings,
    });
    params.changes.push(
      `Archived sanitized ${params.source.label} legacy source → ${path.join(path.dirname(params.source.logicalSourcePath), path.basename(archivePaths.sanitized))}; ${scrubbedSnapshot ? "scrubbed same-inode append recovery archive" : "retained same-inode append recovery archive for Doctor retry"} → ${path.join(path.dirname(params.source.logicalSourcePath), path.basename(archivePaths.raw))}`,
    );
    return {
      moved: true,
      rawRelativePath: archivePaths.raw,
      ...(scrubbedSnapshot ? { scrubbedSnapshot } : {}),
    };
  } catch (error) {
    if (error instanceof LegacyMigrationMoveUnavailableError) {
      throw error;
    }
    params.warnings.push(
      `Failed archiving ${params.source.label} ${params.source.logicalSourcePath}: ${String(error)}`,
    );
  } finally {
    if (!moved && sanitizedCreated) {
      await params.root.remove(archivePaths.sanitized).catch(() => undefined);
    }
  }
  return { moved, ...(moved ? { rawRelativePath: archivePaths.raw } : {}) };
}

async function restoreOrPreserveLegacyAuditClaim(params: {
  source: LegacyAuditLogSource;
  claimRelativePath: string;
  sourceRelativePath: string;
  archivePaths: AuditArchiveRelativePaths;
  root: AuditMigrationRoot;
  warnings: string[];
}): Promise<boolean> {
  try {
    if (!(await params.root.exists(params.claimRelativePath))) {
      return true;
    }
    if (!(await params.root.exists(params.sourceRelativePath))) {
      await moveLegacyMigrationFileNoReplace(
        params.root,
        params.claimRelativePath,
        params.sourceRelativePath,
      );
      return await secureAuditArchiveFile({
        root: params.root,
        relativePath: params.sourceRelativePath,
        label: params.source.label,
        warnings: params.warnings,
      });
    }
    await moveLegacyMigrationFileNoReplace(
      params.root,
      params.claimRelativePath,
      params.archivePaths.raw,
    );
    await secureAuditArchiveFile({
      root: params.root,
      relativePath: params.archivePaths.raw,
      label: `preserved ${params.source.label}`,
      warnings: params.warnings,
    });
    params.warnings.push(
      `Preserved claimed ${params.source.label} at ${path.join(path.dirname(params.source.logicalSourcePath), path.basename(params.archivePaths.raw))} because an old writer recreated ${params.source.logicalSourcePath}`,
    );
    return false;
  } catch (error) {
    if (error instanceof LegacyMigrationMoveUnavailableError) {
      params.warnings.push(formatLegacyAuditMoveWarning(error, params.root.rootDir));
      return true;
    }
    params.warnings.push(
      `Failed restoring claimed ${params.source.label} ${params.source.logicalSourcePath}: ${String(error)}`,
    );
    return false;
  }
}

async function migrateLegacyAuditLogSource(params: {
  source: LegacyAuditLogSource;
  stateDir: string;
  recreatedSourceScheduled?: boolean;
  retiredSourcePaths: Set<string>;
}): Promise<AuditLogMigrationResult> {
  const changes: string[] = [];
  const warnings: string[] = [];
  const sourceResult: AuditLogMigrationResult = { changes, warnings, outcome: "refused" };
  const result = (outcome: AuditLogMigrationResult["outcome"]) => {
    sourceResult.outcome = outcome;
    return sourceResult;
  };
  const root = await createFsSafeRoot(params.stateDir, {
    hardlinks: "reject",
    // Doctor previously accepted the complete legacy log; keep that migration
    // contract while root operations enforce path and symlink boundaries.
    maxBytes: Number.MAX_SAFE_INTEGER,
    mkdir: false,
    mode: 0o600,
    symlinks: "reject",
  });
  const sourceRelativePath = path.relative(
    path.resolve(params.stateDir),
    params.source.logicalSourcePath,
  );
  const detectedRelativePath = path.relative(
    path.resolve(params.stateDir),
    params.source.sourcePath,
  );
  for (const pair of await legacyAuditMoveCandidates(root, params.source)) {
    if (pair.retained !== detectedRelativePath && pair.removed !== detectedRelativePath) {
      continue;
    }
    if (await recoverLegacyMigrationLinkedMove(root, pair.retained, pair.removed)) {
      params.retiredSourcePaths.add(path.resolve(params.stateDir, pair.removed));
      if (pair.removed === detectedRelativePath) {
        if (pair.retained.includes(".quarantined-")) {
          warnings.push(
            `Recovered interrupted audit quarantine → ${path.join(params.stateDir, pair.retained)}. Other repairs can continue.`,
          );
          return result("quarantined");
        }
        return result("completed");
      }
    }
  }
  const quarantine = async (observed: string): Promise<AuditLogMigrationResult> => {
    const relativePath = `${detectedRelativePath}.quarantined-${new Date().toISOString().replace(/[:.]/gu, "-")}-${randomUUID()}`;
    const quarantinePath = path.join(params.stateDir, relativePath);
    const mismatch = `expected append-only growth; observed ${observed}`;
    try {
      await moveLegacyMigrationFileNoReplace(root, detectedRelativePath, relativePath);
    } catch (error) {
      if (error instanceof LegacyMigrationMoveUnavailableError) {
        throw error;
      }
      warnings.push(
        `Skipped ${params.source.label} recovery: ${mismatch}. Could not quarantine ${params.source.sourcePath}: ${String(error)}. Left the archive in place; other repairs can continue.`,
      );
      return result("skipped");
    }
    warnings.push(
      `Quarantined ${params.source.label} recovery archive → ${quarantinePath}: ${mismatch}. Kept sanitized history and existing SQLite records; other repairs can continue.`,
    );
    await syncDirectoryIfSupported(path.dirname(quarantinePath)).catch((error: unknown) => {
      warnings.push(`Failed syncing quarantine directory for ${quarantinePath}: ${String(error)}`);
    });
    return result("quarantined");
  };
  let archivePaths: AuditArchiveRelativePaths | undefined;
  let claimRelativePath = detectedRelativePath;
  if (params.source.storage === "active") {
    archivePaths = await resolveAuditArchiveRelativePaths(root, sourceRelativePath);
    claimRelativePath = path.relative(
      path.resolve(params.stateDir),
      legacyAuditClaimPathForArchive(
        params.source.logicalSourcePath,
        path.join(params.stateDir, archivePaths.sanitized),
      ),
    );
    await moveLegacyMigrationFileNoReplace(root, detectedRelativePath, claimRelativePath);
  } else if (params.source.storage === "claim") {
    if (!params.source.sanitizedArchivePath || !params.source.rawArchivePath) {
      throw new Error(`Missing reserved archive generation for ${params.source.sourcePath}`);
    }
    const sanitized = path.relative(
      path.resolve(params.stateDir),
      params.source.sanitizedArchivePath,
    );
    const raw = path.relative(path.resolve(params.stateDir), params.source.rawArchivePath);
    archivePaths = {
      sanitized,
      raw,
      resumeSanitized: (await root.exists(sanitized)) && !(await root.exists(raw)),
    };
  }
  let claimFinalized = params.source.storage === "raw-archive";
  try {
    if (
      !(await secureAuditArchiveFile({
        root,
        relativePath: claimRelativePath,
        label: `claimed ${params.source.label}`,
        warnings,
      }))
    ) {
      return result("refused");
    }
    const rawArchiveRelativePath = archivePaths?.raw ?? detectedRelativePath;
    if (!hasLegacyAuditRawCheckpointCapacity(params.stateDir, rawArchiveRelativePath)) {
      warnings.push(
        `Skipped ${params.source.label} migration because durable raw-archive checkpoint capacity is exhausted; left the legacy source in place. ${AUDIT_SKIP_RECOVERY_GUIDANCE}`,
      );
      return result("skipped");
    }
    if (
      !(await restoreInterruptedAuditRecoveryArchive({
        root,
        relativePath: claimRelativePath,
        label: params.source.label,
        warnings,
      }))
    ) {
      return result("refused");
    }
    const snapshot = await readLegacyAuditSourceSnapshot(root, claimRelativePath);
    const sourceGeneration = legacyAuditSourceGenerationKey(rawArchiveRelativePath);
    const sanitizedRelativePath =
      params.source.storage === "raw-archive" && params.source.sanitizedArchivePath
        ? path.relative(path.resolve(params.stateDir), params.source.sanitizedArchivePath)
        : undefined;
    const previousCheckpoint =
      params.source.storage === "raw-archive"
        ? findPreviousLegacyAuditRawCheckpoint(params.stateDir, rawArchiveRelativePath)
        : undefined;
    if (previousCheckpoint && !auditRecoveryCheckpointPrefixMatches(snapshot, previousCheckpoint)) {
      return await quarantine(
        `archive changed other than by append (${snapshot.size} bytes; checkpoint ${previousCheckpoint.size} bytes)`,
      );
    }
    if (params.source.storage === "raw-archive" && !previousCheckpoint) {
      if (!sanitizedRelativePath) {
        throw new Error(`Missing sanitized archive path for ${params.source.sourcePath}`);
      }
      if (
        snapshot.size === 0 &&
        (await root.exists(sanitizedRelativePath)) &&
        (await readLegacyAuditSourceSnapshot(root, sanitizedRelativePath)).size > 0
      ) {
        return await quarantine(
          "an empty raw archive without a checkpoint beside retained sanitized history",
        );
      }
      const firstContentByte = snapshot.rawBytes.findIndex(
        (byte) => byte !== 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d,
      );
      if (snapshot.rawBytes.length > 0 && firstContentByte !== 0) {
        warnings.push(
          `Skipped ${params.source.label} recovery because its checkpointless raw archive begins with ambiguous whitespace; left the archive in place. ${AUDIT_SKIP_RECOVERY_GUIDANCE}`,
        );
        return result("skipped");
      }
    }
    const prepared = prepareLegacyAuditRecords(
      params.source,
      decodeUtf8Input(snapshot.rawBytes, `Legacy ${params.source.label}`),
      sourceGeneration,
      previousCheckpoint?.recordOrdinalBase ?? 0,
    );
    if (!prepared.ok) {
      warnings.push(...prepared.warnings);
      return result("refused");
    }
    if (previousCheckpoint && prepared.records.length < previousCheckpoint.recordCount) {
      return await quarantine("fewer records than the raw archive checkpoint");
    }
    const env = { ...process.env, OPENCLAW_STATE_DIR: params.stateDir };
    const maxEntries =
      params.source.kind === "config" ? CONFIG_AUDIT_MAX_ENTRIES : SYSTEM_AGENT_AUDIT_MAX_ENTRIES;
    const store = createSqliteAuditRecordStore<ConfigAuditRecord | SystemAgentAuditEntry>({
      scope: params.source.kind === "config" ? CONFIG_AUDIT_SCOPE : SYSTEM_AGENT_AUDIT_SCOPE,
      maxEntries,
      env,
    });
    const existingEntries = store.entries();
    const existingKeys = new Set(existingEntries.map((entry) => entry.key));
    let candidateRecords = previousCheckpoint
      ? prepared.records.slice(previousCheckpoint.recordCount)
      : prepared.records;
    if (!previousCheckpoint) {
      const lastRetainedSourceIndex = prepared.records.findLastIndex((record) =>
        existingKeys.has(record.key),
      );
      if (lastRetainedSourceIndex >= 0) {
        // A crash can occur after bounded insertion but before its raw checkpoint.
        // Continue after the latest retained source ordinal instead of resurrecting
        // the pruned head as newly appended audit history.
        candidateRecords = prepared.records.slice(lastRetainedSourceIndex + 1);
      }
    }
    const missing = candidateRecords.filter((record) => !existingKeys.has(record.key));
    if (previousCheckpoint && sanitizedRelativePath) {
      const sanitizedExists = await root.exists(sanitizedRelativePath);
      const sanitizedSnapshot = sanitizedExists
        ? await readLegacyAuditSourceSnapshot(root, sanitizedRelativePath)
        : undefined;
      const sanitizedTruncated =
        sanitizedSnapshot !== undefined &&
        sanitizedSnapshot.rawBytes.length < previousCheckpoint.sanitizedSize;
      if (!sanitizedExists || sanitizedTruncated) {
        // The raw prefix was verified above. Missing or truncated historical
        // projection bytes cannot endanger rows already committed to SQLite;
        // keep the raw evidence and any truncated companion archive in place.
        const companionState = sanitizedExists ? "truncated" : "missing";
        const alreadyImported = prepared.records.every((record) => existingKeys.has(record.key));
        warnings.push(
          alreadyImported
            ? `Skipped ${params.source.label} recovery because its sanitized companion is ${companionState} and no records remain to import; left ${params.source.sourcePath} in place. ${AUDIT_SKIP_RECOVERY_GUIDANCE}`
            : `Refused ${params.source.label} recovery because its sanitized companion is ${companionState} and the raw archive contains unimported records; left ${params.source.sourcePath} in place. Restore ${params.source.sanitizedArchivePath} from a verified backup, then rerun openclaw doctor --fix against the same state directory.`,
        );
        return result(alreadyImported ? "skipped" : "refused");
      }
    }
    if (
      previousCheckpoint?.phase === "raw" &&
      sanitizedRelativePath &&
      prepared.records.length === 0
    ) {
      await using companion = await root.open(sanitizedRelativePath);
      if (companion.stat.size < previousCheckpoint.sanitizedSize) {
        warnings.push(
          `Skipped ${params.source.label} recovery because its sanitized companion is truncated and no records remain to import. ${AUDIT_SKIP_RECOVERY_GUIDANCE}`,
        );
        return result("skipped");
      }
    }
    // SQLite may commit before the sanitized merge/checkpoint. Keep raw-derived
    // candidates intact so retry can still prove and materialize the artifact tail.
    store.registerLegacyMany(missing);
    const importedKeys = new Set(store.entries().map((entry) => entry.key));
    const retainedNewRows = missing.filter((record) => importedKeys.has(record.key)).length;
    const retentionNote =
      retainedNewRows === missing.length
        ? ""
        : `; ${retainedNewRows} retained after bounded retention`;
    let scrubbedSnapshot: LegacyAuditSourceSnapshot | undefined;
    let checkpointRawPath = params.source.sourcePath;
    let checkpointRawRelativePath = claimRelativePath;
    let checkpointSanitizedRelativePath: string;
    let recordOrdinalBase: number;
    if (params.source.storage === "raw-archive") {
      if (!sanitizedRelativePath) {
        throw new Error(`Missing sanitized archive path for ${params.source.sourcePath}`);
      }
      if (
        !(await writeRecoveredSanitizedAuditArchive({
          sourceLabel: params.source.label,
          root,
          relativePath: sanitizedRelativePath,
          allRecordsJsonl: prepared.sanitizedJsonl,
          candidateRecordsJsonl: serializePreparedAuditRecords(candidateRecords),
          previousCheckpoint,
          warnings,
        }))
      ) {
        return result("refused");
      }
      // Checkpoint the unscrubbed append before hardening/scrubbing. A retry can
      // then prove the sanitized tail was already written instead of duplicating it.
      // A merge-intent count describes its exact raw snapshot. Keep an existing
      // intent untouched when retry has no later rows; the final raw checkpoint replaces it.
      if (previousCheckpoint?.phase !== "merge-intent" || candidateRecords.length > 0) {
        if (
          !(await recordLegacyAuditRawCheckpoint({
            stateDir: params.stateDir,
            rawPath: params.source.sourcePath,
            rawRelativePath: claimRelativePath,
            sanitizedRelativePath,
            root,
            snapshot,
            phase: "merge-intent",
            recordCount: prepared.records.length,
            recordOrdinalBase: previousCheckpoint?.recordOrdinalBase ?? 0,
            warnings,
          }))
        ) {
          return result("refused");
        }
      }
      if (
        !(await secureAuditArchiveFile({
          root,
          relativePath: sanitizedRelativePath,
          label: `sanitized ${params.source.label}`,
          warnings,
        }))
      ) {
        return result("refused");
      }
      if (missing.length > 0) {
        changes.push(
          `Recovered ${missing.length} later ${params.source.label} row(s) from ${params.source.sourcePath}${retentionNote}`,
        );
      }
      scrubbedSnapshot = await scrubLegacyAuditRecoveryArchive({
        root,
        relativePath: claimRelativePath,
        expectedSnapshot: snapshot,
        label: params.source.label,
        warnings,
      });
      checkpointSanitizedRelativePath = sanitizedRelativePath;
      recordOrdinalBase =
        (previousCheckpoint?.recordOrdinalBase ?? 0) +
        Math.max(previousCheckpoint?.recordCount ?? 0, prepared.records.length);
    } else {
      if (!archivePaths) {
        throw new Error(`Missing archive generation for ${params.source.sourcePath}`);
      }
      changes.push(
        `Migrated ${params.source.label} -> shared SQLite state (${missing.length} new row(s)${retentionNote})`,
      );
      const archived = await archiveLegacyAuditClaim({
        source: params.source,
        claimRelativePath,
        archivePaths,
        snapshot,
        sanitizedJsonl: prepared.sanitizedJsonl,
        root,
        changes,
        warnings,
      });
      claimFinalized = archived.moved;
      if (!archived.moved || !archived.rawRelativePath) {
        changes.pop();
        return result("refused");
      }
      scrubbedSnapshot = archived.scrubbedSnapshot;
      checkpointRawPath = path.join(params.stateDir, archived.rawRelativePath);
      checkpointRawRelativePath = archived.rawRelativePath;
      checkpointSanitizedRelativePath = archivePaths.sanitized;
      recordOrdinalBase = prepared.records.length;
    }
    if (!scrubbedSnapshot) {
      return result("refused");
    }
    const scrubbedRecords = prepareLegacyAuditRecords(
      params.source,
      decodeUtf8Input(scrubbedSnapshot.rawBytes, `Legacy ${params.source.label}`),
      legacyAuditSourceGenerationKey(checkpointRawRelativePath),
    );
    if (!scrubbedRecords.ok) {
      warnings.push(...scrubbedRecords.warnings);
      warnings.push(
        `Retained uncheckpointed ${params.source.label} recovery archive; rerun openclaw doctor --fix`,
      );
      return result("refused");
    }
    if (scrubbedRecords.records.length !== 0) {
      warnings.push(
        `A legacy ${params.source.label} writer appended during ${params.source.storage === "raw-archive" ? "recovery" : "migration"}; rerun openclaw doctor --fix to import the retained rows`,
      );
      return result("refused");
    }
    const checkpointed = await recordLegacyAuditRawCheckpoint({
      stateDir: params.stateDir,
      rawPath: checkpointRawPath,
      rawRelativePath: checkpointRawRelativePath,
      sanitizedRelativePath: checkpointSanitizedRelativePath,
      root,
      snapshot: scrubbedSnapshot,
      phase: "raw",
      recordCount: 0,
      recordOrdinalBase,
      warnings,
    });
    if (checkpointed) {
      await finalizeLegacyAuditRecoveryArchive({
        root,
        relativePath: checkpointRawRelativePath,
      }).catch((error: unknown) => {
        warnings.push(
          `Failed removing completed ${params.source.label} recovery journal: ${String(error)}`,
        );
      });
    }
    if (
      params.source.storage !== "raw-archive" &&
      (await root.exists(sourceRelativePath)) &&
      !params.recreatedSourceScheduled
    ) {
      warnings.push(
        `An old writer recreated ${params.source.label} at ${params.source.logicalSourcePath}; rerun openclaw doctor --fix to import the retained rows`,
      );
    }
    return result(checkpointed ? "completed" : "refused");
  } catch (error) {
    if (!(error instanceof LegacyMigrationMoveUnavailableError)) {
      throw error;
    }
    const outcome = warnings.length === 0 ? "skipped" : "refused";
    warnings.push(formatLegacyAuditMoveWarning(error, params.stateDir));
    return result(outcome);
  } finally {
    if (!claimFinalized && params.source.storage === "active" && archivePaths) {
      const restored = await restoreOrPreserveLegacyAuditClaim({
        source: params.source,
        claimRelativePath,
        sourceRelativePath,
        archivePaths,
        root,
        warnings,
      });
      if (!restored) {
        // A named but unmovable inode is safe; an unrelated restoration failure is not.
        sourceResult.outcome = "refused";
      }
    }
  }
}

export async function migrateLegacyAuditLogs(params: {
  detected: LegacyAuditLogsDetection;
  stateDir: string;
}): Promise<MigrationMessages> {
  const changes: string[] = [];
  const warnings: string[] = [];
  let hasRefusal = false;
  if (params.detected.sources.length === 0) {
    return { changes, warnings };
  }
  const env = { ...process.env, OPENCLAW_STATE_DIR: params.stateDir };
  let lock: Awaited<ReturnType<typeof acquireGatewayLock>>;
  try {
    // Exclusive state ownership excludes a predecessor Gateway and sibling doctor.
    // Each source is also atomically claimed because old short-lived CLI processes
    // can append config audit rows without participating in the Gateway lock.
    lock = await acquireGatewayLock({
      allowInTests: true,
      env,
      pollIntervalMs: 25,
      role: "sqlite-maintenance",
      timeoutMs: 250,
    });
  } catch (error) {
    warnings.push(
      `Skipped legacy audit migration because exclusive state ownership is unavailable: ${String(error)}`,
    );
    return { changes, warnings };
  }
  if (!lock) {
    warnings.push(
      "Skipped legacy audit migration because exclusive state ownership is unavailable",
    );
    return { changes, warnings };
  }
  try {
    await lock.run(() =>
      withLegacyAuditMigrationLease(params.stateDir, async () => {
        const blockedLogicalSources = new Set<string>();
        const retiredSourcePaths = new Set<string>();
        for (const [index, source] of params.detected.sources.entries()) {
          if (
            blockedLogicalSources.has(source.logicalSourcePath) ||
            (retiredSourcePaths.has(path.resolve(source.sourcePath)) &&
              !pathMayExistSync(source.sourcePath))
          ) {
            continue;
          }
          try {
            const recreatedSourceScheduled = params.detected.sources
              .slice(index + 1)
              .some(
                (candidate) =>
                  candidate.storage === "active" &&
                  (!retiredSourcePaths.has(path.resolve(candidate.sourcePath)) ||
                    pathMayExistSync(candidate.sourcePath)) &&
                  candidate.logicalSourcePath === source.logicalSourcePath,
              );
            const result = await migrateLegacyAuditLogSource({
              source,
              stateDir: params.stateDir,
              retiredSourcePaths,
              ...(recreatedSourceScheduled ? { recreatedSourceScheduled: true } : {}),
            });
            changes.push(...result.changes);
            warnings.push(...result.warnings);
            if (
              result.outcome === "refused" ||
              (result.outcome === "completed" && result.warnings.length > 0)
            ) {
              hasRefusal = true;
            }
            if (result.outcome === "refused" || result.outcome === "skipped") {
              // Generations encode append order. A later archive must not overtake
              // an older source that still needs repair or durable checkpointing.
              blockedLogicalSources.add(source.logicalSourcePath);
            }
          } catch (error) {
            if (error instanceof LegacyMigrationMoveUnavailableError) {
              warnings.push(formatLegacyAuditMoveWarning(error, params.stateDir));
            } else {
              hasRefusal ||= !(error instanceof Utf8InputError);
              warnings.push(`Failed migrating ${source.label}: ${String(error)}`);
            }
            blockedLogicalSources.add(source.logicalSourcePath);
          }
        }
      }),
    );
  } catch (error) {
    hasRefusal = true;
    warnings.push(`Skipped legacy audit migration because coordination failed: ${String(error)}`);
  } finally {
    await lock.release();
  }
  return {
    changes,
    warnings,
    ...(warnings.length > 0 && !hasRefusal
      ? {
          warningDisposition: "recoverable" as const,
          ...(changes.length === 0 ? { outcome: "skipped" as const } : {}),
        }
      : {}),
  };
}
