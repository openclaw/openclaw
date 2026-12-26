import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { isPrExemptRuntimeTestFile } from "../../scripts/lib/ci-test-tier-policy.mts";
import { createWindowsTestShards } from "../../scripts/lib/ci-windows-test-plan.mts";
import { resolveVitestPretestBuildMode } from "../../scripts/lib/vitest-build-prerequisites.mts";
import { spawnNodeEvalSync } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const command = "node scripts/test-projects.mts";
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const compareFiles = (a: string, b: string) => a.localeCompare(b);
const targets = (shards: ReturnType<typeof createWindowsTestShards>) =>
  shards.flatMap((shard) => shard.targets);

function packageScripts(files = ["src/first.test.ts", "src/second.test.ts"], first?: string) {
  const middle = Math.ceil(files.length / 2);
  return {
    "test:windows:ci:1": first ?? `${command} ${files.slice(0, middle).join(" ")}`,
    "test:windows:ci:2": `${command} ${files.slice(middle).join(" ")}`,
  };
}

function expectPlacement(scripts: Record<string, string>, files: string[], budget: number) {
  const shards = createWindowsTestShards(scripts);
  expect(targets(shards).toSorted(compareFiles)).toEqual(files.toSorted(compareFiles));
  expect(shards.every((shard) => shard.predicted_seconds < budget)).toBe(true);
  expect(createWindowsTestShards(packageScripts(files.toReversed()))).toEqual(shards);
  return shards;
}

describe("Windows CI whole-file placement", () => {
  it("batches cold file discovery before planning individual targets", () => {
    const cwd = realpathSync(tempDirs.make("openclaw-windows-inventory-"));
    const plannerUrl = pathToFileURL(path.resolve("scripts/lib/ci-windows-test-plan.mts")).href;
    const result = spawnNodeEvalSync(
      `
        import assert from "node:assert/strict";
        import childProcess from "node:child_process";
        import fs from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        process.chdir(${JSON.stringify(cwd)});
        fs.mkdirSync("test");
        const files = ["test/first.test.ts", "test/second.test.ts", "test/third.test.ts"];
        for (const file of files) {
          fs.writeFileSync(file, 'import { it } from "vitest"; it("pure", () => {});');
        }
        assert.equal(childProcess.spawnSync("git", ["init", "-q"]).status, 0);
        const queries = [];
        const spawn = childProcess.spawnSync;
        childProcess.spawnSync = function(command, args, options) {
          if (command === "git" && args[0] === "ls-files") queries.push(args);
          return spawn.call(this, command, args, options);
        };
        syncBuiltinESMExports();
        const { createWindowsTestShards } = await import(${JSON.stringify(plannerUrl)});
        queries.length = 0;
        const shards = createWindowsTestShards({
          "test:windows:ci:1": "node scripts/test-projects.mts " + files.slice(0, 2).join(" "),
          "test:windows:ci:2": "node scripts/test-projects.mts " + files[2],
        });
        assert.deepEqual(shards, [{
          check_name: "checks-windows-node-test-1",
          targets: files,
          predicted_seconds: 113,
        }]);
        assert.equal(queries.length, 1);
        assert.deepEqual(queries[0].slice(queries[0].indexOf("--") + 1),
          files.map(file => ":(literal)" + file));
      `,
      { imports: ["tsx"] },
    );
    expect(result.status, result.stderr).toBe(0);
  });

  it("isolates the measured worker-deployment bottleneck without dropping other work", () => {
    const deployment = "test/scripts/worker-deploy-build-plugin.test.ts";
    const files = [
      deployment,
      "test/scripts/vitest-worker-artifacts.test.ts",
      "test/scripts/write-plugin-sdk-entry-dts.test.ts",
      "test/scripts/write-unified-entry-dts.test.ts",
      "src/process/exec.windows.integration.test.ts",
    ];
    const shards = createWindowsTestShards(packageScripts(files));
    expect(targets(shards).toSorted(compareFiles)).toEqual(files.toSorted(compareFiles));
    expect(shards.length).toBeLessThanOrEqual(5);
    expect(shards.find((shard) => shard.targets.includes(deployment))).toMatchObject({
      targets: [deployment],
      predicted_seconds: 931,
    });
    expect(
      shards.filter(
        (shard) =>
          resolveVitestPretestBuildMode([{ includePatterns: shard.targets }]) !== undefined,
      ),
    ).toHaveLength(1);
    expect(createWindowsTestShards(packageScripts(files.toReversed()))).toEqual(shards);
  });

  it("covers the native inventory in five jobs with the indivisible bottleneck isolated", () => {
    const { scripts } = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    );
    const inventory = [1, 2].flatMap((part) =>
      scripts[`test:windows:ci:${part}`].slice(command.length + 1).split(" "),
    );
    const shards = createWindowsTestShards(scripts);
    expect(targets(shards).toSorted(compareFiles)).toEqual(inventory.toSorted(compareFiles));
    expect(createWindowsTestShards(packageScripts(inventory.toReversed()))).toEqual(shards);
    expect(shards).toHaveLength(5);
    expect(Math.max(...shards.map((shard) => shard.predicted_seconds))).toBe(931);
    expect(shards.find((shard) => shard.predicted_seconds === 931)?.targets).toEqual([
      "test/scripts/worker-deploy-build-plugin.test.ts",
    ]);
    expect(
      shards.filter(
        (shard) =>
          resolveVitestPretestBuildMode([{ includePatterns: shard.targets }]) !== undefined,
      ),
    ).toHaveLength(1);
    const pr = createWindowsTestShards(scripts, { includePrExemptRuntimeTests: false });
    expect(targets(pr).toSorted(compareFiles)).toEqual(
      inventory.filter((file: string) => !isPrExemptRuntimeTestFile(file)).toSorted(compareFiles),
    );
    const changed = inventory.find((file: string) => isPrExemptRuntimeTestFile(file));
    expect(changed).toBeDefined();
    const changedShards = createWindowsTestShards(scripts, {
      includePrExemptRuntimeTests: false,
      changedPaths: [changed],
    });
    expect(targets(changedShards)).toContain(changed);
  });

  const filesIn = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, index) => `${prefix}${index}.test.ts`);
  it.each([
    { files: filesIn("src/native/case-", 24), together: true },
    {
      files: [
        "extensions/msteams/src/messenger.test.ts",
        ...filesIn("extensions/msteams/src/rounding-", 101),
      ],
      together: false,
    },
  ])(
    "places every file at the budget boundary regardless of input order %#",
    ({ files, together }) => {
      const shards = expectPlacement(packageScripts(files), files, 420);
      if (together) {
        expect(shards).toHaveLength(1);
      }
    },
  );

  it.each([
    { "test:windows:ci:1": `${command} src/first.test.ts` },
    packageScripts(
      undefined,
      "node --import ./scripts/tsx.mjs scripts/test-projects.mts src/first.test.ts",
    ),
    packageScripts(["src/repeated.test.ts", "src/repeated.test.ts"]),
    packageScripts(["src/first.test.ts", "src/*.test.ts"]),
  ])("refuses an incomplete or filtered package inventory", (scripts) => {
    expect(() => createWindowsTestShards(scripts)).toThrow(/Windows CI/u);
  });
});
