import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ciTestShardRuntimes,
  filterCiTestRuntimeSelections,
  resolveCiTestRuntimeSelections,
} from "../../scripts/lib/ci-test-runtime.mts";

const nodeOnly = "src/cli/cli-process-diagnostics.test.ts";
const gitRelease = "src/infra/git-release.test.ts";
const bothHosts = "src/infra/sqlite-schema-facts.physical-cache.test.ts";
const bunEligible = "src/agents/sandbox/docker.execDockerRaw.enoent.test.ts";
const config = "test/vitest/vitest.unit-fast.config.ts";

describe("CI runtime job inventory", () => {
  it.each([
    [nodeOnly, bothHosts],
    [nodeOnly, "test/scripts/vitest-pair-benchmark.test.ts"],
    [gitRelease, bothHosts],
    ["test/scripts/upgrade-survivor-sqlite-observer.test.ts", bothHosts],
    ["test/scripts/upgrade-survivor-bulk-access.test.ts", bothHosts],
    ["test/scripts/upgrade-survivor-migration-chain.test.ts", bothHosts],
  ])(
    "keeps Node-only %s and both-host %s coverage in a mixed bun-all group",
    (nodeContract, bothHost) => {
      const group = { configs: [config], includePatterns: [nodeContract, bothHost, bunEligible] };
      const original = resolveCiTestRuntimeSelections(group, "bun-all");
      expect(original).toEqual([
        { runtime: "node", vitestArgs: [path.resolve(nodeContract), path.resolve(bothHost)] },
        { runtime: "bun", vitestArgs: ["--exclude=" + path.resolve(nodeContract)] },
      ]);
      expect(ciTestShardRuntimes({ groups: [group] }, "bun-all")).toEqual(["node", "bun"]);
      expect(
        ciTestShardRuntimes(
          { groups: [{ configs: [config], includePatterns: [nodeContract] }] },
          "bun-all",
        ),
      ).toEqual(["node"]);
    },
  );

  it.each([
    { configs: ["test/vitest/vitest.infra.config.ts"] },
    { targets: [gitRelease] },
    { configs: ["test/vitest/vitest.infra.config.ts"], includePatterns: [gitRelease] },
  ])("runs Git release contracts on Node under bun-all: %j", (selection) => {
    const selected = resolveCiTestRuntimeSelections(selection, "bun-all");
    if ("includePatterns" in selection || "targets" in selection) {
      expect(selected).toEqual([{ runtime: "node" }]);
    } else {
      expect(selected[0]).toEqual({
        runtime: "node",
        vitestArgs: expect.arrayContaining([path.resolve(gitRelease)]),
      });
      expect(selected[1]).toEqual({
        runtime: "bun",
        vitestArgs: expect.arrayContaining([`--exclude=${path.resolve(gitRelease)}`]),
      });
    }
  });

  it("includes inherited CLI arguments when selecting grouped runtime jobs", () => {
    const group = { configs: ["test/vitest/vitest.cron.config.ts"] };
    const vitestArgs = ["--shard=1/3"];
    const selected = resolveCiTestRuntimeSelections({ ...group, vitestArgs }, "bun-all");
    expect(selected.map(({ runtime }) => runtime)).toEqual(["node", "bun"]);
    expect(ciTestShardRuntimes({ groups: [group], vitestArgs }, "bun-all")).toEqual([
      "node",
      "bun",
    ]);
  });

  it("leaves unsplit selections unchanged and rejects unknown runtime jobs", () => {
    const original = [{ runtime: "node" }, { runtime: "bun" }] as const;
    const selections = [...original];
    expect(filterCiTestRuntimeSelections(selections, {})).toBe(selections);
    for (const runtime of ["node", "bun"] as const) {
      expect(
        filterCiTestRuntimeSelections(selections, { OPENCLAW_CI_TEST_RUNTIME: runtime }),
      ).toEqual([{ runtime }]);
    }
    expect(() =>
      filterCiTestRuntimeSelections(selections, { OPENCLAW_CI_TEST_RUNTIME: "other" }),
    ).toThrow("expected node or bun");
  });
});
