import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import {
  expandTsgoExecutionGraphs,
  TSGO_CI_ADDITIONAL_GRAPHS,
  TSGO_CORE_GRAPHS,
} from "../../scripts/lib/tsgo-core-test-shards.mts";
import { spawnNodeEvalSync } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.unstubAllEnvs());

it.each([undefined, "tsgo"])(
  "keeps repository and dependency declarations but excludes compiler libraries (%s)",
  (typeChecker) => {
    vi.stubEnv("OPENCLAW_TYPECHECKER", typeChecker);
    const cwd = fs.realpathSync(tempDirs.make("tsconfig-membership-"));
    const { file, write } = fixtureFiles(cwd);
    write(
      "src/root.ts",
      'export type { Value } from "./value.js";\nexport type { Local } from "./lib.es5.js";\nexport type { Dependency } from "dependency";\n',
    );
    write("src/value.ts", "export type Value = number;\n");
    write("src/lib.es5.d.ts", "export type Local = string;\n");
    write("node_modules/dependency/package.json", '{"types":"lib.es5.d.ts"}\n');
    write("node_modules/dependency/lib.es5.d.ts", "export type Dependency = boolean;\n");
    const additional = expandTsgoExecutionGraphs(TSGO_CI_ADDITIONAL_GRAPHS);
    const expected = [...TSGO_CORE_GRAPHS, ...additional];
    for (const { name, config } of [
      ...expected,
      { name: "canonical", config: "test/tsconfig/tsconfig.core.test.json" },
    ]) {
      write(
        config,
        JSON.stringify({
          compilerOptions: {
            noEmit: true,
            types: [],
            lib: ["es5"],
            module: "nodenext",
            incremental: true,
            tsBuildInfoFile: file(`.artifacts/${name}.tsbuildinfo`),
          },
          files: [file("src/root.ts")],
        }),
      );
    }
    const moduleUrl = pathToFileURL(path.resolve("scripts/check-tsgo-core-boundary.mts")).href;
    const result = spawnNodeEvalSync(
      `
        import childProcess from "node:child_process";
        import { syncBuiltinESMExports } from "node:module";
        let active = 0;
        let peak = 0;
        let additionalActive = 0;
        let additionalPeak = 0;
        let started = 0;
        const additional = new Set(${JSON.stringify(additional.map(({ config }) => config))});
        const spawn = childProcess.spawn;
        childProcess.spawn = function(command, args, options) {
          const child = spawn.call(this, command, args, options);
          if (args?.includes("--listFilesOnly")) {
            started++;
            peak = Math.max(peak, ++active);
            const isAdditional = additional.has(args[args.indexOf("-p") + 1]);
            if (isAdditional) additionalPeak = Math.max(additionalPeak, ++additionalActive);
            child.once("close", () => {
              active--;
              if (isAdditional) additionalActive--;
            });
          }
          return child;
        };
        syncBuiltinESMExports();
        const { inspectCiTsgoCheckGraphs } = await import(${JSON.stringify(moduleUrl)});
        const graphs = await inspectCiTsgoCheckGraphs({ cwd: ${JSON.stringify(cwd)} });
        console.log(JSON.stringify({ graphs, active, peak, additionalPeak, started }));
      `,
      { imports: ["tsx"] },
    );
    expect(result.status, result.stderr).toBe(0);
    const { graphs, active, peak, additionalPeak, started } = JSON.parse(result.stdout);
    // Windows submits the command through a Job launcher rather than spawning the compiler here.
    if (process.platform !== "win32") {
      expect({ active, peak, additionalPeak, started }).toEqual({
        active: 0,
        peak: 2,
        additionalPeak: 1,
        started: expected.length,
      });
    }
    expect(graphs.map(({ name }: { name: string }) => name)).toEqual(
      expected.map(({ name }) => name),
    );
    for (const graph of graphs) {
      expect(graph.files.toSorted()).toEqual([
        "node_modules/dependency/lib.es5.d.ts",
        "src/lib.es5.d.ts",
        "src/root.ts",
        "src/value.ts",
      ]);
    }
  },
);
