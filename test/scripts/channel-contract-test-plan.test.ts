// Channel Contract Test Plan tests cover channel contract test plan script behavior.
import { describe, expect, it } from "vitest";
import { createChannelContractTestShards } from "../../scripts/lib/channel-contract-test-plan.mts";
import { expectNoNodeFsScans } from "../../src/test-utils/fs-scan-assertions.js";
import { listGitTrackedFiles } from "../../src/test-utils/repo-files.js";

function listContractTests(rootDir = "src/channels/plugins/contracts"): string[] {
  const files = listGitTrackedFiles({ pathspecs: rootDir });
  expect(files).not.toBeNull();
  return (files ?? []).filter((line) => line.endsWith(".test.ts"));
}

describe("scripts/lib/channel-contract-test-plan.mts", () => {

  it("covers every channel contract test exactly once", () => {
    const shards = createChannelContractTestShards();
    expect(shards.map(({ checkName, runtime, task }) => [checkName, runtime, task])).toEqual([
      ["checks-fast-contracts-channels-a", "node", "contracts-channels"],
      ["checks-fast-contracts-channels-b", "node", "contracts-channels"],
    ]);
    const actual = shards
      .flatMap((shard) => shard.includePatterns)
      .toSorted((a, b) => a.localeCompare(b));

    expect(actual).toEqual(listContractTests());
    expect(new Set(actual).size).toBe(actual.length);
  });

  it("uses git-tracked files without walking contract directories", () => {
    const payload = expectNoNodeFsScans<{
      files: number;
      shards: number;
    }>(`
      const { createChannelContractTestShards } = await import("./scripts/lib/channel-contract-test-plan.mts");
      const shards = createChannelContractTestShards();
      return {
        files: shards.reduce((total, shard) => total + shard.includePatterns.length, 0),
        shards: shards.length,
      };
    `);
    expect(payload.shards).toBe(2);
    expect(payload.files).toBeGreaterThan(0);
  });

});
