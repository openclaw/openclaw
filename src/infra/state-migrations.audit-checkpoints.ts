import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { statRegularFileSync } from "@openclaw/fs-safe/advanced";
import { sha256FileSync } from "@openclaw/fs-safe/durability";
import { createSqliteAuditRecordStore } from "./sqlite-audit-record-store.js";
import type {
  LegacyAuditLogSource,
  LegacyAuditLogsDetection,
} from "./state-migrations.audit-logs.types.js";

export type LegacyAuditFileCheckpoint = {
  dev: number | string;
  ino: number | string;
  mtimeMs: number;
  size: number;
};

export type LegacyAuditRawCheckpoint = LegacyAuditFileCheckpoint & {
  phase: "merge-intent" | "raw";
  generationKey: string;
  recordCount: number;
  recordOrdinalBase: number;
  contentHash: string;
  sanitizedContentHash: string;
  sanitizedSize: number;
};

const LEGACY_AUDIT_RAW_CHECKPOINT_SCOPE = "migration.legacy-audit-raw";
const LEGACY_AUDIT_RAW_CHECKPOINT_MAX_ENTRIES = 10_000;

export function legacyAuditSourceGenerationKey(rawArchiveRelativePath: string): string {
  return createHash("sha256")
    .update(rawArchiveRelativePath.replace(/\\/gu, "/"))
    .digest("hex")
    .slice(0, 16);
}

export function openLegacyAuditRawCheckpointStore(stateDir: string) {
  return createSqliteAuditRecordStore<LegacyAuditRawCheckpoint>({
    scope: LEGACY_AUDIT_RAW_CHECKPOINT_SCOPE,
    maxEntries: LEGACY_AUDIT_RAW_CHECKPOINT_MAX_ENTRIES,
    env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
  });
}

export function hasLegacyAuditRawCheckpointCapacity(
  stateDir: string,
  rawArchiveRelativePath: string,
): boolean {
  const generationKey = legacyAuditSourceGenerationKey(rawArchiveRelativePath);
  const entries = openLegacyAuditRawCheckpointStore(stateDir).entries();
  return (
    entries.some((entry) => entry.value.generationKey === generationKey) ||
    entries.length < LEGACY_AUDIT_RAW_CHECKPOINT_MAX_ENTRIES
  );
}

function statLegacyAuditRawCheckpoint(sourcePath: string): LegacyAuditFileCheckpoint | undefined {
  try {
    const observed = statRegularFileSync(sourcePath);
    if (observed.missing) {
      return undefined;
    }
    return {
      dev: String(observed.exactIdentity.dev),
      ino: String(observed.exactIdentity.ino),
      mtimeMs: observed.stat.mtimeMs,
      size: observed.stat.size,
    };
  } catch {
    return undefined;
  }
}

function auditIdentityMatches(left: number | string, right: number | string): boolean {
  if (typeof left === "number" || typeof right === "number") {
    const legacy = typeof left === "number" ? left : right;
    const other = typeof left === "number" ? right : left;
    if (!Number.isInteger(legacy)) {
      return false;
    }
    if (typeof other === "number") {
      return Number.isInteger(other) && legacy === other;
    }
    if (!/^(0|-?[1-9][0-9]*)$/u.test(other)) {
      return false;
    }
    const observed = BigInt(other);
    return legacy === Number(observed < 0n ? BigInt.asUintN(64, observed) : observed);
  }
  return /^(0|-?[1-9][0-9]*)$/u.test(left) && left === right;
}

export function legacyAuditFileIdentitiesMatch(
  left: Pick<LegacyAuditFileCheckpoint, "dev" | "ino">,
  right: Pick<LegacyAuditFileCheckpoint, "dev" | "ino">,
): boolean {
  return auditIdentityMatches(left.dev, right.dev) && auditIdentityMatches(left.ino, right.ino);
}

export function legacyAuditRawCheckpointsMatch(
  left: LegacyAuditFileCheckpoint | undefined,
  right: LegacyAuditFileCheckpoint | undefined,
): boolean {
  return (
    left !== undefined &&
    right !== undefined &&
    legacyAuditFileIdentitiesMatch(left, right) &&
    left.mtimeMs === right.mtimeMs &&
    left.size === right.size
  );
}

function legacyAuditRawCheckpointIsCurrent(
  sourcePath: string,
  checkpoint: LegacyAuditRawCheckpoint,
): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(sourcePath, "r");
    const beforeStat = fs.fstatSync(fd);
    const beforeExact = fs.fstatSync(fd, { bigint: true });
    const before = {
      dev: String(beforeExact.dev),
      ino: String(beforeExact.ino),
      mtimeMs: beforeStat.mtimeMs,
      size: beforeStat.size,
    };
    if (!beforeStat.isFile() || !legacyAuditRawCheckpointsMatch(checkpoint, before)) {
      return false;
    }
    const hash = sha256FileSync(fd, { maxBytes: checkpoint.size });
    const afterStat = fs.fstatSync(fd);
    const afterExact = fs.fstatSync(fd, { bigint: true });
    const after = {
      dev: String(afterExact.dev),
      ino: String(afterExact.ino),
      mtimeMs: afterStat.mtimeMs,
      size: afterStat.size,
    };
    return (
      legacyAuditRawCheckpointsMatch(before, after) &&
      hash.bytes === checkpoint.size &&
      hash.digest === checkpoint.contentHash
    );
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

export function detectLegacyAuditLogs(params: {
  stateDir: string;
  doctorOnlyStateMigrations?: boolean;
}): LegacyAuditLogsDetection {
  const logicalSources: Array<Pick<LegacyAuditLogSource, "kind" | "label" | "sourcePath">> = [
    {
      kind: "config",
      label: "config audit log",
      sourcePath: path.join(params.stateDir, "logs", "config-audit.jsonl"),
    },
    {
      kind: "system-agent",
      label: "system-agent audit log",
      sourcePath: path.join(params.stateDir, "audit", "system-agent.jsonl"),
    },
    {
      kind: "crestodian",
      label: "Crestodian audit log",
      sourcePath: path.join(params.stateDir, "audit", "crestodian.jsonl"),
    },
  ];
  if (params.doctorOnlyStateMigrations !== true) {
    return { sources: [], hasLegacy: false };
  }
  let checkpoints: LegacyAuditRawCheckpoint[] | undefined;
  const loadCheckpoints = () => {
    if (checkpoints) {
      return checkpoints;
    }
    try {
      checkpoints = openLegacyAuditRawCheckpointStore(params.stateDir)
        .entries()
        .map((entry) => entry.value);
    } catch {
      checkpoints = [];
    }
    return checkpoints;
  };
  const sources: LegacyAuditLogSource[] = [];
  for (const logical of logicalSources) {
    let directoryEntries: string[] = [];
    try {
      directoryEntries = fs.readdirSync(path.dirname(logical.sourcePath));
    } catch {}
    const baseName = path.basename(logical.sourcePath).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const rawArchivePattern = new RegExp(
      `^${baseName}\\.migrated(?:\\.([2-9]|[1-9][0-9]+))?\\.raw$`,
      "u",
    );
    const claimPattern = new RegExp(
      `^\\.${baseName}\\.doctor-importing(?:\\.([2-9]|[1-9][0-9]+))?$`,
      "u",
    );
    const generations = (pattern: RegExp) =>
      directoryEntries
        .flatMap((entry) => {
          const match = pattern.exec(entry);
          return match ? [{ entry, generation: BigInt(match[1] ?? "1") }] : [];
        })
        .toSorted(
          (left, right) =>
            (left.generation < right.generation
              ? -1
              : left.generation > right.generation
                ? 1
                : 0) || left.entry.localeCompare(right.entry),
        );
    for (const { entry } of generations(rawArchivePattern)) {
      const rawPath = path.join(path.dirname(logical.sourcePath), entry);
      const rawRelativePath = path.relative(path.resolve(params.stateDir), rawPath);
      const generationKey = legacyAuditSourceGenerationKey(rawRelativePath);
      const checkpoint = statLegacyAuditRawCheckpoint(rawPath);
      const hasRecoveryJournal =
        statLegacyAuditRawCheckpoint(`${rawPath}.doctor-scrub-restore`) !== undefined;
      if (
        !hasRecoveryJournal &&
        checkpoint &&
        loadCheckpoints().some(
          (candidate) =>
            candidate.generationKey === generationKey &&
            candidate.phase === "raw" &&
            candidate.recordCount === 0 &&
            legacyAuditRawCheckpointsMatch(candidate, checkpoint) &&
            legacyAuditRawCheckpointIsCurrent(rawPath, candidate),
        )
      ) {
        continue;
      }
      sources.push({
        ...logical,
        sourcePath: rawPath,
        logicalSourcePath: logical.sourcePath,
        storage: "raw-archive",
        sanitizedArchivePath: rawPath.slice(0, -".raw".length),
      });
    }
    for (const { entry, generation } of generations(claimPattern)) {
      const generationSuffix = generation === 1n ? "" : `.${generation}`;
      const sanitizedArchivePath = `${logical.sourcePath}.migrated${generationSuffix}`;
      sources.push({
        ...logical,
        sourcePath: path.join(path.dirname(logical.sourcePath), entry),
        logicalSourcePath: logical.sourcePath,
        storage: "claim",
        sanitizedArchivePath,
        rawArchivePath: `${sanitizedArchivePath}.raw`,
      });
    }
    if (fs.existsSync(logical.sourcePath)) {
      sources.push({
        ...logical,
        logicalSourcePath: logical.sourcePath,
        storage: "active",
      });
    }
  }
  return { sources, hasLegacy: sources.length > 0 };
}
