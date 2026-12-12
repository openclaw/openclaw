import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Metafile } from "esbuild";
import { describe, expect, it } from "vitest";
import {
  getStandaloneRuntimeProcessOutputOptions,
  sharedRuntimeProcessBuildEntries,
  standaloneRuntimeProcessBuildEntries,
  standaloneRuntimeProcessBuildGroups,
} from "../../scripts/lib/runtime-process-core-build-entries.mts";
import { createScriptTestHarness } from "./test-helpers.js";

const { createTempDir } = createScriptTestHarness();

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const forbiddenInputs = [
  /^src\/gateway\/server(\.|-|\/)/u,
  /^src\/flows\//u,
  /^src\/wizard\//u,
  /^src\/agents\/tools\/in-process-gateway\.ts$/u,
  /^src\/infra\/update-run-write\.ts$/u,
  /^src\/infra\/update-failure-facts\.ts$/u,
];
// The transcript reader constructs SessionManagerCore to plan compaction. Host hydration layered
// on that class restores cold storage, which reaches the session controller and plugin loader.
const readerHostHydrationInputs = new Set([
  "src/agents/sessions/session-manager-hydration.ts",
  "src/config/sessions/session-transcript-hydration.ts",
  "src/config/sessions/session-cold-storage.ts",
]);
// Every private chunk is one installed file, and published updaters refuse installed trees over
// 50,000 entries. This is a tripwire for a worker re-emitting the application graph, not the
// release budget: the transcript reader emitted about 5,800 chunks when it reached cold-storage
// restoration, and the largest private graph is otherwise under 400.
const PRIVATE_CHUNK_LIMIT = 1_000;
// Plugin-owned workers are packaged by their plugin build, outside the core configs.
const codeSplitWorkers = new Set(
  Object.keys(standaloneRuntimeProcessBuildEntries).filter(
    (name) =>
      !name.startsWith("extensions/") &&
      getStandaloneRuntimeProcessOutputOptions(name).codeSplitting,
  ),
);

let runtimeInputGraph: Promise<Metafile["inputs"]> | undefined;
function readRuntimeInputGraph() {
  // Resolve shared modules once, but retain each worker's complete scanned
  // input closure, including dynamic and subsequently tree-shaken imports.
  return (runtimeInputGraph ??= build({
    absWorkingDir: repoRoot,
    entryPoints: Object.values(standaloneRuntimeProcessBuildEntries),
    outdir: path.join(repoRoot, ".artifacts/runtime-process-graph"),
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    write: false,
    metafile: true,
  }).then((result) => result.metafile.inputs));
}

/** Build one complete packaged worker group, without its declarations or maps. */
async function buildStandaloneRuntimeProcesses(names: readonly string[]) {
  const [{ build: buildRuntime }, { default: buildConfigs }] = await Promise.all([
    import("tsdown"),
    import("../../tsdown.config.ts"),
  ]);
  const configs = Array.isArray(buildConfigs) ? buildConfigs : [buildConfigs];
  const selected = configs.find((config) => {
    const entry = config.entry;
    return (
      entry &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      names.every((name) => Object.hasOwn(entry, name))
    );
  });
  if (!selected) {
    throw new Error(`Missing runtime build config: ${names.join(", ")}`);
  }
  const { bundles } = await buildRuntime({
    ...selected,
    config: false,
    outDir: fs.realpathSync(createTempDir("runtime-private-chunks-")),
    dts: false,
    sourcemap: false,
    logLevel: "silent",
  });
  return {
    chunks: bundles.flatMap((bundle) => bundle.chunks.filter((chunk) => chunk.type === "chunk")),
    dispose: async () => {
      for (const bundle of bundles) {
        await bundle[Symbol.asyncDispose]();
      }
    },
  };
}

describe("standalone runtime process build graph", () => {
  it("keeps host logging out of transcript navigation static imports", async () => {
    const entry = "src/agents/sessions/session-manager-navigation.ts";
    const result = await build({
      absWorkingDir: repoRoot,
      entryPoints: [entry],
      bundle: true,
      platform: "node",
      format: "esm",
      packages: "external",
      write: false,
      metafile: true,
    });
    const reached = new Set<string>();
    const visit = (input: string) => {
      if (reached.has(input)) {
        return;
      }
      reached.add(input);
      for (const imported of result.metafile.inputs[input]?.imports ?? []) {
        if (!imported.external && imported.kind !== "dynamic-import") {
          visit(imported.path);
        }
      }
    };
    visit(entry);
    expect(reached.has("src/logger.ts")).toBe(false);
  });
  it("keeps small workers out of shared Gateway chunks", () => {
    const workers = [
      "infra/update-state-sizes.entry",
      "config/sessions/disk-budget.worker",
      "media/attachment-processor.worker",
      "agents/plugin-model-catalog-read.worker",
      "agents/code-mode-node.worker",
    ];
    expect(
      Object.keys(
        sharedRuntimeProcessBuildEntries({
          ...Object.fromEntries(workers.map((name) => [name, name])),
          "fixture/shared": "fixture/shared.ts",
        }),
      ),
    ).toEqual(["fixture/shared"]);
  });

  const lazyWorkers = [
    ...["state/openclaw-state-lease-heartbeat.worker", "cron/store/read-only.worker"].map(
      (name) => ({
        name,
        optional: [
          "src/state/openclaw-state-db-engine.ts",
          "src/state/postgres-schema.generated/runtime.ts",
        ],
      }),
    ),
    {
      name: "process/supervisor/service-child-group-anchor",
      optional: ["src/node-host/node-worker-lineage-completion.ts"],
    },
  ];
  const buildGroups = standaloneRuntimeProcessBuildGroups(standaloneRuntimeProcessBuildEntries)
    .map((entries) => Object.keys(entries))
    .filter((names) =>
      names.some(
        (name) => codeSplitWorkers.has(name) || lazyWorkers.some((worker) => worker.name === name),
      ),
    )
    .map((names) => ({ name: names.join(", "), names }));

  it.each(buildGroups)(
    "keeps $name within its packaged graph boundaries",
    async ({ names }) => {
      const { chunks, dispose } = await buildStandaloneRuntimeProcesses(names);
      try {
        if (names.some((name) => codeSplitWorkers.has(name))) {
          expect(chunks.length).toBeLessThanOrEqual(PRIVATE_CHUNK_LIMIT);
        }
        for (const name of names) {
          const entrySource = path.resolve(standaloneRuntimeProcessBuildEntries[name]!);
          const entry = chunks.find(
            (chunk) =>
              chunk.isEntry &&
              chunk.facadeModuleId &&
              path.resolve(chunk.facadeModuleId) === entrySource,
          );
          expect(entry, `packaged entry ${name}`).toBeDefined();
          const optional = lazyWorkers.find((worker) => worker.name === name)?.optional;
          if (!optional) {
            continue;
          }
          const byName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
          const closure = (includeDynamic: boolean) => {
            const reached = new Set<string>();
            const visit = (fileName: string) => {
              if (reached.has(fileName)) {
                return;
              }
              const chunk = byName.get(fileName);
              if (!chunk) {
                throw new Error(`Missing emitted chunk: ${fileName}`);
              }
              reached.add(fileName);
              const imports = includeDynamic
                ? [...chunk.imports, ...chunk.dynamicImports]
                : chunk.imports;
              for (const imported of imports) {
                if (byName.has(imported)) {
                  visit(imported);
                } else if (imported.startsWith(".")) {
                  visit(path.posix.join(path.posix.dirname(fileName), imported));
                }
              }
            };
            visit(entry!.fileName);
            return reached;
          };
          const eager = closure(false);
          const reachable = closure(true);
          for (const source of optional) {
            const owners = chunks.filter((chunk) =>
              Object.entries(chunk.modules).some(
                ([id, module]) =>
                  module.renderedLength > 0 && id.replaceAll("\\", "/").endsWith(`/${source}`),
              ),
            );
            expect(owners.length, `packaged ${source}`).toBeGreaterThan(0);
            expect(
              owners.every((chunk) => reachable.has(chunk.fileName)),
              `reachable ${source}`,
            ).toBe(true);
            expect(
              owners.filter((chunk) => eager.has(chunk.fileName)).map((chunk) => chunk.fileName),
              `${name} eagerly loads ${source}`,
            ).toEqual([]);
          }
        }
      } finally {
        await dispose();
      }
    },
    60_000,
  );

  it.each(Object.entries(standaloneRuntimeProcessBuildEntries))(
    "keeps %s out of the Gateway server graph",
    async (name, entry) => {
      const graph = await readRuntimeInputGraph();
      const reached = new Set<string>();
      const visit = (input: string) => {
        if (reached.has(input)) {
          return;
        }
        const source = graph[input];
        if (!source) {
          throw new Error(`Missing standalone runtime input: ${input}`);
        }
        reached.add(input);
        for (const imported of source.imports) {
          if (!imported.external) {
            visit(imported.path);
          }
        }
      };
      visit(path.relative(repoRoot, entry).replaceAll("\\", "/"));
      const inputs = [...reached].map((input) => input.replaceAll("\\", "/"));
      expect(
        inputs.filter((input) => forbiddenInputs.some((pattern) => pattern.test(input))),
      ).toEqual([]);
      if (name === "config/sessions/session-transcript.worker") {
        expect(inputs.filter((input) => readerHostHydrationInputs.has(input))).toEqual([]);
      }
      if (name === "infra/sqlite-source-revision.worker") {
        expect(
          inputs.filter((input) =>
            /^src\/(?:config\/|plugins\/|snapshot\/|infra\/(?:node-sqlite|update-database-generations)\.)/u.test(
              input,
            ),
          ),
        ).toEqual([]);
      }
    },
  );
});
