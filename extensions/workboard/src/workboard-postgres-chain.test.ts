// The runtime workboard engine schema must publish the whole PostgreSQL migration chain:
// the runtime open path (openEngineStore -> adapters.migrate) walks it step by step and
// refuses a gap, so a store parked at an older version has to find every intermediate step.
// This is a schema-only check and needs no PostgreSQL server.
import { describe, expect, it } from "vitest";
import { workboardEngineSchema } from "./store-engine-schema.js";
import { WORKBOARD_POSTGRES_MIGRATIONS } from "./workboard-postgres-migrations.js";
import { SCHEMA_VERSION } from "./workboard-schema.js";

describe("workboard PostgreSQL runtime migration chain", () => {
  const runtime = workboardEngineSchema.postgresMigrations ?? [];

  it("publishes the full consecutive 4..SCHEMA_VERSION chain at runtime", () => {
    const expected = Array.from({ length: SCHEMA_VERSION - 3 }, (_, index) => index + 4);
    expect(runtime.map((step) => step.version)).toEqual(expected);
    // The runtime carries the store's own chain, not a hand-maintained subset.
    expect(runtime).toEqual([...WORKBOARD_POSTGRES_MIGRATIONS]);
  });

  it("links every step so migrate() finds each intermediate version", () => {
    for (let index = 0; index < runtime.length - 1; index++) {
      expect(runtime[index]!.schema.postgres).toBe(runtime[index + 1]!.fromSchema.postgres);
    }
    // The final step lands on the generated DDL the runtime opens against.
    expect(runtime.at(-1)!.schema.postgres).toBe(workboardEngineSchema.postgres);
  });

  it("finds the v8 step from a v7 store and adds the child review_json columns", () => {
    // A store parked at version 7 asks migrate() for exactly version 8.
    const step = runtime.find((candidate) => candidate.version === 8);
    expect(step).toBeDefined();
    expect(step?.sql).toContain('ALTER TABLE "workboard_card_artifacts" ADD COLUMN "review_json"');
    expect(step?.sql).toContain(
      'ALTER TABLE "workboard_card_attachments" ADD COLUMN "review_json"',
    );
    const childReviewColumn = '"review_json" text COLLATE "C"';
    const beforeCount = step!.fromSchema.postgres.split(childReviewColumn).length;
    const afterCount = step!.schema.postgres.split(childReviewColumn).length;
    expect(afterCount).toBeGreaterThan(beforeCount);
  });
});
