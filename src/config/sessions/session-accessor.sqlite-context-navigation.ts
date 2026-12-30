import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { sql } from "kysely";
import { jsonArrayElements } from "../../infra/database-engine/json-values.js";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import { iterateUnindexedActiveTranscriptNavigation } from "./session-accessor.sqlite-history-navigation.js";
import {
  selectActiveTranscriptIdentityRows,
  type CurrentTranscriptProjection,
} from "./session-accessor.sqlite-projection-read.js";

export function transcriptPositionSet(
  projection: CurrentTranscriptProjection,
  positions: number[],
) {
  return /* kysely-allow-raw: Numeric position sets use one binding on both database engines. */ sql<number>`(SELECT CAST(value AS BIGINT) FROM ${jsonArrayElements(projection.database.db, sql.val(JSON.stringify(positions)))})`;
}

export function readBoundedRetentionPositions(
  projection: CurrentTranscriptProjection,
  rows: readonly { event: TranscriptEvent; activePosition: number }[],
  ids: ReadonlySet<string>,
  beforeRawSeq?: number,
): ReadonlyMap<string, number> {
  const positions = new Map<string, number>();
  for (const { event, activePosition } of rows) {
    const id = asOptionalRecord(event)?.id;
    if (typeof id === "string" && ids.has(id) && !positions.has(id)) {
      positions.set(id, activePosition);
    }
  }
  const missing = [...ids].filter((id) => !positions.has(id));
  if (missing.length > 0) {
    // A side append can store the anchor after its child. Only the actual read
    // fence bounds storage, not the last materialized row.
    const anchors = executeSqliteQuerySync(
      projection.database.db,
      selectActiveTranscriptIdentityRows(projection.database)
        .select(["identity.event_id", "active.active_position"])
        .where("identity.session_id", "=", projection.resolved.sessionId)
        .where("identity.event_id", "in", missing)
        .$if(beforeRawSeq !== undefined, (query) =>
          query.where("identity.seq", "<", beforeRawSeq!),
        ),
    ).rows;
    for (const anchor of anchors) {
      positions.set(anchor.event_id, anchor.active_position);
    }
  }
  if (projection.hasUnindexedPrefix) {
    // Resolve the first active occurrence across imported and indexed rows
    // even when the original anchor fell outside the materialized suffix.
    const unresolved = new Set(ids);
    for (const row of iterateUnindexedActiveTranscriptNavigation(projection, {
      eventIds: [...ids],
      maxRawSeq: beforeRawSeq === undefined ? undefined : beforeRawSeq - 1,
      first: true,
    })) {
      const id = row.event.id;
      if (typeof id === "string" && unresolved.delete(id)) {
        positions.set(id, Math.min(positions.get(id) ?? Infinity, row.active_position));
        if (unresolved.size === 0) {
          break;
        }
      }
    }
  }
  return positions;
}
