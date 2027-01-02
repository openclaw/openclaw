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
import type { SessionMetadataField } from "../../config/sessions/session-accessor.sqlite-replacement-types.js";
import { isSameSessionOccurrence } from "../../config/sessions/session-archive-undo.js";
import type { SessionLabelOwnerIndex } from "../../config/sessions/session-entry-selection.js";
import { SqliteSessionMutationConflictError } from "../../config/sessions/session-mutation-conflict-error.js";
import { adoptPersistedSessionSnapshot } from "../../config/sessions/session-snapshot-merge.js";
import { getDatabaseEngineInput } from "../../infra/database-engine/context.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { parseSessionLabel } from "../../sessions/session-label.js";
import type { AgentDatabaseRegistryChange } from "../../state/openclaw-agent-db-contract.js";
import { isSessionStatusModelPatchOrigin } from "../session-model-patch-origin.js";
import { hasSessionReadAccessChanged } from "../session-sharing-policy.js";
import { SESSION_PATCH_ADDRESS_KEYS } from "./session-unread-ack.js";
import type { SessionPatchCatalogResult } from "./sessions-patch-catalog-preparation.js";
import type { SessionPatchDiagnostics } from "./sessions-patch-diagnostics.js";
import { unexpectedPatchError } from "./sessions-patch-errors.js";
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

const RENAME_KEYS = new Set([...SESSION_PATCH_ADDRESS_KEYS, "label"]);
const FIELD_PATCH_KEYS = new Set([
  "key",
  "agentId",
  "expectedSessionId",
  "expectedLifecycleRevision",
  "expectedMarkedUnreadAt",
  "unread",
  "fastMode",
  "icon",
  "color",
]);

function sessionPatchFields(targets: readonly PreparedPatchTarget[], returnBaseline: boolean) {
  const patch = targets[0]!.fullPatch;
  if (
    (patch.unread === undefined &&
      patch.fastMode === undefined &&
      patch.icon === undefined &&
      patch.color === undefined) ||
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
  const fields: SessionMetadataField[] = ["pinnedAt", "snoozedUntil", "snoozedAt"];
  const guardFields: Array<keyof SessionEntry> = [
    "pluginOwnerId",
    "visibility",
    "owner",
    "createdActor",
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
  for (const field of ["fastMode", "icon", "color"] as const) {
    if (patch[field] !== undefined) {
      fields.push(field);
    }
  }
  let conditionalAckKeys: Set<string> | undefined;
  for (const { fullPatch, canonicalKey } of targets) {
    if (fullPatch.unread === false && fullPatch.expectedMarkedUnreadAt !== undefined) {
      (conditionalAckKeys ??= new Set()).add(canonicalKey);
    }
  }
  return { fields, guardFields, returnBaseline, conditionalAckKeys };
}

export function createSessionPatchGroupWriter(params: {
  store: Omit<
    Parameters<typeof applySessionEntryCanonicalReplacements<GroupAdmissionResult>>[0],
    "update" | "agentId" | "storePath" | "followRegistration"
  > & { sessionKeys: string[] };
  followSharingRegistration?: SessionMutationAuthorization["followRegistration"];
  targets: readonly PreparedPatchTarget[];
  onResponseBaseline?: (json: string | undefined) => void;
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
    fieldPatch: sessionPatchFields(params.targets, Boolean(params.onResponseBaseline)),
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
          params.onResponseBaseline?.(patchDiffBaselines?.get(replacement.sessionKey));
        }
        if (!entry && store.fieldPatch && projected?.result.kind === "complete") {
          const index = params.targets.findIndex(
            (target) => target.canonicalKey === replacement.sessionKey,
          );
          projected.result.outcomes[index] = {
            ok: false,
            error: unexpectedPatchError(
              replacement.sessionKey,
              new SqliteSessionMutationConflictError("sessions.patch"),
            ),
          };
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
          if (
            store.fieldPatch?.conditionalAckKeys?.has(first.canonicalKey) &&
            !operation.replacements?.length
          ) {
            params.onResponseBaseline?.(
              entries.find(({ sessionKey }) => sessionKey === first.canonicalKey)?.diffBaselineJson,
            );
          }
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
