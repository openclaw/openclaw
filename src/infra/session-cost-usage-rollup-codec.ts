import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { SESSION_ARCHIVE_ZSTD_SUFFIX } from "../config/sessions/transcript-file-names.js";
import { sha256Hex } from "./crypto-digest.js";
import type { SessionUsageRollupData } from "./session-cost-usage-rollup.js";
import type { UsageCostTranscriptFile } from "./session-cost-usage.types.js";
import { resolveZstdCodec } from "./zstd-codec.js";

export const USAGE_COST_ROLLUP_VERSION = 13;
const USAGE_COST_ROLLUP_READ_VERSIONS: ReadonlySet<unknown> = new Set([
  USAGE_COST_ROLLUP_VERSION,
  14,
]);
const USAGE_COST_ROLLUP_FORMAT_VERSION = 1;
export const USAGE_COST_ROLLUP_SCOPE = "session-cost-usage-rollup-v3";
export const USAGE_COST_UNPRICED_FINGERPRINT = "unpriced";
const zstd = resolveZstdCodec();

export type UsageCostJsonlCheckpoint = {
  kind: "jsonl";
  parsedOffset: number;
  observedSize: number;
  observedMtimeMs: number;
  device: number;
  inode: number;
  anchorHash: string;
  archivePrefix?: string;
  undecodable?: 1;
};

export type UsageCostSqliteCheckpoint = {
  kind: "sqlite";
  generation?: string | null;
  rewriteUpdatedAtMs?: number;
  maxSeq: number;
  eventCount: number;
  size: number;
  mtimeMs: number;
  anchorHash: string;
  visibleLeafId?: string;
};

export type UsageCostRollupEntry = {
  version: number;
  pricingFingerprint: string;
  checkpoint: UsageCostJsonlCheckpoint | UsageCostSqliteCheckpoint;
  scannedAt: number;
  parsedRecords: number;
  countedRecords: number;
  includesTimedUsage?: true;
  rollup: SessionUsageRollupData;
};

export type UsageCostRollupEnvelope = Omit<UsageCostRollupEntry, "rollup"> & {
  format: typeof USAGE_COST_ROLLUP_FORMAT_VERSION;
  projection?: {
    version: 3;
    dates: string[];
    canonicalNumbers: boolean;
  };
  body: {
    encoding: "identity" | "zstd";
    bytes: number;
    storedBytes: number;
    utf16Length: number;
    sha256: string;
  };
};

export type UsageCostRollupFacts = Pick<
  UsageCostRollupEnvelope,
  "pricingFingerprint" | "checkpoint" | "scannedAt" | "includesTimedUsage"
> & {
  lastUserTimestamp?: number | null;
};

export const USAGE_COST_ROLLUP_FACTS_PREFIXES = [
  `{"version":${USAGE_COST_ROLLUP_VERSION},"format":${USAGE_COST_ROLLUP_FORMAT_VERSION},`,
  `{"version":14,"format":${USAGE_COST_ROLLUP_FORMAT_VERSION},`,
] as const;

export function encodeUsageCostRollupFacts(entry: UsageCostRollupEntry, updatedAt: number): string {
  return JSON.stringify({
    version: USAGE_COST_ROLLUP_VERSION,
    format: USAGE_COST_ROLLUP_FORMAT_VERSION,
    updatedAt,
    pricingFingerprint: entry.pricingFingerprint,
    checkpoint: entry.checkpoint,
    scannedAt: entry.scannedAt,
    ...(entry.includesTimedUsage ? { includesTimedUsage: true } : {}),
    lastUserTimestamp: entry.rollup.lastUserTimestamp ?? null,
  });
}

export function decodeUsageCostRollupFacts(
  text: string | null,
  updatedAt: number,
  pricingFingerprint: string,
): UsageCostRollupFacts | undefined {
  const facts = parseUsageCostRollupFacts(text, updatedAt);
  return facts &&
    (facts.pricingFingerprint === pricingFingerprint ||
      facts.pricingFingerprint === USAGE_COST_UNPRICED_FINGERPRINT)
    ? facts
    : undefined;
}

export function usageCostRollupFactColumns(
  text: string | null,
  updatedAt: number,
):
  | {
      checkpointMtimeMs: number | null;
      checkpointGeneration: string | null;
      appliedSeq: number | null;
      timed: number;
      scannedAt: number;
    }
  | undefined {
  const facts = parseUsageCostRollupFacts(text, updatedAt);
  if (!facts) {
    return undefined;
  }
  const { checkpoint } = facts;
  return {
    checkpointMtimeMs: checkpoint.kind === "sqlite" ? checkpoint.mtimeMs : null,
    checkpointGeneration: checkpoint.kind === "sqlite" ? (checkpoint.generation ?? null) : null,
    appliedSeq: checkpoint.kind === "sqlite" ? checkpoint.maxSeq : null,
    timed: facts.includesTimedUsage ? 1 : 0,
    scannedAt: facts.scannedAt,
  };
}

function parseUsageCostRollupFacts(
  text: string | null,
  updatedAt: number,
): UsageCostRollupFacts | undefined {
  if (text === null) {
    return undefined;
  }
  try {
    const record: unknown = JSON.parse(text);
    if (
      !isRecord(record) ||
      !USAGE_COST_ROLLUP_READ_VERSIONS.has(record.version) ||
      record.format !== USAGE_COST_ROLLUP_FORMAT_VERSION ||
      record.updatedAt !== updatedAt ||
      typeof record.pricingFingerprint !== "string" ||
      !isRecord(record.checkpoint) ||
      (record.checkpoint.kind !== "jsonl" && record.checkpoint.kind !== "sqlite") ||
      typeof record.scannedAt !== "number" ||
      (record.includesTimedUsage !== undefined && record.includesTimedUsage !== true) ||
      (record.lastUserTimestamp !== undefined &&
        record.lastUserTimestamp !== null &&
        typeof record.lastUserTimestamp !== "number")
    ) {
      return undefined;
    }
    // SAFETY: The producer above owns the checkpoint shape; the reader validates the envelope.
    return record as UsageCostRollupFacts;
  } catch {
    return undefined;
  }
}

export function encodeUsageCostRollup(entry: UsageCostRollupEntry): {
  valueJson: string;
  blob: Uint8Array<ArrayBuffer>;
} {
  const json = JSON.stringify(entry.rollup);
  const raw = Buffer.from(json, "utf8");
  const compressed = raw.byteLength >= 1024 ? zstd.compress(raw, 1) : undefined;
  const useCompressed = compressed !== undefined && compressed.byteLength < raw.byteLength;
  const bytes = useCompressed ? compressed : raw;
  const envelope: UsageCostRollupEnvelope = {
    version: entry.version,
    pricingFingerprint: entry.pricingFingerprint,
    checkpoint: entry.checkpoint,
    scannedAt: entry.scannedAt,
    parsedRecords: entry.parsedRecords,
    countedRecords: entry.countedRecords,
    includesTimedUsage: entry.includesTimedUsage,
    format: USAGE_COST_ROLLUP_FORMAT_VERSION,
    body: {
      encoding: useCompressed ? "zstd" : "identity",
      bytes: raw.byteLength,
      storedBytes: bytes.byteLength,
      utf16Length: json.length,
      sha256: sha256Hex(raw),
    },
  };
  return { valueJson: JSON.stringify(envelope), blob: Uint8Array.from(bytes) };
}

export type UsageCostFreshnessCheckpoint =
  | Pick<
      UsageCostJsonlCheckpoint,
      "kind" | "observedSize" | "observedMtimeMs" | "device" | "inode" | "undecodable"
    >
  | Pick<
      UsageCostSqliteCheckpoint,
      "kind" | "maxSeq" | "eventCount" | "size" | "mtimeMs" | "generation" | "rewriteUpdatedAtMs"
    >;

export function readUsageCostDeferredMetadata(
  envelope: Pick<UsageCostRollupEnvelope, "checkpoint" | "scannedAt">,
):
  | {
      checkpoint: UsageCostFreshnessCheckpoint;
      scannedAt: number;
      sqliteGenerationHash?: string;
    }
  | undefined {
  const source = envelope.checkpoint;
  const checkpoint: UsageCostFreshnessCheckpoint =
    source.kind === "jsonl"
      ? {
          kind: source.kind,
          observedSize: source.observedSize,
          observedMtimeMs: source.observedMtimeMs,
          device: source.device,
          inode: source.inode,
          ...(source.undecodable ? { undecodable: source.undecodable } : {}),
        }
      : {
          kind: source.kind,
          maxSeq: source.maxSeq,
          eventCount: source.eventCount,
          size: source.size,
          mtimeMs: source.mtimeMs,
        };
  if (
    Object.entries(checkpoint).every(
      ([key, value]) => key === "kind" || (typeof value === "number" && Number.isFinite(value)),
    ) &&
    Number.isFinite(envelope.scannedAt)
  ) {
    return {
      checkpoint,
      scannedAt: envelope.scannedAt,
      ...(source.kind === "sqlite"
        ? { sqliteGenerationHash: sha256Hex(JSON.stringify(source.generation ?? null)) }
        : {}),
    };
  }
  return undefined;
}

export function decodeUsageCostRollupEnvelope(
  valueJson: string,
  pricingFingerprint?: string,
): UsageCostRollupEnvelope | undefined {
  try {
    const record: unknown = JSON.parse(valueJson);
    if (!isRecord(record)) {
      return undefined;
    }
    if (
      !USAGE_COST_ROLLUP_READ_VERSIONS.has(record.version) ||
      record.format !== USAGE_COST_ROLLUP_FORMAT_VERSION ||
      typeof record.pricingFingerprint !== "string" ||
      (pricingFingerprint !== undefined &&
        record.pricingFingerprint !== pricingFingerprint &&
        record.pricingFingerprint !== USAGE_COST_UNPRICED_FINGERPRINT) ||
      !isRecord(record.checkpoint) ||
      (record.checkpoint.kind !== "jsonl" && record.checkpoint.kind !== "sqlite") ||
      typeof record.scannedAt !== "number" ||
      typeof record.parsedRecords !== "number" ||
      typeof record.countedRecords !== "number" ||
      (record.includesTimedUsage !== undefined && record.includesTimedUsage !== true) ||
      !isRecord(record.body) ||
      (record.body.encoding !== "identity" && record.body.encoding !== "zstd") ||
      typeof record.body.bytes !== "number" ||
      !Number.isSafeInteger(record.body.bytes) ||
      record.body.bytes <= 0 ||
      typeof record.body.storedBytes !== "number" ||
      !Number.isSafeInteger(record.body.storedBytes) ||
      record.body.storedBytes <= 0 ||
      typeof record.body.utf16Length !== "number" ||
      !Number.isSafeInteger(record.body.utf16Length) ||
      record.body.utf16Length <= 0 ||
      record.body.bytes < record.body.utf16Length ||
      record.body.bytes > 3 * record.body.utf16Length ||
      (record.body.encoding === "identity"
        ? record.body.bytes !== record.body.storedBytes
        : record.body.bytes <= record.body.storedBytes) ||
      typeof record.body.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(record.body.sha256)
    ) {
      return undefined;
    }
    if (
      record.projection !== undefined &&
      (!isRecord(record.projection) ||
        record.projection.version !== 3 ||
        !Array.isArray(record.projection.dates) ||
        !record.projection.dates.every(
          (date) => typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date),
        ) ||
        typeof record.projection.canonicalNumbers !== "boolean")
    ) {
      return undefined;
    }
    // SAFETY: The current producer owns nested shapes; the reader validates the persisted envelope.
    return record as UsageCostRollupEnvelope;
  } catch {
    return undefined;
  }
}

export function decodeUsageCostRollup(
  valueJson: string,
  pricingFingerprint: string,
  blob: Uint8Array | null,
): UsageCostRollupEntry | undefined;
export function decodeUsageCostRollup(
  valueJson: string,
  pricingFingerprint: string,
  blob: Uint8Array | null,
  budget: { remainingBytes: number },
): UsageCostRollupEntry | null | undefined;
export function decodeUsageCostRollup(
  valueJson: string,
  pricingFingerprint: string,
  blob: Uint8Array | null,
  budget?: { remainingBytes: number },
): UsageCostRollupEntry | null | undefined {
  const envelope = decodeUsageCostRollupEnvelope(valueJson, pricingFingerprint);
  if (!envelope || !blob || blob.byteLength !== envelope.body.storedBytes) {
    return undefined;
  }
  if (budget) {
    if (envelope.body.bytes > budget.remainingBytes) {
      return null;
    }
    budget.remainingBytes -= envelope.body.bytes;
  }
  try {
    const raw =
      envelope.body.encoding === "zstd"
        ? zstd.decompress(blob, envelope.body.bytes)
        : Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
    if (raw.byteLength !== envelope.body.bytes || sha256Hex(raw) !== envelope.body.sha256) {
      return undefined;
    }
    const json = raw.toString("utf8");
    if (json.length !== envelope.body.utf16Length) {
      return undefined;
    }
    const rollup: unknown = JSON.parse(json);
    if (!isRecord(rollup) || !isRecord(rollup.buckets) || !isRecord(rollup.untimestamped)) {
      return undefined;
    }
    const { format: _format, body: _body, ...metadata } = envelope;
    // SAFETY: Hash-checked JSON was serialized by this cache owner; nested bucket semantics are versioned.
    return { ...metadata, rollup: rollup as SessionUsageRollupData };
  } catch {
    return undefined;
  }
}

export function matchesUsageJsonlCheckpoint(
  checkpoint: Extract<UsageCostFreshnessCheckpoint, { kind: "jsonl" }>,
  file: UsageCostTranscriptFile,
): boolean {
  return (
    file.kind === "jsonl" &&
    checkpoint.observedSize === file.size &&
    checkpoint.observedMtimeMs === file.mtimeMs &&
    checkpoint.device === file.device &&
    checkpoint.inode === file.inode
  );
}

export function isUsageCostRollupFresh(params: {
  checkpoint: UsageCostFreshnessCheckpoint | undefined;
  file: UsageCostTranscriptFile;
}): boolean {
  const { checkpoint } = params;
  if (!checkpoint || checkpoint.kind !== params.file.kind) {
    return false;
  }
  if (checkpoint.kind === "jsonl") {
    return (
      !checkpoint.undecodable &&
      !(params.file.size === 0 && params.file.sourcePath.endsWith(SESSION_ARCHIVE_ZSTD_SUFFIX)) &&
      matchesUsageJsonlCheckpoint(checkpoint, params.file)
    );
  }
  return (
    checkpoint.size === params.file.size &&
    checkpoint.mtimeMs === params.file.mtimeMs &&
    checkpoint.eventCount === params.file.eventCount &&
    checkpoint.maxSeq === params.file.maxSeq &&
    (checkpoint.generation === undefined ||
      params.file.generation === undefined ||
      checkpoint.generation === params.file.generation) &&
    (checkpoint.rewriteUpdatedAtMs === undefined ||
      params.file.rewriteUpdatedAtMs === undefined ||
      checkpoint.rewriteUpdatedAtMs === params.file.rewriteUpdatedAtMs)
  );
}

export function canUseUsageCostRollupForPartial(params: {
  checkpoint: UsageCostRollupEntry["checkpoint"] | undefined;
  file: UsageCostTranscriptFile;
}): boolean {
  const checkpoint = params.checkpoint;
  if (!checkpoint || checkpoint.kind !== params.file.kind) {
    return false;
  }
  if (checkpoint.kind === "jsonl") {
    return (
      checkpoint.parsedOffset <= params.file.size &&
      checkpoint.device === params.file.device &&
      checkpoint.inode === params.file.inode
    );
  }
  return checkpoint.maxSeq <= (params.file.maxSeq ?? 0);
}
