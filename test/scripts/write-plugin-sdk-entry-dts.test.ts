import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect } from "vitest";
import {
  pluginSdkEntrypoints,
  publicPluginSdkEntrypoints,
} from "../../scripts/lib/plugin-sdk-entries.mts";
import { TSDOWN_UNIFIED_DTS_CONFIG_GROUPS } from "../../scripts/lib/tsdown-config-groups.mts";
import { requireNodeTool } from "../helpers/node-toolchain.js";
import { isProcessAlive } from "../helpers/process-wait.js";
import {
  createDeclarationFixture as createFixture,
  createDeclarationFixtureWriter,
  createDeclarationTest,
  declarationCacheRecords,
  declarationInputs,
  expectOutputs,
  expectStagingClean,
  loader,
  runFixture,
  runUnifiedWriter,
  runWriter,
  treeHashes,
} from "./tsdown-declaration-fixture.js";

const compiler = path.resolve("scripts/run-tsgo.mjs");
const WRITER_TEST_TIMEOUT_MS = process.platform === "win32" ? 360_000 : 120_000;

const it = createDeclarationTest();

function expectCompiled(result: { status: number | null; stdout: string; stderr: string }) {
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(
    (result.stdout + result.stderr).match(/\[tsdown-build\] invocation \d\/1 finished/gu),
  ).toHaveLength(1);
}

describe("write-plugin-sdk-entry-dts", { timeout: WRITER_TEST_TIMEOUT_MS }, () => {
  it("refuses fixture writes through borrowed dependencies before changing their files", ({
    command,
  }) => {
    const root = fs.realpathSync(command.createTempDir("declaration-fixture-writer-"));
    const borrowed = fs.realpathSync(command.createTempDir("declaration-borrowed-dependency-"));
    fs.writeFileSync(path.join(borrowed, "worker.js"), "export const untouched = true;\n");
    fs.mkdirSync(path.join(root, "node_modules"));
    fs.symlinkSync(borrowed, path.join(root, "node_modules/borrowed"), "junction");
    const write = createDeclarationFixtureWriter(root);
    for (const file of ["worker.js", "new/directory/worker.js"]) {
      expect(() => write(`node_modules/borrowed/${file}`, "export {};\n")).toThrow(
        "Declaration input escapes checkout",
      );
    }
    expect(fs.readFileSync(path.join(borrowed, "worker.js"), "utf8")).toBe(
      "export const untouched = true;\n",
    );
    expect(fs.readdirSync(borrowed)).toEqual(["worker.js"]);
    write("node_modules/synthetic/worker.js", "export const owned = true;\n");
    expect(fs.readFileSync(path.join(root, "node_modules/synthetic/worker.js"), "utf8")).toBe(
      "export const owned = true;\n",
    );
  });

  it.skipIf(process.platform !== "win32").concurrent(
    "retains private stages and both compiler errors when a child is unjoined",
    ({ command }) =>
      command.lifetime.run(async () => {
        const { root, write } = createFixture(command);
        write("dist/plugin-sdk/core.d.ts", "previous generation");
        const before = treeHashes(path.join(root, "dist"));
        write(
          "scripts/lib/declaration-stage.mts",
          `export async function publishStagedDeclarations() {
        throw new AggregateError([
          new Error("first compiler failed"),
          Object.assign(new Error("second compiler unjoined"), { processTreeState: "live" }),
        ], "compiler batch failed");
      }`,
        );
        const result = await runWriter(command, root, true);
        expect(result.status).not.toBe(0);
        expect(result.stdout + result.stderr).toContain("first compiler failed");
        expect(result.stdout + result.stderr).toContain("second compiler unjoined");
        expect(treeHashes(path.join(root, "dist"))).toEqual(before);
        expect(
          fs
            .readdirSync(path.join(root, ".artifacts"))
            .filter((name) => name.startsWith("plugin-sdk-staging-")),
        ).toHaveLength(2);
        expect(fs.existsSync(path.join(root, ".artifacts/dist-artifacts.lock/unjoined"))).toBe(
          true,
        );
      }),
  );

  it.concurrent("preserves repository input metadata during direct declaration builds", ({
    command,
  }) =>
    command.lifetime.run(async () => {
      const watchWorker = path.resolve("node_modules/@openclaw/fs-safe/dist/watch-io-worker.js");
      const dependencyBefore = fs.readFileSync(watchWorker);
      const { root, write, declarations, production } = createFixture(command);
      for (const [name, roots] of Object.entries(declarations)) {
        write(
          `compiler-inputs/${name}.json`,
          JSON.stringify({ roots, sentinel: "repository input" }),
        );
      }
      const before = treeHashes(path.join(root, "compiler-inputs"));
      const direct = await runFixture(command, root, [
        "--import",
        loader,
        path.resolve("scripts/tsdown-build.mts"),
        "--config",
        "tsdown.config.ts",
        ...Object.keys(declarations).flatMap((name) => ["--filter", name]),
      ]);
      expectCompiled(direct);
      expect(treeHashes(path.join(root, "compiler-inputs"))).toEqual(before);
      expectOutputs(root, production, Object.keys(treeHashes(path.join(root, "dist"))));
      expectStagingClean(root);
      expect(fs.readFileSync(watchWorker)).toEqual(dependencyBefore);
    }));

  it.concurrent.for<[string, string, NodeJS.ProcessEnv, NodeJS.ProcessEnv]>([
    ["bounded plugins", "broken", { OPENCLAW_BUNDLED_PLUGIN_BUILD_IDS: "plain" }, {}],
    ["optional plugins", "acpx", { OPENCLAW_INCLUDE_OPTIONAL_BUNDLED: "0" }, {}],
    ["Docker plugins", "external", {}, { OPENCLAW_INTERNAL_DOCKER_BUILD_PLUGIN_IDS: "external" }],
  ])(
    "rejects newly selected %s instead of restoring their previous SDK cache",
    ([_name, badPlugin, before, after], { command }) =>
      command.lifetime.run(async () => {
        const { root, write } = createFixture(command);
        for (const id of ["plain", badPlugin]) {
          write(`extensions/${id}/openclaw.plugin.json`, JSON.stringify({ id }));
          write(
            `extensions/${id}/package.json`,
            JSON.stringify({
              name: `@openclaw/${id}`,
              openclaw: { build: { bundledDist: id !== "external" } },
            }),
          );
          if (id !== badPlugin) {
            write(`extensions/${id}/index.ts`, "export {};\n");
          }
        }
        const initial = await runWriter(command, root, false, before);
        expect(initial.status, initial.stdout + initial.stderr).toBe(0);
        const published = treeHashes(path.join(root, "dist"));
        const selected = await runWriter(command, root, false, after);
        expect(selected.status, selected.stdout + selected.stderr).toBeGreaterThan(0);
        expect(selected.stdout + selected.stderr).toContain(`extensions/${badPlugin}/index.ts`);
        expect(treeHashes(path.join(root, "dist"))).toEqual(published);
        expectStagingClean(root);
      }),
  );

  it.concurrent("publishes the canonical SDK graph with stable bytes and public nominal identity", ({
    command,
  }) =>
    command.lifetime.run(async () => {
      const { root, write, writeDeclarations, production, qa } = createFixture(command);
      const read = (relative: string) => fs.readFileSync(path.join(root, relative), "utf8");
      const build = async (privateQa = false) => {
        expectCompiled(await runWriter(command, root, privateQa));
        const output = treeHashes(path.join(root, "dist"));
        expectOutputs(root, privateQa ? qa : production, Object.keys(output));
        expectStagingClean(root);
        return output;
      };
      expect(production.toSorted()).toEqual(
        publicPluginSdkEntrypoints.map((entry) => `plugin-sdk/${entry}`).toSorted(),
      );
      expect(qa).toEqual(
        expect.arrayContaining(pluginSdkEntrypoints.map((entry) => `plugin-sdk/${entry}`)),
      );
      const preserved = [
        "dist/plugin-sdk/core.js",
        "dist/plugin-sdk/.tsbuildinfo",
        "dist/plugin-sdk/src/retained.d.ts",
        "dist/unrelated.d.ts",
        "packages/plugin-sdk/dist/src/plugin-sdk/core.d.ts",
        "packages/plugin-sdk/dist/.tsbuildinfo",
        ".artifacts/extension-package-boundary/plugins/qa-channel/api.d.ts",
      ];
      for (const relative of preserved) {
        write(relative, relative);
      }

      const before = await build();
      const records = declarationCacheRecords(root);
      expect(records).toHaveLength(1);
      const inputs = records.flatMap((record) => record.inputs ?? []);
      expect(inputs).toEqual(
        expect.arrayContaining([
          ...declarationInputs.map(({ file }) => file),
          "src/shared.ts",
          "src/schema.d.ts",
          "contracts/before.ts",
        ]),
      );
      expect(inputs.some((file) => file.endsWith("/lib.es2023.d.ts"))).toBe(true);
      expect(inputs).not.toContain("test/unrelated.test.ts");
      expect(inputs).not.toContain("ui/unrelated.ts");
      for (const entry of qa.filter((candidate) => !production.includes(candidate))) {
        expect(fs.existsSync(path.join(root, `dist/${entry}.d.ts`)), entry).toBe(false);
      }

      const priorOutputs = await build(true);

      writeDeclarations("after");
      fs.rmSync(path.join(root, "contracts/before.ts"));
      write("dist/plugin-sdk/obsolete.d.ts", "obsolete flat declaration");
      const first = await build(true);
      const cachedDistFiles = new Set(
        declarationCacheRecords(root).flatMap((record) =>
          Object.keys(record.outputs)
            .filter((file) => file.startsWith("dist/"))
            .map((file) => file.slice("dist/".length)),
        ),
      );
      expect(first).not.toEqual(before);
      expect(fs.existsSync(path.join(root, "dist/plugin-sdk/obsolete.d.ts"))).toBe(false);
      for (const relative of preserved) {
        expect(read(relative)).toBe(relative);
      }
      expect(read("src/schema.sql")).toBe("CREATE TABLE fixture (value TEXT NOT NULL);");

      const {
        root: relocated,
        write: writeRelocated,
        writeDeclarations: writeRelocatedDeclarations,
      } = createFixture(command);
      writeRelocatedDeclarations("after");
      fs.rmSync(path.join(relocated, "contracts/before.ts"));
      writeRelocated("test/unrelated.test.ts", "export const test = 2;\n");
      writeRelocated("ui/unrelated.ts", "export const view = 2;\n");
      writeRelocated(".github/workflows/unrelated.yml", "name: unrelated after\n");
      for (const relative of preserved) {
        writeRelocated(relative, relative);
      }
      for (const file of Object.keys(priorOutputs).filter(
        (entry) => !entry.startsWith("plugin-sdk/") && !cachedDistFiles.has(entry),
      )) {
        expect(first[file]).toBe(priorOutputs[file]);
        writeRelocated(`dist/${file}`, read(`dist/${file}`));
      }
      writeRelocated("dist/plugin-sdk/obsolete.d.ts", "obsolete restored declaration");
      fs.cpSync(
        path.join(root, ".artifacts/build-all-cache"),
        path.join(relocated, ".artifacts/build-all-cache"),
        { recursive: true },
      );
      const restored = await runWriter(command, relocated, true);
      expect(restored.status, restored.stdout + restored.stderr).toBe(0);
      expect(restored.stdout + restored.stderr).not.toContain("[tsdown-build] invocation");
      const restoredFiles = treeHashes(path.join(relocated, "dist"));
      expect(restoredFiles).toEqual(first);
      expectOutputs(relocated, qa, Object.keys(restoredFiles));
      expectStagingClean(relocated);
      for (const relative of preserved) {
        expect(fs.readFileSync(path.join(relocated, relative), "utf8")).toBe(relative);
      }

      write(
        "consumer.ts",
        [
          'import type { Shared } from "./dist/plugin-sdk/core.js";',
          'import type { Shared as ChannelShared } from "./dist/plugin-sdk/channel-core.js";',
          `import type { TransitiveAlias, ${declarationInputs.map(({ name }) => name).join(", ")} } from "./dist/plugin-sdk/test-fixtures.js";`,
          "declare const shared: Shared; const canonical: ChannelShared = shared;",
          "declare const channelShared: ChannelShared; const publicShared: Shared = channelShared;",
          "// @ts-expect-error An empty object cannot satisfy the nominal SDK class.",
          "const impostor: Shared = {}; void impostor;",
          "// @ts-expect-error The second public subpath must retain the nominal class too.",
          "const channelImpostor: ChannelShared = {}; void channelImpostor;",
          ...["TransitiveAlias", ...declarationInputs.map(({ name }) => name)].map(
            (name) => `const current${name}: ${name} = { value: "after" }; void current${name};`,
          ),
          "void canonical; void publicShared;",
        ].join("\n"),
      );
      write(
        "consumer.json",
        JSON.stringify({
          compilerOptions: {
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            types: [],
          },
          files: ["consumer.ts"],
        }),
      );
      const consumer = spawnSync(
        requireNodeTool("node"),
        [compiler, "-p", path.join(root, "consumer.json"), "--noEmit"],
        { cwd: root, encoding: "utf8" },
      );
      expect(consumer.status, consumer.stdout + consumer.stderr).toBe(0);
    }));

  it.concurrent.for([
    { directory: "config", localConfig: true, plugin: false },
    { directory: "config/nested", localConfig: false, plugin: false },
    { directory: "config", localConfig: true, plugin: true },
  ])(
    "cleans scratch for tsconfig $directory with plugin=$plugin",
    ({ directory, localConfig, plugin }, { command }) =>
      command.lifetime.run(async () => {
        const { root, write, production } = createFixture(command);
        write(
          "tsdown.original.config.ts",
          fs.readFileSync(path.join(root, "tsdown.config.ts"), "utf8"),
        );
        write(
          "tsdown.config.ts",
          `
import configs from "./tsdown.original.config.ts";
export default configs.map(config => ({ ...config, ${
            plugin
              ? `plugins: [...(config.plugins ?? []), { name: "nested-tsconfig", tsdownConfig() { return { tsconfig: "config/tsconfig.json" }; }, tsdownConfigResolved(options) { options.name = "renamed-sdk"; } }]`
              : `tsconfig: ${JSON.stringify(directory)}`
          } }));
`,
        );
        fs.mkdirSync(path.join(root, directory), { recursive: true });
        if (localConfig) {
          write(`${directory}/tsconfig.json`, JSON.stringify({ extends: "../tsconfig.json" }));
        }
        const before = treeHashes(path.join(root, "config"));
        const result = await runWriter(command, root, false, { OPENCLAW_BUILD_CACHE: "0" });
        expectCompiled(result);
        expectOutputs(root, production, Object.keys(treeHashes(path.join(root, "dist"))));
        expect(treeHashes(path.join(root, "config"))).toEqual(before);
        expect(fs.readdirSync(root).filter((name) => name.endsWith(".tsconfig.json"))).toEqual([]);
        expectStagingClean(root);
      }),
  );

  it.skipIf(process.platform === "win32").concurrent.for(["SDK", "unified"] as const)(
    "cleans interrupted %s native scratch without changing published output",
    (kind, { command }) =>
      command.lifetime.run(async () => {
        const { root, write } = createFixture(
          command,
          kind === "unified" ? TSDOWN_UNIFIED_DTS_CONFIG_GROUPS : undefined,
        );
        if (kind === "SDK") {
          write(
            "tsdown.original.config.ts",
            fs.readFileSync(path.join(root, "tsdown.config.ts"), "utf8"),
          );
          write("config/tsconfig.json", JSON.stringify({ extends: "../tsconfig.json" }));
          write(
            "tsdown.config.ts",
            `
import configs from "./tsdown.original.config.ts";
export default configs.map(config => ({ ...config, plugins: [...(config.plugins ?? []), {
  name: "nested-tsconfig", tsdownConfig() { return { tsconfig: "config/tsconfig.json" }; },
  tsdownConfigResolved(options) { options.name = "renamed-sdk"; }
}] }));
`,
          );
        }
        write("dist/plugin-sdk/core.d.ts", "previous declaration");
        write("dist/shared.d.ts", "previous shared declaration");
        write("packages/plugin-sdk/dist/src/plugin-sdk/core.d.ts", "previous local declaration");
        write("native-declarations-unrelated.tsconfig.json", "{}\n");
        write(".artifacts/native-declarations-unrelated/keep", "unrelated\n");
        const published = treeHashes(path.join(root, "dist"));
        const local = treeHashes(path.join(root, "packages/plugin-sdk/dist"));
        const nestedConfig = kind === "SDK" ? treeHashes(path.join(root, "config")) : undefined;
        const configs = () =>
          fs
            .readdirSync(root)
            .filter((name) => name.endsWith(".tsconfig.json"))
            .toSorted();
        const stages = () =>
          fs
            .readdirSync(path.join(root, ".artifacts"))
            .filter(
              (name) =>
                name.startsWith("native-declarations-") || name.startsWith("plugin-sdk-staging-"),
            )
            .toSorted();
        const beforeConfigs = configs();
        const beforeStages = stages();
        write(
          "scripts/interrupt-native.mjs",
          `
import childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
process.env.OPENCLAW_TEST_WRITER_PID ??= String(process.pid);
const execFile = childProcess.execFile;
childProcess.execFile = function (file, args, options, callback) {
  if (!Array.isArray(args) || !args.includes("--listFiles")) return Reflect.apply(execFile, this, arguments);
  const config = args[args.indexOf("-p") + 1];
  const stage = path.dirname(JSON.parse(fs.readFileSync(config, "utf8")).compilerOptions.outDir);
  const child = execFile.call(this, process.execPath, ["-e", "process.stdin.resume()"], options, callback);
  child.once("spawn", () => {
    const writerPid = Number(process.env.OPENCLAW_TEST_WRITER_PID);
    fs.writeFileSync("compiler-started.json", JSON.stringify({
      writerPid,
      compilerPid: child.pid,
      configExisted: fs.existsSync(config),
      stageExisted: fs.existsSync(stage),
    }));
    process.kill(writerPid, "SIGINT");
  });
  return child;
};
syncBuiltinESMExports();
`,
        );
        const env = {
          OPENCLAW_BUILD_CACHE: "0",
          OPENCLAW_TEST_WRITER_PID: undefined,
          NODE_OPTIONS: `--import=${pathToFileURL(path.join(root, "scripts/interrupt-native.mjs")).href}`,
        };
        const result = await (kind === "SDK"
          ? runWriter(command, root, false, env)
          : runUnifiedWriter(command, root, env));
        expect(result.status, result.stdout + result.stderr).not.toBe(0);
        expect(result.stdout + result.stderr).toContain("Declaration build failed with exit 130");
        const started: { writerPid: number; compilerPid: number } = JSON.parse(
          fs.readFileSync(path.join(root, "compiler-started.json"), "utf8"),
        );
        expect(started).toMatchObject({ configExisted: true, stageExisted: true });
        expect(isProcessAlive(started.writerPid)).toBe(false);
        expect(isProcessAlive(started.compilerPid)).toBe(false);
        expect(treeHashes(path.join(root, "dist"))).toEqual(published);
        expect(treeHashes(path.join(root, "packages/plugin-sdk/dist"))).toEqual(local);
        if (nestedConfig) {
          expect(treeHashes(path.join(root, "config"))).toEqual(nestedConfig);
        }
        expect(configs()).toEqual(beforeConfigs);
        expect(stages()).toEqual(beforeStages);
        expect(
          fs.readFileSync(path.join(root, "native-declarations-unrelated.tsconfig.json"), "utf8"),
        ).toBe("{}\n");
        expect(
          fs.readFileSync(path.join(root, ".artifacts/native-declarations-unrelated/keep"), "utf8"),
        ).toBe("unrelated\n");
      }),
  );

  it.skipIf(process.platform === "win32").concurrent(
    "discards an interrupted scratch receipt before creating the compiler config",
    ({ command }) =>
      command.lifetime.run(async () => {
        const { root, write } = createFixture(command);
        write("dist/plugin-sdk/core.d.ts", "previous declaration");
        const published = treeHashes(path.join(root, "dist"));
        write(
          "scripts/interrupt-receipt.mjs",
          `
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
const write = fs.writeFileSync;
fs.writeFileSync = function (file, data, ...options) {
  if (typeof file === "string" && path.basename(file).startsWith("config-path")) {
    write.call(this, file, "partial", ...options);
    write.call(this, "receipt-interrupted", "partial receipt written", { flag: "wx" });
    process.kill(process.pid, "SIGKILL");
  }
  return Reflect.apply(write, this, arguments);
};
syncBuiltinESMExports();
`,
        );
        const result = await runWriter(command, root, false, {
          OPENCLAW_BUILD_CACHE: "0",
          NODE_OPTIONS: `--import=${pathToFileURL(path.join(root, "scripts/interrupt-receipt.mjs")).href}`,
        });
        expect(result.status).not.toBe(0);
        expect(fs.readFileSync(path.join(root, "receipt-interrupted"), "utf8")).toBe(
          "partial receipt written",
        );
        expect(result.stdout + result.stderr).not.toContain(
          "Invalid native declaration cleanup path",
        );
        expect(treeHashes(path.join(root, "dist"))).toEqual(published);
        expect(fs.readdirSync(root).filter((name) => name.endsWith(".tsconfig.json"))).toEqual([]);
        expectStagingClean(root);
      }),
  );

  it.concurrent.for([
    {
      source: "source declaration export",
      diagnostics: ["TS1110", "src/contract.d.ts", "Type expected"],
    },
    {
      source: "transitive declaration export",
      diagnostics: ["TS1109", "contracts/before.ts", "Expression expected"],
    },
    { source: "missing entry", diagnostics: ["core.ts"] },
    { source: "invalid config", diagnostics: ["missing-config.json"] },
    { source: "missing declaration", diagnostics: ["contract"] },
  ])(
    "rejects $source before replacing published or local declarations",
    ({ source, diagnostics }, { command }) =>
      command.lifetime.run(async () => {
        const { root, write } = createFixture(command);
        write("dist/plugin-sdk/core.d.ts", "previous declaration");
        write("dist/shared.d.ts", "previous shared declaration");
        write("packages/plugin-sdk/dist/src/plugin-sdk/core.d.ts", "previous local declaration");
        const published = treeHashes(path.join(root, "dist"));
        const local = treeHashes(path.join(root, "packages/plugin-sdk/dist"));
        if (source === "source declaration export") {
          write("src/contract.d.ts", "export type SourceOnly = ;");
        } else if (source === "transitive declaration export") {
          write("contracts/before.ts", "export const broken = ;");
        } else if (source === "missing entry") {
          fs.rmSync(path.join(root, "src/plugin-sdk/core.ts"));
        } else if (source === "invalid config") {
          write("tsconfig.json", '{"extends":"./missing-config.json"}');
        } else if (source === "missing declaration") {
          fs.rmSync(path.join(root, "src/contract.d.ts"));
        }
        const failed = await runWriter(command, root, true);
        expect(failed.error).toBeUndefined();
        expect(failed.signal).toBeNull();
        expect(failed.status, failed.stdout + failed.stderr).toBeGreaterThan(0);
        expect(treeHashes(path.join(root, "dist"))).toEqual(published);
        expect(treeHashes(path.join(root, "packages/plugin-sdk/dist"))).toEqual(local);
        expectStagingClean(root);
        for (const diagnostic of diagnostics) {
          expect(failed.stdout + failed.stderr).toContain(diagnostic);
        }
      }),
  );
});
