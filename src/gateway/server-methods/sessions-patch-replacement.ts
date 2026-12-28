import type { SessionEntry } from "../../config/sessions.js";
import {
  sqliteSessionEntriesEqual,
  assertLifecycleTargetSnapshotUnchanged,
  type SqliteLifecycleTargetSnapshot,
} from "../../config/sessions/session-accessor.sqlite-entry-equality.js";
import {
  applySessionEntryCanonicalReplacements,
  type SessionEntryCanonicalReplacement,
} from "../../config/sessions/session-accessor.sqlite-replacement-projection.js";
import { isSameSessionOccurrence } from "../../config/sessions/session-archive-undo.js";
import type { SessionLabelOwnerIndex } from "../../config/sessions/session-entry-selection.js";
import { adoptPersistedSessionSnapshot } from "../../config/sessions/session-snapshot-merge.js";
import { getDatabaseEngineInput } from "../../infra/database-engine/context.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { parseSessionLabel } from "../../sessions/session-label.js";
import type { AgentDatabaseRegistryChange } from "../../state/openclaw-agent-db-contract.js";
import { isSessionStatusModelPatchOrigin } from "../session-model-patch-origin.js";
import { hasSessionReadAccessChanged } from "../session-sharing-policy.js";
import type { SessionPatchCatalogResult } from "./sessions-patch-catalog-preparation.js";
import type { SessionPatchDiagnostics } from "./sessions-patch-diagnostics.js";
import type {
  MutationOutcome,
  GroupAdmissionResult,
  GroupMutationOperation,
  PreparedPatchTarget,
} from "./sessions-patch-types.js";
import type { SessionMutationAuthorization } from "./types.js";

export function prepareSessionPatchReplacement(params: {
  existingEntry: SessionEntry | undefined;
  projectedEntry: SessionEntry;
  primaryKey: string;
  canonicalKey: string;
  candidateKeys: string[];
  workingStore: Record<string, SessionEntry>;
  labelOwners: SessionLabelOwnerIndex;
  assertCurrent: () => void;
}): {
  replacement?: SessionEntryCanonicalReplacement;
  outcome: Extract<MutationOutcome, { ok: true }>;
} {
  const previousSessionKeys = params.candidateKeys.filter(
    (sessionKey) => sessionKey !== params.primaryKey && params.workingStore[sessionKey],
  );
  if (
    isSessionStatusModelPatchOrigin() &&
    params.existingEntry &&
    previousSessionKeys.length === 0 &&
    sqliteSessionEntriesEqual(params.existingEntry, {
      ...params.projectedEntry,
      updatedAt: params.existingEntry.updatedAt,
    })
  ) {
    params.assertCurrent();
    return {
      outcome: {
        ok: true,
        applied: false,
        accessChanged: false,
        entry: params.existingEntry,
      },
    };
  }
  return {
    replacement: {
      entry: params.projectedEntry,
      previousSessionKeys,
      sessionKey: params.primaryKey,
    },
    outcome: {
      ok: true,
      applied: true,
      accessChanged:
        params.primaryKey !== params.canonicalKey ||
        previousSessionKeys.length > 0 ||
        !params.existingEntry?.lifecycleRevision?.trim() ||
        hasSessionReadAccessChanged(params.existingEntry, params.projectedEntry),
      entry: params.labelOwners.replaceEntry(
        params.candidateKeys,
        params.primaryKey,
        params.projectedEntry,
      ),
    },
  };
}

const RENAME_KEYS = new Set([
  "key",
  "agentId",
  "expectedSessionId",
  "expectedLifecycleRevision",
  "label",
]);
const FIELD_PATCH_KEYS = new Set([
  "key",
  "agentId",
  "expectedSessionId",
  "expectedLifecycleRevision",
  "expectedMarkedUnreadAt",
  "unread",
  "fastMode",
]);

function sessionPatchFields(targets: readonly PreparedPatchTarget[]) {
  const patch = targets[0]!.fullPatch;
  if (
    (patch.unread === undefined && patch.fastMode === undefined) ||
    targets.some(
      (target) =>
        !target.initialEntry?.sessionId ||
        isIncognitoSessionKey(target.canonicalKey) ||
        target.initialTarget.storeKeys.some((key) => key !== target.canonicalKey) ||
        Object.keys(target.initialTarget.store).some((key) => key !== target.canonicalKey) ||
        Object.entries(target.fullPatch).some(
          ([key, value]) => value !== undefined && !FIELD_PATCH_KEYS.has(key),
        ),
    )
  ) {
    return undefined;
  }
  const fields: Array<keyof SessionEntry> = ["pinnedAt", "snoozedUntil", "snoozedAt"];
  const guardFields: Array<keyof SessionEntry> = [
    "pluginOwnerId",
    "spawnedBy",
    "parentSessionKey",
    "sidebarRoot",
    "$sidebarParentKey",
    "archivedAt",
    ...fields,
  ];
  if (patch.unread !== undefined) {
    fields.push("markedUnreadAt");
    if (!patch.unread) {
      fields.push("lastReadAt", "agentStatus");
    }
    guardFields.push("markedUnreadAt");
  }
  if (patch.fastMode !== undefined) {
    fields.push("fastMode");
  }
  return {
    fields,
    guardFields,
    snapshotFields: targets.some(
      (target) =>
        target.fullPatch.unread === false && target.fullPatch.expectedMarkedUnreadAt !== undefined,
    )
      ? (["sessionDiffBaseline"] as const)
      : undefined,
  };
}

export function createSessionPatchGroupWriter(params: {
  store: Omit<
    Parameters<typeof applySessionEntryCanonicalReplacements<GroupAdmissionResult>>[0],
    "update" | "agentId" | "storePath" | "followRegistration"
  > & { sessionKeys: string[] };
  followSharingRegistration?: SessionMutationAuthorization["followRegistration"];
  targets: readonly PreparedPatchTarget[];
  project: (
    entries: SqliteLifecycleTargetSnapshot,
    admission: "admitted" | "detached",
    catalog?: SessionPatchCatalogResult,
  ) => Promise<GroupMutationOperation>;
  timing: ReturnType<SessionPatchDiagnostics["scope"]>;
}) {
  const first = params.targets[0]!;
  const patch = first.fullPatch;
  const requestedLabel = parseSessionLabel(patch.label);
  const store = {
    ...params.store,
    agentId: first.targetAgentId,
    storePath: first.storePath,
    followRegistration: (change: AgentDatabaseRegistryChange) =>
      params.followSharingRegistration?.(
        { agentId: first.targetAgentId, sessionKey: first.canonicalKey },
        change,
      ),
    fieldPatch: sessionPatchFields(params.targets),
    ...(requestedLabel.ok ? { includeLabelOwners: requestedLabel.label } : {}),
  };
  const targetKeys = new Set(store.sessionKeys);
  return async (catalog?: SessionPatchCatalogResult): Promise<GroupAdmissionResult> => {
    params.timing?.mark("snapshot");
    let projected: GroupMutationOperation | undefined;
    const onCommittedEntries: NonNullable<typeof store.onCommittedEntries> = (
      entries,
      patchDiffBaselines,
    ) => {
      for (const replacement of projected?.replacements ?? []) {
        const entry = entries.get(replacement.sessionKey);
        // A durable rename already publishes its exact row. A second, bare invalidation
        // discards those facts and sends session lists back through the reader.
        if (
          entry &&
          params.targets.length === 1 &&
          requestedLabel.ok &&
          entry.label === requestedLabel.label &&
          first.initialEntry &&
          first.initialEntry.label !== entry.label &&
          isSameSessionOccurrence(first.initialEntry, entry) &&
          first.canonicalKey === replacement.sessionKey &&
          !replacement.previousSessionKeys.length &&
          !isIncognitoSessionKey(first.canonicalKey) &&
          Object.entries(patch).every(
            ([key, value]) => value === undefined || RENAME_KEYS.has(key),
          ) &&
          getDatabaseEngineInput("agent")
        ) {
          first.rowAlreadyPublished = true;
        }
        const receipt = projected?.archiveReceipts?.get(replacement.sessionKey);
        if (
          receipt &&
          entry &&
          isSameSessionOccurrence(entry, replacement.entry) &&
          entry.archivedAt !== undefined
        ) {
          receipt.outcome.archiveUndoToken = receipt.token;
        }
        if (entry && replacement.archiveUndo?.kind === "undo") {
          replacement.entry.pinnedAt = entry.pinnedAt;
        }
        if (entry && store.fieldPatch) {
          adoptPersistedSessionSnapshot(replacement.entry, entry);
          const baseline = patchDiffBaselines?.get(replacement.sessionKey);
          if (baseline) {
            replacement.entry.sessionDiffBaseline = baseline;
          }
        }
      }
    };
    const admitted = await applySessionEntryCanonicalReplacements<GroupAdmissionResult>({
      ...store,
      onCommittedEntries,
      update: (entries) => {
        const needsExternalPreparation =
          typeof patch.agentRuntime === "string" ||
          typeof patch.model === "string" ||
          typeof patch.nativeRuntimeConsent === "string" ||
          (patch.archived === false &&
            entries.some(({ sessionKey, entry }) => targetKeys.has(sessionKey) && entry.worktree));
        if (needsExternalPreparation) {
          return { result: { kind: "detached", snapshot: entries } };
        }
        params.timing?.mark("projection");
        return params.project(entries, "admitted", catalog).then((operation) => {
          projected = operation;
          params.timing?.mark("commit");
          return operation;
        });
      },
    });
    if (admitted.kind !== "detached") {
      return admitted;
    }
    params.timing?.mark("projection");
    const operation = await params.project(admitted.snapshot, "detached", catalog);
    projected = operation;
    params.timing?.mark("commit");
    return operation.replacements?.length
      ? await applySessionEntryCanonicalReplacements({
          ...store,
          onCommittedEntries,
          update: (entries) => {
            assertLifecycleTargetSnapshotUnchanged(admitted.snapshot, entries, "session patch");
            return operation;
          },
        })
      : operation.result;
  };
}
