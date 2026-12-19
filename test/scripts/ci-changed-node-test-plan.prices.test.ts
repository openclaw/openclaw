import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { createChangedNodeTestShards } from "../../scripts/lib/ci-changed-node-test-plan.mts";
import * as testTimings from "../../scripts/lib/ci-test-timings.mts";
import { withEnv } from "../../src/test-utils/env.js";
import { selectedFiles } from "./ci-changed-node-test-plan.test-support.js";

describe.each([
  { name: "canonical", target: "test/scripts/pr-main-refresh.test.ts", cap: undefined },
  { name: "direct", target: "test/scripts/pr-worktree-provision.test.ts", cap: undefined },
  { name: "capped direct", target: "test/scripts/pr-worktree-provision.test.ts", cap: 1 },
])("$name tooling prices", ({ target, cap }) => {
  it.each([
    { name: "scaled fallback", hosted: undefined, seconds: 218 },
    { name: "hosted measurement", hosted: 170, seconds: 170 },
  ])("retains $name through changed-row bounding", ({ hosted, seconds }) => {
    const targets = cap === undefined ? [target] : [target, "src/config/io.load-async.test.ts"];
    const changedPaths = cap === undefined ? [target] : [target, "src/config/paths.ts"];
    const timings = vi
      .spyOn(testTimings, "readToolingFileTimings")
      .mockImplementation((profile): Readonly<Record<string, number>> => {
        if (profile === "blacksmith") {
          return { [target]: 136 };
        }
        return hosted === undefined ? {} : { [target]: hosted };
      });
    try {
      const rows = expectDefined(
        withEnv({ OPENCLAW_CI_TEST_RUNTIME_POLICY: "node" }, () =>
          createChangedNodeTestShards(changedPaths, {
            selectedTestTargets: targets,
            runnerBackend: "github",
            compactNodeJobCap: cap,
            dedicatedBuildArtifacts: true,
          }),
        ),
        "changed tooling plan",
      );
      const owner = expectDefined(
        rows.find((row) => selectedFiles([row]).includes(target)),
        "selected tooling owner",
      );
      expect(
        selectedFiles(rows)
          .filter((file) => targets.includes(file))
          .toSorted(),
      ).toEqual(targets.toSorted());
      expect(owner.predictedTestSeconds ?? owner.predictedSeconds).toBe(
        seconds + (cap === undefined ? 0 : 20),
      );
      if (cap !== undefined) {
        expect(rows).toHaveLength(cap);
      }
    } finally {
      timings.mockRestore();
    }
  });
});

it("bounds tooling price lookups and keeps the first batch on a tie", async () => {
  vi.resetModules();
  const files = ["a", "b", "c", "d"].map((id) => `test/scripts/price-${id}.test.ts`);
  const inventory = vi
    .spyOn(await import("../../scripts/lib/list-test-files.mts"), "listTrackedTestFiles")
    .mockImplementation((root) => (root === "test" ? files : []));
  const fast = vi
    .spyOn(
      await import("../vitest/vitest.unit-fast-paths.mjs"),
      "getUnitFastTestFilesForIncludePatterns",
    )
    .mockReturnValue([]);
  const timings = vi
    .spyOn(await import("../../scripts/lib/ci-test-timings.mts"), "readToolingFileTimings")
    .mockReturnValue(Object.fromEntries(files.map((file, i) => [file, i === 1 ? 3 : 1])));
  try {
    const { createNodeTestShards } = await import("../../scripts/lib/ci-node-test-plan.mts");
    const shards = createNodeTestShards({
      requestedConfig: "test/vitest/vitest.tooling.config.ts",
    });
    const batches = shards.map((shard) => shard.includePatterns).filter((batch) => batch?.length);
    const [a, b, c, d] = files;
    expect(batches).toEqual([[b], [a, c], [d]]);
    expect(timings.mock.calls.length).toBeLessThanOrEqual(files.length * (shards.length + 1));
  } finally {
    inventory.mockRestore();
    fast.mockRestore();
    timings.mockRestore();
    vi.resetModules();
  }
});
