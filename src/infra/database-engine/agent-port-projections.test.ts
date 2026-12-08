import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { projectTranscriptNavigationFields } from "../../config/sessions/transcript-navigation-fields.js";
import { TRANSCRIPT_INSERT_BATCH_SIZE } from "../../config/sessions/transcript-payload.js";
import { rebuildAgentPortProjections } from "./agent-port-projections.js";

type Recorded = { sql: string; values: readonly unknown[] };
type TranscriptEventRow = {
  seq: string;
  created_at: string;
  event_json: string;
  navigation_json: string | null;
};

function transcriptEvents(count: number): TranscriptEventRow[] {
  return Array.from({ length: count }, (_, seq) => {
    const event = {
      type: "message",
      id: `m-${seq}`,
      parentId: seq === 0 ? null : `m-${seq - 1}`,
      timestamp: 1_000 + seq,
      message: { role: seq % 2 === 0 ? "user" : "assistant", content: `hello ${seq}` },
    };
    const navigation = { type: event.type, id: event.id, parentId: event.parentId };
    return {
      seq: String(seq),
      created_at: "1",
      event_json: JSON.stringify(event),
      navigation_json: JSON.stringify({ navigation }),
    };
  });
}

/** A recording stand-in for the network connection; the batching contract is its query count. */
function recordingPostgres(eventsBySession: Record<string, TranscriptEventRow[]>) {
  const queries: Recorded[] = [];
  const client = {
    async query(sql: string, values: readonly unknown[] = []) {
      queries.push({ sql, values });
      if (sql.includes("FROM session_windows")) {
        return {
          rows: Object.keys(eventsBySession).map((session_id) => ({
            session_id,
            generation: "generation",
            transcript_updated_at: "1",
          })),
        };
      }
      if (sql.includes("FROM transcript_events")) {
        const rows = eventsBySession[String(values[0])] ?? [];
        if (sql.includes("navigation_json")) {
          return {
            rows: rows.map((row) => {
              const navigation =
                row.navigation_json === null
                  ? (() => {
                      const event: unknown = JSON.parse(row.event_json);
                      return isRecord(event) ? projectTranscriptNavigationFields(event) : {};
                    })()
                  : JSON.parse(row.navigation_json).navigation;
              return {
                event_json: JSON.stringify(navigation),
                seq: row.seq,
                created_at: row.created_at,
              };
            }),
          };
        }
        if (sql.includes("ANY($2::bigint[])")) {
          const seqs = values[1] as number[];
          return { rows: rows.filter((row) => seqs.includes(Number(row.seq))) };
        }
        return { rows };
      }
      return { rows: [] };
    },
  };
  // SAFETY: the projection rebuild only calls query() on the PostgreSQL endpoint.
  return { queries, db: client as unknown as Client };
}

describe("rebuildAgentPortProjections on PostgreSQL", () => {
  it("writes transcript search rows in bounded batches that keep message order", async () => {
    const count = TRANSCRIPT_INSERT_BATCH_SIZE * 2 + 76;
    const { queries, db } = recordingPostgres({ "session-a": transcriptEvents(count) });

    await rebuildAgentPortProjections({ engine: "postgres", db, namespace: "agent_port" });

    const writes = queries.filter(({ sql }) => sql.includes("session_transcript_fts"));
    expect(
      writes.map(({ values }) => values.filter((value) => /^m-\d+$/.test(String(value)))),
    ).toEqual([
      Array.from({ length: TRANSCRIPT_INSERT_BATCH_SIZE }, (_, index) => `m-${index}`),
      Array.from(
        { length: TRANSCRIPT_INSERT_BATCH_SIZE },
        (_, index) => `m-${TRANSCRIPT_INSERT_BATCH_SIZE + index}`,
      ),
      Array.from({ length: 76 }, (_, index) => `m-${TRANSCRIPT_INSERT_BATCH_SIZE * 2 + index}`),
    ]);
    for (const { sql, values } of writes) {
      // Every row's content travels with its identity, and ids are allocated in message order.
      expect(sql).toContain("nextval");
      expect(sql).toContain('order by "position"');
      expect(values).toContain("session-a");
      expect(values.length).toBeLessThan(65_535);
    }
    const firstBatch = writes[0]!.values;
    const row = firstBatch.indexOf("m-1");
    expect(firstBatch.slice(row, row + 4)).toEqual(["m-1", "hello 1", "assistant", 1_001]);
  });

  it("batches per session and skips sessions without searchable messages", async () => {
    const { queries, db } = recordingPostgres({
      "session-a": transcriptEvents(3),
      "session-empty": [],
    });

    await rebuildAgentPortProjections({ engine: "postgres", db, namespace: "agent_port" });

    const writes = queries.filter(({ sql }) => sql.includes("session_transcript_fts"));
    expect(writes).toHaveLength(1);
    expect(writes[0]!.values).toContain("session-a");
  });

  it("reads bodies only for the selected path after scanning navigation", async () => {
    const root = {
      type: "message",
      id: "root",
      parentId: null,
      timestamp: 1_000,
      message: { role: "user", content: "visible" },
    };
    const hidden = Array.from({ length: 24 }, (_, index) => ({
      type: "message",
      id: `hidden-${index}`,
      parentId: "root",
      timestamp: 2_000 + index,
      message: { role: "assistant", content: "x".repeat(128 * 1024) },
    }));
    const leaf = {
      type: "leaf",
      id: "leaf",
      parentId: hidden.at(-1)!.id,
      targetId: "root",
    };
    const eventsBySession = {
      "session-a": [root, ...hidden, leaf].map((event, seq) => {
        const navigation = {
          type: event.type,
          id: event.id,
          parentId: event.parentId,
          ...("targetId" in event ? { targetId: event.targetId } : {}),
        };
        return {
          seq: String(seq),
          created_at: String(seq + 1),
          event_json: JSON.stringify(event),
          navigation_json: JSON.stringify({ navigation }),
        };
      }),
    };
    const { queries, db } = recordingPostgres(eventsBySession);

    await rebuildAgentPortProjections({ engine: "postgres", db, namespace: "agent_port" });

    const reads = queries.filter(({ sql }) => sql.includes("FROM transcript_events"));
    expect(reads).toHaveLength(2);
    expect(reads[0]!.sql).toContain("navigation_json");
    expect(reads[0]!.sql).not.toContain("SELECT event_json, seq");
    expect(reads[1]!.sql).toContain("ANY($2::bigint[])");
    expect(reads[1]!.values).toEqual(["session-a", [0]]);
    const writes = queries.filter(({ sql }) => sql.includes("session_transcript_fts"));
    expect(writes.flatMap(({ values }) => values)).toContain("root");
    expect(writes.flatMap(({ values }) => values)).not.toContain("hidden-0");
  });

  it("preserves exceptional legacy payloads while selecting navigation without JSONB", async () => {
    const root = {
      type: "message",
      id: "root",
      parentId: null,
      timestamp: 1_000,
      message: { role: "user", content: "visible" },
    };
    const exceptional = {
      type: "custom",
      id: "legacy-custom",
      parentId: "root",
      data: "a\u0000b\ud800",
    };
    const leaf = { type: "leaf", id: "leaf", parentId: exceptional.id, targetId: "root" };
    const events: TranscriptEventRow[] = [root, exceptional, leaf].map((event, seq) => ({
      seq: String(seq),
      created_at: String(seq + 1),
      event_json: JSON.stringify(event),
      navigation_json:
        seq === 1
          ? null
          : JSON.stringify({
              navigation: {
                type: event.type,
                id: event.id,
                ...("parentId" in event ? { parentId: event.parentId } : {}),
                ...("targetId" in event ? { targetId: event.targetId } : {}),
              },
            }),
    }));
    const { queries, db } = recordingPostgres({ "session-a": events });

    await rebuildAgentPortProjections({ engine: "postgres", db, namespace: "agent_port" });

    const reads = queries.filter(({ sql }) => sql.includes("FROM transcript_events"));
    expect(reads).toHaveLength(2);
    expect(reads[0]!.sql).toContain("json_typeof(event_json::json)");
    expect(reads[0]!.sql).toContain("json_each(event_json::json)");
    expect(reads[0]!.sql).not.toContain("event_json::jsonb");
    expect(reads[1]!.sql).toContain("ANY($2::bigint[])");
    expect(reads[1]!.values).toEqual(["session-a", [0]]);
    const writes = queries.filter(({ sql }) => sql.includes("session_transcript_fts"));
    expect(writes.flatMap(({ values }) => values)).toContain("root");
    expect(writes.flatMap(({ values }) => values)).not.toContain("legacy-custom");
  });
});
