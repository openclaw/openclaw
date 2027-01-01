import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import {
  elapsed,
  insertHeader,
  integer,
  openFixture,
  replayMessage,
  report,
  runFixture,
} from "./transcript-facts-fixture.mts";

const chunk = 10_000;
const longAges = [8, 1, 6, 14];
const otherAges = [1, 6, 8, 14];
const emit = (item) => console.log(JSON.stringify(item));
const compress = (raw) =>
  zstdCompressSync(raw, { params: { [constants.ZSTD_c_compressionLevel]: 3 } });

function pythonFixtureBytes() {
  // Preserve Random(696).randbytes(n).hex()[:n] from the original workload.
  // Advance MT19937 through every word even though only the first half is stored.
  const state = new Uint32Array(624);
  state[0] = 19650218;
  const mix = (x, factor) => Math.imul(x ^ (x >>> 30), factor);
  for (let i = 1; i < state.length; i++) {
    state[i] = mix(state[i - 1], 1812433253) + i;
  }
  let index = 1;
  for (let step = 0; step < 2 * state.length - 1; step++) {
    const seeding = step < state.length;
    state[index] =
      (state[index] ^ mix(state[index - 1], seeding ? 1664525 : 1566083941)) +
      (seeding ? 696 : -index);
    if (++index === state.length) {
      state[0] = state.at(-1);
      index = 1;
    }
  }
  state[0] = 0x80000000;
  index = 0;
  return (size) => {
    const bytes = Buffer.alloc(size / 2);
    for (let offset = 0; offset < size; offset += 4) {
      const next = (index + 1) % state.length;
      const bits = (state[index] & 0x80000000) | (state[next] & 0x7fffffff);
      let word = state[(index + 397) % state.length] ^ (bits >>> 1) ^ (bits & 1 ? 0x9908b0df : 0);
      state[index] = word;
      index = next;
      if (offset < bytes.length) {
        word ^= word >>> 11;
        word ^= (word << 7) & 0x9d2c5680;
        word ^= (word << 15) & 0xefc60000;
        bytes.writeUInt32LE((word ^ (word >>> 18)) >>> 0, offset);
      }
    }
    return bytes.toString("hex");
  };
}

function payloadPool(mode) {
  const syntheticPayload = pythonFixtureBytes();
  const pool = { message: [], custom: [] };
  for (const type of ["message", "custom"]) {
    for (let percentile = 0; percentile < 100; percentile++) {
      const bytes =
        mode === "compact" ? 512 : percentile < 50 ? 7000 : percentile < 95 ? 14000 : 70000;
      const navigation = { type, id: "synthetic", parentId: "synthetic-parent" };
      if (type === "custom") {
        navigation.customType = "openclaw.background-result-placement";
        navigation.data = { afterEntryId: null, resultEntryIds: ["synthetic-result"] };
      } else {
        navigation.message = { role: "assistant" };
      }
      const raw = JSON.stringify({ ...navigation, syntheticPayload: syntheticPayload(bytes) });
      const envelope = JSON.stringify({
        version: 1,
        report: { kind: "canonical" },
        navigation,
        reset: navigation,
        model: navigation,
        modelBytes: raw.length,
        modelWithoutCheckpointBytes: raw.length,
        withoutCustomDataBytes: raw.length,
      });
      pool[type].push([
        compress(raw),
        raw.length,
        envelope,
        type,
        null,
        1,
        navigation.message?.role ?? null,
        type,
        null,
        1,
      ]);
    }
  }
  return pool;
}

function fileFacts(db, filename) {
  const { size, blocks } = statSync(filename);
  const { page_size } = db.prepare("PRAGMA page_size").get();
  const { page_count } = db.prepare("PRAGMA page_count").get();
  const { freelist_count } = db.prepare("PRAGMA freelist_count").get();
  return {
    file_bytes: size,
    allocated_bytes: blocks * 512,
    page_size,
    page_count,
    freelist_count,
    freelist_bytes: freelist_count * page_size,
    nonfree_page_bytes: (page_count - freelist_count) * page_size,
  };
}

function createLayout(rows, longest, epoch, finalizeAll) {
  const longs = rows >= 150_000 ? [34153, 20000, longest, 40000] : [Math.min(rows, 34153)];
  const remaining = rows - longs.reduce((sum, value) => sum + value, 0);
  const count = remaining ? Math.max(1, Math.round(remaining / 245)) : 0;
  const sizes = longs.concat(
    Array.from(
      { length: count },
      (_, i) => Math.floor(remaining / count) + (i < remaining % count ? 1 : 0),
    ),
  );
  const sessions = sizes.map((size, i) => ({
    id: `synthetic-${i}`,
    size,
    finalized: i < (finalizeAll ? longs.length : 1),
    updated: epoch === 0 ? 1 : epoch - (longAges[i] ?? otherAges[i % 4]) * 86_400_000,
  }));
  return { longs, sessions };
}

function seedSessions(db, sessions, version) {
  const node = db.prepare(
    "INSERT INTO session_nodes (session_key,current_session_id,entry_json,updated_at,entry_valid) VALUES(?,?,?,?,1)",
  );
  const window = db.prepare(
    "INSERT INTO session_windows(session_id,session_key,created_at,updated_at) VALUES(?,?,1,?)",
  );
  const header = insertHeader(db);
  db.exec("BEGIN");
  db.prepare("INSERT INTO schema_meta VALUES ('primary','agent',?,'main','synthetic',1,1)").run(
    version,
  );
  db.exec(`PRAGMA user_version=${version}`);
  for (const { id, updated } of sessions) {
    const key = "agent:main:" + id;
    node.run(key, id, JSON.stringify({ sessionId: id, updatedAt: updated }), updated);
    window.run(id, key, updated);
  }
  db.exec("COMMIT; BEGIN");
  for (const { id, finalized } of sessions) {
    if (finalized) {
      header(id, false);
    }
  }
  db.exec("COMMIT");
}

function fragment(db, filename, total, started) {
  const rows = Math.max(40_000, Math.min(3_500_000, Math.floor(total / 2)));
  db.exec("CREATE TABLE synthetic_fragmentation_ballast(id INTEGER PRIMARY KEY, data BLOB) STRICT");
  const write = db.prepare("INSERT INTO synthetic_fragmentation_ballast VALUES(?,zeroblob(3000))");
  for (let i = 0; i < rows; i += chunk) {
    db.exec("BEGIN");
    for (let j = i; j < Math.min(i + chunk, rows); j++) {
      write.run(j);
    }
    db.exec("COMMIT");
  }
  db.exec(
    "DELETE FROM synthetic_fragmentation_ballast WHERE id%2=0; PRAGMA wal_checkpoint(TRUNCATE)",
  );
  emit({ phase: "fragmented", elapsed_s: elapsed(started), ...fileFacts(db, filename) });
}

function growHighwater(db, filename, target) {
  const started = performance.now();
  let rows = 0;
  db.exec("CREATE TABLE synthetic_highwater(id INTEGER PRIMARY KEY, data BLOB) STRICT");
  const write = db.prepare("INSERT INTO synthetic_highwater VALUES(?,?)");
  const data = Buffer.alloc(3000, "z");
  const pages = db.prepare("PRAGMA page_count");
  while (pages.get().page_count * 4096 < target) {
    db.exec("BEGIN");
    for (let j = 0; j < chunk; j++) {
      write.run(rows++, data);
    }
    db.exec("COMMIT");
    if (rows % 100000 === 0) {
      emit({
        phase: "highwater",
        rows,
        elapsed_s: elapsed(started),
        file_bytes: statSync(filename).size,
      });
    }
  }
  db.exec("DROP TABLE synthetic_highwater; PRAGMA wal_checkpoint(TRUNCATE)");
  return { rows, elapsed_s: elapsed(started), ...fileFacts(db, filename) };
}

function appendEvents(db, filename, sessions, pool, compact, started) {
  const event = db.prepare("INSERT INTO transcript_events VALUES(?,?,NULL,1,?,?,?,?,?,?,?,?,?,?)");
  const identity = db.prepare(
    "INSERT INTO transcript_event_identities (session_id,event_id,seq,event_type,parent_id,created_at) VALUES(?,?,?,?,?,1)",
  );
  const active = db.prepare("INSERT INTO session_transcript_active_events VALUES(?,?,?,?,1)");
  let rows = 0;
  let markers = 0;
  db.exec("BEGIN");
  for (let first = 0; first < sessions.length; first += 64) {
    const batch = sessions.slice(first, first + 64);
    const max = Math.max(...batch.map((s) => s.size));
    for (let seq = 0; seq < max; seq++) {
      const eid = `event-${seq}`;
      const parent = seq === 0 ? null : `event-${seq - 1}`;
      for (let i = 0; i < batch.length; i++) {
        const { id, size, finalized } = batch[i];
        if (seq >= size) {
          continue;
        }
        const index = first + i;
        const custom =
          index === 0 && seq > 0 && seq < Math.min(31200, size - 512) && seq % 200 === 0;
        const type = custom ? "custom" : "message";
        const q = custom ? ((seq / 200) * 37 + 17) % 100 : (seq * 37 + index * 17) % 100;
        if (custom) {
          markers++;
        }
        const rawSeq = finalized ? seq + 1 : seq;
        const payload = compact && index >= 4 ? compact : pool;
        event.run(id, rawSeq, ...payload[type][q]);
        identity.run(id, eid, rawSeq, type, parent);
        active.run(id, seq, rawSeq, seq);
        if (++rows % chunk === 0) {
          db.exec("COMMIT; BEGIN");
          if (rows % 100_000 === 0) {
            emit({
              phase: "rows",
              rows,
              elapsed_s: elapsed(started),
              file_bytes: statSync(filename).size,
              load: loadavg(),
            });
          }
        }
      }
    }
  }
  db.exec("COMMIT");
  return { rows, historical_custom_markers: markers };
}

function finalizeSession(db, { id, size }, replay) {
  const started = performance.now();
  const select = db.prepare(
    "SELECT seq,event_zstd,navigation_json FROM transcript_events WHERE session_id=? AND seq BETWEEN ? AND ? ORDER BY seq",
  );
  const rewrite = db.prepare(
    "UPDATE transcript_events SET event_zstd=?,event_utf8_bytes=?,navigation_json=?,message_role=? WHERE session_id=? AND seq=?",
  );
  const position = db.prepare(
    "UPDATE session_transcript_active_events SET message_position=? WHERE session_id=? AND event_seq=?",
  );
  let messages = 0;
  let rewritten = 0;
  while (rewritten < size) {
    // Keep the original first-row commit and 1,000-row cadence without holding
    // all compressed payloads for a long session in memory.
    const end = Math.min(size, rewritten === 0 ? 1 : rewritten + 1000);
    const rows = select.all(id, rewritten + 1, end);
    assert.equal(rows.length, end - rewritten);
    db.exec("BEGIN");
    for (const { seq, event_zstd, navigation_json } of rows) {
      const index = seq - 1;
      const event = JSON.parse(zstdDecompressSync(event_zstd).toString());
      const envelope = JSON.parse(navigation_json);
      event.id = `event-${index}`;
      event.parentId = index === 0 ? null : `event-${index - 1}`;
      if (event.type === "custom") {
        event.data = { afterEntryId: null, resultEntryIds: [event.parentId] };
      } else {
        const text = `synthetic message ${index}`;
        event.message = replay
          ? replayMessage(text, messages, seq)
          : { role: "assistant", content: [{ type: "text", text }] };
      }
      const role = event.message?.role ?? null;
      for (const nav of [envelope.navigation, envelope.model, envelope.reset]) {
        nav.id = event.id;
        nav.parentId = event.parentId;
        if (role) {
          nav.message.role = role;
        } else {
          nav.data = event.data;
        }
      }
      const raw = JSON.stringify(event);
      envelope.modelBytes = raw.length;
      envelope.modelWithoutCheckpointBytes = raw.length;
      envelope.withoutCustomDataBytes = raw.length;
      rewrite.run(compress(raw), raw.length, JSON.stringify(envelope), role, id, seq);
      position.run(role ? messages++ : null, id, seq);
      rewritten++;
    }
    db.exec("COMMIT");
  }
  return { session_id: id, rows_rewritten: rewritten, messages, elapsed_s: elapsed(started) };
}

function finalize(db, sessions, replay) {
  const started = performance.now();
  const finalized = sessions.filter((s) => s.finalized).map((s) => finalizeSession(db, s, replay));
  const watermark = db.prepare("INSERT INTO transcript_rewrite_watermarks VALUES(?,?,1)");
  const index = db.prepare("INSERT INTO session_transcript_index_state VALUES(?,?,?,0,?,?,?)");
  const window = db.prepare(
    "UPDATE session_windows SET transcript_updated_at=1 WHERE session_id=?",
  );
  db.exec("BEGIN");
  for (const [i, { id, size, updated }] of sessions.entries()) {
    watermark.run(id, "synthetic-generation");
    index.run(
      id,
      finalized[i] ? size : size - 1,
      `event-${size - 1}`,
      size,
      finalized[i]?.messages ?? size,
      updated,
    );
    window.run(id);
  }
  db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
  return {
    rows_rewritten: finalized.reduce((sum, item) => sum + item.rows_rewritten, 0),
    sessions: finalized,
    elapsed_s: elapsed(started),
  };
}

runFixture("transcript-active-facts", () => {
  const { values } = parseArgs({
    options: {
      output: { type: "string" },
      schema: { type: "string" },
      name: { type: "string" },
      rows: { type: "string" },
      mode: { type: "string" },
      "schema-version": { type: "string", default: "40" },
      "longest-session-rows": { type: "string", default: "50000" },
      "finalize-long-sessions": { type: "boolean" },
      "activity-epoch-ms": { type: "string", default: "0" },
      "file-bytes": { type: "string", default: "0" },
      "cover-message-facts": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(
      "Create a new synthetic agent database.\n--output <directory> --schema <file> --name <name> --rows <count> --mode compact|full|hybrid\n[--schema-version 40|41|42] [--longest-session-rows 1..50000] [--finalize-long-sessions]\n[--activity-epoch-ms <timestamp>] [--file-bytes <bytes>] [--cover-message-facts]",
    );
    return;
  }
  const { output, schema: source, name, mode } = values;
  assert(output && source, "Specify --output and --schema");
  assert(
    name && /^[a-z0-9][a-z0-9-]*$/u.test(name),
    "Use lowercase letters, digits and hyphens for --name",
  );
  assert(["compact", "full", "hybrid"].includes(mode), "Specify --mode compact, full or hybrid");
  const rows = integer("rows", values.rows, 1);
  const version = integer("schema-version", values["schema-version"], 40, 42);
  assert(
    version >= 41 || !values["cover-message-facts"],
    "--cover-message-facts requires schema version 41 or 42",
  );
  const longest = integer("longest-session-rows", values["longest-session-rows"], 1, 50000);
  const epoch = integer("activity-epoch-ms", values["activity-epoch-ms"]);
  const target = integer("file-bytes", values["file-bytes"]);
  const replay = values["finalize-long-sessions"];
  const schema = readFileSync(source, "utf8").replace(/\r\n?/gu, "\n");
  const filename = path.join(output, name + ".sqlite");
  const receipt = path.join(output, name + "-fixture.json");
  assert(!lstatSync(receipt, { throwIfNoEntry: false }), "The fixture report already exists");
  mkdirSync(output, { recursive: true });
  writeFileSync(filename, "", { flag: "wx" });
  const started = performance.now();
  const pool = payloadPool(mode);
  let result;
  openFixture(filename, (db) => {
    db.exec(
      "PRAGMA page_size=4096; PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-16384",
    );
    db.exec(schema);
    const facts = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name='session_transcript_active_event_facts'")
      .get();
    assert.equal(
      Boolean(facts),
      version >= 41,
      "schema-version must match the supplied active-facts table shape",
    );
    const { longs, sessions } = createLayout(rows, longest, epoch, replay);
    seedSessions(db, sessions, version);
    if (mode !== "compact") {
      fragment(db, filename, rows, started);
    }
    const counts = appendEvents(
      db,
      filename,
      sessions,
      pool,
      mode === "hybrid" ? payloadPool("compact") : undefined,
      started,
    );
    if (mode !== "compact") {
      db.exec("DROP TABLE synthetic_fragmentation_ballast");
    }
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const highwater = target ? growHighwater(db, filename, target) : null;
    const finalization = finalize(db, sessions, replay);
    if (values["cover-message-facts"]) {
      db.exec(
        "INSERT INTO session_transcript_active_event_facts SELECT session_id,seq,event_utf8_bytes+1,'{}' FROM transcript_events WHERE navigation_type='message'",
      );
    }
    result = {
      name,
      mode,
      schema_version: version,
      rows: counts.rows,
      sessions: sessions.length,
      long_sessions: longs,
      activity: {
        epoch_ms: epoch,
        legacy_timestamp: epoch === 0 ? 1 : null,
        long_path_age_days: longAges,
        other_path_age_days_cycle: otherAges,
      },
      elapsed_s: elapsed(started),
      historical_custom_markers: counts.historical_custom_markers,
      schema_sha256: createHash("sha256").update(schema).digest("hex"),
      sqlite: db.prepare("SELECT sqlite_version() AS version").get().version,
      load: loadavg(),
      highwater,
      finalization,
      payload_sizes: pool.message.map(([blob, raw]) => ({ raw, compressed: blob.length })),
      ...fileFacts(db, filename),
    };
  });
  report(receipt, result);
  emit(result);
});
