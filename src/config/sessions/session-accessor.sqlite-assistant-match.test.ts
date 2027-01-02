import type { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import { admitSqliteSchema } from "../../infra/sqlite-schema-facts.js";
import { resolveZstdCodec } from "../../infra/zstd-codec.js";
import { findAssistantTranscriptEventInDatabase } from "./session-accessor.sqlite-read.js";
import { readTranscriptEventIdentity } from "./session-accessor.sqlite-transcript-identity.js";
import type {
  SessionTranscriptEventMatch,
  SessionTranscriptMatchDiagnostics,
} from "./session-history-read.types.js";
import { findTranscriptEventMatchingInDatabase } from "./session-transcript-match-read.js";
import { prepareTranscriptPayload, type TranscriptPayloadRecord } from "./transcript-payload.js";
import { deriveTranscriptPredicateFields } from "./transcript-predicate-fields.js";

describe("persisted assistant transcript matching", () => {
  let db: DatabaseSync;
  const sessionId = "assistant-match";

  beforeAll(() => {
    db = openNodeSqliteDatabase(":memory:");
    db.exec(`CREATE TABLE transcript_events (
      session_id TEXT NOT NULL, seq INTEGER NOT NULL, event_json TEXT, event_zstd BLOB,
      event_utf8_bytes INTEGER, navigation_json TEXT,
      navigation_type TEXT, navigation_custom_type TEXT, navigation_display INTEGER,
      message_role TEXT, navigation_last_type TEXT, navigation_last_custom_type TEXT,
      navigation_valid INTEGER, PRIMARY KEY (session_id, seq)
    ) STRICT;
    CREATE TABLE session_transcript_cold_archives (session_id TEXT PRIMARY KEY) STRICT;
    CREATE TABLE transcript_event_identities (
      session_id TEXT NOT NULL, event_id TEXT NOT NULL, seq INTEGER NOT NULL,
      message_idempotency_key TEXT, PRIMARY KEY (session_id, event_id)
    ) STRICT;
    CREATE UNIQUE INDEX idx_agent_transcript_message_idempotency
      ON transcript_event_identities(session_id, message_idempotency_key)
      WHERE message_idempotency_key IS NOT NULL`);
    admitSqliteSchema(db);
  });
  afterAll(() => db.close());
  beforeEach(() =>
    db.exec("DELETE FROM transcript_events; DELETE FROM transcript_event_identities"),
  );

  const insert = (seq: number, json: string, compress = false) => {
    const payload: TranscriptPayloadRecord = compress
      ? prepareTranscriptPayload(db, json)
      : {
          ...deriveTranscriptPredicateFields(json),
          event_json: json,
          event_zstd: null,
          event_utf8_bytes: Buffer.byteLength(json),
          navigation_json: null,
        };
    db.prepare("INSERT INTO transcript_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      sessionId,
      seq,
      payload.event_json,
      payload.event_zstd,
      payload.event_utf8_bytes,
      payload.navigation_json,
      payload.navigation_type,
      payload.navigation_custom_type,
      payload.navigation_display,
      payload.message_role,
      payload.navigation_last_type,
      payload.navigation_last_custom_type,
      payload.navigation_valid,
    );
    let event: unknown;
    try {
      event = JSON.parse(json);
    } catch {
      return payload;
    }
    const identity = readTranscriptEventIdentity(event);
    if (identity) {
      db.prepare("INSERT OR IGNORE INTO transcript_event_identities VALUES (?, ?, ?, ?)").run(
        sessionId,
        identity.eventId,
        seq,
        identity.messageIdempotencyKey,
      );
    }
    return payload;
  };

  const find = (match: SessionTranscriptEventMatch) =>
    findTranscriptEventMatchingInDatabase(
      { db, path: ":memory:" },
      { target: { agentId: "main", sessionId }, match },
    );

  const answer = {
    id: "answer",
    message: { role: "assistant", idempotencyKey: "wanted", content: "complete answer" },
  };
  it.each([
    [" padded ", " padded ", true],
    ["padded", " padded ", false],
  ] as const)("retains exact payload matching for key %j and payload %j", (key, stored, found) => {
    const event = { ...answer, message: { ...answer.message, idempotencyKey: stored } };
    insert(0, JSON.stringify(event));
    expect(find({ kind: "idempotency", key })).toEqual(found ? { event } : undefined);
  });
  it("retains the last duplicate message envelope in a compressed JavaScript match", () => {
    const event = {
      ...answer,
      message: { ...answer.message, content: "complete answer ".repeat(256) },
    };
    const json =
      '{"id":"answer","message":{"role":"user","idempotencyKey":"other"},"message":{"role":"assistant","idempotencyKey":"wanted","content":"complete answer"}}'.replace(
        "complete answer",
        event.message.content,
      );
    expect(insert(0, json, true).event_zstd).not.toBeNull();
    expect(
      findAssistantTranscriptEventInDatabase({ db }, sessionId, event.message.idempotencyKey),
    ).toEqual({ event });
    expect(findAssistantTranscriptEventInDatabase({ db }, sessionId, "other")).toBeUndefined();
    expect(
      find({ kind: "idempotency", key: event.message.idempotencyKey, assistant: true }),
    ).toEqual({ event });
    expect(find({ kind: "idempotency", key: "other" })).toBeUndefined();
  });

  it("decodes only selected compressed canonical candidates", () => {
    const codec = resolveZstdCodec();
    if (!codec) {
      throw new Error("Transcript matching regression requires native zstd support");
    }
    const event = {
      id: "old-answer",
      message: {
        role: "assistant",
        idempotencyKey: "wanted",
        __openclaw: { runId: "wanted-run" },
        content: "complete answer ".repeat(256),
        provider: "openclaw",
        model: "delivery-mirror",
      },
    };
    expect(insert(0, JSON.stringify(event), true).event_zstd).not.toBeNull();
    for (let seq = 1; seq <= 12; seq++) {
      insert(
        seq,
        JSON.stringify({
          ...event,
          id: `unrelated-${seq}`,
          message: {
            ...event.message,
            role: seq % 2 ? "toolResult" : "assistant",
            idempotencyKey: "other",
            __openclaw: { runId: "other-run" },
          },
        }),
        true,
      );
    }
    const decode = vi.spyOn(codec, "decompress");
    const sql = trackSqliteStatementExecutions(db, ["transcript"], (query) =>
      query.includes('from "transcript_events"') ? "transcript" : null,
    );
    try {
      for (const match of [
        { kind: "visible-final", runId: "missing" },
        { kind: "idempotency", key: "missing" },
      ] satisfies SessionTranscriptEventMatch[]) {
        decode.mockClear();
        sql.counts.transcript = 0;
        expect(find(match)).toBeUndefined();
        expect(decode).not.toHaveBeenCalled();
        expect(sql.counts.transcript).toBe(match.kind === "idempotency" ? 0 : 1);
      }
      for (const match of [
        { kind: "visible-final", runId: "wanted-run" },
        { kind: "idempotency", key: "wanted", assistant: true, runId: "wanted-run" },
        { kind: "idempotency", key: "wanted", deliveryMirror: true },
      ] satisfies SessionTranscriptEventMatch[]) {
        decode.mockClear();
        sql.counts.transcript = 0;
        expect(find(match)).toEqual({ event });
        expect(decode).toHaveBeenCalledTimes(1);
        expect(sql.counts.transcript).toBe(2);
      }
      decode.mockClear();
      sql.counts.transcript = 0;
      expect(find({ kind: "latest" })).toMatchObject({ event: { id: "unrelated-12" } });
      expect(decode).toHaveBeenCalledTimes(1);
      expect(sql.counts.transcript).toBe(1);
    } finally {
      sql.restore();
      decode.mockRestore();
    }
  });

  it("reads only custom rows when finding a custom entry", () => {
    const checkpoint = {
      type: "custom",
      id: "checkpoint",
      customType: "openclaw.system-prompt",
      data: { usageRanking: { rankedIds: ["read"] } },
    };
    insert(0, JSON.stringify(checkpoint));
    db.exec(`UPDATE transcript_events SET navigation_type = NULL, navigation_last_type = NULL
      WHERE session_id = '${sessionId}' AND seq = 0`);
    insert(1, JSON.stringify({ type: "custom", id: "ttl", customType: "openclaw.cache-ttl" }));
    for (let seq = 2; seq <= 41; seq++) {
      insert(seq, JSON.stringify({ type: "message", id: `m${seq}`, message: { role: "user" } }));
    }
    insert(
      42,
      '{"type":"custom","id":"masked","customType":"openclaw.system-prompt","type":"message","message":{"role":"user"}}',
    );
    const diagnostics: SessionTranscriptMatchDiagnostics = {
      selector: "custom-entry",
      outcome: "incomplete",
      rowsVisited: 0,
      projectedRows: 0,
      identityRows: 0,
      coldRows: 0,
    };
    const findCheckpoint = () =>
      findTranscriptEventMatchingInDatabase(
        { db, path: ":memory:" },
        {
          target: { agentId: "main", sessionId },
          match: { kind: "custom-entry", customType: "openclaw.system-prompt" },
          diagnostics,
        },
      );
    expect(findCheckpoint()).toEqual({ event: checkpoint });
    expect(diagnostics.rowsVisited).toBe(2);

    const deep = {
      ...checkpoint,
      id: "deep",
      data: JSON.parse(`${"[".repeat(1001)}0${"]".repeat(1001)}`),
    };
    expect(insert(43, JSON.stringify(deep)).navigation_valid).toBe(0);
    expect(findCheckpoint()).toMatchObject({ event: { id: "deep" } });
    db.exec(`UPDATE transcript_events SET navigation_type = NULL, navigation_last_type = NULL,
      navigation_valid = 1 WHERE session_id = '${sessionId}' AND seq = 43`);
    expect(findCheckpoint()).toMatchObject({ event: { id: "deep" } });
  });

  it("skips malformed and non-object rows while retaining SQLite-overdepth JSON", () => {
    insert(
      0,
      `{"id":"deep","message":{"role":"assistant","idempotencyKey":"wanted","content":${"[".repeat(1001)}0${"]".repeat(1001)}}}`,
    );
    for (const [index, value] of ['{"message":', '{"message":null}'].entries()) {
      insert(index + 1, value);
    }
    expect(findAssistantTranscriptEventInDatabase({ db }, sessionId, "wanted")).toMatchObject({
      event: { id: "deep", message: { role: "assistant", idempotencyKey: "wanted" } },
    });
    expect(find({ kind: "idempotency", key: "wanted", assistant: true })).toMatchObject({
      event: { id: "deep", message: { role: "assistant", idempotencyKey: "wanted" } },
    });
  });
});
