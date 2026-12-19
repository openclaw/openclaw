import path from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { sql } from "kysely";
import { afterEach, describe, expect, it, vi } from "vitest";
import { observeSqliteReadSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { createLegacyWorkerPromptFixture } from "../../commands/doctor-session-legacy-worker-prompts.test-support.js";
import { jsonValid } from "../../infra/database-engine/json-values.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../infra/kysely-sync.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import * as nodeSqlite from "../../infra/node-sqlite.js";
import { admitSqliteSchema } from "../../infra/sqlite-schema-facts.js";
import { resolveZstdCodec } from "../../infra/zstd-codec.js";
import { AGENT_ACTIVE_EVENT_FACTS_SCHEMA_VERSION } from "../../state/openclaw-schema-versions.js";
import {
  getMessageRangeReaders,
  parseActiveTranscriptMessageRow,
} from "./session-accessor.sqlite-projection-read.js";
import {
  projectModelContextEventSql,
  projectModelContextNavigationSql,
  projectResetBoundaryNavigationSql,
} from "./session-model-context-projection.js";
import { readTranscriptPayloadNavigation } from "./transcript-payload-navigation.js";
import {
  createTranscriptEventInserter,
  createTranscriptPayloadUpdater,
  prepareTranscriptPayload,
  prepareTranscriptPayloadForReuse,
  readTranscriptPayload,
  readTranscriptStorageEncoding,
  transcriptEventJsonSql,
  transcriptEventModelBytesSql,
  transcriptEventModelNavigationSql,
  transcriptEventNavigationSql,
  transcriptEventRetainedModelBytesSql,
  transcriptPredicateSql,
  transcriptEventResetNavigationSql,
  transcriptEventWithoutCustomDataBytesSql,
  type TranscriptPayloadRecord,
} from "./transcript-payload.js";
import {
  deriveTranscriptPredicateFields,
  type TranscriptPredicateFields,
} from "./transcript-predicate-fields.js";

type PayloadDatabase = { transcript_events: TranscriptPayloadRecord & { seq: number } };
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const nativeFixtureEvent =
  /* kysely-allow-raw: fixed identity fixture column provides the independent native comparison. */ sql.ref<string>(
    "transcript_events.event_json",
  );

function createTable(database: DatabaseSync): void {
  database.exec(`CREATE TABLE transcript_events (
    seq INTEGER PRIMARY KEY, event_json TEXT, event_zstd BLOB,
    event_utf8_bytes INTEGER, navigation_json TEXT,
    navigation_type TEXT, navigation_custom_type TEXT, navigation_display INTEGER NOT NULL DEFAULT 0,
    message_role TEXT, navigation_last_type TEXT, navigation_last_custom_type TEXT,
    navigation_valid INTEGER NOT NULL DEFAULT 1
  ) STRICT;
  CREATE TABLE session_transcript_active_event_facts (
    session_id TEXT NOT NULL, seq INTEGER NOT NULL, serialized_bytes INTEGER NOT NULL,
    dependency_navigation_json TEXT NOT NULL, PRIMARY KEY(session_id, seq)
  ) STRICT, WITHOUT ROWID`);
  admitSqliteSchema(database);
}

type PayloadFixture = Omit<TranscriptPayloadRecord, keyof TranscriptPredicateFields> &
  Partial<TranscriptPredicateFields>;

function insert(database: DatabaseSync, seq: number, row: PayloadFixture): void {
  const fields = {
    ...deriveTranscriptPredicateFields(row.event_json ?? row.navigation_json ?? "null"),
    ...row,
  };
  database
    .prepare(`INSERT INTO transcript_events (seq, event_json, event_zstd, event_utf8_bytes, navigation_json,
      navigation_type, navigation_custom_type, navigation_display, message_role, navigation_last_type,
      navigation_last_custom_type, navigation_valid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      seq,
      row.event_json,
      row.event_zstd,
      row.event_utf8_bytes,
      row.navigation_json,
      fields.navigation_type,
      fields.navigation_custom_type,
      fields.navigation_display,
      fields.message_role,
      fields.navigation_last_type,
      fields.navigation_last_custom_type,
      fields.navigation_valid,
    );
}

function readBody(database: DatabaseSync, seq: number, mode: "sql" | "row" = "sql") {
  const query = getNodeSqliteKysely<PayloadDatabase>(database)
    .selectFrom("transcript_events as event")
    .where("seq", "=", seq);
  if (mode === "row") {
    const row = executeSqliteQueryTakeFirstSync(
      database,
      query.select(["event.event_json", "event.event_zstd", "event.event_utf8_bytes"]),
    );
    return row && readTranscriptPayload(row);
  }
  return executeSqliteQueryTakeFirstSync(
    database,
    query.select(transcriptEventJsonSql(database, "event").as("body")),
  )?.body;
}

function compressedRecord(bytes: Uint8Array, rawBytes = bytes.byteLength): PayloadFixture {
  return {
    event_json: null,
    event_zstd: resolveZstdCodec().compress(bytes, 1, true),
    event_utf8_bytes: rawBytes,
    navigation_json: '{"type":"custom"}',
  };
}

function largeNavigationEvents() {
  const data = "x".repeat(128 * 1024);
  const turn = createLegacyWorkerPromptFixture({
    text: "Keep the attachment.",
    imageData: data,
    rule: "Rule A.",
  });
  const user = JSON.stringify({
    ...turn.user,
    id: "candidate-0",
    parentId: "base-checkpoint",
    message: {
      ...turn.user.message,
      content: [
        ...turn.user.message.content,
        { type: "image", data: "second-image", mimeType: "image/png" },
      ],
      __openclaw: turn.metadata,
    },
  });
  const checkpoint = JSON.stringify({
    type: "custom",
    id: "checkpoint-0",
    parentId: "answer-0",
    customType: "openclaw.system-prompt",
    unrelated: { keep: 0 },
    data: {
      ...turn.checkpoint,
      renderedPrefix: turn.checkpoint.prefix,
      restart: false,
      tools: [{ name: "large-tool", inputSchema: { type: "object", description: data } }],
    },
  });
  const duplicate = `{"type":"message","type":"custom","id":"first","id":"last","message":{"role":"user","content":[{"type":"image","data":"${data}"}]},"data":{"tools":[{"description":"${data}"}]}}`;
  return { user, checkpoint, duplicate };
}

describe("transcript payload storage boundary", () => {
  it("prepares UTF-8 frames without decoding a duplicate event string", () => {
    using database = openNodeSqliteDatabase(":memory:");
    admitSqliteSchema(database);
    const original = JSON.stringify({
      type: "message",
      message: { role: "assistant", content: "café 雪 🦞 \ufeff ".repeat(512) },
    });
    const decode = vi.spyOn(TextDecoder.prototype, "decode");
    let prepared: TranscriptPayloadRecord;
    try {
      prepared = prepareTranscriptPayload(database, original);
      expect(decode).not.toHaveBeenCalled();
    } finally {
      decode.mockRestore();
    }
    expect(prepared.event_zstd).not.toBeNull();
    expect(readTranscriptPayload(prepared)).toBe(original);
    for (const role of ["user", "assistant"]) {
      const event = { type: "message", id: "x".repeat(1100), message: { role, content: "" } };
      const json = JSON.stringify(event);
      const observation = observeSqliteReadSql(
        nodeSqlite.requireNodeSqlite().StatementSync.prototype,
      );
      try {
        expect(prepareTranscriptPayload(database, json, event).event_json).toBe(json);
        expect(observation.queries).toEqual([]);
      } finally {
        observation.restore();
      }
    }
    for (const surrogate of ["\ud800", "\udfff"]) {
      const malformed = `{"type":"custom","data":"${"x".repeat(2048)}${surrogate}"}`;
      const identity = prepareTranscriptPayload(database, malformed);
      expect(identity.event_json).toBe(malformed);
      expect(identity.event_zstd).toBeNull();
    }
  });

  it.skipIf(!nodeSqlite.supportsNodeSqliteJsonb())(
    "converts each large navigation input to native JSONB once",
    () => {
      const { user, checkpoint, duplicate } = largeNavigationEvents();
      using native = openNodeSqliteDatabase(":memory:");
      using database = openNodeSqliteDatabase(":memory:");
      admitSqliteSchema(native);
      admitSqliteSchema(database);
      const convert = native.prepare("SELECT jsonb(?) AS value");
      let conversions = 0;
      database.function("jsonb", { deterministic: true }, (value) => {
        conversions++;
        return convert.get(value)?.value ?? null;
      });
      for (const input of [user, checkpoint, duplicate]) {
        const expected = prepareTranscriptPayload(native, input);
        conversions = 0;
        const actual = prepareTranscriptPayload(database, input);
        if (input === duplicate) {
          expect(conversions).toBeLessThanOrEqual(1);
        } else {
          expect(conversions).toBe(1);
        }
        expect(actual).toEqual(expected);
        expect(readTranscriptPayload(actual)).toBe(input);
        expect(Buffer.byteLength(actual.navigation_json ?? "")).toBeLessThanOrEqual(16 * 1024);
      }
      conversions = 0;
      expect(readTranscriptPayloadNavigation(database, user, "{")).toBeNull();
      expect(readTranscriptPayloadNavigation(database, "{", '{"kind":"ignored"}')).toBeNull();
      expect(conversions).toBe(0);
    },
  );

  it.skipIf(
    typeof nodeSqlite.requireNodeSqlite().DatabaseSync.prototype.setAuthorizer !== "function",
  )("reads large navigation inputs without implicit statement recompilation", () => {
    const { user, checkpoint } = largeNavigationEvents();
    using database = openNodeSqliteDatabase(":memory:");
    admitSqliteSchema(database);
    const capture = (event: string) => {
      const captured: { sql: string; bindings: SQLInputValue[] }[] = [];
      const observation = observeSqliteReadSql(
        nodeSqlite.requireNodeSqlite().StatementSync.prototype,
        (query, bindings) => {
          if (captured.length === 0 && query.includes("navigation_json")) {
            captured.push({ sql: query, bindings: [...bindings] as SQLInputValue[] });
          }
        },
      );
      try {
        readTranscriptPayloadNavigation(database, event, '{"kind":"ignored"}');
      } finally {
        observation.restore();
      }
      expect(captured).toHaveLength(1);
      return captured[0]!;
    };
    const first = capture(user);
    const second = capture(checkpoint);
    expect(second.sql).toBe(first.sql);
    const held = database.prepare(first.sql);
    let callbacks = 0;
    database.setAuthorizer(() => {
      callbacks++;
      return nodeSqlite.requireNodeSqlite().constants.SQLITE_OK;
    });
    try {
      held.get(...first.bindings);
      callbacks = 0;
      for (const { bindings } of [second, first, first, second]) {
        held.get(...bindings);
      }
      expect(callbacks).toBe(0);
      database.exec("CREATE TABLE statement_schema_change (id INTEGER)");
      held.get(...first.bindings);
      expect(callbacks).toBeGreaterThan(0);
    } finally {
      database.setAuthorizer(null);
    }
  });

  it("reads legacy predicates lazily and uses the next payload write without JSON work", () => {
    using database = openNodeSqliteDatabase(":memory:");
    createTable(database);
    database.exec(`ALTER TABLE transcript_events ADD COLUMN session_id TEXT;
      ALTER TABLE transcript_events ADD COLUMN created_at INTEGER;
      INSERT INTO transcript_events (seq, session_id, event_json, created_at)
      VALUES (1, 'legacy', '{"type":"message","message":{"role":"user"}}', 1)`);
    using native = openNodeSqliteDatabase(":memory:");
    const nativeValid = native.prepare("SELECT json_valid(?) AS valid");
    let validations = 0;
    database.function("json_valid", { deterministic: true }, (value) => {
      validations++;
      return nativeValid.get(value)?.valid ?? 0;
    });
    const query = getNodeSqliteKysely<PayloadDatabase>(database)
      .selectFrom("transcript_events")
      .select([
        transcriptPredicateSql(database, "message_role").as("role"),
        transcriptPredicateSql(database, "navigation_valid").as("valid"),
      ])
      .where("seq", "=", 1);
    const read = () => executeSqliteQueryTakeFirstSync(database, query);
    expect(read()).toEqual({ role: "user", valid: 1 });
    expect(validations).toBeGreaterThan(0);
    createTranscriptPayloadUpdater(
      database,
      "legacy",
    )({
      seq: 1,
      ...prepareTranscriptPayload(database, '{"type":"message","message":{"role":"assistant"}}'),
    });
    validations = 0;
    expect(read()).toEqual({ role: "assistant", valid: 1 });
    expect(validations).toBe(0);
    createTranscriptPayloadUpdater(
      database,
      "legacy",
    )({
      seq: 1,
      ...prepareTranscriptPayload(database, "{"),
    });
    validations = 0;
    expect(read()).toEqual({ role: null, valid: 0 });
    expect(validations).toBe(0);
  });

  it("publishes predicate columns with inserts and rewrites and rolls both back together", () => {
    using database = openNodeSqliteDatabase(":memory:");
    createTable(database);
    database.exec(`ALTER TABLE transcript_events ADD COLUMN session_id TEXT;
      ALTER TABLE transcript_events ADD COLUMN created_at INTEGER`);
    const write = createTranscriptEventInserter(database, "session");
    write({
      seq: 1,
      createdAt: 1,
      eventJson: '{"type":"message","message":{"role":"user","role":"assistant"}}',
    });
    const read = () =>
      database
        .prepare(`SELECT navigation_type, navigation_last_type,
      navigation_display, message_role, navigation_valid FROM transcript_events WHERE seq = 1`)
        .get();
    const original = {
      navigation_type: "message",
      navigation_last_type: "message",
      navigation_display: 0,
      message_role: "user",
      navigation_valid: 1,
    };
    expect(read()).toEqual(original);
    database.exec(
      "INSERT INTO session_transcript_active_event_facts VALUES ('session', 1, 79, '{}')",
    );
    const facts = () =>
      database.prepare("SELECT * FROM session_transcript_active_event_facts").all();
    const beforeFacts = facts();
    database.exec("BEGIN");
    createTranscriptPayloadUpdater(
      database,
      "session",
    )({
      seq: 1,
      ...prepareTranscriptPayload(
        database,
        '{"type":"custom_message","type":"reset","display":true}',
      ),
    });
    expect(read()).toEqual({
      navigation_type: "custom_message",
      navigation_last_type: "reset",
      navigation_display: 1,
      message_role: null,
      navigation_valid: 1,
    });
    expect(facts()).toEqual([]);
    database.exec("ROLLBACK");
    expect(read()).toEqual(original);
    expect(facts()).toEqual(beforeFacts);
  });

  it.each([true, false])(
    "requires facts except in an admitted predecessor repair (legacy: %s)",
    (legacy) => {
      using database = openNodeSqliteDatabase(":memory:");
      createTable(database);
      database.exec(`ALTER TABLE transcript_events ADD COLUMN session_id TEXT;
      ALTER TABLE transcript_events ADD COLUMN created_at INTEGER;
      DROP TABLE session_transcript_active_event_facts;
      PRAGMA user_version = ${AGENT_ACTIVE_EVENT_FACTS_SCHEMA_VERSION - (legacy ? 1 : 0)};
      INSERT INTO transcript_events (seq, session_id, event_json, created_at) VALUES (1, 'repair', '{}', 1)`);
      admitSqliteSchema(database);
      database.exec("BEGIN");
      const rewrite = () =>
        createTranscriptPayloadUpdater(
          database,
          "repair",
        )({ seq: 1, ...prepareTranscriptPayload(database, '{"type":"custom","id":"repaired"}') });
      if (legacy) {
        expect(rewrite).not.toThrow();
        expect(database.prepare("SELECT event_json FROM transcript_events").get()?.event_json).toBe(
          '{"type":"custom","id":"repaired"}',
        );
      } else {
        expect(rewrite).toThrow(/session_transcript_active_event_facts/);
      }
      database.exec("ROLLBACK");
      expect(database.prepare("SELECT event_json FROM transcript_events").get()?.event_json).toBe(
        "{}",
      );
    },
  );

  it.each([
    ["UTF-16le", "UTF-8"],
    ["UTF-8", "UTF-16le"],
  ])("recomputes a prepared %s frame for %s storage", (sourceEncoding, targetEncoding) => {
    const source = openNodeSqliteDatabase(":memory:");
    const target = openNodeSqliteDatabase(":memory:");
    try {
      source.exec(`PRAGMA encoding = '${sourceEncoding}'`);
      target.exec(`PRAGMA encoding = '${targetEncoding}'`);
      createTable(source);
      createTable(target);
      const observation = observeSqliteReadSql(
        nodeSqlite.requireNodeSqlite().StatementSync.prototype,
      );
      try {
        expect(readTranscriptStorageEncoding(source)).toBe(sourceEncoding);
        expect(readTranscriptStorageEncoding(target)).toBe(targetEncoding);
        expect(observation.queries).toEqual([]);
      } finally {
        observation.restore();
      }
      target.exec(`ALTER TABLE transcript_events ADD COLUMN session_id TEXT;
        ALTER TABLE transcript_events ADD COLUMN created_at INTEGER`);
      const eventJson = `{"type":"custom","id":"first","id":"last","data":"${"fixture".repeat(1024)}"}`;
      const prepared = prepareTranscriptPayloadForReuse(source, eventJson);
      expect(prepared.storageEncoding).toBe(sourceEncoding);
      const insertEvent = createTranscriptEventInserter(target, "session");
      insertEvent({
        seq: 1,
        eventJson,
        createdAt: 1,
        preparedPayload: prepared,
      });
      const stored = target
        .prepare(
          "SELECT event_json, event_zstd, event_utf8_bytes, navigation_json FROM transcript_events",
        )
        .get();
      expect(readBody(target, 1)).toBe(eventJson);
      expect(readBody(target, 1, "row")).toBe(eventJson);
      if (targetEncoding === "UTF-8") {
        expect(stored?.event_json).toBeNull();
        expect(stored?.event_zstd).toBeInstanceOf(Uint8Array);
        expect(stored?.event_utf8_bytes).toBe(Buffer.byteLength(eventJson));
      } else {
        expect(stored).toEqual({
          event_json: eventJson,
          event_zstd: null,
          event_utf8_bytes: null,
          navigation_json: null,
        });
      }
    } finally {
      source.close();
      target.close();
    }
  });

  it("keeps malformed, giant and oversized-navigation identities usable without the codec", () => {
    const database = openNodeSqliteDatabase(":memory:");
    try {
      createTable(database);
      const originals = [
        ["", null, null, 0],
        ['{"type":"custom", invalid', null, null, 0],
        [`{"type":"custom","data":"${"x".repeat(2048)}`, null, null, 0],
        [`{"type":"custom","data":${"[".repeat(1001)}0${"]".repeat(1001)}}`, null, null, 0],
        [
          `{"type":"message","id":"nested","parentId":null,"appendMode":${"[".repeat(998)}0${"]".repeat(998)},"message":{"role":"user","content":"${"x".repeat(12 * 1024)}"}}`,
          "message",
          "user",
          1,
        ],
        [`{"type":"custom","data":"${"x".repeat(4 * 1024 * 1024)}"}`, "custom", null, 1],
        [
          `{"type":"message","message":{"provenance":{"extra":"${"x".repeat(17 * 1024)}"}}}`,
          "message",
          null,
          1,
        ],
        ['{"type":"custom","id":"\\ud800","data":"a\\u0000b"}', "custom", null, 1],
        [
          JSON.stringify({ type: "session", id: "header", version: 3, padding: "x".repeat(4096) }),
          "session",
          null,
          1,
        ],
        ['{"type":"custom","data":"literal\0nul"}', null, null, 0],
        ["null", null, null, 1],
      ] as const;
      for (const [seq, [original, type, role, valid]] of originals.entries()) {
        const prepared = prepareTranscriptPayload(database, original);
        expect(prepared).toEqual({
          event_json: original,
          event_zstd: null,
          event_utf8_bytes: Buffer.byteLength(original),
          navigation_json: null,
          navigation_type: type,
          navigation_custom_type: null,
          navigation_display: 0,
          message_role: role,
          navigation_last_type: type,
          navigation_last_custom_type: null,
          navigation_valid: valid,
        });
        insert(database, seq, prepared);
        expect(readBody(database, seq)).toBe(original);
        expect(readBody(database, seq, "row")).toBe(original);
      }
    } finally {
      database.close();
    }
  });

  it("measures raw model bytes once unless the row has replay state to remove", () => {
    const database = openNodeSqliteDatabase(":memory:");
    try {
      createTable(database);
      const message = { role: "assistant", content: "recorded text" };
      const serialize = (value: typeof message & { providerReplay?: unknown }) =>
        JSON.stringify({ type: "message", message: value });
      const plain = serialize(message);
      const inputs = [
        plain,
        serialize({ ...message, providerReplay: null }),
        serialize({ ...message, providerReplay: { type: "openai-responses-compaction" } }),
      ];
      for (const [seq, input] of inputs.entries()) {
        insert(database, seq, prepareTranscriptPayload(database, input));
      }
      let measured = 0;
      database.function("octet_length", (value) => {
        if (typeof value !== "string") {
          throw new TypeError("Expected a model projection");
        }
        measured++;
        return Buffer.byteLength(value);
      });
      const db = getNodeSqliteKysely<PayloadDatabase>(database);
      const costs = executeSqliteQuerySync(
        database,
        db
          .selectFrom("transcript_events")
          .select([
            transcriptEventModelBytesSql(database).as("full"),
            transcriptEventRetainedModelBytesSql(database).as("retained"),
          ])
          .orderBy("seq"),
      );
      expect(costs.rows.map(({ full, retained }) => [full, retained ?? full])).toEqual(
        inputs.map((input) => [Buffer.byteLength(input), Buffer.byteLength(plain)]),
      );
      expect(measured).toBe(5);
    } finally {
      database.close();
    }
  });

  it("preserves owner projections with text fallback JSON", () => {
    const jsonb = vi.spyOn(nodeSqlite, "supportsNodeSqliteJsonb").mockReturnValue(false);
    const database = openNodeSqliteDatabase(":memory:");
    try {
      createTable(database);
      const original = `{"type":"message","type":"reset","id":"first","id":"last","parentId":"parent","targetId":"target","appendParentId":"append","appendMode":"preserve","firstKeptEntryId":"kept","timestamp":"2026-01-01","message":{"role":"assistant","content":[{"type":"toolCall","id":"call","name":"read","arguments":{"large":"${"argument ".repeat(512)}"}}],"providerReplay":{"type":"checkpoint","data":"opaque"}},"message":{"role":"user","role":"toolResult","toolCallId":"call"}}`;
      const prepared = prepareTranscriptPayload(database, original);
      expect(prepared.event_zstd).not.toBeNull();
      insert(database, 0, {
        event_json: original,
        event_zstd: null,
        event_utf8_bytes: null,
        navigation_json: null,
      });
      insert(database, 1, prepared);
      const db = getNodeSqliteKysely<PayloadDatabase>(database);
      const stored = executeSqliteQueryTakeFirstSync(
        database,
        db
          .selectFrom("transcript_events")
          .select((eb) => [
            transcriptEventNavigationSql(database).as("navigation"),
            transcriptEventResetNavigationSql(database).as("reset"),
            transcriptEventModelNavigationSql(database).as("model"),
            transcriptEventModelBytesSql(database).as("modelBytes"),
            transcriptEventRetainedModelBytesSql(database).as("modelWithoutCheckpointBytes"),
            transcriptEventWithoutCustomDataBytesSql(database).as("withoutCustomDataBytes"),
            eb
              .fn<string>("json_extract", [
                transcriptEventNavigationSql(database),
                eb.val("$.type"),
              ])
              .as("first_type"),
            eb
              .fn<string>("json_extract", [
                transcriptEventNavigationSql(database),
                eb.val("$.message.role"),
              ])
              .as("first_role"),
          ])
          .where("seq", "=", 1),
      );
      const native = executeSqliteQueryTakeFirstSync(
        database,
        db
          .selectFrom("transcript_events")
          .select((eb) => [
            projectResetBoundaryNavigationSql(database, nativeFixtureEvent).as("reset"),
            projectModelContextNavigationSql(database, nativeFixtureEvent).as("model"),
            eb
              .fn<number>("octet_length", [
                projectModelContextEventSql(database, nativeFixtureEvent, sql.lit(0)),
              ])
              .as("modelBytes"),
            eb
              .fn<number>("octet_length", [
                projectModelContextEventSql(database, nativeFixtureEvent, sql.lit(1)),
              ])
              .as("modelWithoutCheckpointBytes"),
            eb
              .fn<number>("octet_length", [
                eb.fn<string>("json_remove", [nativeFixtureEvent, eb.val("$.data")]),
              ])
              .as("withoutCustomDataBytes"),
          ])
          .where("seq", "=", 0),
      );
      expect(stored?.first_type).toBe("message");
      expect(stored?.first_role).toBe("assistant");
      expect(JSON.parse(stored!.navigation)).toMatchObject({
        type: "reset",
        id: "last",
        targetId: "target",
        appendParentId: "append",
        appendMode: "preserve",
        firstKeptEntryId: "kept",
        message: { role: "toolResult" },
      });
      expect(stored).toMatchObject(native!);
      expect(readBody(database, 1)).toBe(original);
      expect(JSON.parse(stored!.model).message.content).toEqual([
        { type: "toolCall", id: "call", name: "read" },
      ]);
      expect(JSON.parse(stored!.model).message.providerReplay).toEqual({ type: "checkpoint" });
    } finally {
      database.close();
      jsonb.mockRestore();
    }
  });

  it("projects selected payloads once with native role semantics", () => {
    const envelope = '"message":{"timestamp":1}';
    const database = openNodeSqliteDatabase(":memory:");
    const decompress = vi.spyOn(resolveZstdCodec()!, "decompress");
    try {
      createTable(database);
      const fields =
        ',"content":[{"type":"text","text":"visible"}],"details":{"receipt":true},"__openclaw":{"upstreamUserText":"private"},"providerReplay":{"type":"checkpoint","data":"opaque"}';
      const original = `{"type":"message","data":"${"payload ".repeat(1024)}",${envelope.replaceAll("}", `${fields}}`)}}`;
      const prepared = prepareTranscriptPayload(database, original);
      expect(prepared.event_zstd).not.toBeNull();
      insert(database, 0, {
        event_json: original,
        event_zstd: null,
        event_utf8_bytes: null,
        navigation_json: null,
      });
      insert(database, 1, prepared);
      const db = getNodeSqliteKysely<PayloadDatabase>(database);
      for (const omitCheckpoint of [0, 1]) {
        for (const omission of [undefined, sql.val("body omitted")]) {
          const native = executeSqliteQueryTakeFirstSync(
            database,
            db
              .selectFrom("transcript_events")
              .select(
                projectModelContextEventSql(
                  database,
                  nativeFixtureEvent,
                  sql.val(omitCheckpoint),
                  omission,
                ).as("event"),
              )
              .where("seq", "=", 0),
          );
          for (const seq of [0, 1]) {
            decompress.mockClear();
            const stored = executeSqliteQueryTakeFirstSync(
              database,
              db
                .selectFrom("transcript_events")
                .select((eb) =>
                  projectModelContextEventSql(
                    database,
                    transcriptEventJsonSql(database),
                    eb.val(omitCheckpoint),
                    omission,
                    eb.fn("json_extract", [
                      transcriptEventNavigationSql(database),
                      eb.val("$.message.role"),
                    ]),
                    jsonValid(database, sql`coalesce(event_json, '{}')`),
                  ).as("event"),
                )
                .where("seq", "=", seq),
            );
            expect(stored).toEqual(native);
            expect(decompress).toHaveBeenCalledTimes(seq === 1 && prepared.event_zstd ? 1 : 0);
          }
        }
      }
    } finally {
      decompress.mockRestore();
      database.close();
    }
  });

  it("bounds retained backing storage across small payload decompressions", () => {
    const original = Buffer.from(`{"type":"custom","data":"${"x".repeat(2048)}雪🦞"}`);
    const codec = resolveZstdCodec();
    const compressed = codec.compress(original);
    const decoded = Array.from({ length: 64 }, () =>
      codec.decompress(compressed, original.byteLength),
    );

    for (const payload of decoded) {
      expect(payload).toEqual(original);
    }
    const backingStores = new Set(decoded.map((payload) => payload.buffer));
    const retainedBytes = [...backingStores].reduce(
      (total, backing) => total + backing.byteLength,
      0,
    );
    expect(retainedBytes).toBeLessThanOrEqual(
      2 * original.byteLength * decoded.length + 2 * Buffer.poolSize,
    );
  });

  it.each(["sql", "row"] as const)(
    "classifies missing and malformed bodies through %s reads",
    (mode) => {
      using database = openNodeSqliteDatabase(":memory:");
      createTable(database);
      insert(database, 7, {
        event_json: null,
        event_zstd: null,
        event_utf8_bytes: 128,
        navigation_json: '{"type":"message"}',
      });
      const read = () => readBody(database, 7, mode);
      expect(read).toThrow(
        expect.objectContaining({ name: "SessionTranscriptColdError", code: "TRANSCRIPT_COLD" }),
      );
      database.prepare("UPDATE transcript_events SET event_zstd = ?").run(Buffer.alloc(0));
      expect(read).toThrow(
        expect.objectContaining({
          name: "SessionTranscriptCorruptionError",
          code: "TRANSCRIPT_CORRUPT",
          message: expect.stringContaining("Restore a verified backup"),
        }),
      );
    },
  );

  it("bounds malformed frames and rejects size, checksum and UTF-8 corruption", () => {
    const database = openNodeSqliteDatabase(":memory:");
    try {
      createTable(database);
      const original = Buffer.from('{"type":"custom"}');
      const damaged = compressedRecord(original);
      const damagedBytes = Buffer.from(damaged.event_zstd!);
      const checksumOffset = damagedBytes.length - 1;
      damagedBytes.writeUInt8(damagedBytes.readUInt8(checksumOffset) ^ 1, checksumOffset);
      const records = [
        { ...damaged, event_zstd: damagedBytes },
        compressedRecord(original, original.byteLength - 1),
        compressedRecord(original, original.byteLength + 1),
        compressedRecord(Buffer.from([0xff])),
        compressedRecord(Buffer.alloc(4 * 1024 * 1024 + 1), 4 * 1024 * 1024),
        { ...damaged, event_utf8_bytes: 4 * 1024 * 1024 + 1 },
        { ...damaged, event_zstd: Buffer.alloc(4 * 1024 * 1024 + 1) },
        { ...damaged, event_utf8_bytes: null },
      ];
      for (const [seq, record] of records.entries()) {
        insert(database, seq, record);
        expect(() => readBody(database, seq)).toThrow();
        expect(() => readBody(database, seq, "row")).toThrow();
      }
      const withBom = Buffer.from('\ufeff{"type":"custom"}');
      insert(database, records.length, compressedRecord(withBom));
      expect(readBody(database, records.length)).toBe(withBom.toString("utf8"));
      expect(readBody(database, records.length, "row")).toBe(withBom.toString("utf8"));
    } finally {
      database.close();
    }
  });

  it("materializes selected identity and compressed message rows without decoding excluded corruption", () => {
    const database = openNodeSqliteDatabase(":memory:");
    try {
      createTable(database);
      const messages = [
        { type: "message", id: "identity", message: { role: "user", content: "identity 🦞" } },
        {
          type: "message",
          id: "compressed",
          message: { role: "assistant", content: "雪🦞".repeat(4096) },
        },
      ];
      insert(database, 0, {
        event_json: null,
        event_zstd: Buffer.from([1, 2, 3]),
        event_utf8_bytes: 4096,
        navigation_json: null,
      });
      for (const [index, message] of messages.entries()) {
        insert(database, index + 1, prepareTranscriptPayload(database, JSON.stringify(message)));
      }
      database.exec(`ALTER TABLE transcript_events ADD COLUMN session_id TEXT DEFAULT 'selected';
        CREATE TABLE session_transcript_active_events (
          session_id TEXT, event_seq INTEGER, message_position INTEGER
        );
        INSERT INTO session_transcript_active_events VALUES ('selected', 0, 0), ('selected', 1, 1), ('selected', 2, 2)`);
      const readers = getMessageRangeReaders({ db: database, agentId: "main", path: ":memory:" });
      const range = { sessionId: "selected", start: 1, endExclusive: 3 };
      const parseMessage = (row: Parameters<typeof parseActiveTranscriptMessageRow>[0]) =>
        parseActiveTranscriptMessageRow(row, {});
      const events = Array.from(readers.messages(range), parseMessage);
      expect(events).toEqual(
        messages.map((event, index) => ({ event, eventSeq: index + 1, seq: index + 2 })),
      );
      expect(parseMessage(readers.latest(range)!)).toEqual(events[1]);
      expect(() => Array.from(readers.messages({ ...range, start: 0 }), parseMessage)).toThrow();
    } finally {
      database.close();
    }
  });

  it("registers on fresh read-only connections but refuses schema-triggered decoding", () => {
    const filename = path.join(tempDirs.make("transcript-payload-"), "payload.sqlite");
    const writer = openNodeSqliteDatabase(filename);
    const original = `{"type":"custom","data":"${"fixture".repeat(512)}"}`;
    try {
      createTable(writer);
      insert(writer, 1, prepareTranscriptPayload(writer, original));
      const body = transcriptEventJsonSql(writer).compile(getNodeSqliteKysely(writer));
      writer.exec(
        `CREATE VIEW decoded_payload AS SELECT ${body.sql} AS body FROM transcript_events`,
      );
      expect(() => writer.prepare("SELECT * FROM decoded_payload").get()).toThrow();
    } finally {
      writer.close();
    }
    const reader = openNodeSqliteDatabase(filename, { readOnly: true });
    try {
      reader.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF");
      expect(readBody(reader, 1)).toBe(original);
      expect(readBody(reader, 1, "row")).toBe(original);
      expect(() => reader.prepare("SELECT * FROM decoded_payload").get()).toThrow();
    } finally {
      reader.close();
    }
  });
});
