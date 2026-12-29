import {
  normalizeLowercaseStringOrEmpty,
  normalizeStringifiedOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { parseByteSize } from "../../cli/parse-bytes.js";
import { parseDurationMs } from "../../cli/parse-duration.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { parseSessionDeliveryRoute } from "../../routing/session-key.js";
import {
  isCronRunSessionKey,
  isCronSessionKey,
  parseAgentSessionKey,
  parseThreadSessionSuffix,
} from "../../sessions/session-key-utils.js";
import { sessionDeliveryOrigin } from "../../utils/delivery-context.read.js";
import type { SessionMaintenanceConfig, SessionMaintenanceMode } from "../types.base.js";
import { isPinnableSessionEntry } from "./session-pin-policy.js";
import {
  getSessionMaintenanceActivityAt,
  isGatewayModelRunSessionKey,
  isRecentSessionMaintenanceEntry,
  isSyntheticSessionMaintenanceKey,
} from "./store-maintenance-activity.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

const log = createSubsystemLogger("sessions/store");

const DEFAULT_SESSION_PRUNE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_DASHBOARD_ARCHIVE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MODEL_RUN_PRUNE_AFTER_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SESSION_MAX_ENTRIES = 5000;
const DEFAULT_SESSION_MAINTENANCE_MODE: SessionMaintenanceMode = "enforce";
const DEFAULT_SESSION_DISK_BUDGET_HIGH_WATER_RATIO = 0.8;
const DEFAULT_SESSION_MAX_DISK_BYTES = 10 * 1024 * 1024 * 1024;
const STRICT_ENTRY_MAINTENANCE_MAX_ENTRIES = 49;
const MIN_BATCHED_ENTRY_MAINTENANCE_SLACK = 25;
const BATCHED_ENTRY_MAINTENANCE_SLACK_RATIO = 0.1;

export type ResolvedSessionMaintenanceConfig = {
  mode: SessionMaintenanceMode;
  pruneAfterMs: number;
  archiveDashboardAfterMs: number | null;
  maxEntries: number;
  modelRunPruneAfterMs: number;
  preserveRecentMs?: number | null;
  resetArchiveRetentionMs: number | null;
  maxDiskBytes: number | null;
  highWaterBytes: number | null;
};

export type ResolvedSessionMaintenanceConfigInput = Omit<
  ResolvedSessionMaintenanceConfig,
  "archiveDashboardAfterMs" | "modelRunPruneAfterMs"
> &
  Partial<
    Pick<ResolvedSessionMaintenanceConfig, "archiveDashboardAfterMs" | "modelRunPruneAfterMs">
  >;

function resolveMaintenanceDuration(raw: unknown, fallback: number): number;
function resolveMaintenanceDuration(raw: unknown, fallback: null): number | null;
function resolveMaintenanceDuration(raw: unknown, fallback: number | null): number | null {
  const normalized = normalizeStringifiedOptionalString(raw);
  if (!normalized) {
    return fallback;
  }
  try {
    return parseDurationMs(normalized, { defaultUnit: "d" });
  } catch {
    return fallback;
  }
}

function resolveArchiveDashboardAfterMs(maintenance?: SessionMaintenanceConfig): number | null {
  const raw = maintenance?.archiveDashboardAfter;
  if (raw === false || raw === 0) {
    return null;
  }
  const parsed = resolveMaintenanceDuration(raw, DEFAULT_DASHBOARD_ARCHIVE_AFTER_MS);
  return parsed > 0 ? parsed : null;
}

function resolveMaxDiskBytes(maintenance?: SessionMaintenanceConfig): number | null {
  const raw = maintenance?.maxDiskBytes;
  if (raw === false) {
    return null;
  }
  const normalized = normalizeStringifiedOptionalString(raw);
  if (!normalized) {
    return DEFAULT_SESSION_MAX_DISK_BYTES;
  }
  try {
    const bytes = parseByteSize(normalized);
    if (bytes <= 0) {
      return null;
    }
    return bytes;
  } catch {
    return null;
  }
}

function resolveHighWaterBytes(
  maintenance: SessionMaintenanceConfig | undefined,
  maxDiskBytes: number | null,
): number | null {
  if (maxDiskBytes == null) {
    return null;
  }
  const defaultHighWaterBytes = Math.max(
    1,
    Math.min(maxDiskBytes, Math.floor(maxDiskBytes * DEFAULT_SESSION_DISK_BUDGET_HIGH_WATER_RATIO)),
  );
  const raw = maintenance?.highWaterBytes;
  const normalized = normalizeStringifiedOptionalString(raw);
  if (!normalized) {
    return defaultHighWaterBytes;
  }
  try {
    const parsed = parseByteSize(normalized);
    return parsed > 0 ? Math.min(parsed, maxDiskBytes) : defaultHighWaterBytes;
  } catch {
    return defaultHighWaterBytes;
  }
}

export function resolveSessionColdStorageConfig(maintenance?: SessionMaintenanceConfig) {
  return {
    enabled: maintenance?.coldStorage?.enabled ?? true,
    afterDays: maintenance?.coldStorage?.afterDays ?? 30,
    detachArchivedAfterDays: maintenance?.coldStorage?.detachArchivedAfterDays,
  };
}

export function resolveMaintenanceConfigFromInput(
  maintenance?: SessionMaintenanceConfig,
): ResolvedSessionMaintenanceConfig {
  const maxDiskBytes = resolveMaxDiskBytes(maintenance);
  return {
    mode: maintenance?.mode ?? DEFAULT_SESSION_MAINTENANCE_MODE,
    pruneAfterMs: resolveMaintenanceDuration(
      maintenance?.pruneAfter,
      DEFAULT_SESSION_PRUNE_AFTER_MS,
    ),
    archiveDashboardAfterMs: resolveArchiveDashboardAfterMs(maintenance),
    maxEntries: maintenance?.maxEntries ?? DEFAULT_SESSION_MAX_ENTRIES,
    modelRunPruneAfterMs: DEFAULT_MODEL_RUN_PRUNE_AFTER_MS,
    preserveRecentMs: resolveMaintenanceDuration(maintenance?.preserveRecent, null),
    resetArchiveRetentionMs: resolveMaintenanceDuration(maintenance?.resetArchiveRetention, null),
    maxDiskBytes,
    highWaterBytes: resolveHighWaterBytes(maintenance, maxDiskBytes),
  };
}

export function normalizeResolvedMaintenanceConfigInput(
  maintenance: ResolvedSessionMaintenanceConfigInput,
): ResolvedSessionMaintenanceConfig {
  return {
    ...maintenance,
    archiveDashboardAfterMs:
      maintenance.archiveDashboardAfterMs === undefined
        ? DEFAULT_DASHBOARD_ARCHIVE_AFTER_MS
        : maintenance.archiveDashboardAfterMs,
    modelRunPruneAfterMs: maintenance.modelRunPruneAfterMs ?? DEFAULT_MODEL_RUN_PRUNE_AFTER_MS,
    preserveRecentMs: maintenance.preserveRecentMs ?? null,
  };
}

function resolveSessionEntryMaintenanceHighWater(maxEntries: number): number {
  if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
    return 1;
  }
  if (maxEntries <= STRICT_ENTRY_MAINTENANCE_MAX_ENTRIES) {
    return maxEntries + 1;
  }
  const slack = Math.max(
    MIN_BATCHED_ENTRY_MAINTENANCE_SLACK,
    Math.ceil(maxEntries * BATCHED_ENTRY_MAINTENANCE_SLACK_RATIO),
  );
  return maxEntries + slack;
}

export function shouldRunSessionEntryMaintenance(params: {
  entryCount: number;
  maxEntries: number;
  force?: boolean;
}): boolean {
  if (params.force) {
    return true;
  }
  return params.entryCount >= resolveSessionEntryMaintenanceHighWater(params.maxEntries);
}

export function shouldRunModelRunPrune(params: {
  maintenance: Pick<ResolvedSessionMaintenanceConfig, "maxEntries">;
  entryCount: number;
  force?: boolean;
}): boolean {
  if (params.force) {
    return params.entryCount > params.maintenance.maxEntries;
  }
  return shouldRunSessionEntryMaintenance({
    entryCount: params.entryCount,
    maxEntries: params.maintenance.maxEntries,
  });
}

export function getSessionPruneActivityAt(
  key: string,
  entry: Parameters<typeof getSessionMaintenanceActivityAt>[0],
): number {
  return isCronSessionKey(key) && !isCronRunSessionKey(key)
    ? getSessionMaintenanceActivityAt(entry)
    : (entry?.updatedAt ?? 0);
}

export function pruneStaleEntries(
  store: Record<string, SessionEntry>,
  overrideMaxAgeMs?: number,
  opts: {
    log?: boolean;
    nowMs?: number;
    onPruned?: (params: { key: string; entry: SessionEntry }) => void;
    onArchived?: (params: { key: string; entry: SessionEntry }) => void;
    deferArchiving?: boolean;
    preserveKeys?: ReadonlySet<string>;
    preserveRecentMs?: number | null;
  } = {},
): number {
  const maxAgeMs = overrideMaxAgeMs ?? resolveMaintenanceConfigFromInput().pruneAfterMs;
  if (maxAgeMs <= 0) {
    return 0;
  }
  const now = opts.nowMs ?? Date.now();
  const cutoffMs = now - maxAgeMs;
  let pruned = 0;
  for (const [key, entry] of Object.entries(store)) {
    if (shouldPreserveMaintenanceEntry({ key, entry, ...opts })) {
      continue;
    }
    if (entry?.updatedAt != null && getSessionPruneActivityAt(key, entry) < cutoffMs) {
      if (isSyntheticSessionMaintenanceKey(key)) {
        opts.onPruned?.({ key, entry });
        delete store[key];
        pruned++;
      } else {
        entry.archivedAt = now;
        delete entry.archivedBy;
        entry.archiveReason = "age-retention";
        opts.onArchived?.({ key, entry });
      }
    }
  }
  if (pruned > 0 && opts.log !== false) {
    log.info("pruned stale session entries", { pruned, maxAgeMs });
  }
  return pruned;
}

export function pruneStaleModelRunEntries(
  store: Record<string, SessionEntry>,
  overrideMaxAgeMs?: number | null,
  opts: {
    log?: boolean;
    nowMs?: number;
    onPruned?: (params: { key: string; entry: SessionEntry }) => void;
    preserveKeys?: ReadonlySet<string>;
    preserveRecentMs?: number | null;
  } = {},
): number {
  if (overrideMaxAgeMs == null || overrideMaxAgeMs <= 0) {
    return 0;
  }
  const cutoffMs = (opts.nowMs ?? Date.now()) - overrideMaxAgeMs;
  let pruned = 0;
  for (const [key, entry] of Object.entries(store)) {
    if (shouldPreserveMaintenanceEntry({ key, entry, ...opts })) {
      continue;
    }
    if (!isGatewayModelRunSessionKey(key)) {
      continue;
    }
    if (entry?.updatedAt != null && entry.updatedAt < cutoffMs) {
      opts.onPruned?.({ key, entry });
      delete store[key];
      pruned++;
    }
  }
  if (pruned > 0 && opts.log !== false) {
    log.info("pruned stale gateway model-run session entries", {
      pruned,
      maxAgeMs: overrideMaxAgeMs,
    });
  }
  return pruned;
}

const DEFAULT_QUOTA_SUSPENSION_TTL_MS = 30 * 60 * 1000;

export function resolveQuotaSuspensionEntryMaintenance(params: {
  entry: SessionEntry;
  now: number;
}): Partial<SessionEntry> | null {
  const suspension = params.entry.quotaSuspension;
  if (!suspension) {
    return null;
  }
  const ttlMs = DEFAULT_QUOTA_SUSPENSION_TTL_MS;
  const resumeAtMs = suspension.expectedResumeBy ?? suspension.suspendedAt + ttlMs;
  const cleanupAtMs = resumeAtMs + ttlMs;
  if (params.now >= cleanupAtMs) {
    return { quotaSuspension: undefined };
  }
  if (suspension.state === "suspended" && params.now >= resumeAtMs) {
    return { quotaSuspension: { ...suspension, state: "resuming" } };
  }
  return null;
}

export function archiveStaleDashboardEntries(
  store: Record<string, SessionEntry>,
  archiveAfterMs: number | null,
  opts: {
    log?: boolean;
    nowMs?: number;
    onArchived?: (params: { key: string; entry: SessionEntry }) => void;
    deferArchiving?: boolean;
    preserveKeys?: ReadonlySet<string>;
    preserveRecentMs?: number | null;
  } = {},
): number {
  if (archiveAfterMs == null || archiveAfterMs <= 0) {
    return 0;
  }
  const now = opts.nowMs ?? Date.now();
  const cutoffMs = now - archiveAfterMs;
  let archived = 0;
  for (const [key, entry] of Object.entries(store)) {
    const parsed = parseAgentSessionKey(key);
    if (
      !parsed?.rest.startsWith("dashboard:") ||
      shouldPreserveMaintenanceEntry({ key, entry, ...opts })
    ) {
      continue;
    }
    const activityAt = getSessionMaintenanceActivityAt(entry);
    if (activityAt <= 0 || activityAt >= cutoffMs) {
      continue;
    }
    entry.archivedAt = now;
    delete entry.archivedBy;
    entry.archiveReason = "stale-dashboard";
    opts.onArchived?.({ key, entry });
    archived += 1;
  }
  if (archived > 0 && opts.log !== false) {
    log.info("archived stale dashboard session entries", { archived, archiveAfterMs });
  }
  return archived;
}

function isProtectedExternalConversationSessionKey(sessionKey: string): boolean {
  const parsed = parseAgentSessionKey(sessionKey);
  const rest = normalizeLowercaseStringOrEmpty(parsed?.rest ?? sessionKey);
  return (
    parseSessionDeliveryRoute(sessionKey) !== null ||
    /^direct:.+$/.test(rest) ||
    /^[^:]+:(?:group|channel):.+$/.test(rest) ||
    /^telegram:(?:direct|dm):.+:topic:[^:]+$/.test(rest)
  );
}

function isPrimarySessionMaintenanceKey(sessionKey: string): boolean {
  if (normalizeLowercaseStringOrEmpty(sessionKey) === "global") {
    return true;
  }
  return parseAgentSessionKey(sessionKey)?.rest === "main";
}

function isProtectedSessionMaintenanceEntry(
  sessionKey: string,
  entry: SessionEntry | undefined,
): boolean {
  if (isSyntheticSessionMaintenanceKey(sessionKey)) {
    return false;
  }
  if (isPrimarySessionMaintenanceKey(sessionKey)) {
    return true;
  }
  if (parseThreadSessionSuffix(sessionKey).threadId) {
    return true;
  }
  if (
    entry?.delivery?.kind === "external" ||
    isProtectedExternalConversationSessionKey(sessionKey)
  ) {
    return true;
  }
  const chatType = normalizeLowercaseStringOrEmpty(
    entry?.chatType ?? sessionDeliveryOrigin(entry)?.chatType,
  );
  return chatType === "group" || chatType === "channel" || chatType === "thread";
}

type SessionMaintenanceEntryParams = {
  key: string;
  entry: SessionEntry | undefined;
  deferArchiving?: boolean;
  preserveKeys?: ReadonlySet<string>;
  preserveRecentMs?: number | null;
  nowMs?: number;
};

function shouldPreserveNonArchivedMaintenanceEntry(params: SessionMaintenanceEntryParams): boolean {
  if (params.entry?.pinnedAt !== undefined && isPinnableSessionEntry(params.key, params.entry)) {
    return true;
  }
  return (
    params.entry?.resumeAfterRestart !== undefined ||
    params.entry?.pendingFinalDelivery?.kind === "transport-only" ||
    params.entry?.modelSelectionLocked === true ||
    params.preserveKeys?.has(params.key) === true ||
    isRecentSessionMaintenanceEntry(params) ||
    isProtectedSessionMaintenanceEntry(params.key, params.entry)
  );
}

export function shouldPreserveMaintenanceEntry(params: SessionMaintenanceEntryParams): boolean {
  return (
    params.entry?.archivedAt !== undefined ||
    (params.deferArchiving === true && !isSyntheticSessionMaintenanceKey(params.key)) ||
    shouldPreserveNonArchivedMaintenanceEntry(params)
  );
}

export function isSessionEntryDiskBudgetEvictable(
  params: SessionMaintenanceEntryParams,
): params is { key: string; entry: SessionEntry } {
  return (
    params.entry?.archivedAt !== undefined &&
    params.entry.archiveReason === "active-session-cap" &&
    !shouldPreserveNonArchivedMaintenanceEntry(params)
  );
}

function selectSessionEntryCapVictims(
  store: Record<string, SessionEntry>,
  maxEntries: number,
  preserveKeys?: ReadonlySet<string>,
  preserveRecentMs?: number | null,
  nowMs?: number,
  deferArchiving?: boolean,
): string[] {
  const keys = Object.keys(store).filter((key) => store[key]?.archivedAt === undefined);
  const overflow = keys.length - Math.max(0, maxEntries);
  if (overflow <= 0) {
    return [];
  }

  const eligibleKeys = keys.filter(
    (key) =>
      !shouldPreserveMaintenanceEntry({
        key,
        entry: store[key],
        preserveKeys,
        preserveRecentMs,
        nowMs,
        deferArchiving,
      }),
  );
  return eligibleKeys
    .toReversed()
    .toSorted(
      (a, b) =>
        getSessionMaintenanceActivityAt(store[a]) - getSessionMaintenanceActivityAt(store[b]),
    )
    .slice(0, overflow);
}

export function capEntryCount(
  store: Record<string, SessionEntry>,
  maxEntries: number,
  opts: {
    log?: boolean;
    nowMs?: number;
    onArchived?: (params: { key: string; entry: SessionEntry }) => void;
    onRemoved?: (params: { key: string; entry: SessionEntry }) => void;
    deferArchiving?: boolean;
    preserveKeys?: ReadonlySet<string>;
    preserveRecentMs?: number | null;
  } = {},
): number {
  const victims = selectSessionEntryCapVictims(
    store,
    maxEntries,
    opts.preserveKeys,
    opts.preserveRecentMs,
    opts.nowMs,
    opts.deferArchiving,
  );
  if (victims.length === 0) {
    return 0;
  }
  const now = opts.nowMs ?? Date.now();
  let archived = 0;
  let removed = 0;
  for (const key of victims) {
    const entry = store[key];
    if (!entry) {
      continue;
    }
    if (isSyntheticSessionMaintenanceKey(key)) {
      opts.onRemoved?.({ key, entry });
      delete store[key];
      removed += 1;
    } else {
      entry.archivedAt = now;
      delete entry.archivedBy;
      entry.archiveReason = "active-session-cap";
      opts.onArchived?.({ key, entry });
      archived += 1;
    }
  }
  if (opts.log !== false) {
    log.info("capped unarchived session entry count", { archived, removed, maxEntries });
  }
  return archived + removed;
}

export function countUnarchivedSessionEntries(store: Record<string, SessionEntry>): number {
  return Object.values(store).reduce(
    (count, entry) => count + (entry.archivedAt === undefined ? 1 : 0),
    0,
  );
}
