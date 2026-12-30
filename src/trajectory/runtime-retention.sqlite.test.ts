import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import {
  deleteSessionEntryLifecycle,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { appendTrajectoryLog, maintainTrajectoryLogs } from "./runtime-log-store.js";
import * as logs from "./runtime-log.js";
import type { TrajectoryRuntimeWindowFacts } from "./runtime-store.contract.js";
import { loadSqliteTrajectoryRuntimeEvents } from "./runtime-store.sqlite.js";
import { createTrajectoryEvent, trajectoryEventBytes } from "./runtime-store.test-support.js";
import type { TrajectoryEvent } from "./types.js";

const now = Date.parse("2026-07-26T00:00:00Z");

function fixture(storePath: string) {
  const options = { agentId: "main", path: storePath };
  const scope = (sessionId: string) => ({ agentId: options.agentId, storePath, sessionId });
  return {
    seed: async (
      sessionId: string,
      events: TrajectoryEvent[],
      maxRuntimeBytes = 10 * 1024 * 1024,
      windowFacts?: TrajectoryRuntimeWindowFacts,
    ) => {
      await replaceSessionEntry(
        { storePath, sessionKey: "agent:main:" + sessionId },
        { sessionId, updatedAt: now },
      );
      return appendTrajectoryLog(
        options,
        {
          sessionId,
          maxRuntimeBytes,
          windowFacts,
          events: events.map((item) => ({
            ts: item.ts,
            runId: item.runId,
            type: item.type,
            line: JSON.stringify(item),
          })),
        },
        () => ({}),
        () => {},
      );
    },
    sweep: (maxGlobalRuntimeBytes: number, invalidate = () => {}) =>
      maintainTrajectoryLogs(
        options,
        async () => {
          throw new Error("Unexpected SQL write during log eviction");
        },
        () => {},
        now,
        { maxGlobalRuntimeBytes },
        { sessionId: "current", invalidate },
      ),
    load: (sessionId: string) => loadSqliteTrajectoryRuntimeEvents(scope(sessionId)),
  };
}

it.each(["UTF-8", "UTF-16le", "UTF-16be"])(
  "evicts the entire oldest run one byte above the %s budget",
  async (encoding) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const storePath = state.statePath("history.sqlite");
      if (encoding !== "UTF-8") {
        using db = new DatabaseSync(storePath);
        db.exec(`PRAGMA encoding = '${encoding}'; CREATE TABLE seed(id); DROP TABLE seed;`);
      }
      const { seed, sweep, load } = fixture(storePath);
      const events = ["old", "old", "recent"].map((runId, seq) => {
        const event = createTrajectoryEvent({
          sessionId: "history",
          type: "tool.result",
          runId,
          seq,
          ts: new Date(now - 1000 + seq).toISOString(),
        });
        event.data = { text: "日本語🦞".repeat(500) };
        return event;
      });
      await seed("history", events);
      const limit = events.reduce(
        (bytes, event) =>
          bytes +
          Buffer.byteLength(JSON.stringify(event), encoding === "UTF-8" ? "utf8" : "utf16le") +
          1,
        0,
      );
      expect((await sweep(limit)).deleted).toBe(0);
      expect(await load("history")).toEqual(events);
      expect((await sweep(limit - 1)).deleted).toBe(1);
      expect(await load("history")).toEqual(events.slice(2));
    });
  },
);

it("keeps the native tie-break order for locale-equal session IDs and null run IDs", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { seed, sweep, load } = fixture(state.statePath("history.sqlite"));
    const older = "a\uFE0F";
    const newer = "a\u{E0100}";
    const event = (sessionId: string, runId?: string) => ({
      ...createTrajectoryEvent({ sessionId, type: "tool.result", ts: new Date(now).toISOString() }),
      runId,
    });
    for (const id of [newer, older]) {
      await seed(id, [event(id, ""), event(id)]);
    }
    const keep = event(newer, "");
    await sweep(Buffer.byteLength(JSON.stringify(keep)) + 1);
    expect(await load(older)).toEqual([]);
    expect(await load(newer)).toEqual([keep]);
  });
});

it.each(["rolling", "deletion"])(
  "keeps recent history when %s elsewhere removes budget pressure",
  async (change) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const storePath = state.statePath("history.sqlite");
      const { seed, sweep, load } = fixture(storePath);
      const event = (sessionId: string, runId: string, at: number, payloadSize = 120) =>
        createTrajectoryEvent({
          sessionId,
          runId,
          type: "tool.result",
          ts: new Date(at).toISOString(),
          payloadSize,
        });
      const recent = event("history", "recent", now - 1);
      await seed("history", [event("history", "expired", now - 15 * 86_400_000), recent]);
      await seed("current", [event("current", "large", now, 4096)]);
      const read = logs.readTrajectoryLog;
      using readLog = vi.spyOn(logs, "readTrajectoryLog");
      readLog.mockImplementationOnce(async (file) => {
        if (change === "deletion") {
          const key = "agent:main:current";
          const result = await deleteSessionEntryLifecycle({
            storePath,
            target: { canonicalKey: key, storeKeys: [key] },
            archiveTranscript: false,
            deleteTranscriptWithoutArchive: true,
          });
          expect(result.deleted).toBe(true);
        } else {
          await seed("current", [event("current", "small", now)], 1024);
        }
        return read(file);
      });
      const result = await sweep(2048);
      expect(await load("history")).toEqual([recent]);
      expect(result.refresh).toBe(true);
      expect((await sweep(2048)).deleted).toBe(0);
    });
  },
);

it.each([
  { spare: 0, refresh: false },
  { spare: -1, refresh: true },
])(
  "asks for another sweep only when writes during this one pass the budget (spare $spare)",
  async ({ spare, refresh }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const { seed, sweep, load } = fixture(state.statePath("history.sqlite"));
      const event = (sessionId: string, runId: string, at: number) =>
        createTrajectoryEvent({
          sessionId,
          runId,
          type: "tool.result",
          ts: new Date(at).toISOString(),
        });
      const recent = event("history", "recent", now - 2);
      await seed("history", [event("history", "expired", now - 15 * 86_400_000), recent]);
      const written = event("busy", "live", now - 1);
      const read = logs.readTrajectoryLog;
      using readLog = vi.spyOn(logs, "readTrajectoryLog");
      readLog.mockImplementationOnce(async (file) => {
        await seed("busy", [written]);
        return read(file);
      });
      const result = await sweep(
        trajectoryEventBytes([recent]) + trajectoryEventBytes([written]) + spare,
      );
      expect(result).toMatchObject({
        deleted: 1,
        refresh,
        headroom: refresh ? undefined : spare,
      });
      expect(await load("history")).toEqual([recent]);
      expect(await load("busy")).toEqual([written]);
    });
  },
);

it("charges a full log that rolls during the sweep only for the bytes it kept", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { seed, sweep, load } = fixture(state.statePath("history.sqlite"));
    const event = (sessionId: string, at: number) =>
      createTrajectoryEvent({
        sessionId,
        runId: "run",
        type: "tool.result",
        ts: new Date(at).toISOString(),
      });
    const rolled = event("busy", now - 1);
    const limit = trajectoryEventBytes([rolled]);
    await seed("history", [event("history", now - 15 * 86_400_000)]);
    const facts = await seed("busy", [event("busy", now - 2)], limit);
    const read = logs.readTrajectoryLog;
    using readLog = vi.spyOn(logs, "readTrajectoryLog");
    readLog.mockImplementationOnce(async (file) => {
      await seed("busy", [rolled], limit, facts);
      return read(file);
    });
    expect(await sweep(limit)).toMatchObject({ deleted: 1, refresh: false, headroom: 0 });
    expect(await load("busy")).toEqual([rolled]);
  });
});

it.each([
  { spare: 0, refresh: false },
  { spare: -1, refresh: true },
])(
  "keeps counting growth after another log shrinks during the sweep (spare $spare)",
  async ({ spare, refresh }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const { seed, sweep, load } = fixture(state.statePath("history.sqlite"));
      const event = (sessionId: string, at: number) =>
        createTrajectoryEvent({
          sessionId,
          runId: "run",
          type: "tool.result",
          ts: new Date(at).toISOString(),
        });
      const growing = [6, 5, 4, 3, 2].map((age) => event("growing", now - age));
      const rolled = event("rolling", now - 1);
      await seed("history", [event("history", now - 15 * 86_400_000)]);
      await seed("growing", growing.slice(0, 1));
      const facts = await seed("rolling", [event("rolling", now - 3), event("rolling", now - 2)]);
      const read = logs.readTrajectoryLog;
      using readLog = vi.spyOn(logs, "readTrajectoryLog");
      readLog.mockImplementationOnce(async (file) => {
        await seed("growing", growing.slice(1, 2));
        await seed("rolling", [rolled], trajectoryEventBytes([rolled]), facts);
        await seed("growing", growing.slice(2));
        return read(file);
      });
      const result = await sweep(trajectoryEventBytes([...growing, rolled]) + spare);
      expect(result).toMatchObject({
        deleted: 1,
        refresh,
        headroom: refresh ? undefined : 0,
      });
      expect(await load("rolling")).toEqual([rolled]);
      expect(await load("growing")).toEqual(growing);
    });
  },
);

it("counts a write once when it lands before its log is read again", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { seed, sweep, load } = fixture(state.statePath("history.sqlite"));
    const events = (sessionId: string) =>
      [3, 2, 1].map((age) =>
        createTrajectoryEvent({
          sessionId,
          runId: "run",
          type: "tool.result",
          ts: new Date(now - age).toISOString(),
        }),
      );
    const one = events("one");
    const two = events("two");
    await seed("one", one.slice(0, 1));
    await seed("two", two.slice(0, 1));
    const visit = logs.visitTrajectoryLog;
    let visits = 0;
    using visitLog = vi.spyOn(logs, "visitTrajectoryLog");
    visitLog.mockImplementation(async (...args) => {
      const current = ++visits;
      if (current === 3) {
        // The first log is being read again; the second still waits for its turn.
        await seed("two", two.slice(2));
      }
      const result = await visit(...args);
      if (current === 2) {
        await seed("one", one.slice(1));
        await seed("two", two.slice(1, 2));
      }
      return result;
    });
    expect(await sweep(trajectoryEventBytes([...one, ...two]))).toMatchObject({
      deleted: 0,
      refresh: false,
      headroom: 0,
    });
    expect(visits).toBe(4);
    expect(await load("two")).toEqual(two);
  });
});

it("asks for another sweep after any write to a UTF-16 database", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const storePath = state.statePath("history.sqlite");
    {
      using db = new DatabaseSync(storePath);
      db.exec("PRAGMA encoding = 'UTF-16le'; CREATE TABLE seed(id); DROP TABLE seed;");
    }
    const { seed, sweep } = fixture(storePath);
    const event = (sessionId: string, at: number) =>
      createTrajectoryEvent({ sessionId, type: "tool.result", ts: new Date(at).toISOString() });
    await seed("history", [event("history", now - 15 * 86_400_000)]);
    const read = logs.readTrajectoryLog;
    using readLog = vi.spyOn(logs, "readTrajectoryLog");
    readLog.mockImplementationOnce(async (file) => {
      await seed("busy", [event("busy", now)]);
      return read(file);
    });
    expect(await sweep(10 * 1024 * 1024)).toMatchObject({ deleted: 1, refresh: true });
  });
});

it("asks for another sweep when only the writing session has removable runs left", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { seed, sweep, load } = fixture(state.statePath("history.sqlite"));
    const events = [
      createTrajectoryEvent({
        sessionId: "current",
        type: "tool.result",
        ts: new Date(now).toISOString(),
      }),
    ];
    await seed("current", events);
    expect(await sweep(1)).toMatchObject({
      deleted: 0,
      refresh: true,
      headroom: 1 - trajectoryEventBytes(events),
    });
    expect(await load("current")).toEqual(events);
  });
});

it("charges only the surviving prefix run after a concurrent roll", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { seed, sweep, load } = fixture(state.statePath("history.sqlite"));
    const events = ["a", "a", "b", "c"].map((runId, seq) =>
      createTrajectoryEvent({
        sessionId: "history",
        type: "tool.result",
        runId,
        seq,
        ts: new Date(now - 1000 + seq).toISOString(),
      }),
    );
    const initial = events.slice(0, 3);
    const limit = trajectoryEventBytes(initial);
    const window = await seed("history", initial, limit);
    const visit = logs.visitTrajectoryLog;
    using scan = vi.spyOn(logs, "visitTrajectoryLog");
    scan.mockImplementationOnce(async (file, onRecord) => {
      const log = await visit(file, onRecord);
      await seed("history", events.slice(3), limit, window);
      return log;
    });
    const result = await sweep(trajectoryEventBytes(events.slice(3)));
    expect(result.deleted).toBe(2);
    expect(await load("history")).toEqual(events.slice(3));
  });
});

it("limits each eviction batch to sixteen whole runs", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { seed, sweep, load } = fixture(state.statePath("history.sqlite"));
    const events = Array.from({ length: 17 }, (_, seq) =>
      createTrajectoryEvent({
        sessionId: "history",
        type: "session.ended",
        runId: String(seq),
        ts: new Date(now - 1000 + seq).toISOString(),
      }),
    );
    await seed("history", events);
    let batches = 0;
    await sweep(1, () => {
      batches++;
    });
    expect(batches).toBe(2);
    expect(await load("history")).toEqual([]);
  });
});
