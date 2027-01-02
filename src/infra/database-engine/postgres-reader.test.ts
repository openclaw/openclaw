import { describe, expect, it } from "vitest";
import { assessPostgresReader } from "./postgres-reader.js";

const writer = {
  database: "test",
  store_id: "state-id",
  version: 3,
  ddl_hash: "seal",
  lsn: "0/10",
};
const sample = { ...writer, read_only: "on", replica: 1, caught_up: 0, lag_ms: 50 };

describe("PostgreSQL reader diagnostics", () => {
  it("reports lag without changing the destination", () => {
    expect(assessPostgresReader(writer, sample, 50)).toMatchObject({
      routing: "reader",
      lagMs: 50,
    });
    expect(assessPostgresReader(writer, sample, 49)).toMatchObject({
      routing: "reader",
      reason: "lagging",
    });
  });

  it("cannot infer freshness from a WAL offset on a potentially different timeline", () => {
    const idle = { ...sample, lag_ms: null };
    expect(assessPostgresReader(writer, idle, 100)).toMatchObject({
      routing: "reader",
      lagMs: null,
    });
    expect(assessPostgresReader(writer, { ...idle, caught_up: 1 }, 100)).toMatchObject({
      routing: "reader",
      lagMs: null,
    });
  });

  it.each([-1, Number.NaN])(
    "reports invalid lag %s without directing reads to the writer",
    (lag_ms) => {
      expect(assessPostgresReader(writer, { ...sample, lag_ms }, 100)).toMatchObject({
        routing: "reader",
        reason: "unknown-lag",
        lagMs: null,
      });
    },
  );

  it.each([
    { replica: 0 },
    { read_only: "off" },
    { database: "unrelated" },
    { store_id: "old" },
    { version: 2 },
    { ddl_hash: "unrelated" },
  ])("rejects an unsafe reader sample %j", (change) => {
    expect(assessPostgresReader(writer, { ...sample, ...change }, 100).routing).toBe("blocked");
  });
});
