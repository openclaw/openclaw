import { sessionSharingEntriesEqual } from "../config/sessions/session-accessor.sqlite-entry-cache.types.js";
import { recordSessionRowSelectionReset } from "../infra/gateway-work-metrics.js";
import { isIncognitoSessionKey, normalizeAgentId } from "../routing/session-key.js";
import type { SessionRowChange } from "../sessions/session-row-changes.js";
import { notifyListeners } from "../shared/listeners.js";
import type { readResidentSessionRow } from "./session-row-projection-materialize.js";
import {
  identity,
  selectionRow,
  ready,
  publishTranscriptFields,
  type Row,
  type SelectionChange,
} from "./session-row-projection-record.js";
import {
  resolveSessionChildController,
  sessionEntryChildOwnersChanged,
} from "./session-utils-core.js";

type FactsChange = { kind: "reset" } | { kind: "row"; key: string };

function sessionAccessChanged(before: Row["entry"], after: Row["entry"]): boolean {
  return before !== after && !sessionSharingEntriesEqual(before, after, "session-access");
}

/** Sharing fences every publication; selection holds only unchanged metadata. */
export function createSessionRowProjectionRevisions(
  rows: ReadonlyMap<string, Row>,
  byKey: ReadonlyMap<string, ReadonlySet<string>>,
  readSubagentRuns: Parameters<typeof sessionEntryChildOwnersChanged>[4],
) {
  let sharing: object | undefined;
  let disclosure: object | undefined;
  let selection: object | undefined;
  let taskPublication: object | undefined;
  let changeScope: string | undefined;
  const selectionListeners = new Set<(change: SelectionChange) => void>();
  const factsListeners = new Set<(change: FactsChange) => void>();
  const publishFacts = (row?: Pick<Row, "key">) => {
    const change: FactsChange = row ? { kind: "row", key: row.key } : { kind: "reset" };
    notifyListeners(factsListeners, change, () =>
      notifyListeners(factsListeners, { kind: "reset" }),
    );
  };
  const invalidate = (metadataChanged = false) => {
    sharing = undefined;
    if (metadataChanged) {
      selection = undefined;
    }
  };
  // Recall re-authorizes against membership, visibility and selection facts only. Transcript
  // previews, model facts and other row publications never change who may read a session, so
  // they must not reset the revision that recall compares; every caller that does change one of
  // those inputs calls this explicitly.
  const invalidateDisclosure = () => {
    disclosure = undefined;
  };
  const publishSelection = (row?: Row, removed = false, factsChanged = true) => {
    if (!row || removed) {
      taskPublication = undefined;
    }
    if (!row) {
      invalidate(true);
      // A wholesale selection reset drops every authorization input recall compares against.
      invalidateDisclosure();
      recordSessionRowSelectionReset();
    }
    const change: SelectionChange = row
      ? {
          kind: "row",
          id: identity(row),
          key: row.key,
          agentId: row.agentId,
          storePath: row.storeTarget.storePath,
          row: removed ? undefined : selectionRow(row),
          factsChanged,
          ...(changeScope === undefined ? {} : { scope: changeScope }),
        }
      : { kind: "reset" };
    // Failed derived updates retire orders without interrupting accepted row maintenance.
    notifyListeners(selectionListeners, change, () =>
      notifyListeners(selectionListeners, { kind: "reset" }),
    );
  };
  return {
    withChangeScope<T>(scope: string | undefined, publish: () => T): T {
      const previous = changeScope;
      changeScope = scope;
      try {
        return publish();
      } finally {
        changeScope = previous;
      }
    },
    onSelectionChange(this: void, listener: (change: SelectionChange) => void) {
      selectionListeners.add(listener);
    },
    onFactsChange(this: void, listener: (change: FactsChange) => void) {
      factsListeners.add(listener);
    },
    publishFacts,
    publishRuntimeChange(change: SessionRowChange) {
      // Unprepared metadata can change lineage before row replacement catches up.
      if (change.factsInvalidated || ("all" in change && change.scope === "config")) {
        taskPublication = undefined;
      }
      if ("all" in change) {
        if (change.scope === "agent-runs" && change.runtimeSession) {
          const { sessionId, agentId } = change.runtimeSession;
          const owner = agentId ? normalizeAgentId(agentId) : undefined;
          for (const id of byKey.get(`id:${sessionId}`) ?? []) {
            const row = rows.get(id);
            if (row && (!owner || row.agentId === owner)) {
              publishFacts(row);
            }
          }
        } else {
          publishFacts();
        }
        return;
      }
      if (change.scope === "runtime") {
        // Retained runs can keep the same parents after the executor or reservation is gone.
        // Reconcile only this key, including cold rows, before notifying facts listeners.
        for (const id of byKey.get(`key:${change.sessionKey}`) ?? []) {
          const row = rows.get(id);
          if (row?.entry) {
            const controller = resolveSessionChildController(row.key, row.entry);
            if (row.disclosureControllerKey !== controller) {
              row.disclosureControllerKey = controller;
              invalidateDisclosure();
            }
          }
        }
      }
      publishFacts({ key: change.sessionKey });
      // Runtime owners can select other logical keys through the same backing session ID.
      for (const id of byKey.get(`key:${change.sessionKey}`) ?? []) {
        const row = rows.get(id);
        for (const aliasId of row?.entry ? (byKey.get(`id:${row.entry.sessionId}`) ?? []) : []) {
          const alias = rows.get(aliasId);
          if (alias) {
            publishFacts(alias);
          }
        }
      }
    },
    publishSelection,
    publishTranscript(
      row: Row,
      fields: Parameters<typeof publishTranscriptFields>[1],
      cfg: Parameters<typeof publishTranscriptFields>[2],
      context: Parameters<typeof publishTranscriptFields>[3],
    ) {
      const current = rows.get(identity(row));
      // Preview publication changes this live row without replacing selection inputs.
      if (ready(current) && publishTranscriptFields(current, fields, cfg, context)) {
        publishFacts(current);
      }
    },
    dispose() {
      publishSelection();
      publishFacts();
      selectionListeners.clear();
      factsListeners.clear();
    },
    sharing: () => (sharing ??= {}),
    disclosure: () => (disclosure ??= {}),
    invalidateDisclosure,
    selection: () => (selection ??= {}),
    taskPublication: () => (taskPublication ??= {}),
    invalidate,
    materialized(
      row: Row,
      prepared: ReturnType<typeof readResidentSessionRow> &
        Pick<Row, "materializedSequence" | "profileRevision" | "subagentRevision">,
    ) {
      const boardChanged = row.hasBoard !== prepared.hasBoard;
      const changed =
        boardChanged ||
        row.membership !== prepared.membership ||
        row.materialized !== prepared.materialized ||
        row.facts !== prepared.facts ||
        row.fallbackModel !== prepared.fallbackModel;
      Object.assign(row, prepared);
      if (!changed) {
        return;
      }
      if (boardChanged) {
        invalidate(true);
        invalidateDisclosure();
      }
      publishFacts(row);
      if (boardChanged && !isIncognitoSessionKey(row.key)) {
        publishSelection(row);
      }
    },
    replace(previous: Row | undefined, row: Row) {
      const entryRetired =
        !previous ||
        previous.generation !== row.generation ||
        previous.entry?.sessionId !== row.entry?.sessionId ||
        previous.entry?.lifecycleRevision !== row.entry?.lifecycleRevision ||
        previous.parents !== row.parents;
      // The controller may already be live when the entry arrives. Display-only copies keep
      // that baseline so the first keyed publication can report its loss.
      row.disclosureControllerKey = entryRetired
        ? row.entry && resolveSessionChildController(row.key, row.entry)
        : previous.disclosureControllerKey;
      if (entryRetired || !row.sharingEntry) {
        taskPublication = undefined;
      }
      const changed =
        !previous ||
        previous.generation !== row.generation ||
        previous.hasBoard !== row.hasBoard ||
        previous.entry !== row.entry;
      const factsChanged =
        changed &&
        (!previous ||
          selectionRow(previous)?.selectionFactsRevision !==
            selectionRow(row)?.selectionFactsRevision);
      invalidate(factsChanged);
      // Deferred archives publish committed access before selection acquires it. Compare both
      // transitions, but only once when the selected entries are the committed entries.
      // chatType belongs to the actual entries, not the compact sharing facts.
      const now = Date.now();
      const entryAudienceChanged = (before: Row["entry"], after: Row["entry"]) =>
        before !== after &&
        (!before ||
          !after ||
          before.chatType !== after.chatType ||
          sessionEntryChildOwnersChanged(row.key, before, after, now, readSubagentRuns));
      if (
        entryRetired ||
        entryAudienceChanged(previous.entry, row.entry) ||
        ((previous.storedEntry !== previous.entry || row.storedEntry !== row.entry) &&
          entryAudienceChanged(previous.storedEntry, row.storedEntry)) ||
        sessionAccessChanged(previous.sharingEntry, row.sharingEntry) ||
        ((previous.entry !== previous.sharingEntry || row.entry !== row.sharingEntry) &&
          sessionAccessChanged(previous.entry, row.entry))
      ) {
        invalidateDisclosure();
      }
      publishFacts(row);
      if (changed) {
        publishSelection(row, false, factsChanged);
      }
    },
  };
}
