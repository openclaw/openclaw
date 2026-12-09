import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { readUsageLatencyInDatabase } from "./session-cost-usage-latency.worker.js";
import { resolveZstdCodec } from "./zstd-codec.js";

const DAY = 86_400_000;
const START = Date.UTC(2026, 10, 1);
const END = START + 14 * DAY - 1;

it("samples the range p95 from the most recently active sessions; rows stay exact", async () => {
  await withOpenClawTestState({ label: "usage-latency-p95" }, async () => {
    const { db } = openOpenClawAgentDatabase({ agentId: "main" });
    const node = db.prepare(
      "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, '{}', ?)",
    );
    const window = db.prepare(
      "INSERT INTO session_windows (session_id, session_key, created_at, updated_at, transcript_updated_at) VALUES (?, ?, ?, ?, ?)",
    );
    const event = db.prepare(
      "INSERT INTO transcript_events (session_id, seq, event_json, created_at, message_role) VALUES (?, ?, ?, ?, ?)",
    );
    const session = (id: string, updatedAt: number) => {
      node.run(`agent:main:dashboard:${id}`, id, updatedAt);
      window.run(id, `agent:main:dashboard:${id}`, START, updatedAt, updatedAt);
    };
    const reply = (role: string, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ type: "message", message: { role, content: "x", ...extra } });
    db.exec("BEGIN");
    // Slow first week: 6,000 replies timed by `durationMs`, 20,000..25,999 ms.
    session("slow", START + 7 * DAY);
    for (let index = 0; index < 6_000; index += 1) {
      event.run(
        "slow",
        index,
        reply("assistant", { durationMs: 20_000 + index }),
        START + index * 60_000,
        "assistant",
      );
    }
    // Fast last week: 6,000 replies 1 s after their question, timed by the user event.
    session("fast", END);
    for (let index = 0; index < 6_000; index += 1) {
      const at = START + 7 * DAY + index * 60_000;
      event.run("fast", index * 2, reply("user", { timestamp: at }), at + 1_200, "user");
      event.run(
        "fast",
        index * 2 + 1,
        reply("assistant", { timestamp: at + 1_000 }),
        at + 1_300,
        "assistant",
      );
    }
    // Past the 12 h bound: not a timed turn.
    event.run(
      "fast",
      12_000,
      reply("assistant", { durationMs: 13 * 3_600_000 }),
      END - 1,
      "assistant",
    );
    // Cold archival keeps the row and its role but drops the body: outside p95, never read.
    session("cold", END);
    db.prepare(
      "INSERT INTO transcript_events (session_id, seq, created_at, message_role, event_utf8_bytes, navigation_json) VALUES ('cold', 0, ?, 'assistant', 64, ?)",
    ).run(
      END - 1,
      JSON.stringify({
        version: 1,
        report: { kind: "ignored" },
        navigation: {},
        reset: {},
        model: {},
        modelBytes: 0,
        modelWithoutCheckpointBytes: 0,
        withoutCustomDataBytes: 0,
      }),
    );
    db.exec("COMMIT");

    const result = readUsageLatencyInDatabase(db, {
      kind: "latency",
      startMs: START,
      endMs: END,
      rows: [["fast"], ["slow"]],
    });
    // 12,000 timed turns: the sample is all 6,000 fast ones and the 4,000 newest slow ones
    // (22,000..25,999 ms). Its p95 is 25,499 ms; the exact p95 of the range is 25,399 ms.
    expect(result).toEqual({ kind: "latency", range: 25_499, rows: [1_000, 25_699] });
    // A population naming every session of the range samples the same 10,000 turns.
    expect(
      readUsageLatencyInDatabase(db, {
        kind: "latency",
        startMs: START,
        endMs: END,
        population: ["cold", "fast", "slow"],
        rows: [],
      }),
    ).toEqual({ kind: "latency", range: 25_499, rows: [] });
    // A range of 10,000 or fewer timed turns is exact.
    expect(
      readUsageLatencyInDatabase(db, {
        kind: "latency",
        startMs: START,
        endMs: END,
        population: ["slow"],
        rows: [],
      }),
    ).toEqual({ kind: "latency", range: 25_699, rows: [] });
    // Sessions without transcript events (deleted) or bodies (cold-stored) are outside p95.
    expect(
      readUsageLatencyInDatabase(db, {
        kind: "latency",
        startMs: START,
        endMs: END,
        population: ["gone", "cold"],
        rows: [["gone"], ["cold"]],
      }),
    ).toEqual({ kind: "latency", rows: [undefined, undefined] });
  });
});

it("never returns a whole compressed body from a SQL function", async () => {
  await withOpenClawTestState({ label: "usage-latency-compressed" }, async () => {
    const { db, path } = openOpenClawAgentDatabase({ agentId: "main" });
    db.prepare(
      "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES ('agent:main:dashboard:big', 'big', '{}', ?)",
    ).run(END);
    db.prepare(
      "INSERT INTO session_windows (session_id, session_key, created_at, updated_at, transcript_updated_at) VALUES ('big', 'agent:main:dashboard:big', ?, ?, ?)",
    ).run(START, END, END);
    // A compressed 3.9 MB question, then 100 untimed replies that each read its timestamp.
    const question = JSON.stringify({
      type: "message",
      message: { role: "user", content: "x".repeat(3_900_000), timestamp: START },
    });
    const bytes = Buffer.byteLength(question);
    db.prepare(
      "INSERT INTO transcript_events (session_id, seq, event_zstd, event_utf8_bytes, created_at, message_role, navigation_json) VALUES ('big', 0, ?, ?, ?, 'user', ?)",
    ).run(
      resolveZstdCodec().compress(Buffer.from(question)),
      bytes,
      START,
      JSON.stringify({
        version: 1,
        report: { kind: "canonical" },
        navigation: {},
        reset: {},
        model: {},
        modelBytes: bytes,
        modelWithoutCheckpointBytes: bytes,
        withoutCustomDataBytes: bytes,
      }),
    );
    const reply = db.prepare(
      "INSERT INTO transcript_events (session_id, seq, event_zstd, event_utf8_bytes, created_at, message_role, navigation_json) VALUES ('big', ?, ?, ?, ?, 'assistant', ?)",
    );
    for (let seq = 1; seq <= 100; seq += 1) {
      const at = START + seq * 1_000;
      const event = JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: "y".repeat(2_000),
          timestamp: at,
          durationMs: seq * 1_000,
        },
      });
      const eventBytes = Buffer.byteLength(event);
      reply.run(
        seq,
        resolveZstdCodec().compress(Buffer.from(event)),
        eventBytes,
        at,
        JSON.stringify({
          version: 1,
          report: { kind: "canonical" },
          navigation: {},
          reset: {},
          model: {},
          modelBytes: eventBytes,
          modelWithoutCheckpointBytes: eventBytes,
          withoutCustomDataBytes: eventBytes,
        }),
      );
    }
    // Every reply stores four scalar fields in one compressed body; the SQL payload reader
    // must decode once per row rather than once for timestamp, duration, and rewrite status.
    const reader = new DatabaseSync(path, { readOnly: true });
    const longest: number[] = [];
    let payloadFieldCalls = 0;
    const register = reader.function.bind(reader);
    reader.function = ((name: string, options: object, fn: (...args: unknown[]) => unknown) =>
      register(name, { ...options, varargs: true }, (...args: unknown[]) => {
        const value = fn(...args);
        if (
          name === "openclaw_transcript_payload_field" ||
          name === "openclaw_transcript_payload_fields"
        ) {
          payloadFieldCalls += 1;
        }
        longest.push(typeof value === "string" ? value.length : 0);
        return value as never;
      })) as typeof reader.function;
    try {
      // Reply n waited n s.
      expect(
        readUsageLatencyInDatabase(reader, {
          kind: "latency",
          startMs: START,
          endMs: END,
          rows: [["big"]],
        }),
      ).toEqual({ kind: "latency", range: 95_000, rows: [95_000] });
    } finally {
      reader.close();
    }
    // Two p95 reads (range + exact session); each sees 100 reply rows and one inherited-cut
    // check on the compressed question.
    expect(payloadFieldCalls).toBe(202);
    expect(longest.length).toBeGreaterThan(0);
    expect(Math.max(...longest)).toBeLessThan(1_024);
  });
});

it("stops compressed range decoding at the 10,000-turn sample across sessions", async () => {
  await withOpenClawTestState({ label: "usage-latency-compressed-sample" }, async () => {
    const { db, path } = openOpenClawAgentDatabase({ agentId: "main" });
    const sessionCount = 101;
    const repliesPerSession = 100;
    const sessionIds = Array.from(
      { length: sessionCount },
      (_, index) => `sample-${String(index).padStart(3, "0")}`,
    );
    const node = db.prepare(
      "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, '{}', ?)",
    );
    const window = db.prepare(
      "INSERT INTO session_windows (session_id, session_key, created_at, updated_at, transcript_updated_at) VALUES (?, ?, ?, ?, ?)",
    );
    const header = db.prepare(
      "INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, 0, ?, ?)",
    );
    const reply = db.prepare(
      "INSERT INTO transcript_events (session_id, seq, event_zstd, event_utf8_bytes, created_at, message_role, navigation_json) VALUES (?, ?, ?, ?, ?, 'assistant', ?)",
    );
    const codec = resolveZstdCodec();
    const body = "z".repeat(1_024);
    const payload = (eventBytes: number) =>
      JSON.stringify({
        version: 1,
        report: { kind: "canonical" },
        navigation: {},
        reset: {},
        model: {},
        modelBytes: eventBytes,
        modelWithoutCheckpointBytes: eventBytes,
        withoutCustomDataBytes: eventBytes,
      });
    db.exec("BEGIN");
    for (const [sessionIndex, sessionId] of sessionIds.entries()) {
      const sessionKey = `agent:main:dashboard:${sessionId}`;
      const updatedAt = END - sessionIndex;
      node.run(sessionKey, sessionId, updatedAt);
      window.run(sessionId, sessionKey, START, updatedAt, updatedAt);
      header.run(sessionId, JSON.stringify({ type: "session", id: sessionId, version: 3 }), START);
      for (let index = 0; index < repliesPerSession; index += 1) {
        const at = START + sessionIndex * 10_000 + index * 1_000;
        const event = JSON.stringify({
          type: "message",
          id: `a-${sessionId}-${index}`,
          message: { role: "assistant", content: body, timestamp: at, durationMs: 250 },
        });
        const eventBytes = Buffer.byteLength(event);
        reply.run(
          sessionId,
          index + 1,
          codec.compress(Buffer.from(event)),
          eventBytes,
          at,
          payload(eventBytes),
        );
      }
    }
    db.exec("COMMIT");

    const reader = new DatabaseSync(path, { readOnly: true });
    let payloadFieldCalls = 0;
    const register = reader.function.bind(reader);
    reader.function = ((name: string, options: object, fn: (...args: unknown[]) => unknown) =>
      register(name, { ...options, varargs: true }, (...args: unknown[]) => {
        const value = fn(...args);
        if (
          name === "openclaw_transcript_payload_field" ||
          name === "openclaw_transcript_payload_fields"
        ) {
          payloadFieldCalls += 1;
        }
        return value as never;
      })) as typeof reader.function;
    try {
      expect(
        readUsageLatencyInDatabase(reader, {
          kind: "latency",
          startMs: START,
          endMs: END,
          population: sessionIds,
          rows: [],
        }),
      ).toEqual({ kind: "latency", range: 250, rows: [] });
    } finally {
      reader.close();
    }
    // SQLite steps one lookahead row while filling the ordered sample.
    expect(payloadFieldCalls).toBeLessThanOrEqual(10_001);
  });
});

it("uses a compressed previous-user timestamp for an untimed compressed reply", async () => {
  await withOpenClawTestState({ label: "usage-latency-compressed-fallback" }, async () => {
    const { db } = openOpenClawAgentDatabase({ agentId: "main" });
    const sessionId = "compressed-fallback";
    const sessionKey = `agent:main:dashboard:${sessionId}`;
    db.prepare(
      "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, '{}', ?)",
    ).run(sessionKey, sessionId, END);
    db.prepare(
      "INSERT INTO session_windows (session_id, session_key, created_at, updated_at, transcript_updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run(sessionId, sessionKey, START, END, END);
    const codec = resolveZstdCodec();
    const metadata = (eventBytes: number) =>
      JSON.stringify({
        version: 1,
        report: { kind: "canonical" },
        navigation: {},
        reset: {},
        model: {},
        modelBytes: eventBytes,
        modelWithoutCheckpointBytes: eventBytes,
        withoutCustomDataBytes: eventBytes,
      });
    const insertEvent = db.prepare(
      "INSERT INTO transcript_events (session_id, seq, event_zstd, event_utf8_bytes, created_at, message_role, navigation_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    const events = [
      {
        seq: 0,
        at: START,
        role: "user",
        event: {
          type: "message",
          id: "compressed-question",
          message: { role: "user", content: "question", timestamp: START },
        },
      },
      {
        seq: 1,
        at: START + 1_300,
        role: "assistant",
        event: {
          type: "message",
          id: "compressed-reply",
          parentId: "compressed-question",
          message: { role: "assistant", content: "answer", timestamp: START + 1_000 },
        },
      },
    ];
    for (const row of events) {
      const serialized = JSON.stringify(row.event);
      const eventBytes = Buffer.byteLength(serialized);
      insertEvent.run(
        sessionId,
        row.seq,
        codec.compress(Buffer.from(serialized)),
        eventBytes,
        row.at,
        row.role,
        metadata(eventBytes),
      );
    }

    expect(
      readUsageLatencyInDatabase(db, {
        kind: "latency",
        startMs: START,
        endMs: END,
        rows: [[sessionId]],
      }),
    ).toEqual({ kind: "latency", range: 1_000, rows: [1_000] });
  });
});
