import { describe, expect, it } from "vitest";
import {
  assignPostgresConformanceShards,
  createPostgresConformanceEstimator,
  isPostgresConformanceTestTarget,
} from "../../scripts/lib/postgres-conformance-shards.mts";

const timings: Parameters<typeof createPostgresConformanceEstimator>[0] = {
  workers: 3,
  preparationSeconds: { base: 10, runtime: 100 },
  groupSeconds: { infra: 2, commands: 3, "cli-process": 4 },
  runtimeTargets: ["runtime-a", "runtime-b"],
  files: {
    a: { group: "infra", seconds: 30 },
    b: { group: "infra", seconds: 20 },
    c: { group: "commands", seconds: 40 },
    d: { group: "infra", seconds: 10 },
    "cli-a": { group: "cli-process", seconds: 30 },
    "cli-b": { group: "cli-process", seconds: 20 },
    "runtime-a": { group: "infra", seconds: 10 },
    "runtime-b": { group: "infra", seconds: 10 },
  },
};
const estimate = createPostgresConformanceEstimator(timings, () => 1);

describe("PostgreSQL conformance cost model", () => {
  it.each([
    ["src/new-owner/deleted.postgres.test.ts", true],
    ["extensions/new-plugin/deleted.postgres.test.ts", true],
    ["extensions/new-plugin/ordinary.test.ts", false],
    ["src/infra/database-engine/deleted.test.ts", true],
    ["src/infra/database-engine/ignored.spec.ts", false],
  ])("classifies %s without filesystem access", (file, expected) => {
    expect(isPostgresConformanceTestTarget(file)).toBe(expected);
  });

  it("shares workers within a configuration and sums sequential configurations", () => {
    expect(estimate(["a", "b"])).toBe(42);
    expect(estimate(["a", "b", "c"])).toBe(85);
  });

  it("adds serial CLI file times and charges their project startup once", () => {
    expect(estimate(["cli-a", "cli-b"])).toBe(64);
  });

  it("charges runtime preparation once per occupied shard", () => {
    expect(estimate(["runtime-a", "runtime-b"])).toBe(112);
    const shards = assignPostgresConformanceShards(["runtime-a", "runtime-b", "c"], 2, estimate);
    expect(shards.some((shard) => shard.includes("runtime-a") && shard.includes("runtime-b"))).toBe(
      true,
    );
  });

  it("balances equal work across all shards without reserving space for the separate smoke job", () => {
    const targets = Array.from({ length: 12 }, (_, index) => `test-${index}`);
    const estimateWork = (selected: readonly string[]) => selected.length * 50;
    const shards = assignPostgresConformanceShards(targets, 3, estimateWork);
    expect(shards.map(estimateWork)).toEqual([200, 200, 200]);
    expect(shards.flat().toSorted()).toEqual(targets.toSorted());
  });

  it("prices the cold file-size order instead of optimistically running slow files first", () => {
    const model = createPostgresConformanceEstimator(
      {
        ...timings,
        workers: 2,
        files: {
          "dir/large": { group: "infra", seconds: 10 },
          "dir/medium": { group: "infra", seconds: 10 },
          "dir/small": { group: "infra", seconds: 30 },
        },
      },
      (file) => ({ "dir/large": 3, "dir/medium": 2, "dir/small": 1 })[file] ?? 0,
    );
    expect(model(["dir"])).toBe(52);
  });

  it("retains unsampled targets and deterministically partitions the complete inventory", () => {
    const targets = ["a", "b", "c", "d", "new.test.ts"];
    const shards = assignPostgresConformanceShards(targets, 3, estimate);
    expect(shards.flat().toSorted()).toEqual(targets.toSorted());
    expect(assignPostgresConformanceShards(targets.toReversed(), 3, estimate)).toEqual(shards);
    expect(estimate(["new.test.ts"])).toBe(40);
    expect(estimate([])).toBe(0);
  });
});
