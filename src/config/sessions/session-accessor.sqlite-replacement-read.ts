import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { SessionEntryReplacementSnapshot } from "./session-accessor.sqlite-contract.js";
import { iterateSessionEntryKeys } from "./session-accessor.sqlite-entry-inventory.js";
import {
  prepareExactSessionEntryRowReads,
  readExactSessionEntryRow,
  readSessionKeyBySessionIdInDatabase,
  type ResolvedSessionEntryRow,
} from "./session-accessor.sqlite-entry-read.js";
import { getSessionEntryWriteQueries } from "./session-accessor.sqlite-entry-write-queries.js";
import type { SessionEntryReplacementCommit } from "./session-accessor.sqlite-replacement-types.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope-helpers.js";
import { assertCanonicalSqliteSessionKeysCurrent } from "./session-canonical-key.js";

export type SessionEntryReplacementSelection = {
  includeArchiveUndoMarkers?: boolean;
  fieldPatch?: SessionEntryReplacementCommit["fieldPatch"];
  sessionKeys?: readonly string[];
  includeSessionWindowOwner?: string;
  includeLabelOwners?: string;
};

export type SessionEntryReplacementState = {
  entries: SessionEntryReplacementSnapshot[];
  expectedRows: Map<string, ResolvedSessionEntryRow>;
  labelOwnerKeys: string[];
  selectedSessionKeys?: string[];
};

export function readSessionEntryReplacementLabelOwnerKeys(
  database: Pick<OpenClawAgentDatabase, "agentId" | "db">,
  label: string | undefined,
): string[] {
  return label === undefined
    ? []
    : executeSqliteQuerySync(
        database.db,
        getSessionKysely(database.db)
          .selectFrom("session_nodes")
          .select("session_key")
          .where("label", "=", label)
          .orderBy("session_key"),
      ).rows.map((row) => row.session_key);
}

export function readSessionEntryReplacementState(
  database: Pick<OpenClawAgentDatabase, "agentId" | "db">,
  params: SessionEntryReplacementSelection,
): SessionEntryReplacementState {
  const windowOwner = params.includeSessionWindowOwner
    ? readSessionKeyBySessionIdInDatabase(database, params.includeSessionWindowOwner)
    : undefined;
  const selectedSessionKeys = params.sessionKeys
    ? uniqueStrings([...params.sessionKeys, ...(windowOwner ? [windowOwner] : [])])
    : undefined;
  const labelOwnerKeys = readSessionEntryReplacementLabelOwnerKeys(
    database,
    params.includeLabelOwners,
  );
  if (!selectedSessionKeys) {
    assertCanonicalSqliteSessionKeysCurrent(database);
  }
  const selected = selectedSessionKeys
    ? uniqueStrings([...selectedSessionKeys, ...labelOwnerKeys])
    : [...iterateSessionEntryKeys(database)];
  const markerQueries = params.includeArchiveUndoMarkers
    ? getSessionEntryWriteQueries(database.db).archiveUndo
    : undefined;
  const expectedRows = new Map<string, ResolvedSessionEntryRow>();
  const projection = params.fieldPatch ? "list" : "full";
  const includeRawDiffBaseline =
    params.fieldPatch?.returnBaseline && params.fieldPatch.conditionalAckKeys !== undefined;
  const readPrepared =
    selected.length > 1 || includeRawDiffBaseline
      ? prepareExactSessionEntryRowReads(database, selected, projection, undefined, {
          includeRawDiffBaseline,
        })
      : undefined;
  const entries = selected.flatMap((sessionKey) => {
    const row = readPrepared
      ? readPrepared(sessionKey)
      : readExactSessionEntryRow(database, sessionKey, projection);
    if (!row) {
      return [];
    }
    const diffBaselineJson = includeRawDiffBaseline ? row.row.session_diff_baseline_json : null;
    if (includeRawDiffBaseline) {
      delete row.row.session_diff_baseline_json;
    }
    expectedRows.set(sessionKey, row);
    const marker = markerQueries?.read({ key: sessionKey }).rows[0]?.archive_undo_marker;
    return [
      {
        entry: structuredClone(row.entry),
        ...(diffBaselineJson ? { diffBaselineJson } : {}),
        sessionKey,
        ...(marker ? { archiveUndoMarker: marker } : {}),
      },
    ];
  });
  return { entries, expectedRows, labelOwnerKeys, selectedSessionKeys };
}
