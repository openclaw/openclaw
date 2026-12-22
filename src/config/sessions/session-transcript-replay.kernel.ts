import { RUNTIME_CONTEXT_CUSTOM_TYPE } from "@openclaw/llm-core/types";
import { sql } from "kysely";
import { projectSessionEntryMessage } from "../../../packages/agent-core/src/harness/session/session.js";
import {
  isSystemPromptUpdateBoundary,
  retireRuntimeContextPromptUpdate,
  SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE,
} from "../../../packages/agent-core/src/operator-messages.js";
import { jsonPathValue } from "../../infra/database-engine/json-values.js";
import {
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { withCurrentProjectionSnapshot } from "./session-accessor.sqlite-active-projection.js";
import { getActiveTranscriptKysely } from "./session-accessor.sqlite-projection-read.js";
import type { ResolvedTranscriptReadScope } from "./session-accessor.sqlite-scope.js";
import type { SessionTranscriptReadScope } from "./session-accessor.types.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
import { transcriptEventReadBytesSql } from "./session-transcript-read-bytes.js";
import { SessionTranscriptReadFenceError } from "./session-transcript-read-fence-error.js";
import { resolveSqliteSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import {
  isSessionTranscriptReplayMetadataType,
  validateSessionTranscriptReplaySelection,
  type SessionTranscriptReplayGroup,
  type SessionTranscriptReplaySelection,
} from "./session-transcript-replay.types.js";
import { transcriptPayloadRelation } from "./transcript-payload-read.js";
import {
  readTranscriptPayload,
  transcriptEventModelNavigationSql,
  transcriptEventNavigationSql,
} from "./transcript-payload.js";

export function readSessionTranscriptReplayGroupsCore(
  scope: SessionTranscriptReadScope,
  selection: SessionTranscriptReplaySelection,
  options: { resolvedScope?: ResolvedTranscriptReadScope } = {},
): SessionTranscriptReplayGroup[] {
  const maxBytes = validateSessionTranscriptReplaySelection(selection);
  return withCurrentProjectionSnapshot(
    scope,
    (projection) => {
      const { database, resolved } = projection;
      const db = getActiveTranscriptKysely(database);
      const fence = resolveSqliteSessionTranscriptReadFence({ database, ...resolved });
      if (fence && projection.generation !== fence.admission.generation) {
        throw new SessionTranscriptReadFenceError(
          "Current-turn transcript admission generation changed",
        );
      }
      let bytes = 0;
      const groups: SessionTranscriptReplayGroup[] = [];
      const navigation = transcriptEventNavigationSql(database.db, "event");
      const modelNavigation = transcriptEventModelNavigationSql(database.db, "event");
      const createReader = (beforeRawSeq: number) => {
        const selectRows = (source: "navigation" | "payload") =>
          db
            .selectFrom("session_transcript_active_events as active")
            .innerJoin(
              source === "navigation"
                ? "transcript_events as event"
                : transcriptPayloadRelation(database.db, "event"),
              (join) =>
                join
                  .onRef("event.session_id", "=", "active.session_id")
                  .onRef("event.seq", "=", "active.event_seq"),
            )
            .where("active.session_id", "=", resolved.sessionId)
            .where("active.event_seq", "<", beforeRawSeq);
        const rows = selectRows("navigation");
        const payloadRows = selectRows("payload");
        let operatorBoundary: number | undefined;
        const readOperatorBoundary = () => {
          for (const row of iterateSqliteQuerySync(
            database.db,
            rows
              .select(["active.active_position", modelNavigation.as("entry")])
              .where((eb) =>
                eb.or([
                  eb(jsonPathValue(database.db, navigation, sql.lit("$.type")), "in", [
                    "reset",
                    "compaction",
                  ]),
                  eb.and([
                    eb(jsonPathValue(database.db, navigation, sql.lit("$.type")), "=", "custom"),
                    eb(
                      jsonPathValue(database.db, navigation, sql.lit("$.customType")),
                      "=",
                      "openclaw.system-prompt",
                    ),
                  ]),
                ]),
              )
              .orderBy("active.active_position", "desc"),
          )) {
            if (isSystemPromptUpdateBoundary(JSON.parse(row.entry))) {
              return row.active_position;
            }
          }
          return -1;
        };
        const metadata = rows.select([
          "active.active_position",
          "active.event_seq",
          transcriptEventReadBytesSql("event").as("bytes"),
          jsonPathValue(database.db, navigation, sql.lit("$.type")).as("type"),
          jsonPathValue(database.db, navigation, sql.lit("$.message.role")).as("role"),
          jsonPathValue(database.db, navigation, sql.lit("$.customType")).as("customType"),
          jsonPathValue(database.db, modelNavigation, sql.lit("$.details.kind")).as("operatorKind"),
        ]);
        const hydrate = (row: { event_seq: number; bytes: number }) => {
          bytes += row.bytes + 1;
          if (bytes > maxBytes) {
            throw new RangeError(`Session transcript replay exceeds maxBytes (${maxBytes})`);
          }
          const payload = executeSqliteQueryTakeFirstSync(
            database.db,
            payloadRows
              .select(["event.event_json", "event.event_zstd", "event.event_utf8_bytes"])
              .where("active.event_seq", "=", row.event_seq),
          );
          if (!payload) {
            throw new Error("Selected replay entry disappeared inside its snapshot");
          }
          const entry: unknown = JSON.parse(readTranscriptPayload(payload));
          if (!isIndexedSessionEntry(entry)) {
            throw new Error("Selected replay entry is not a readable session entry");
          }
          return projectSessionEntryMessage(entry);
        };
        return {
          metadata,
          hydrate,
          operatorBoundary: () => (operatorBoundary ??= readOperatorBoundary()),
        };
      };
      const fenced = createReader(fence?.beforeRawSeq ?? Number.MAX_SAFE_INTEGER);
      const admitted = fence ? createReader(Number.MAX_SAFE_INTEGER) : fenced;
      for (const entryId of new Set(selection.entryIds)) {
        const { metadata, hydrate, operatorBoundary } =
          entryId === fence?.admission.entryId ? admitted : fenced;
        const user = executeSqliteQueryTakeFirstSync(
          database.db,
          metadata
            .innerJoin("transcript_event_identities as identity", (join) =>
              join
                .onRef("identity.session_id", "=", "active.session_id")
                .onRef("identity.seq", "=", "active.event_seq"),
            )
            .where("identity.event_id", "=", entryId)
            .where("identity.session_id", "=", resolved.sessionId),
        );
        if (!user || user.type !== "message" || user.role !== "user") {
          continue;
        }
        const message = hydrate(user);
        if (!message) {
          continue;
        }
        const group: SessionTranscriptReplayGroup = { entryId, message, carriers: [] };
        for (let position = user.active_position + 1; ; position += 1) {
          const next = executeSqliteQueryTakeFirstSync(
            database.db,
            metadata.where("active.active_position", "=", position),
          );
          if (next && isSessionTranscriptReplayMetadataType(next.type, next.customType)) {
            continue;
          }
          if (
            !next ||
            next.type !== "custom_message" ||
            (next.customType !== RUNTIME_CONTEXT_CUSTOM_TYPE &&
              next.customType !== SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE)
          ) {
            break;
          }
          if (
            next.operatorKind === "prompt-update" &&
            next.customType === SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE &&
            next.active_position < operatorBoundary()
          ) {
            continue;
          }
          const hydrated = hydrate(next);
          const carrier =
            hydrated?.role === "custom" && next.active_position < operatorBoundary()
              ? retireRuntimeContextPromptUpdate(hydrated)
              : hydrated;
          if (carrier) {
            group.carriers.push(carrier);
          }
        }
        groups.push(group);
      }
      return groups;
    },
    { ...options, readOnly: true },
  );
}
