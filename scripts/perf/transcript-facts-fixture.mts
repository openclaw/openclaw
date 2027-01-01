import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

class UsageError extends Error {}

export function requireOption(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new UsageError(message);
  }
}

export function integer(
  name: string,
  value: string | undefined,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
) {
  const digits = value?.trim() ?? "";
  const n = Number(digits.replaceAll("_", ""));
  requireOption(
    /^[+-]?\d+(?:_\d+)*$/u.test(digits) && Number.isSafeInteger(n) && n >= min && n <= max,
    `--${name} must be an integer between ${min} and ${max}`,
  );
  return n;
}

export function elapsed(start: number) {
  return (performance.now() - start) / 1000;
}

export function report(filename: string, result: unknown) {
  writeFileSync(filename, JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
}

export function runFixture(command: string, run: () => void) {
  try {
    run();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    const usage =
      error instanceof UsageError ||
      (error instanceof Error &&
        "code" in error &&
        typeof error.code === "string" &&
        error.code.startsWith("ERR_PARSE_ARGS_"));
    process.exitCode = usage ? 2 : 1;
    console.error(`[${command}] FAILED (exit ${process.exitCode})`);
  }
}

export function openFixture(filename: string, run: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(filename, { timeout: 5000, enableForeignKeyConstraints: true });
  try {
    run(db);
  } finally {
    db.close();
  }
}

export const timestamp = "2026-11-05T00:00:00.000Z";

export function insertHeader(db: DatabaseSync) {
  const event = db.prepare(
    "INSERT INTO transcript_events(session_id,seq,event_json,created_at,event_utf8_bytes) VALUES(?,0,?,1,?)",
  );
  const identity = db.prepare(
    "INSERT INTO transcript_event_identities(session_id,event_id,seq,event_type,parent_id,created_at) VALUES(?,?,0,'session',NULL,1)",
  );
  return (id: string, includeBytes: boolean) => {
    const raw = JSON.stringify({ type: "session", version: 3, id, timestamp, cwd: "/synthetic" });
    event.run(id, raw, includeBytes ? raw.length : null);
    identity.run(id, id);
  };
}

export function replayMessage(text: string, ordinal: number, time: number) {
  const content = [{ type: "text", text }];
  if (ordinal % 2 === 0) {
    return { role: "user", content, timestamp: time };
  }
  return {
    role: "assistant",
    content,
    timestamp: time,
    api: "openai-responses",
    provider: "openai",
    model: "gpt-4.1",
    stopReason: "stop",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

export const eventsEach = 600;

function foregroundEvents() {
  return Array.from({ length: eventsEach }, (_, position) => {
    const id = `event-${position}`;
    const parentId = position === 0 ? null : `event-${position - 1}`;
    const text = `synthetic message ${String(position).padStart(4, "0")} ${"x".repeat(512)}`;
    const message = replayMessage(text, position, 1);
    const raw = JSON.stringify({ type: "message", id, parentId, timestamp, message });
    return { id, parentId, position, raw, role: message.role };
  });
}

export function prepareForegroundSession(db: DatabaseSync) {
  const events = foregroundEvents();
  const header = insertHeader(db);
  const clear = [
    "session_transcript_active_event_facts",
    "session_transcript_active_events",
    "transcript_event_identities",
    "transcript_events",
  ].map((table) => db.prepare(`DELETE FROM ${table} WHERE session_id=?`));
  const event = db.prepare(
    "INSERT INTO transcript_events(session_id,seq,event_json,created_at,event_utf8_bytes,navigation_type,navigation_display,message_role,navigation_last_type) VALUES(?,?,?,1,?,'message',1,?,'message')",
  );
  const identity = db.prepare(
    "INSERT INTO transcript_event_identities(session_id,event_id,seq,event_type,parent_id,created_at) VALUES(?,?,?,'message',?,1)",
  );
  const active = db.prepare("INSERT INTO session_transcript_active_events VALUES(?,?,?,?,1)");
  const index = db.prepare(
    "UPDATE session_transcript_index_state SET indexed_seq=?,leaf_event_id=?,needs_rebuild=0,active_event_count=?,active_message_count=?,updated_at=1 WHERE session_id=?",
  );
  const watermark = db.prepare(
    "UPDATE transcript_rewrite_watermarks SET generation='foreground-generation',updated_at=1 WHERE session_id=?",
  );
  const window = db.prepare(
    "UPDATE session_windows SET transcript_updated_at=1,updated_at=1 WHERE session_id=?",
  );
  const entry = db.prepare(
    "UPDATE session_nodes SET entry_json=?,updated_at=1 WHERE current_session_id=?",
  );
  return (sessionId: string) => {
    db.exec("BEGIN");
    for (const statement of clear) {
      statement.run(sessionId);
    }
    header(sessionId, true);
    for (const { id, parentId, raw, role, position } of events) {
      const seq = position + 1;
      event.run(sessionId, seq, raw, raw.length, role);
      identity.run(sessionId, id, seq, parentId);
      active.run(sessionId, position, seq, position);
    }
    assert.equal(
      index.run(eventsEach, `event-${eventsEach - 1}`, eventsEach, eventsEach, sessionId).changes,
      1,
    );
    assert.equal(watermark.run(sessionId).changes, 1);
    assert.equal(window.run(sessionId).changes, 1);
    assert.equal(entry.run(JSON.stringify({ sessionId, updatedAt: 1 }), sessionId).changes, 1);
    db.exec("COMMIT");
  };
}
