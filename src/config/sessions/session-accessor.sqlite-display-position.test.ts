import type { SQLOutputValue } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { usePostgresFixture } from "../../infra/postgres-sync/fixture.test-support.js";
import { positionTranscriptDisplayEvents } from "./session-accessor.sqlite-display-position.js";
import type { CurrentTranscriptProjection } from "./session-accessor.sqlite-projection-read.js";
import { resolveSqliteTranscriptReadScope } from "./session-accessor.sqlite-scope.js";

const postgres = usePostgresFixture();

it.each(["copied", "copied\0id"])("bounds PostgreSQL header candidates for %j", (inheritedId) => {
  const db = postgres.connection();
  const payload = (seq: number, event: unknown): Record<string, SQLOutputValue> => ({
    seq,
    event_json: JSON.stringify(event),
    event_zstd: null,
    event_utf8_bytes: null,
  });
  const candidates = [
    payload(1, []),
    payload(2, { type: "session", id: "session", inheritedThrough: [inheritedId] }),
  ];
  vi.spyOn(db, "prepare").mockImplementation((sql) => {
    expect(sql).toContain("pg_catalog.pg_class");
    return { get: () => undefined } as unknown as ReturnType<typeof db.prepare>;
  });
  const query = vi.spyOn(db, "query").mockImplementation((sql, parameters) => {
    for (const parameter of parameters ?? []) {
      if (typeof parameter === "string") {
        expect(parameter).not.toContain("\\x00");
      }
    }
    let rows: Array<Record<string, SQLOutputValue>>;
    if (sql.includes('as "header_type"')) {
      rows = [{ ...payload(0, null), header_type: null, header_valid: 1 }];
    } else if (sql.includes("transcript_event_identities")) {
      rows = [{ event_id: "copied", seq: 3 }];
    } else {
      const after = /"seq" > \$(\d+)/.exec(sql);
      rows = candidates.filter(
        (row) => Number(row.seq) > Number(parameters?.[Number(after?.[1]) - 1]),
      );
      if (/ limit \$\d+$/.test(sql)) {
        rows = rows.slice(0, Number(parameters?.at(-1)));
      }
    }
    return { rows, rowCount: rows.length, columns: [{ name: "seq" }] };
  });
  const projection: CurrentTranscriptProjection = {
    database: { agentId: "main", db, path: "/synthetic/agent.sqlite" },
    generation: "generation",
    version: { generation: "generation", rawSeq: 10, updatedAt: 1 },
    hasUnindexedPrefix: false,
    resolved: resolveSqliteTranscriptReadScope({
      agentId: "main",
      sessionId: "session",
      sessionKey: "agent:main:session",
      env: { OPENCLAW_STATE_DIR: "/synthetic" },
    }),
    state: {
      indexedSeq: 10,
      activeEventCount: 2,
      activeMessageCount: 2,
      leafEventId: "local",
      needsRebuild: false,
    },
  };
  const rows = positionTranscriptDisplayEvents(
    projection,
    "source",
    [
      { eventSeq: 3, event: { type: "message", id: "copied" } },
      { eventSeq: 4, event: { type: "message", id: "local" } },
    ],
    4,
  );

  for (const [index, [sql, parameters]] of query.mock.calls.slice(1, 3).entries()) {
    expect(sql).toMatch(/order by "seq" asc limit \$\d+$/);
    expect(parameters?.at(-1)).toBe(1);
    const upper = /"seq" <= \$(\d+)/.exec(sql);
    const after = /"seq" > \$(\d+)/.exec(sql);
    expect(upper).not.toBeNull();
    expect(after).not.toBeNull();
    expect(parameters?.[Number(upper?.[1]) - 1]).toBe(4);
    expect(parameters?.[Number(after?.[1]) - 1]).toBe(index);
  }
  expect(query).toHaveBeenCalledTimes(inheritedId === "copied" ? 4 : 3);
  expect(rows.map(({ displayPosition }) => displayPosition?.inherited)).toEqual([
    inheritedId === "copied" ? true : undefined,
    undefined,
  ]);
});
