import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { convertPathToPattern } from "tinyglobby";
import { describe, expect } from "vitest";
import { stripVitestAnsi } from "../../scripts/lib/vitest-unhandled-errors.mts";
import { createVitestWorkerRun } from "../../scripts/lib/vitest-worker-run.mts";
import { testRunnerFixtureEnv } from "./prepared-script-wrapper.test-support.js";
import {
  createControlledWorkerCompiler,
  createWorkerArtifactTest,
  inWorkerArtifactFixture,
  readFixtureLines,
} from "./vitest-worker-artifacts.test-support.js";
import { workerTransformProbe } from "./vitest-worker-artifacts.transforms.test-support.js";

const root = process.cwd();
const it = createWorkerArtifactTest();

describe("fresh compiled subprocess invocation", { concurrent: false }, () => {
  it.for((["single", "projects"] as const).map((layout) => ({ layout })))(
    "preserves filesystem transforms across generations, source mode, edits, and presets ($layout)",
    ({ layout }, { workerArtifacts, signal, onTestFinished }) =>
      inWorkerArtifactFixture(
        { workerArtifacts, signal, onTestFinished },
        async ({ runtime, startBorrower, directory }) => {
          const { config, value, configuredValue, parent } = workerTransformProbe(
            directory,
            layout,
          );
          const projectNames = layout === "projects" ? ["first", "second"] : ["first"];
          const projectCount = projectNames.length;
          const controlled = createControlledWorkerCompiler(
            directory,
            testRunnerFixtureEnv(),
            process.versions.bun ? "bun" : "node",
          );
          const readJsonLines = <T>(name: string) =>
            readFixtureLines<T>(path.join(directory, name));
          const counts = () => {
            const transformed = readJsonLines<string>("transforms.jsonl").map(path.normalize);
            return [[value, configuredValue], [parent]].map(
              (ids) => transformed.filter((actual) => ids.includes(actual)).length,
            );
          };
          let compiled = false;
          let owner = createVitestWorkerRun(controlled.env);
          let compilerLaunch = controlled.intercept(owner.descriptor.directory);
          try {
            const launch = async (
              mode: "compiled" | "source",
              transforms: readonly number[],
              expectedValue = "first",
            ) => {
              const args = [
                "run",
                "--config",
                config,
                ...projectNames.flatMap((name) => ["--project", name]),
              ];
              const previousObservations = fs.existsSync(path.join(directory, "observations.jsonl"))
                ? readJsonLines("observations.jsonl").length
                : 0;
              const reuse = mode === "compiled" && compiled;
              const result = reuse
                ? await startBorrower(owner, args).result
                : await runtime(
                    [
                      mode === "compiled"
                        ? process.versions.bun
                          ? "scripts/run-vitest-child.mts"
                          : "scripts/run-vitest.mjs"
                        : "node_modules/vitest/vitest.mjs",
                      ...args,
                    ],
                    root,
                    controlled.env,
                  );
              expect(result.code, result.stderr + result.stdout).toBe(0);
              const observed = readJsonLines("observations.jsonl").slice(previousObservations);
              expect(observed).toEqual(
                projectNames.map(() => ({ value: expectedValue, configValue: "first" })),
              );
              compiled ||= mode === "compiled";
              expect(counts(), "filesystem transform reuse").toEqual(
                transforms.map((count) => count * projectCount),
              );
            };
            await launch("compiled", [1, 1]);
            await launch("compiled", [1, 1]);
            await launch("source", [2, 2]);
            fs.writeFileSync(value, 'export const value: string = "second";');
            await launch("compiled", [3, 2], "second");
            fs.writeFileSync(
              config,
              fs
                .readFileSync(config, "utf8")
                .replace(
                  `replacement:${JSON.stringify(value)}`,
                  `replacement:${JSON.stringify(configuredValue)}`,
                ),
            );
            await launch("compiled", [4, 3], "configured");
            if (layout === "single") {
              const configured: [number[], string] = [[4, 3], "configured"];
              const edited: [number[], string] = [[5, 3], "edited"];
              for (const preset of ["runtime", "full"] as const) {
                await owner.dispose();
                compilerLaunch.mockRestore();
                owner = createVitestWorkerRun(controlled.env, undefined, preset);
                compilerLaunch = controlled.intercept(owner.descriptor.directory);
                await launch("compiled", ...(preset === "runtime" ? configured : edited));
                expect(readJsonLines<string>("generations.jsonl").at(-1)).toContain(
                  pathToFileURL(owner.descriptor.directory).href,
                );
                if (preset === "runtime") {
                  fs.writeFileSync(configuredValue, 'export const value: string = "edited";');
                  await launch("compiled", ...edited);
                }
              }
            }
          } finally {
            try {
              await owner.dispose();
            } finally {
              compilerLaunch.mockRestore();
            }
          }
        },
      ),
  );

  it("fails tests that reach a worker missing from the build despite cached transforms", ({
    workerArtifacts,
    signal,
    onTestFinished,
  }) =>
    inWorkerArtifactFixture(
      { workerArtifacts, signal, onTestFinished },
      async ({ directory, write, borrow }) => {
        const entry = "plugins/runtime-retention-entrypoint.test-support";
        const declaration = path.join(root, "src", entry);
        const cache = path.join(directory, "cache");
        write("neutral.ts", `export * from ${JSON.stringify(`${declaration}.ts`)};`);
        write(
          "indirect.test.ts",
          `import {expect,it} from 'vitest';
import {pluginRuntimeRetentionEntrypoint} from './neutral.ts';
it('indirect',()=>expect(pluginRuntimeRetentionEntrypoint).toBeDefined());`,
        );
        write(
          "runtime-path.test.ts",
          `import {expect,it} from 'vitest';
it('runtime path',async()=>{
  const target = [${JSON.stringify(declaration)},'ts'].join('.');
  expect(await import(/* @vite-ignore */ target)).toBeDefined();
});`,
        );
        const config = write(
          "vitest.config.mts",
          `import {sharedVitestConfig as shared} from ${JSON.stringify(pathToFileURL(path.join(root, "test/vitest/vitest.shared.config.ts")).href)};
export default {plugins:shared.plugins,test:{environment:shared.test.environment,fsModuleCache:true,fsModuleCachePath:${JSON.stringify(cache)},include:[${JSON.stringify(`${convertPathToPattern(directory)}/*.test.ts`)}]}};`,
        );
        const launch = async (preset: "full" | "runtime", declarations: string[]) => {
          const controlled = createControlledWorkerCompiler(
            directory,
            testRunnerFixtureEnv(),
            "node",
            declarations,
          );
          const owner = createVitestWorkerRun(controlled.env, undefined, preset);
          const compilerLaunch = controlled.intercept(owner.descriptor.directory);
          try {
            const result = await borrow(owner, config).result;
            return { code: result.code, output: stripVitestAnsi(result.stdout + result.stderr) };
          } finally {
            try {
              await owner.dispose();
            } finally {
              compilerLaunch.mockRestore();
            }
          }
        };
        const complete = await launch("full", [entry]);
        expect(complete.code, complete.output).toBe(0);
        expect(fs.readdirSync(cache)).not.toHaveLength(0);
        const { code, output } = await launch("runtime", []);
        expect(code, output).not.toBe(0);
        expect(output).toMatch(/Test Files\s+2 failed \(2\)/u);
        for (const file of ["indirect", "runtime-path"]) {
          expect(output).toMatch(
            new RegExp(
              `FAIL .*${file}\\.test\\.ts.*\\n.*Compiled worker plugins/runtime-retention-entrypoint\\.test-support is missing from this build`,
              "u",
            ),
          );
        }
      },
    ));
});
