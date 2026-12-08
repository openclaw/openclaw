import type { DatabaseSync } from "node:sqlite";
import { sql, type RawBuilder } from "kysely";
import { jsonPathValue, jsonType } from "../../infra/database-engine/json-values.js";
import { getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import { resolveZstdCodec } from "../../infra/zstd-codec.js";
import { SessionTranscriptColdError } from "./session-transcript-cold-error.js";

export const MAX_COMPRESSED_EVENT_BYTES = 4 * 1024 * 1024;
export type TranscriptPayloadAlias = "transcript_events" | "event" | "te" | "parent";
const DECODE_FUNCTION = "openclaw_transcript_payload_decode";
const FIELD_FUNCTION = "openclaw_transcript_payload_field";
const registeredDecoders = new WeakSet<DatabaseSync>();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function registerDecoder(database: DatabaseSync): void {
  if (registeredDecoders.has(database)) {
    return;
  }
  database.function(
    DECODE_FUNCTION,
    { deterministic: true, directOnly: true },
    decodeCompressedTranscriptPayload,
  );
  database.function(
    FIELD_FUNCTION,
    { deterministic: true, directOnly: true },
    (bytes: unknown, rawBytes: unknown, path: unknown, numberOnly: unknown) => {
      let value: unknown = JSON.parse(decodeCompressedTranscriptPayload(bytes, rawBytes));
      for (const step of parseFieldPath(String(path))) {
        value = value !== null && typeof value === "object" ? Reflect.get(value, step) : undefined;
      }
      if (typeof value === "number") {
        return value;
      }
      if (numberOnly === 1 || value === undefined || value === null) {
        return null;
      }
      // json_extract results: TEXT for strings, 1/0 for booleans, JSON text for containers.
      if (typeof value === "string") {
        return value;
      }
      return typeof value === "boolean" ? Number(value) : JSON.stringify(value);
    },
  );
  registeredDecoders.add(database);
}

/** `$.a.b[0]` steps; callers pass constant paths. */
function parseFieldPath(path: string): Array<string | number> {
  const steps = [...path.matchAll(/\.([A-Za-z_][A-Za-z0-9_]*)|\[(\d+)\]/g)];
  if (!path.startsWith("$") || steps.map((step) => step[0]).join("") !== path.slice(1)) {
    throw new Error(`Unsupported transcript field path: ${path}`);
  }
  return steps.map((step) => step[1] ?? Number(step[2]));
}

function decodeCompressedTranscriptPayload(bytes: unknown, rawBytes: unknown): string {
  if (bytes === null) {
    throw new SessionTranscriptColdError();
  }
  try {
    if (
      !(bytes instanceof Uint8Array) ||
      bytes.byteLength === 0 ||
      bytes.byteLength > MAX_COMPRESSED_EVENT_BYTES ||
      typeof rawBytes !== "number" ||
      !Number.isSafeInteger(rawBytes) ||
      rawBytes < 1 ||
      rawBytes > MAX_COMPRESSED_EVENT_BYTES
    ) {
      throw new Error("Invalid compressed transcript payload bounds");
    }
    const decoded = resolveZstdCodec().decompress(bytes, rawBytes);
    if (decoded.byteLength !== rawBytes) {
      throw new Error(
        "Compressed transcript payload length does not match its recorded UTF-8 size",
      );
    }
    return utf8Decoder.decode(decoded);
  } catch (cause) {
    throw Object.assign(
      new Error(
        `Corrupt transcript body: ${cause instanceof Error ? cause.message : String(cause)}. Restore a verified backup and run openclaw doctor.`,
        { cause },
      ),
      { name: "SessionTranscriptCorruptionError", code: "TRANSCRIPT_CORRUPT" },
    );
  }
}

/** Decode selected rows without copying expanded payloads back through SQLite. */
export function readTranscriptPayload(row: {
  event_json: string | null;
  event_zstd: Uint8Array | null;
  event_utf8_bytes: number | null;
}): string {
  return row.event_json ?? decodeCompressedTranscriptPayload(row.event_zstd, row.event_utf8_bytes);
}

/** Only selected bodies decode; identity TEXT remains inside SQLite for native repairs. */
export function transcriptEventJsonSql(
  database: EngineConnection,
  alias: TranscriptPayloadAlias = "transcript_events",
): RawBuilder<string> {
  if (isPostgresSqlConnection(database)) {
    return /* kysely-allow-raw: closed transcript aliases select PostgreSQL's canonical text. */ sql.ref<string>(
      `${alias}.event_json`,
    );
  }
  registerDecoder(database);
  const identity =
    /* kysely-allow-raw: closed transcript aliases select the canonical identity column. */ sql.ref(
      `${alias}.event_json`,
    );
  const compressed =
    /* kysely-allow-raw: closed transcript aliases select the canonical compressed column. */ sql.ref(
      `${alias}.event_zstd`,
    );
  const bytes =
    /* kysely-allow-raw: closed transcript aliases select recorded canonical byte counts. */ sql.ref(
      `${alias}.event_utf8_bytes`,
    );
  const decode = getNodeSqliteKysely<Record<string, never>>(database).fn<string>(DECODE_FUNCTION, [
    compressed,
    bytes,
  ]);
  return /* kysely-allow-raw: lazy selection evaluates identity expressions once and keeps giant TEXT out of the bounded JS decoder. */ sql<string>`coalesce(${identity}, ${decode})`;
}

/**
 * One field of the event body, as `json_extract` reads it; `number` keeps only JSON numbers.
 * Use this instead of `json_extract` over `transcriptEventJsonSql` in statements that scan
 * many rows: node:sqlite holds every function result until the statement step returns, so a
 * step that decodes whole compressed bodies keeps all of them alive. This one returns only the
 * field.
 */
export function transcriptEventFieldSql<T>(
  database: DatabaseSync,
  alias: TranscriptPayloadAlias,
  path: string,
  options: { number?: boolean } = {},
): RawBuilder<T | null> {
  registerDecoder(database);
  parseFieldPath(path);
  const identity =
    /* kysely-allow-raw: closed transcript aliases select the canonical identity column. */ sql.ref(
      `${alias}.event_json`,
    );
  const compressed =
    /* kysely-allow-raw: closed transcript aliases select the canonical compressed column. */ sql.ref(
      `${alias}.event_zstd`,
    );
  const bytes =
    /* kysely-allow-raw: closed transcript aliases select recorded canonical byte counts. */ sql.ref(
      `${alias}.event_utf8_bytes`,
    );
  const jsonPath = sql.val(path);
  const value = jsonPathValue<T>(database, identity, jsonPath);
  const plain = options.number
    ? /* kysely-allow-raw: keep only JSON numbers, as the compressed reader does. */ sql`CASE WHEN ${jsonType(database, identity, jsonPath)} IN ('integer', 'real') THEN ${value} END`
    : value;
  return /* kysely-allow-raw: identity bodies stay in SQLite JSON; compressed bodies return one decoded field. */ sql<T | null>`CASE WHEN ${identity} IS NOT NULL THEN ${plain} ELSE ${sql.raw(FIELD_FUNCTION)}(${compressed}, ${bytes}, ${path}, ${options.number ? 1 : 0}) END`;
}
