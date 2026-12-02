import {
  createDefaultWorkboardSessionsBoardSpec,
  normalizeWorkboardSessionsBoardSpec,
  patchWorkboardSessionsBoardSpec,
  type WorkboardSessionPlacement,
  type WorkboardSessionsBoard,
  type WorkboardSessionsBoardSpec,
} from "@openclaw/workboard-contract";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
  runSqliteImmediateTransactionSync,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import type {
  PersistedWorkboardBoard,
  WorkboardSessionPlacementWrite,
} from "./persistence-types.js";
import {
  SESSION_REFERENCE_FIELDS,
  type SessionReferenceEdits,
} from "./sessions-board-references.js";
import type { WorkboardSqlConnection } from "./sqlite-store-schema.js";

type SessionsBoardDatabase = {
  workboard_boards: { id: string; kind: string; sessions_spec: string | null; updated_at: number };
  workboard_session_placements: {
    board_id: string;
    session_key: string;
    column_id: string;
    source: WorkboardSessionPlacement["source"];
    reason: string;
    facts_hash: string;
    updated_at: number;
  };
};

// Match the previous defaults as persisted by contract normalization, including field/value order.
const PREVIOUS_DEFAULT_RULES = new Map(
  Object.entries({
    "needs-input": { health: ["waiting-on-user"] },
    working: { health: ["on-track", "grinding", "wrapping-up"], run: ["active"] },
    stuck: { health: ["stuck", "failed"] },
    "in-review": { pullRequest: ["open", "draft"] },
    merged: { pullRequest: ["merged"] },
    done: { health: ["done"] },
  }).map(([id, match]) => [id, JSON.stringify(match)]),
);

export class WorkboardSqliteSessionsBoardStore {
  constructor(
    private readonly db: WorkboardSqlConnection,
    private readonly boards: { lookup(key: string): PersistedWorkboardBoard | undefined },
  ) {}

  get(boardId: string): WorkboardSessionsBoard {
    const board = this.boards.lookup(boardId)?.board;
    if (!board) {
      throw new Error(`board not found: ${boardId}`);
    }
    if (board.kind !== "sessions" || !board.sessions) {
      throw new Error("This board is not a Sessions board.");
    }
    return { ...board, kind: "sessions", sessions: board.sessions };
  }

  update(
    boardId: string,
    patch: unknown,
    referenceEdits?: SessionReferenceEdits,
  ): WorkboardSessionsBoard {
    return runSqliteImmediateTransactionSync(this.db, () => {
      const current = this.get(boardId);
      let sessions = patchWorkboardSessionsBoardSpec(current.sessions, patch);
      if (referenceEdits) {
        const added = new Set(referenceEdits.added);
        const scope = { ...sessions.scope };
        let preserved = false;
        // Merge against the live stored spec, including references added by another writer.
        for (const field of SESSION_REFERENCE_FIELDS) {
          const before = new Set(current.sessions.scope?.[field]);
          const desired = new Set(scope[field]);
          // A concurrent removal must not turn an unchanged reference into an unverified add.
          for (const key of desired) {
            if (!before.has(key) && !added.has(key)) {
              throw new Error("Could not verify the saved session references. Refresh and retry.");
            }
          }
          const removable = new Set(referenceEdits.removable[field]);
          const desiredSize = desired.size;
          for (const key of before) {
            if (!removable.has(key)) {
              desired.add(key);
            }
          }
          if (desired.size !== desiredSize) {
            preserved = true;
            scope[field] = [...desired];
          }
        }
        if (preserved) {
          sessions = normalizeWorkboardSessionsBoardSpec({ ...sessions, scope });
        }
      }
      const updatedAt = Math.max(Date.now(), current.updatedAt + 1);
      executeSqliteQuerySync(
        this.db,
        getNodeSqliteKysely<SessionsBoardDatabase>(this.db)
          .updateTable("workboard_boards")
          .set({ sessions_spec: JSON.stringify(sessions), updated_at: updatedAt })
          .where("id", "=", boardId),
      );
      return { ...current, sessions, updatedAt };
    });
  }

  listPlacements(boardId: string): WorkboardSessionPlacement[] {
    const query = getNodeSqliteKysely<SessionsBoardDatabase>(this.db)
      .selectFrom("workboard_session_placements")
      .selectAll()
      .where("board_id", "=", boardId)
      .orderBy("session_key", "asc");
    return Array.from(iterateSqliteQuerySync(this.db, query), (row) => ({
      sessionKey: row.session_key,
      columnId: row.column_id,
      source: row.source,
      reason: row.reason,
      factsHash: row.facts_hash,
      updatedAt: row.updated_at,
    }));
  }

  repairPlacements(): { placements: number; boards: number } {
    return runSqliteImmediateTransactionSync(this.db, () => {
      const query = getNodeSqliteKysely<SessionsBoardDatabase>(this.db);
      const placements = Number(
        executeSqliteQuerySync(
          this.db,
          query.deleteFrom("workboard_session_placements").where("source", "!=", "operator"),
        ).numAffectedRows ?? 0n,
      );
      const defaults = createDefaultWorkboardSessionsBoardSpec().columns;
      let boards = 0;
      for (const { id } of executeSqliteQuerySync(
        this.db,
        query.selectFrom("workboard_boards").select("id").where("kind", "=", "sessions"),
      ).rows) {
        const board = this.get(id);
        if (
          board.sessions.columns.some((column) => {
            const previous = PREVIOUS_DEFAULT_RULES.get(column.id);
            return previous === undefined || JSON.stringify(column.match) !== previous;
          })
        ) {
          continue;
        }
        const columns = board.sessions.columns.map((column) => ({
          ...column,
          match: defaults.find((entry) => entry.id === column.id)?.match,
        }));
        if (
          columns.map((column) => column.id).join(",") ===
          [...PREVIOUS_DEFAULT_RULES.keys()].join(",")
        ) {
          columns.splice(1, 0, ...columns.splice(2, 1));
        }
        if (JSON.stringify(columns) !== JSON.stringify(board.sessions.columns)) {
          this.update(id, { columns });
          boards += 1;
        }
      }
      return { placements, boards };
    });
  }

  writePlacement(
    boardId: string,
    placement: WorkboardSessionPlacementWrite,
    expectedSpec: WorkboardSessionsBoardSpec,
  ): boolean {
    const expected = JSON.stringify(expectedSpec);
    return runSqliteImmediateTransactionSync(this.db, () => {
      const board = this.get(boardId);
      if (JSON.stringify(board.sessions) !== expected) {
        return false;
      }
      if (!board.sessions.columns.some((column) => column.id === placement.columnId)) {
        throw new Error(`Unknown sessions board column: ${placement.columnId}`);
      }
      const query = getNodeSqliteKysely<SessionsBoardDatabase>(this.db);
      const values = {
        column_id: placement.columnId,
        source: "operator" as const,
        reason: placement.reason,
        facts_hash: "",
        updated_at: Math.max(placement.updatedAt, (placement.expectedUpdatedAt ?? -1) + 1),
      };
      if (placement.expectedUpdatedAt === undefined) {
        return (
          executeSqliteQuerySync(
            this.db,
            query
              .insertInto("workboard_session_placements")
              .values({ board_id: boardId, session_key: placement.sessionKey, ...values })
              .onConflict((conflict) => conflict.columns(["board_id", "session_key"]).doNothing()),
          ).numAffectedRows === 1n
        );
      }
      return (
        executeSqliteQuerySync(
          this.db,
          query
            .updateTable("workboard_session_placements")
            .set(values)
            .where("board_id", "=", boardId)
            .where("session_key", "=", placement.sessionKey)
            .where("updated_at", "=", placement.expectedUpdatedAt),
        ).numAffectedRows === 1n
      );
    });
  }
}
