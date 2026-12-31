import type { DatabaseSync } from "node:sqlite";
import { note } from "../../packages/terminal-core/src/note.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { resolveTargetSqliteOptions } from "../infra/session-sqlite-migration-readers.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import {
  sqliteSessionIdWriteScope,
  withSqliteDatabaseWriteScope,
} from "../infra/sqlite-database-admission.js";
import { resolveSqliteInspectionSignal } from "../infra/sqlite-readonly-worker-context.js";
import { beginUpdateDoctorHistoricalScan } from "../infra/update-doctor-scan-receipts.js";
import { runOpenClawAgentWriteTransaction } from "../state/openclaw-agent-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { decideDoctorPendingFromLiveStores } from "./doctor-live-store-pending.js";
import type { DoctorMaintenancePending } from "./doctor-maintenance-pending.js";
import { listDoctorSessionTranscriptTargets } from "./doctor-session-transcript-scan.js";
import { countLabel } from "./doctor-state-integrity-format.js";

const NOTE_TITLE = "Chat search text";
const NON_ASCII = /[^\0-\x7f]/u;

type SearchTextDatabase = {
  session_transcript_fts: { rowid: number; session_id: string; text: string | null };
};

type SearchTextRepair = { rowid: number; sessionId: string; text: string; normalized: string };

const SCAN_PAGE_ROWS = 512;

type SessionTranscriptSearchTextParams = {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  shouldRepair: boolean;
  integrityCheck?: "quick" | "full";
};

function scanParams(params: SessionTranscriptSearchTextParams) {
  const env = params.env ?? process.env;
  return {
    cfg: params.cfg,
    env,
    cleanScanIdentity: (target: { agentId: string; storePath: string }) => [
      "session-transcript-search-text-nfc:v1",
      target.agentId,
      target.storePath,
    ],
  };
}

function* searchTextRepairPages(database: DatabaseSync): Generator<SearchTextRepair[]> {
  const db = getNodeSqliteKysely<SearchTextDatabase>(database);
  let after = 0;
  for (;;) {
    const rows = executeSqliteQuerySync(
      database,
      db
        .selectFrom("session_transcript_fts")
        .select(["rowid", "session_id", "text"])
        .where("rowid", ">", after)
        .orderBy("rowid")
        .limit(SCAN_PAGE_ROWS),
    ).rows;
    if (rows.length === 0) {
      return;
    }
    after = rows.at(-1)!.rowid;
    const repairs = rows.flatMap((row) => {
      if (typeof row.text !== "string" || !NON_ASCII.test(row.text)) {
        return [];
      }
      const normalized = row.text.normalize("NFC");
      return normalized === row.text
        ? []
        : [{ rowid: row.rowid, sessionId: row.session_id, text: row.text, normalized }];
    });
    if (repairs.length > 0) {
      yield repairs;
    }
  }
}

function writeSearchTextRepairs(
  database: EngineConnection,
  repairs: readonly SearchTextRepair[],
): number {
  const db = getNodeSqliteKysely<SearchTextDatabase>(database);
  const sessionIds = [...new Set(repairs.map((repair) => repair.sessionId))];
  return withSqliteDatabaseWriteScope(database, sessionIds.map(sqliteSessionIdWriteScope), () => {
    let written = 0;
    for (const repair of repairs) {
      const updated = executeSqliteQuerySync(
        database,
        db
          .updateTable("session_transcript_fts")
          .set({ text: repair.normalized })
          .where("rowid", "=", repair.rowid)
          .where("session_id", "=", repair.sessionId)
          .where("text", "=", repair.text),
      ).numAffectedRows;
      written += Number(updated ?? 0n);
    }
    return written;
  });
}

export async function checkSessionTranscriptSearchTextRepairPending(
  params: SessionTranscriptSearchTextParams,
): Promise<DoctorMaintenancePending> {
  if (!params.shouldRepair) {
    return "none";
  }
  const scan = scanParams(params);
  return decideDoctorPendingFromLiveStores([resolveOpenClawStateSqlitePath(scan.env)], () => {
    const targets = listDoctorSessionTranscriptTargets(scan).flatMap((candidate) => {
      const receipt = beginUpdateDoctorHistoricalScan(
        candidate.sqlitePath,
        scan.cleanScanIdentity(candidate),
      );
      return receipt?.reused
        ? []
        : [receipt ? { ...candidate, sqlitePath: receipt.databasePath } : candidate];
    });
    return decideDoctorPendingFromLiveStores(
      targets.map((target) => target.sqlitePath),
      () => {
        let undecidable = false;
        for (const target of targets) {
          let database: DatabaseSync | undefined;
          try {
            database = openNodeSqliteDatabase(target.sqlitePath, { readOnly: true });
            if (!searchTextRepairPages(database).next().done) {
              return "work";
            }
          } catch {
            undecidable = true;
          } finally {
            database?.close();
          }
        }
        return undecidable ? "undecidable" : "none";
      },
    );
  });
}

export async function noteSessionTranscriptSearchTextHealth(
  params: SessionTranscriptSearchTextParams,
): Promise<void> {
  const scan = scanParams(params);
  const signal = resolveSqliteInspectionSignal();
  signal?.throwIfAborted();
  let foundSessions = 0;
  let foundRows = 0;
  let repairedRows = 0;
  for (const candidate of listDoctorSessionTranscriptTargets(scan)) {
    const receipt = beginUpdateDoctorHistoricalScan(
      candidate.sqlitePath,
      scan.cleanScanIdentity(candidate),
    );
    if (receipt?.reused) {
      receipt.complete();
      continue;
    }
    const target = receipt ? { ...candidate, sqlitePath: receipt.databasePath } : candidate;
    let clean = true;
    const sessions = new Set<string>();
    let database: DatabaseSync | undefined;
    try {
      database = openNodeSqliteDatabase(target.sqlitePath, { readOnly: true });
      for (const page of searchTextRepairPages(database)) {
        signal?.throwIfAborted();
        foundRows += page.length;
        for (const repair of page) {
          sessions.add(repair.sessionId);
        }
        if (!params.shouldRepair) {
          clean = false;
          continue;
        }
        try {
          repairedRows += runOpenClawAgentWriteTransaction(
            (writeDatabase) => writeSearchTextRepairs(writeDatabase.db, page),
            resolveTargetSqliteOptions(target, scan.env),
            {
              operationLabel: "doctor.session-transcript-search-text",
              repairAdmission: {
                integrityCheck: params.integrityCheck,
                integrityTables: ["session_transcript_fts"],
              },
            },
          );
        } catch (error) {
          clean = false;
          note(
            `- Failed to update chat search text for ${countLabel(page.length, "message")} (${target.agentId}): ${formatErrorMessage(error)}`,
            NOTE_TITLE,
          );
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      clean = false;
      note(
        `- Failed to inspect chat search text for ${target.agentId} (${target.sqlitePath}): ${formatErrorMessage(error)}`,
        NOTE_TITLE,
      );
    } finally {
      database?.close();
    }
    foundSessions += sessions.size;
    if (clean) {
      receipt?.complete();
    }
  }
  if (params.shouldRepair && repairedRows > 0) {
    note(
      `- Updated search text for ${countLabel(repairedRows, "message")} in ${countLabel(foundSessions, "session")} so names copied from macOS can be found with their usual spelling.`,
      NOTE_TITLE,
    );
  } else if (!params.shouldRepair && foundRows > 0) {
    note(
      [
        `- Found ${countLabel(foundRows, "message")} in ${countLabel(foundSessions, "session")} that chat search can miss when you type the usual spelling.`,
        '- Run "openclaw doctor --fix" to update their search text.',
      ].join("\n"),
      NOTE_TITLE,
    );
  }
}
