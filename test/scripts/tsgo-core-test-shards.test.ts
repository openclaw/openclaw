import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import JSON5 from "json5";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { listStagedChangedPaths } from "../../scripts/changed-lanes.mts";
import { readNativeTypeScriptConfig } from "../../scripts/lib/native-typescript-config.mts";
import {
  expandTsgoExecutionGraphs,
  TSGO_ROOT_TEST_SHARDS,
  findOversizedTsgoCoreTestShards,
  findTsgoCoreTestShardViolations,
  selectChangedTsgoCoreTestShards,
  TSGO_CORE_GRAPHS,
  TSGO_CI_ADDITIONAL_GRAPHS,
  selectTsgoCoreTestStripe,
  TSGO_CORE_TEST_SHARDS,
} from "../../scripts/lib/tsgo-core-test-shards.mts";
import { resolveRuntimeWorkerUrl } from "../../src/infra/runtime-worker-url.js";
import { createFixtureLifetime } from "../helpers/fixture-lifetime.js";
import {
  fixtureReceiptClientSource,
  openFixtureReceiptChannel,
  type FixtureReceiptChannel,
} from "../helpers/fixture-receipts.js";
import { isProcessAlive } from "../helpers/process-wait.js";
import { withinTest } from "../helpers/promise.js";
import { runNodeScript } from "../helpers/run-node-script.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";
import {
  materializeNativeCompiler,
  overrideNativeFixtureExecutable,
} from "./native-boundary-fixture.js";
import { preparedScriptWrapperEnv } from "./prepared-script-wrapper.test-support.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";
import { toolingMtsEntrypoints } from "./tooling-mts-runtime.test-support.mts";

describe("tsgo core test shards", () => {
  it("covers the repository test roots exactly once", () => {
    const roots = (config: string) => {
      const parsed = readNativeTypeScriptConfig({ cwd: process.cwd(), configFileName: config });
      const contents = JSON5.parse(fs.readFileSync(config, "utf8")) as { references?: unknown };
      expect(contents.references ?? [], config).toEqual([]);
      return parsed.fileNames
        .filter((file) => /\.test\.tsx?$/u.test(file))
        .map((file) => path.relative(process.cwd(), file).replaceAll(path.sep, "/"));
    };

    const shards = TSGO_CORE_TEST_SHARDS.map((shard) => ({
      name: shard.name,
      roots: roots(shard.config),
    }));
    const canonicalRoots = roots("test/tsconfig/tsconfig.core.test.json");
    expect(findTsgoCoreTestShardViolations({ canonicalRoots, shards })).toEqual([]);
    for (const warning of findOversizedTsgoCoreTestShards({ shards })) {
      console.warn(`[tsgo-core-test-shards] warning: ${warning}`);
    }
    const acpTest = "src/acp/session-new-ordering.test.ts";
    expect(
      shards.filter((shard) => shard.roots.includes(acpTest)).map((shard) => shard.name),
      acpTest,
    ).toEqual(["gateway-other"]);
  });

  it("stripes partition the full shard list exactly once", () => {
    const names = (shards: readonly { name: string }[]) =>
      shards.map((shard) => shard.name).toSorted();
    for (const stripeCount of [1, 2, 3, 5]) {
      const striped = Array.from(
        { length: stripeCount },
        (_, index) => selectTsgoCoreTestStripe(`${index + 1}/${stripeCount}`) ?? [],
      );
      expect(names(striped.flat())).toEqual(names(TSGO_CORE_TEST_SHARDS));
      const sizes = striped.map((shards) => shards.length);
      expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
    }
    for (const invalid of ["0/2", "3/2", "src", "2-1/5", "1-6/5"]) {
      expect(selectTsgoCoreTestStripe(invalid), invalid).toBeUndefined();
    }
    const paired = ["1-2/5", "3-4/5", "5/5"].flatMap(
      (stripe) => selectTsgoCoreTestStripe(stripe) ?? [],
    );
    expect(names(paired)).toEqual(names(TSGO_CORE_TEST_SHARDS));
    expect(selectTsgoCoreTestStripe("1-2/5")).toEqual(
      TSGO_CORE_TEST_SHARDS.filter((shard) =>
        ["1/5", "2/5"].some((stripe) => selectTsgoCoreTestStripe(stripe)?.includes(shard)),
      ),
    );
  });
});

describe("changed core test graph selection", () => {
  const leaf = "src/agents/nested/leaf.test.ts";
  const inventory = () =>
    TSGO_CORE_GRAPHS.map((graph) => ({
      ...graph,
      roots: graph.name === "core-test-agents-other" ? [leaf] : [],
      files: graph.name === "core-test-agents-other" ? [leaf] : [],
    }));

  it.each([leaf])("selects every consuming test graph for %s", (source) => {
    const graphs = inventory();
    for (const graph of graphs) {
      if (graph.name === "core-test-agents-tools") {
        graph.files.push(source);
      }
    }
    expect(selectChangedTsgoCoreTestShards([source], graphs)?.map((shard) => shard.name)).toEqual([
      "agents-other",
      "agents-tools",
    ]);
  });

  it.each([
    ["mixed config input", [leaf, "package.json"]],
    ["production ownership", [leaf]],
  ] as const)("retains full checks for %s", (failure, paths) => {
    const graphs = inventory();
    if (failure === "production ownership") {
      graphs[0]!.files.push(leaf);
    }
    expect(selectChangedTsgoCoreTestShards(paths, graphs)).toBeUndefined();
  });
});

const lifetime = createFixtureLifetime();
function compilerFixture(prefix: string, scripts: string[]) {
  const root = fs.realpathSync(lifetime.createTempDir(prefix));
  const f = fixtureFiles(root);
  f.json("package.json", { type: "module" });
  f.write("pnpm-workspace.yaml", "packages: []\n");
  for (const name of scripts) {
    f.write(`scripts/${name}`, fs.readFileSync(`scripts/${name}`, "utf8"));
  }
  if (scripts.includes("check-tsgo-core-boundary.mts")) {
    const source = "src/utils/run-with-concurrency.ts";
    f.write(source, fs.readFileSync(source, "utf8"));
    fs.mkdirSync(f.file("node_modules"), { recursive: true });
    fs.symlinkSync(path.resolve("node_modules/p-map"), f.file("node_modules/p-map"), "dir");
  }
  fs.symlinkSync(path.resolve("scripts/lib"), f.file("scripts/lib"), "dir");
  return {
    ...f,
    run: (
      args: readonly string[],
      env: NodeJS.ProcessEnv,
      options: Parameters<typeof runNodeScript>[3] = {},
    ) =>
      lifetime.track(
        runNodeScript(
          ["--import", pathToFileURL(path.resolve("scripts/tsx.mjs")).href, ...args],
          env,
          undefined,
          { cwd: root, requireProcessTreeExit: true, ...options },
        ),
      ),
  };
}
let fixtureReceipts: FixtureReceiptChannel;
beforeAll(async () => {
  fixtureReceipts = await openFixtureReceiptChannel();
});
afterAll(async () => {
  await fixtureReceipts.close();
});
afterEach(() => lifetime.cleanup());

it.runIf(process.platform !== "win32").each([
  ["mixed CI", ["--ci-graphs-json", '["scripts", "test-root"]'], [0, 1, 2, 3]],
  ["selected CI", ["--ci-graphs-json", '["test-root-tooling", "test-root-e2e"]'], [0, 2]],
  ["even stripe", ["--root-stripe", "2/2"], [1, 3]],
] as const)(
  "executes assigned root partitions serially through %s",
  async (_label, args, indices) => {
    await lifetime.run(async () => {
      const { file, write, read, run } = compilerFixture("openclaw-root-shards-", [
        "run-tsgo-core-test-shards.mts",
      ]);
      const driver = file("scripts/run-tsgo-core-test-shards.mts");
      write(
        "scripts/run-tsgo.mts",
        `import fs from "node:fs";
export function prepareTsgoCommand(args) { return args; }
export async function runPreparedTsgoCommand(args, options) {
  const fd = fs.openSync("active-compiler", "wx");
  try {
    const config = args[args.indexOf("-p") + 1];
    fs.appendFileSync("calls.jsonl", JSON.stringify(config) + "\\n");
    await new Promise((resolve) => setImmediate(resolve));
    const code = config === "tsconfig.scripts.json" ? 2 : config.endsWith(".scripts.json") ? Number(process.env.FIXTURE_EXIT) : 0;
    if (code === 0 || code === 2) options.onEvidence();
    return code;
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync("active-compiler");
  }
}
`,
      );
      for (const exitCode of [0, 137]) {
        write("calls.jsonl", "");
        const result = await run([driver, ...args, "--concurrency", "4"], {
          ...process.env,
          CI: "true",
          GITHUB_ACTIONS: "false",
          OPENCLAW_LOCAL_CHECK: "0",
          OPENCLAW_CI_STATIC_EVIDENCE: "1",
          FIXTURE_EXIT: String(exitCode),
        });
        const selected = indices.map((index) => TSGO_ROOT_TEST_SHARDS[index]!);
        const failureIndex = selected.findIndex((graph) => graph.name === "test-root-scripts");
        const fails = exitCode !== 0 && failureIndex >= 0;
        expect(result.status, result.stderr).toBe(fails ? exitCode : _label === "mixed CI" ? 2 : 0);
        const calls = read("calls.jsonl")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(calls).toEqual([
          ...(_label === "mixed CI" ? ["tsconfig.scripts.json"] : []),
          ...selected.slice(0, fails ? failureIndex + 1 : undefined).map((graph) => graph.config),
        ]);
      }
    });
  },
);

it.runIf(process.platform !== "win32")(
  "checks a helper type error in its transitive test consumers without repeating enumeration",
  ({ signal }) =>
    lifetime.run(async () => {
      const {
        root,
        file,
        write,
        read,
        json,
        run: runScript,
      } = compilerFixture("openclaw-changed-types-", [
        "check-tsgo-core-boundary.mts",
        "run-tsgo-core-test-shards.mts",
        "run-tsgo.mts",
      ]);
      const native = materializeNativeCompiler(root);
      const leaf = "src/agents/nested/leaf.test.ts";
      const consumer = "src/agents/tools/consumer.test.ts";
      const helper = "test/helpers/value.ts";
      write(helper, "export type Value = number;\n");
      write(leaf, "export type { Value } from '../../../test/helpers/value.js';\n");
      write(consumer, "export {};\n");
      write("src/empty.ts", "export {};\n");
      const configs = [
        ...TSGO_CORE_GRAPHS,
        { name: "canonical", config: "test/tsconfig/tsconfig.core.test.json" },
      ];
      for (const { name, config } of configs) {
        const files =
          name === "canonical"
            ? [leaf, consumer]
            : name === "core-test-agents-other"
              ? [leaf]
              : name === "core-test-agents-tools"
                ? [consumer]
                : ["src/empty.ts"];
        json(config, {
          compilerOptions: {
            noEmit: true,
            strict: true,
            types: [],
            lib: ["es5"],
            module: "nodenext",
            target: "es2022",
            incremental: true,
            tsBuildInfoFile: file(`.artifacts/${name}.tsbuildinfo`),
          },
          files: files.map(file),
        });
      }
      fs.unlinkSync(file("node_modules/.bin/tsgo"));
      const compiler = write(
        "node_modules/.bin/tsgo",
        `#!/bin/sh
IFS=$(printf '\\t')
printf '%s\\n' "$*" >> compiler-events.tsv
if [ "$TSGO_FIXTURE_STDERR" = 1 ]; then echo 'unclassified compiler failure' >&2; fi
exec ${JSON.stringify(native)} "$@"
`,
      );
      fs.chmodSync(compiler, 0o755);
      overrideNativeFixtureExecutable(root, compiler);
      const compilerEvents = () =>
        read("compiler-events.tsv")
          .split("\n")
          .filter(Boolean)
          .map((line) => line.split("\t"));
      const driver = file("scripts/run-tsgo-core-test-shards.mts");
      const preparedDriver = resolveRuntimeWorkerUrl(toolingMtsEntrypoints.tsgoCoreTestShards);
      const env = preparedScriptWrapperEnv(
        (
          [
            ["run-tsgo-core-test-shards.mts", toolingMtsEntrypoints.tsgoCoreTestShards],
            ["check-tsgo-core-boundary.mts", toolingMtsEntrypoints.tsgoCoreBoundary],
            ["run-tsgo.mts", toolingMtsEntrypoints.tsgo],
          ] as const
        ).map(([name, entry]): readonly [URL, URL] => {
          const source = pathToFileURL(file(`scripts/${name}`));
          const prepared = resolveRuntimeWorkerUrl(entry);
          return [source, prepared.pathname.endsWith(".mts") ? source : prepared];
        }),
        { ...process.env, CI: "true", GITHUB_ACTIONS: "false", OPENCLAW_LOCAL_CHECK: "0" },
        [
          [
            new URL("./lib/tsdown-declaration-boundary.mts", preparedDriver),
            resolveRuntimeWorkerUrl(toolingMtsEntrypoints.tsdownDeclarationBoundary),
          ],
        ],
      );
      const run = (
        entry: string,
        args: readonly string[],
        overrides: NodeJS.ProcessEnv = {},
        options: Parameters<typeof runNodeScript>[3] = {},
      ) => runScript([entry, ...args], { ...env, ...overrides }, { signal, ...options });
      const changedArgs = (paths: string[]) => ["--changed-paths-json", JSON.stringify(paths)];
      const check = async (
        paths = [leaf],
        stripe?: string,
        expectedGraphListings = TSGO_CORE_GRAPHS.length,
      ) => {
        write("compiler-events.tsv", "");
        const result = await run(driver, [
          ...changedArgs(paths),
          ...(stripe === undefined ? [] : ["--stripe", stripe]),
        ]);
        const calls = compilerEvents();
        expect(calls.filter((args) => args.includes("--listFilesOnly"))).toHaveLength(
          expectedGraphListings,
        );
        const builds = calls
          .filter((args) => !args.includes("--listFilesOnly") && !args.includes("--showConfig"))
          .map((args) => args[args.indexOf("-p") + 1]);
        return { result, builds, calls };
      };
      const initial = await check([leaf], "1/5");
      expect(initial.result.status, initial.result.stderr).toBe(0);
      expect(initial.builds).toEqual([]);
      const extension = "extensions/example/value.ts";
      const qualification = "scripts/lib/ci-test-native-bun-qualification.json";
      write(extension, "export type ExtensionValue = number;\n");
      const noncoreConsumer = "test/noncore-consumer.ts";
      write(
        noncoreConsumer,
        "export type { ExtensionValue } from '../extensions/example/value.js';\n",
      );
      for (const graph of expandTsgoExecutionGraphs(TSGO_CI_ADDITIONAL_GRAPHS)) {
        json(graph.config, {
          compilerOptions: {
            noEmit: true,
            strict: true,
            types: [],
            lib: ["es5"],
            module: "nodenext",
            target: "es2022",
          },
          files: [file(noncoreConsumer)],
        });
      }
      const plannerDriver = write(
        "scripts/extension-plan-fixture.mts",
        `import { createChangedCiTypeCheckPlan } from "./run-tsgo-core-test-shards.mts";
import { checkCoreTsgoGraphBoundary } from "./check-tsgo-core-boundary.mts";
if (process.argv[2] === "boundary") {
  const graphs = await checkCoreTsgoGraphBoundary();
  console.log(JSON.stringify(Object.fromEntries(graphs.map(({ name, files }) => [name, files]))));
} else {
  const input = process.argv[2] === "json-plan" ? ${JSON.stringify(qualification)} : process.argv[2] === "core-plan" ? ${JSON.stringify(helper)} : ${JSON.stringify(extension)};
  const plan = await createChangedCiTypeCheckPlan([input, ...JSON.parse(process.argv[3])], {
    cwd: process.cwd(), coreBoundaryOwner: "additional-checks",
  });
  console.log(JSON.stringify({ mode: plan.mode, names: plan.graphs.map(({ name }) => name) }));
}
`,
      );
      const inspectExtension = async (
        mode: "plan" | "core-plan" | "json-plan" | "boundary",
        extraPaths: string[] = [],
      ) => {
        write("compiler-events.tsv", "");
        return await run(plannerDriver, [mode, JSON.stringify(extraPaths)]);
      };
      const deletedNonCompilerPaths = ["docs/removed.md", "docs/removed.mdx", "ui/src/removed.css"];
      const expectFailure = (result: Awaited<ReturnType<typeof run>>, ...messages: string[]) => {
        expect(result.status).not.toBe(0);
        for (const message of messages) {
          expect(result.stderr).toContain(message);
        }
      };
      const presentationPaths = [
        "extensions/active-memory/control-ui.presentation.json",
        "extensions/memory-wiki/control-ui.presentation.json",
      ];
      for (const presentation of presentationPaths) {
        write(presentation, '{"label":"Memory add-on"}\n');
      }
      const uiConsumer = "ui/src/presentation.ts";
      const presentationImports = presentationPaths
        .map(
          (presentation, index) =>
            `import presentation${index} from '../../${presentation}' with { type: 'json' };`,
        )
        .join("\n");
      write(uiConsumer, `${presentationImports}\n`);
      const uiGraphs = TSGO_CORE_GRAPHS.filter(
        ({ name }) => name === "ui" || name.startsWith("core-test-"),
      );
      const coreConfig = TSGO_CORE_GRAPHS.find(({ name }) => name === "core")!.config;
      const originalConfigs = new Map(
        [...uiGraphs.map(({ config }) => config), coreConfig].map((config) => [
          config,
          read(config),
        ]),
      );
      const addGraphFiles = (config: string, files: string[]) => {
        const value = JSON.parse(originalConfigs.get(config)!);
        value.compilerOptions.resolveJsonModule = true;
        value.files.push(...files.map(file));
        json(config, value);
      };
      for (const { config } of uiGraphs) {
        addGraphFiles(config, [uiConsumer]);
      }
      const presentationBoundary = await inspectExtension("boundary");
      expect(presentationBoundary.status, presentationBoundary.stderr).toBe(0);
      const presentationGraphFiles = JSON.parse(presentationBoundary.stdout.trim());
      for (const { name } of uiGraphs) {
        expect(presentationGraphFiles[name]).toEqual(expect.arrayContaining(presentationPaths));
      }
      const unrelatedJson = "extensions/example/other.json";
      write(unrelatedJson, "{}\n");
      write(
        uiConsumer,
        `${presentationImports}\nimport '../../${extension}';\nimport other from '../../${unrelatedJson}' with { type: 'json' };\n`,
      );
      addGraphFiles(coreConfig, [presentationPaths[0]!]);
      const rejectedExtensionInputs = await inspectExtension("boundary");
      expectFailure(
        rejectedExtensionInputs,
        ...uiGraphs.flatMap(({ name }) => [`${name}: ${extension}`, `${name}: ${unrelatedJson}`]),
        `core: ${presentationPaths[0]}`,
      );
      for (const [config, original] of originalConfigs) {
        write(config, original);
      }
      const extensionPlan = await inspectExtension("plan", deletedNonCompilerPaths);
      expect(extensionPlan.status, extensionPlan.stderr).toBe(0);
      expect(JSON.parse(extensionPlan.stdout.trim())).toEqual({
        mode: "changed",
        names: [
          "extensions",
          "extensions-test",
          "scripts",
          ...TSGO_ROOT_TEST_SHARDS.map(({ name }) => name),
        ],
      });
      const discovery = compilerEvents();
      expect(discovery).toHaveLength(7);
      expect(discovery.every((args) => args.includes("--listFilesOnly"))).toBe(true);
      const corePlan = await inspectExtension("core-plan", deletedNonCompilerPaths);
      expect(corePlan.status, corePlan.stderr).toBe(0);
      expect(JSON.parse(corePlan.stdout.trim())).toEqual({
        mode: "changed",
        names: ["core-test-agents-other"],
      });
      const jsonGraphNames = ["scripts", "test-root-tooling"];
      const jsonGraphs = expandTsgoExecutionGraphs(TSGO_CI_ADDITIONAL_GRAPHS).filter((graph) =>
        jsonGraphNames.includes(graph.name),
      );
      const originalJsonConfigs = new Map(
        jsonGraphs.map((graph) => [graph.config, read(graph.config)]),
      );
      // The fixture changes JSON bytes; only its helper source may remain linked.
      fs.unlinkSync(file("scripts/lib"));
      fs.mkdirSync(file("scripts/lib"));
      for (const entry of fs.readdirSync("scripts/lib")) {
        if (entry !== "ci-test-native-bun-qualification.json") {
          fs.symlinkSync(path.resolve("scripts/lib", entry), file(`scripts/lib/${entry}`));
        }
      }
      expect(fs.realpathSync(file("scripts/lib"))).toBe(file("scripts/lib"));
      json(qualification, { version: 1 });
      for (const graph of jsonGraphs) {
        const source =
          graph.name === "scripts" ? "scripts/json-consumer.ts" : "test/json-consumer.ts";
        const importPath = path.relative(path.dirname(source), qualification).replaceAll("\\", "/");
        write(
          source,
          `import data from '${importPath.startsWith(".") ? importPath : `./${importPath}`}' with { type: 'json' };\nexport const version: number = data.version;\n`,
        );
        const config = JSON.parse(originalJsonConfigs.get(graph.config)!);
        config.compilerOptions.resolveJsonModule = true;
        config.compilerOptions.target = "es2022";
        config.files.push(file(source));
        json(graph.config, config);
      }
      const jsonPlan = await inspectExtension("json-plan");
      expect(jsonPlan.status, jsonPlan.stderr).toBe(0);
      expect(JSON.parse(jsonPlan.stdout.trim())).toEqual({
        mode: "changed",
        names: jsonGraphNames,
      });
      const jsonArgs = ["--ci-graphs-json", JSON.stringify(jsonGraphNames)];
      const validJson = await run(driver, jsonArgs);
      expect(validJson.status, validJson.stderr).toBe(0);
      json(qualification, { version: "invalid" });
      const invalidJson = await run(driver, jsonArgs);
      expect(invalidJson.status).not.toBe(0);
      expect((invalidJson.stdout + invalidJson.stderr).match(/error TS2322/gu)).toHaveLength(2);
      for (const [config, original] of originalJsonConfigs) {
        write(config, original);
      }
      const deletedCompilerPlan = await inspectExtension("plan", ["extensions/example/removed.ts"]);
      expect(deletedCompilerPlan.status, deletedCompilerPlan.stderr).toBe(0);
      expect(JSON.parse(deletedCompilerPlan.stdout.trim()).mode).toBe("full");
      expect(compilerEvents()).toEqual([]);
      write(
        consumer,
        "export type { ExtensionValue } from '../../../extensions/example/value.js';\n",
      );
      for (const mode of ["boundary", "core-plan"] as const) {
        expectFailure(
          await inspectExtension(mode),
          "Core tsgo graphs include bundled extension files",
          extension,
        );
      }
      write(
        consumer,
        "import type {Value} from '../nested/leaf.test.js';\nconst value: Value = 1;\n",
      );
      const validConsumer = await check([consumer, helper], "2-3/5");
      expect(validConsumer.result.status, validConsumer.result.stderr).toBe(0);
      expect(validConsumer.builds).toEqual([
        "test/tsconfig/tsconfig.core.test.agents-tools.json",
        "test/tsconfig/tsconfig.core.test.agents-other.json",
      ]);
      const invalidStripe = await check([helper], "0/5", 0);
      expectFailure(invalidStripe.result, "Invalid core test stripe");
      expect(invalidStripe.calls).toEqual([]);
      const missingRoot = await check([leaf, "src/agents/old.test.ts"], "2/5");
      expect(missingRoot.result.status, missingRoot.result.stderr).toBe(0);
      expect(missingRoot.builds).toEqual(
        selectTsgoCoreTestStripe("2/5")!.map((shard) => shard.config),
      );
      write(helper, "export type Value = string;\n");
      const brokenConsumer = await check([helper], "3/5");
      expect(brokenConsumer.result.status).not.toBe(0);
      expect(brokenConsumer.builds).toEqual(["test/tsconfig/tsconfig.core.test.agents-tools.json"]);
      expect(brokenConsumer.result.stdout + brokenConsumer.result.stderr).toContain(
        "consumer.test.ts(2,7): error TS2322",
      );
      write(helper, "export type Value = number;\n");
      write(
        consumer,
        "import type {Value} from '../../../test/helpers/value.js';\nconst value: Value = 1;\n",
      );
      const git = (args: string[]) =>
        execFileSync("git", args, { cwd: root, env: createNestedGitEnv(), stdio: "pipe" });
      git(["init", "-q", "--initial-branch=main"]);
      git(["config", "diff.renames", "true"]);
      git(["add", "--", helper, leaf, consumer]);
      git([
        "-c",
        "user.name=Test User",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        "before helper rename",
      ]);
      git(["mv", helper, "test/helpers/renamed-value.ts"]);
      write(leaf, "export type { Value } from '../../../test/helpers/renamed-value.js';\n");
      git(["add", "--", leaf]);
      const renamed = await check(listStagedChangedPaths(root));
      expect(renamed.result.status).not.toBe(0);
      expect(renamed.builds).toContain("test/tsconfig/tsconfig.core.test.agents-tools.json");
      expect(renamed.result.stdout + renamed.result.stderr).toMatch(
        /consumer\.test\.ts\(1,\d+\): error TS2307/u,
      );
      write(leaf, "export const invalid: number = 'broken';\n");
      const selectedGraphs = ["core-test-agents-other", "core-test-agents-tools"];
      for (const mode of ["default", "evidence", "unknown"] as const) {
        write("compiler-events.tsv", "");
        const result = await run(driver, ["--ci-graphs-json", JSON.stringify(selectedGraphs)], {
          OPENCLAW_CI_STATIC_EVIDENCE: mode === "default" ? "0" : "1",
          TSGO_FIXTURE_STDERR: mode === "unknown" ? "1" : "0",
        });
        expect(result.status, result.stderr).toBe(2);
        expect(result.stdout).toContain("leaf.test.ts(1,14): error TS2322");
        expect(compilerEvents()).toHaveLength(2);
        const receipts = result.stdout
          .split("\n")
          .filter((line) => line.startsWith("[ci-static:tsgo:"));
        if (mode !== "evidence") {
          expect(receipts).toEqual([]);
          if (mode === "unknown") {
            expect(result.stderr).toContain("unclassified compiler failure");
          }
          continue;
        }
        expect(receipts).toHaveLength(3);
        const leaves = receipts.slice(0, 2).map(
          (line) =>
            JSON.parse(line.slice(line.indexOf(" ") + 1)) as {
              id: string;
              config: string;
              exitCode: number;
              stdout: string;
              stderr: string;
            },
        );
        expect(
          leaves.map(({ config, exitCode, stderr }) => ({ config, exitCode, stderr })),
        ).toEqual([
          { config: "test/tsconfig/tsconfig.core.test.agents-other.json", exitCode: 2, stderr: "" },
          { config: "test/tsconfig/tsconfig.core.test.agents-tools.json", exitCode: 2, stderr: "" },
        ]);
        expect(leaves[0]!.stdout).toContain("leaf.test.ts(1,14): error TS2322");
        expect(leaves[1]!.stdout).toContain("consumer.test.ts(1,26): error TS2307");
        expect(JSON.parse(receipts[2]!.slice(receipts[2]!.indexOf(" ") + 1))).toEqual({
          version: 1,
          id: expect.any(String),
          planned: 2,
          completed: 2,
          leaves: leaves.map(({ id: leafId }) => leafId),
        });
        expect(fs.readdirSync(file(".artifacts/dist-artifacts.lock"))).toEqual([]);
      }
      const receiptClient = write(
        "compiler-receipts.mjs",
        `${fixtureReceiptClientSource(fixtureReceipts.endpoint)}
export { sendReceipt, awaitRelease };
`,
      );
      const failureObserver = write(
        "observe-compiler-failure.mjs",
        `import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { sendReceipt } from ${JSON.stringify(pathToFileURL(receiptClient).href)};
if (!process.env.COMPILER_FAILURE_OBSERVER) {
  process.env.COMPILER_FAILURE_OBSERVER = "1";
  const spawn = childProcess.spawn;
  childProcess.spawn = function(...args) {
    const child = spawn.apply(this, args);
    child.once("close", (code) => {
      // Let the boundary record the failed query before the test sends SIGTERM.
      if (code === 2) setImmediate(() => sendReceipt(${JSON.stringify(root)}, "failed-query"));
    });
    return child;
  };
  syncBuiltinESMExports();
}
`,
      );
      write(
        "node_modules/.bin/tsgo",
        `#!/usr/bin/env node
const fs=require('node:fs'),{spawn,spawnSync}=require('node:child_process');
if(process.argv.includes('--showConfig')) {
  const result=spawnSync(${JSON.stringify(native)},process.argv.slice(2),{stdio:'inherit'});
  process.exit(result.status ?? 1);
}
if(!process.argv.includes('--listFilesOnly')) {
  fs.writeFileSync('unexpected-type-build','started');
  process.exit(2);
}
const index=${JSON.stringify(TSGO_CORE_GRAPHS.map(({ config }) => config))}.indexOf(process.argv[process.argv.indexOf('-p')+1]);
const child=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>process.exit(0)); process.send('ready'); setInterval(()=>{},1000);"],{stdio:['ignore','ignore','ignore','ipc']});
let terminating=false, exitCode=0;
const finish=()=>{if(terminating && (child.exitCode!==null || child.signalCode!==null)){fs.writeFileSync('compiler-'+index+'.joined','joined');process.exit(exitCode);}};
child.once('exit',finish);
process.on('SIGTERM',()=>{terminating=true;fs.writeFileSync('compiler-'+index+'.signal','SIGTERM');finish();});
child.once('message',async()=>{
  child.disconnect();
  const {sendReceipt,awaitRelease}=await import(${JSON.stringify(pathToFileURL(receiptClient).href)});
  fs.writeFileSync('compiler-'+index+'.pid',String(process.pid));
  fs.writeFileSync('descendant-'+index+'.pid',String(child.pid));
  sendReceipt(${JSON.stringify(root)},process.env.COMPILER_CANCEL_CASE+'-ready-'+index);
  if(process.env.COMPILER_CANCEL_CASE==='failure' && index===0) {
    await awaitRelease(${JSON.stringify(root)},'fail-query');
    terminating=true;exitCode=2;child.kill('SIGTERM');finish();
  }
});
setInterval(()=>{},1000);
`,
      );
      for (const mode of ["cancel", "failure"]) {
        for (const index of [0, 1]) {
          for (const suffix of ["signal", "joined"]) {
            fs.rmSync(file(`compiler-${index}.${suffix}`), { force: true });
          }
        }
        let ownerPid: number | undefined;
        const cancel = new AbortController();
        const running = run(
          driver,
          changedArgs([leaf]),
          {
            COMPILER_CANCEL_CASE: mode,
            ...(mode === "failure"
              ? {
                  NODE_OPTIONS: `${env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(failureObserver).href}`,
                }
              : {}),
          },
          {
            signal: AbortSignal.any([signal, cancel.signal]),
            onReady(child) {
              ownerPid = child.pid;
            },
          },
        );
        try {
          const readPids = (index: number) => {
            const readPid = (name: string) => {
              const pid = Number(read(name));
              expect(Number.isInteger(pid) && pid > 0).toBe(true);
              return pid;
            };
            return {
              index,
              compilerPid: readPid(`compiler-${index}.pid`),
              descendantPid: readPid(`descendant-${index}.pid`),
            };
          };
          const compilers = await withinTest(
            Promise.race([
              Promise.all(
                [0, 1].map(async (index) => {
                  await fixtureReceipts.waitFor(root, `${mode}-ready-${index}`);
                  return readPids(index);
                }),
              ),
              running.then(() => {
                throw new Error("Boundary exited before both membership queries started");
              }),
            ]),
            signal,
          );
          if (mode === "failure") {
            fixtureReceipts.release(root, "fail-query");
            await withinTest(fixtureReceipts.waitFor(root, "failed-query"), signal);
          }
          expect(ownerPid).toBeDefined();
          process.kill(ownerPid!, "SIGTERM");
          const canceled = await withinTest(running, signal);
          expect(canceled).toMatchObject({
            error: undefined,
            status: 143,
            stderr: expect.stringContaining("interrupted by SIGTERM"),
          });
          expect(fs.existsSync(file("unexpected-type-build"))).toBe(false);
          for (const { index, compilerPid, descendantPid } of compilers) {
            expect(read(`compiler-${index}.joined`)).toBe("joined");
            if (mode === "cancel" || index === 1) {
              expect(read(`compiler-${index}.signal`)).toBe("SIGTERM");
            }
            expect([compilerPid, descendantPid].map(isProcessAlive)).toEqual([false, false]);
            expect(() => process.kill(-compilerPid, 0)).toThrow();
          }
        } finally {
          cancel.abort();
          await running;
        }
      }
    }),
);
