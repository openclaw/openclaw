import type { DatabaseSync } from "node:sqlite";
import { note } from "../../packages/terminal-core/src/note.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
} from "../infra/kysely-sync.js";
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

type SearchTextRepair = { rowid: number; text: string; normalized: string };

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

function readSearchTextRepairs(database: DatabaseSync): Map<string, SearchTextRepair[]> {
  const db = getNodeSqliteKysely<SearchTextDatabase>(database);
  const repairs = new Map<string, SearchTextRepair[]>();
  for (const row of iterateSqliteQuerySync(
    database,
    db.selectFrom("session_transcript_fts").select(["rowid", "session_id", "text"]),
  )) {
    if (typeof row.text !== "string" || !NON_ASCII.test(row.text)) {
      continue;
    }
    const normalized = row.text.normalize("NFC");
    if (normalized === row.text) {
      continue;
    }
    const sessionRepairs = repairs.get(row.session_id) ?? [];
    sessionRepairs.push({ rowid: row.rowid, text: row.text, normalized });
    repairs.set(row.session_id, sessionRepairs);
  }
  return repairs;
}

function writeSearchTextRepairs(
  database: EngineConnection,
  sessionId: string,
  repairs: readonly SearchTextRepair[],
): number {
  const db = getNodeSqliteKysely<SearchTextDatabase>(database);
  return withSqliteDatabaseWriteScope(database, [sqliteSessionIdWriteScope(sessionId)], () => {
    let written = 0;
    for (const repair of repairs) {
      const updated = executeSqliteQuerySync(
        database,
        db
          .updateTable("session_transcript_fts")
          .set({ text: repair.normalized })
          .where("rowid", "=", repair.rowid)
          .where("session_id", "=", sessionId)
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
            if (readSearchTextRepairs(database).size > 0) {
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
    let repairs: Map<string, SearchTextRepair[]>;
    let database: DatabaseSync | undefined;
    try {
      database = openNodeSqliteDatabase(target.sqlitePath, { readOnly: true });
      repairs = readSearchTextRepairs(database);
    } catch (error) {
      signal?.throwIfAborted();
      note(
        `- Failed to inspect chat search text for ${target.agentId} (${target.sqlitePath}): ${formatErrorMessage(error)}`,
        NOTE_TITLE,
      );
      continue;
    } finally {
      database?.close();
    }
    for (const [sessionId, sessionRepairs] of repairs) {
      signal?.throwIfAborted();
      foundSessions += 1;
      foundRows += sessionRepairs.length;
      if (!params.shouldRepair) {
        clean = false;
        continue;
      }
      try {
        repairedRows += runOpenClawAgentWriteTransaction(
          (writeDatabase) => writeSearchTextRepairs(writeDatabase.db, sessionId, sessionRepairs),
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
          `- Failed to update chat search text for session ${sessionId} (${target.agentId}): ${formatErrorMessage(error)}`,
          NOTE_TITLE,
        );
      }
    }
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
