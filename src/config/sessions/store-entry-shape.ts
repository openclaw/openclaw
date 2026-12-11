import { asNonNegativeFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  normalizeSessionColorValue,
  normalizeSessionIconValue,
} from "../../../packages/gateway-protocol/src/session-agent-status.js";
import { exactToolAllowlist } from "../../agents/tool-policy-shared.js";
import { ordinaryRuntimeToolList } from "../../shared/runtime-tool-allowlist.js";
import { SessionStoreMigrationRequiredError } from "./migration-required.js";
import { hasLegacySessionEntryState } from "./session-entry-state-format.js";
import { assertSupportedSessionStoreEntry } from "./supported-session-store.js";
import type { PendingTranscriptRepairState, SessionEntry } from "./types.js";

function normalizeSessionEntryArchiveReason(
  value: unknown,
): SessionEntry["archiveReason"] | undefined {
  return value === "manual" ||
    value === "active-session-cap" ||
    value === "age-retention" ||
    value === "stale-dashboard" ||
    value === "restart-recovery"
    ? value
    : undefined;
}

export function normalizeOptionalTimestamp(value: unknown): number | undefined {
  return value === undefined ? undefined : (asNonNegativeFiniteNumber(value) ?? 0);
}

/** Removes retired and projected fields before a session entry is persisted or returned. */
export function projectCanonicalSessionEntryShape(
  value: Partial<
    Record<
      | keyof SessionEntry
      | "sessionFile"
      | "transcriptPath"
      | "conversationLink"
      | "mainRestartRecovery"
      | "skillLibraryAuthoringPresentation"
      | "resumeAfterRestart"
      | "titleRefinement"
      | "owner"
      | "participants"
      | "participantCount",
      unknown
    >
  >,
): SessionEntry {
  assertSupportedSessionStoreEntry(value);
  if (hasLegacySessionEntryState(value)) {
    throw new SessionStoreMigrationRequiredError(
      "Legacy session entry state requires migration; stop the Gateway and run openclaw doctor --fix.",
    );
  }
  const {
    sessionFile: _retiredSessionFile,
    transcriptPath: _retiredTranscriptPath,
    conversationLink: _retiredConversationLink,
    titleRefinement: _retiredTitleRefinement,
    owner: _projectedOwner,
    participants: _projectedParticipants,
    participantCount: _projectedParticipantCount,
    ...canonicalValue
  } = value;
  const marker = canonicalValue.cronRunContinuation;
  if (isRecord(marker) && Object.hasOwn(marker, "exactToolGrant")) {
    throw new Error("Invalid stored cron continuation grant");
  }
  if (isRecord(marker) && isRecord(marker.exact)) {
    const { toolsAllow } = marker.exact;
    if (!isStringArray(toolsAllow)) {
      throw new Error("Invalid exact tool list on stored cron continuation");
    }
    canonicalValue.cronRunContinuation = {
      ...marker.exact,
      lifecycleRevision: marker.lifecycleRevision,
      toolsAllow: exactToolAllowlist(toolsAllow),
    };
  } else if (isRecord(marker) && isStringArray(marker.toolsAllow)) {
    const toolsAllow = ordinaryRuntimeToolList(marker.toolsAllow);
    if (toolsAllow !== marker.toolsAllow) {
      canonicalValue.cronRunContinuation = { ...marker, toolsAllow };
    }
  }
  // Keep only the cycle for startup's upgrade bridge; never restore execution snapshots.
  // Remove once stable includes the graceful-restart redesign (#185730).
  const recovery = canonicalValue.mainRestartRecovery;
  if (
    isRecord(recovery) &&
    typeof recovery.cycleId === "string" &&
    recovery.cycleId.length > 0 &&
    !recovery.tombstone
  ) {
    canonicalValue.mainRestartRecovery = { cycleId: recovery.cycleId };
  } else {
    delete canonicalValue.mainRestartRecovery;
  }
  // Retired execution-recovery metadata is inert on existing installs.
  for (const key of Object.keys(canonicalValue)) {
    if (
      key === "pendingExecNotifications" ||
      key === "subagentRecovery" ||
      key.startsWith("restartRecovery")
    ) {
      Reflect.deleteProperty(canonicalValue, key);
    }
  }
  const setOptionalField = (key: keyof typeof canonicalValue, normalized: unknown) => {
    if (normalized) {
      canonicalValue[key] = normalized;
    } else {
      delete canonicalValue[key];
    }
  };
  setOptionalField(
    "clientCapabilities",
    Array.isArray(canonicalValue.clientCapabilities)
      ? [
          ...new Set(
            canonicalValue.clientCapabilities.filter(
              (cap): cap is string => typeof cap === "string",
            ),
          ),
        ].toSorted()
      : undefined,
  );
  const presentation = canonicalValue.skillLibraryAuthoringPresentation;
  setOptionalField(
    "skillLibraryAuthoringPresentation",
    isRecord(presentation) &&
      typeof presentation.sessionId === "string" &&
      presentation.sessionId === canonicalValue.sessionId &&
      (typeof presentation.lifecycleRevision === "string" ||
        presentation.lifecycleRevision === null) &&
      presentation.lifecycleRevision === (canonicalValue.lifecycleRevision ?? null) &&
      (presentation.defaultTarget === "workspace" || presentation.defaultTarget === "personal") &&
      typeof presentation.multipleProfiles === "boolean"
      ? {
          sessionId: presentation.sessionId,
          lifecycleRevision: presentation.lifecycleRevision,
          defaultTarget: presentation.defaultTarget,
          multipleProfiles: presentation.multipleProfiles,
        }
      : undefined,
  );
  const icon =
    typeof canonicalValue.icon === "string" ? normalizeSessionIconValue(canonicalValue.icon) : null;
  setOptionalField("icon", icon);
  const color =
    typeof canonicalValue.color === "string"
      ? normalizeSessionColorValue(canonicalValue.color)
      : null;
  setOptionalField("color", color);
  setOptionalField(
    "pendingFinalDelivery",
    normalizePendingFinalDelivery(canonicalValue.pendingFinalDelivery),
  );
  setOptionalField(
    "pendingDeliveryNotice",
    normalizePendingDeliveryNotice(canonicalValue.pendingDeliveryNotice),
  );
  setOptionalField(
    "pendingTranscriptRepair",
    normalizePendingTranscriptRepair(canonicalValue.pendingTranscriptRepair),
  );
  setOptionalField("fallbackNotice", normalizeFallbackNotice(canonicalValue.fallbackNotice));
  setOptionalField("memoryFlush", normalizeMemoryFlush(canonicalValue.memoryFlush));
  const archiveReason = normalizeSessionEntryArchiveReason(canonicalValue.archiveReason);
  if (canonicalValue.archivedAt !== undefined) {
    setOptionalField("archiveReason", archiveReason);
  } else {
    delete canonicalValue.archivedBy;
    delete canonicalValue.archiveReason;
  }
  // An archived entry never carries a snooze: automatic archival (cap, age,
  // stale-dashboard) writes archive facts without the patch path, and a later
  // restore must not resurface a still-hidden session.
  if (
    canonicalValue.archivedAt !== undefined ||
    typeof canonicalValue.snoozedUntil !== "number" ||
    !Number.isFinite(canonicalValue.snoozedUntil) ||
    canonicalValue.snoozedUntil <= 0
  ) {
    delete canonicalValue.snoozedUntil;
    delete canonicalValue.snoozedAt;
  }
  return canonicalValue as unknown as SessionEntry;
}

/** Removes the runtime-only skill catalog without mutating the live session snapshot. */
export function stripRuntimeOnlySessionSkillsFields(entry: SessionEntry): SessionEntry {
  const snapshot = entry.skillsSnapshot;
  if (snapshot?.resolvedSkills === undefined && snapshot?.discoverySkills === undefined) {
    return entry;
  }
  const {
    resolvedSkills: _dropResolved,
    discoverySkills: _dropDiscovery,
    ...skillsSnapshot
  } = snapshot;
  return { ...entry, skillsSnapshot };
}

export function normalizePendingFinalDelivery(
  value: unknown,
): SessionEntry["pendingFinalDelivery"] | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const createdAt = normalizeOptionalTimestamp(value.createdAt);
  if (createdAt === undefined) {
    return undefined;
  }
  const intentId = normalizeOptionalString(value.intentId);
  const sourceRunId = normalizeOptionalString(value.sourceRunId);
  const deliveries = normalizePendingFinalDeliveries(value.deliveries);
  const base = {
    createdAt,
    ...(isRecord(value.context) ? { context: value.context } : {}),
    ...(intentId ? { intentId } : {}),
    ...(sourceRunId ? { sourceRunId } : {}),
    ...(deliveries ? { deliveries } : {}),
  };
  if (value.kind === "transport-only") {
    return { kind: "transport-only", ...base };
  }
  const text = normalizeOptionalString(value.text);
  return value.kind === "replayable" && text ? { kind: "replayable", text, ...base } : undefined;
}

function normalizePendingFinalDeliveries(
  value: unknown,
): NonNullable<NonNullable<SessionEntry["pendingFinalDelivery"]>["deliveries"]> | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const deliveries: NonNullable<NonNullable<SessionEntry["pendingFinalDelivery"]>["deliveries"]> =
    value.flatMap((item) => {
      const id = isRecord(item) ? normalizeOptionalString(item.id) : undefined;
      const state = isRecord(item) ? item.state : undefined;
      const receipt = isRecord(item) && isRecord(item.receipt) ? item.receipt : undefined;
      const platformMessageId = normalizeOptionalString(receipt?.platformMessageId);
      const resultCount = receipt?.resultCount;
      return id &&
        (state === "prepared" ||
          state === "queued" ||
          state === "delivered" ||
          state === "suppressed" ||
          state === "unknown")
        ? [
            {
              id,
              state,
              ...(platformMessageId && Number.isSafeInteger(resultCount) && Number(resultCount) > 0
                ? {
                    receipt: {
                      platformMessageId,
                      resultCount: Number(resultCount),
                    },
                  }
                : {}),
            },
          ]
        : [];
    });
  return deliveries.length > 0 ? deliveries : undefined;
}

function normalizePendingDeliveryNotice(
  value: unknown,
): SessionEntry["pendingDeliveryNotice"] | undefined {
  if (!isRecord(value) || !isRecord(value.context)) {
    return undefined;
  }
  const createdAt = normalizeOptionalTimestamp(value.createdAt);
  const intentId = normalizeOptionalString(value.intentId);
  return createdAt !== undefined &&
    intentId &&
    (value.state === "owed" || value.state === "unresolved" || value.state === "acknowledged")
    ? { createdAt, context: value.context, intentId, state: value.state }
    : undefined;
}

function normalizePendingTranscriptRepair(
  value: unknown,
): SessionEntry["pendingTranscriptRepair"] | undefined {
  if (!Array.isArray(value) || value.length === 0) {
    return undefined;
  }
  const normalized: NonNullable<SessionEntry["pendingTranscriptRepair"]> = [];
  for (const item of value) {
    const record = normalizePendingTranscriptRepairRecord(item);
    if (record) {
      normalized.push(record);
    }
  }
  return normalized.length > 0 ? normalized : undefined;
}

function normalizePendingTranscriptRepairRecord(
  value: unknown,
): PendingTranscriptRepairState | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const id = normalizeOptionalString(value.id);
  const text = normalizeOptionalString(value.text);
  const createdAt = normalizeOptionalTimestamp(value.createdAt);
  if (!id || !text || createdAt === undefined) {
    return undefined;
  }
  const provider = normalizeOptionalString(value.provider);
  const model = normalizeOptionalString(value.model);
  return {
    id,
    text,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    createdAt,
  };
}

export function normalizeFallbackNotice(
  value: unknown,
): SessionEntry["fallbackNotice"] | undefined {
  if (!isRecord(value) || value.kind !== "active") {
    return undefined;
  }
  const selectedModel = normalizeOptionalString(value.selectedModel);
  const activeModel = normalizeOptionalString(value.activeModel);
  const reason = normalizeOptionalString(value.reason);
  return selectedModel && activeModel
    ? { kind: "active", selectedModel, activeModel, ...(reason ? { reason } : {}) }
    : undefined;
}

export function normalizeMemoryFlush(value: unknown): SessionEntry["memoryFlush"] | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const compactionCount = normalizeCount(value.compactionCount);
  if (value.kind === "succeeded" && compactionCount !== undefined) {
    return { kind: "succeeded", compactionCount };
  }
  const failureCount = normalizeCount(value.failureCount);
  if (value.kind !== "failed" || !failureCount) {
    return undefined;
  }
  return {
    kind: "failed",
    ...(compactionCount !== undefined ? { compactionCount } : {}),
    failureCount,
  };
}

export function normalizeCount(value: unknown): number | undefined {
  const number = asNonNegativeFiniteNumber(value);
  return number === undefined ? undefined : Math.floor(number);
}
