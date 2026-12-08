import {
  requestSessionEntriesCurrentAdmission,
  requestSessionEntryCurrentAdmission,
} from "../config/sessions/session-entry-current-admission.worker.js";
import { executeSqliteQuerySync } from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { normalizeSqliteNumber } from "../infra/sqlite-number.js";
import { SESSION_WATCH_PROVENANCE_EXPLICIT } from "../state/session-watch-cursor-provenance.js";
import type {
  WorkerOperationHandlers,
  WorkerWriteOperationContext,
} from "../state/worker-operation-registry.js";
import {
  getSessionStateKysely,
  isAmbientGroupWatchCursor,
  pruneSessionStateEventsInDatabase,
  readCursor,
  upsertSeedCursor,
  type SessionStateNotice,
} from "./session-state-events.kernel.js";
import { readSessionStateSequence } from "./session-state-events.read.worker.js";
import {
  isSessionStateWatchAddress,
  sessionStateWatchAgentId,
} from "./session-state-events.watch-address.js";
import type { SessionStateWorkerOperations } from "./session-state-events.worker-contract.js";
import { AMBIENT_SESSION_STATE_BATCH_LIMIT } from "./session-state-notice-text.js";
import { captureSessionUpstreamMutation } from "./session-upstream-links-publication.worker.js";
import { deleteSessionUpstreamLinkInDatabase } from "./session-upstream-links.kernel.js";

function acknowledgeSessionStateCursors(
  db: EngineConnection,
  input: Pick<
    SessionStateWorkerOperations["sessionState.acknowledge"]["input"],
    "watcherSessionKey" | "cursors" | "now"
  >,
): SessionStateNotice[] {
  const { watcherSessionKey, cursors, now } = input;
  const followups: SessionStateNotice[] = [];
  for (const { targetSessionKey, watcherStorePath } of cursors) {
    const row = readCursor(db, watcherSessionKey, targetSessionKey);
    if (!row || row.watcher_store_path !== watcherStorePath) {
      continue;
    }
    const notified = normalizeSqliteNumber(row.notified_sequence) ?? 0;
    const material = normalizeSqliteNumber(row.material_sequence) ?? 0;
    executeSqliteQuerySync(
      db,
      getSessionStateKysely(db)
        .updateTable("session_watch_cursors")
        .set({
          last_seen_sequence: notified,
          notified_sequence: Math.max(material, notified),
          updated_at: now,
        })
        .where("watcher_session_key", "=", watcherSessionKey)
        .where("target_session_key", "=", targetSessionKey),
    );
    if (material > notified) {
      followups.push({
        watcherSessionKey,
        watcherStorePath,
        targetSessionKey,
        lastSeenSequence: notified,
        queueOnly: isAmbientGroupWatchCursor(row),
      });
    }
  }
  return followups;
}

export const sessionStateOperations = {
  "sessionState.cleanup": (
    input: SessionStateWorkerOperations["sessionState.cleanup"]["input"],
    context,
  ) => {
    return context.writeAdmitted(({ db }) =>
      captureSessionUpstreamMutation(db, () => {
        const kysely = getSessionStateKysely(db);
        if (input.kind === "delete") {
          deleteSessionUpstreamLinkInDatabase(db, input.sessionKey, input.agentId);
          for (const table of ["session_state_events", "session_state_heads"] as const) {
            executeSqliteQuerySync(
              db,
              kysely
                .deleteFrom(table)
                .where("session_key", "=", input.sessionKey)
                .where("agent_id", "=", input.agentId),
            );
          }
        }
        const cursorOwner = sessionStateWatchAgentId(input.sessionKey);
        const cursors =
          cursorOwner && (input.kind === "reset" || cursorOwner === input.agentId)
            ? executeSqliteQuerySync(
                db,
                kysely
                  .selectFrom("session_watch_cursors")
                  .select(["watcher_session_key", "target_session_key"])
                  .where((eb) =>
                    input.kind === "reset"
                      ? eb("watcher_session_key", "=", input.sessionKey)
                      : eb.or([
                          eb("watcher_session_key", "=", input.sessionKey),
                          eb("target_session_key", "=", input.sessionKey),
                        ]),
                  ),
              ).rows
            : [];
        for (const cursor of cursors) {
          if (
            !isSessionStateWatchAddress({
              watcherSessionKey: cursor.watcher_session_key,
              targetSessionKey: cursor.target_session_key,
            })
          ) {
            continue;
          }
          executeSqliteQuerySync(
            db,
            kysely
              .deleteFrom("session_watch_cursors")
              .where("watcher_session_key", "=", cursor.watcher_session_key)
              .where("target_session_key", "=", cursor.target_session_key),
          );
        }
      }),
    );
  },
  "sessionState.sweep": (
    { cursors, now }: SessionStateWorkerOperations["sessionState.sweep"]["input"],
    context,
  ) => {
    return context.writeAdmitted(({ db }) => {
      const notices: SessionStateNotice[] = [];
      for (const { watcherSessionKey, targetSessionKey, watcherStorePath } of cursors) {
        const row = readCursor(db, watcherSessionKey, targetSessionKey);
        if (!row || (row.watcher_store_path ?? null) !== watcherStorePath) {
          continue;
        }
        const material = normalizeSqliteNumber(row.material_sequence) ?? 0;
        const lastSeen = normalizeSqliteNumber(row.last_seen_sequence) ?? 0;
        if (material <= lastSeen) {
          continue;
        }
        executeSqliteQuerySync(
          db,
          getSessionStateKysely(db)
            .updateTable("session_watch_cursors")
            .set({ notified_sequence: material, updated_at: now })
            .where("watcher_session_key", "=", watcherSessionKey)
            .where("target_session_key", "=", targetSessionKey),
        );
        notices.push({
          watcherSessionKey,
          watcherStorePath,
          targetSessionKey,
          lastSeenSequence: lastSeen,
          queueOnly: isAmbientGroupWatchCursor(row),
        });
      }
      return notices;
    });
  },
  "sessionState.registerWatch": (
    input: SessionStateWorkerOperations["sessionState.registerWatch"]["input"],
    context,
  ) => {
    const database = context.open();
    if (!isSessionStateWatchAddress(input)) {
      return { registered: false, pendingNotice: undefined };
    }
    const admit = (stage: "prepare" | "transaction" | "commit") =>
      requestSessionEntriesCurrentAdmission(input.sessionEntryCurrentSources, {
        stage,
        facts: undefined,
      });
    const current = readCursor(database.db, input.watcherSessionKey, input.targetSessionKey);
    // Every human group turn reaches registration; an unchanged watch stays write-free.
    if (
      current?.watcher_store_path === input.watcherStorePath &&
      (input.provenance !== SESSION_WATCH_PROVENANCE_EXPLICIT ||
        current.provenance === input.provenance)
    ) {
      if (input.sessionEntryCurrentSources?.length) {
        admit("prepare");
      }
      return { registered: true, pendingNotice: undefined };
    }
    // Host admission must not hold the writer; current rows and commit authority
    // are still checked after acquiring the transaction.
    admit("transaction");
    return context.write(({ db }) => {
      let pendingNotice: SessionStateNotice | undefined;
      const existing = readCursor(db, input.watcherSessionKey, input.targetSessionKey);
      if (existing?.watcher_store_path === input.watcherStorePath) {
        if (
          input.provenance === SESSION_WATCH_PROVENANCE_EXPLICIT &&
          existing.provenance !== input.provenance
        ) {
          if (
            (normalizeSqliteNumber(existing.material_sequence) ?? 0) >
            (normalizeSqliteNumber(existing.last_seen_sequence) ?? 0)
          ) {
            pendingNotice = {
              watcherSessionKey: input.watcherSessionKey,
              watcherStorePath: input.watcherStorePath,
              targetSessionKey: input.targetSessionKey,
              lastSeenSequence: normalizeSqliteNumber(existing.last_seen_sequence) ?? 0,
              queueOnly: false,
            };
          }
          executeSqliteQuerySync(
            db,
            getSessionStateKysely(db)
              .updateTable("session_watch_cursors")
              .set({ provenance: input.provenance })
              .where("watcher_session_key", "=", input.watcherSessionKey)
              .where("target_session_key", "=", input.targetSessionKey),
          );
        }
      } else {
        upsertSeedCursor({
          db,
          ...input,
          sequence: readSessionStateSequence(db, input.targetSessionKey, input.targetAgentId),
        });
      }
      admit("commit");
      return { registered: true, pendingNotice };
    });
  },
  "sessionState.consumeAmbient": (
    input: SessionStateWorkerOperations["sessionState.consumeAmbient"]["input"],
    context,
  ) =>
    context.writeAdmitted(({ db }) => {
      const followups = acknowledgeSessionStateCursors(db, input);
      const rows = executeSqliteQuerySync(
        db,
        getSessionStateKysely(db)
          .selectFrom("session_watch_cursors")
          .selectAll()
          .where("watcher_session_key", "=", input.watcherSessionKey)
          .where(
            "watcher_store_path",
            input.watcherStorePath === null ? "is" : "=",
            input.watcherStorePath,
          )
          // Promotion changes wake routing, not eligibility to reconcile pending activity.
          .$if(followups.length > 0, (query) =>
            query.where(
              "target_session_key",
              "not in",
              followups.map((notice) => notice.targetSessionKey),
            ),
          )
          .whereRef("material_sequence", ">", "last_seen_sequence")
          .orderBy("notified_sequence", "asc")
          .orderBy("target_session_key", "asc")
          .limit(AMBIENT_SESSION_STATE_BATCH_LIMIT),
      ).rows;
      return rows
        .map((row): SessionStateNotice => ({
          watcherSessionKey: input.watcherSessionKey,
          watcherStorePath: input.watcherStorePath,
          targetSessionKey: row.target_session_key,
          lastSeenSequence: normalizeSqliteNumber(row.last_seen_sequence) ?? 0,
          queueOnly: true,
        }))
        .concat(followups);
    }),
  "sessionState.acknowledge": (
    input: SessionStateWorkerOperations["sessionState.acknowledge"]["input"],
    context,
  ) => {
    const admit = (stage: "transaction" | "commit") =>
      requestSessionEntriesCurrentAdmission(input.sessionEntryCurrentSources, {
        stage,
        facts: undefined,
      });
    context.open();
    admit("transaction");
    return context.write(({ db }) => {
      const followups = acknowledgeSessionStateCursors(db, input);
      admit("commit");
      return followups;
    });
  },
  "sessionState.prune": (
    input: SessionStateWorkerOperations["sessionState.prune"]["input"],
    context,
  ) => {
    const admit = (stage: "transaction" | "commit") =>
      requestSessionEntryCurrentAdmission(input.sessionEntryCurrentSource, {
        stage,
        facts: undefined,
      });
    context.open();
    admit("transaction");
    return context.write(({ db }) => {
      pruneSessionStateEventsInDatabase(db, input.now);
      admit("commit");
    });
  },
} satisfies WorkerOperationHandlers<WorkerWriteOperationContext>;
