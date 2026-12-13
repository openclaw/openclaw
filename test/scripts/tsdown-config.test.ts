// Tsdown config tests protect package artifact build contracts.
import { execFile, type ExecFileOptionsWithStringEncoding } from "node:child_process";
import fs from "node:fs";
import { createRequire, isBuiltin, SourceMap } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "tsdown";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findBundledModuleRegion } from "../../scripts/lib/bundled-module-regions.mjs";
import {
  collectRootPackageExcludedExtensionDirs,
  DOCKER_SELECTED_PLUGIN_BUILD_IDS_ENV,
} from "../../scripts/lib/bundled-plugin-build-entries.mjs";
import { RELEASED_READER_ENTRIES } from "../../scripts/lib/catalog-compare-released-gate.mts";
import { createCompactModuleLabelsPlugin } from "../../scripts/lib/compact-module-labels.mts";
import { visitJavaScriptStatements } from "../../scripts/lib/javascript-statements.mjs";
import {
  collectPackageDistImportErrors,
  collectPackageDistImports,
} from "../../scripts/lib/package-dist-imports.mjs";
import { collectRuntimeDependencySpecs } from "../../scripts/lib/plugin-package-dependencies.mts";
import { publicPluginSdkEntrypoints } from "../../scripts/lib/plugin-sdk-entries.mts";
import { standaloneRuntimeProcessBuildEntries } from "../../scripts/lib/runtime-process-core-build-entries.mts";
import {
  TSDOWN_PACKAGE_CONFIG_GROUP,
  TSDOWN_PLUGIN_SDK_DTS_CONFIG_GROUPS,
  TSDOWN_UNIFIED_CONFIG_GROUP,
  TSDOWN_UNIFIED_DTS_CONFIG_GROUPS,
} from "../../scripts/lib/tsdown-config-groups.mts";
import { WORKER_DEPLOY_OPTIONAL_NATIVE_MODULE_ID } from "../../scripts/lib/worker-deploy-build-plugin.mts";
import { pruneDockerPluginDist } from "../../scripts/prune-docker-plugin-dist.mjs";
import { importFreshModule } from "../../src/plugin-sdk/test-helpers/import-fresh.js";
import {
  WORKER_BUNDLE_CHUNK_PATH_PATTERN,
  WORKER_BUNDLE_DARWIN_NATIVE_ARTIFACTS,
  WORKER_BUNDLE_WINDOWS_SECURITY_HELPER_PATH,
} from "../../src/shared/worker-bundle-hash.js";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import buildConfigs from "../../tsdown.config.ts";
import { copyFsSafePackageFixture } from "./fs-safe-package.test-support.js";
import { materializeNativeCompiler } from "./native-boundary-fixture.js";
import { createScriptTestHarness } from "./test-helpers.js";

const configs = Array.isArray(buildConfigs) ? buildConfigs : [buildConfigs];
const { createTempDir } = createScriptTestHarness();
const testNodeExecPath = resolveTestNodeExecPath();
afterEach(() => vi.unstubAllEnvs());

type TsdownConfig = (typeof configs)[number];
type OutExtensions = NonNullable<TsdownConfig["outExtensions"]>;

function runNodeFixture(args: string[], options: ExecFileOptionsWithStringEncoding) {
  return new Promise<{ error: Error | null; stdout: string; stderr: string }>((resolve) => {
    execFile(testNodeExecPath, args, options, (error, stdout, stderr) => {
      resolve({ error, stdout, stderr });
    });
  });
}

function hasWorkerEntry(config: TsdownConfig, name: string, source: string): boolean {
  const entry = config.entry;
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return false;
  }
  return (entry as Record<string, unknown>)[name] === source;
}

// Renaming or dropping one of these entries would fail the catalog publish gate for
// the release that ships it, long after this PR merged.
it("ships the stable entries the catalog publish gate runs released readers from", async () => {
  for (const [reader, name] of Object.entries(RELEASED_READER_ENTRIES)) {
    const source = configs
      .map((config) => config.entry)
      .find(
        (entry): entry is Record<string, string> =>
          typeof entry === "object" && entry !== null && !Array.isArray(entry) && name in entry,
      )?.[name];
    expect(source, `dist entry ${name}`).toBeTypeOf("string");
    const module = (await import(pathToFileURL(path.resolve(source ?? "")).href)) as Record<
      string,
      unknown
    >;
    expect(module[reader], `${source} exports ${reader}`).toBeTypeOf("function");
  }
});

it("keeps retirement reads outside the Doctor restoration graph", async () => {
  const selected = configs.find((config) =>
    hasWorkerEntry(
      config,
      "config/sessions/session-transcript.worker",
      path.resolve("src/config/sessions/session-transcript.worker.ts"),
    ),
  );
  if (!selected) {
    throw new Error("Missing private transcript worker build config");
  }
  const root = createTempDir("openclaw-retirement-read-build-");
  const { bundles } = await build({
    ...selected,
    config: false,
    entry: { "retirement-read": "src/config/sessions/session-retirement-read.worker.ts" },
    outDir: root,
    dts: false,
    logLevel: "silent",
  });
  try {
    const chunks = bundles.flatMap((bundle) => bundle.chunks);
    // The rejected package emitted over 5,000 files through this read-only handler.
    // Retain room for its query/engine dependencies without copying Doctor's restorers.
    expect(chunks.length).toBeLessThan(1_500);
    console.info(`Retirement read build: ${chunks.length} emitted files`);
  } finally {
    for (const bundle of bundles) {
      await bundle[Symbol.asyncDispose]();
    }
  }
});

it("keeps database-opening workers outside update migration attribution", async () => {
  const name = "infra/fs-safe-copy.worker";
  const selected = configs.find(
    (config) =>
      typeof config.entry === "object" &&
      config.entry !== null &&
      !Array.isArray(config.entry) &&
      name in config.entry,
  );
  const source = selected
    ? (selected.entry as Record<string, string | undefined>)[name]
    : undefined;
  if (!selected || !source) {
    throw new Error("Missing private fs-safe copy worker build config");
  }
  const root = createTempDir("openclaw-db-worker-attribution-build-");
  const modules: string[] = [];
  const { bundles } = await build({
    ...selected,
    config: false,
    entry: { [name]: source },
    outDir: root,
    dts: false,
    logLevel: "silent",
    plugins: [
      selected.plugins,
      {
        name: "db-worker-attribution-proof",
        generateBundle(_options, bundle) {
          for (const chunk of Object.values(bundle)) {
            if (chunk.type === "chunk") {
              modules.push(
                ...Object.keys(chunk.modules).map((id) =>
                  path.relative(process.cwd(), id).split(path.sep).join("/"),
                ),
              );
            }
          }
        },
      },
    ],
  });
  try {
    // Opening a database must not copy update inspection into every private worker graph.
    expect(
      modules.filter((id) =>
        /^src\/infra\/update-(?:doctor-migration-attribution|candidate-state|database-generations)/u.test(
          id,
        ),
      ),
    ).toEqual([]);
    expect(modules).toContain("src/infra/update-doctor-migration-context.ts");
  } finally {
    for (const bundle of bundles) {
      await bundle[Symbol.asyncDispose]();
    }
  }
});

it("keeps the standalone launcher bootstrap within its measured profile-and-state boundary", async () => {
  const selected = configs.find((config) =>
    hasWorkerEntry(config, "node-host-launcher-bootstrap", "src/node-host/launcher-bootstrap.ts"),
  );
  if (!selected) {
    throw new Error("Missing standalone launcher build config");
  }
  const root = createTempDir("openclaw-launcher-boundary-");
  const modules: string[] = [];
  const { bundles } = await build({
    ...selected,
    config: false,
    outDir: root,
    dts: false,
    logLevel: "silent",
    plugins: [
      selected.plugins,
      {
        name: "launcher-boundary-proof",
        generateBundle(_options, bundle) {
          for (const chunk of Object.values(bundle)) {
            if (chunk.type === "chunk") {
              modules.push(
                ...Object.keys(chunk.modules).map((id) =>
                  path.relative(process.cwd(), id).split(path.sep).join("/"),
                ),
              );
              expect(chunk.dynamicImports).toEqual([]);
            }
          }
        },
      },
    ],
  });
  try {
    expect(
      modules.filter(
        (id) =>
          /^src\/(?:agents|gateway|tui|cron)\//u.test(id) ||
          id === "src/cli/program/core-command-descriptors.ts" ||
          id === "src/cli/program/subcli-command-metadata.ts" ||
          id === "src/cli/program/subcli-descriptors.ts",
      ),
    ).toEqual([]);
    expect(modules).toEqual(
      expect.arrayContaining([
        "cli-root-options.mjs",
        "src/cli/argv.ts",
        "src/cli/profile.ts",
        "src/config/state-dir.ts",
        "src/infra/dotenv-global-core.ts",
      ]),
    );
    // Keep profile and state selection within the existing standalone size budget.
    expect(
      fs.statSync(path.join(root, "node-host-launcher-bootstrap.js")).size,
    ).toBeLessThanOrEqual(64 * 1024);
  } finally {
    for (const bundle of bundles) {
      await bundle[Symbol.asyncDispose]();
    }
  }
});

it("keeps catalog projections independent of discovery I/O", async () => {
  const selected = configs.find((config) => config.name === TSDOWN_UNIFIED_CONFIG_GROUP);
  if (!selected) {
    throw new Error("Missing unified build config");
  }
  const { bundles } = await build({
    ...selected,
    config: false,
    entry: { "catalog-projections": "src/plugins/catalog-discovery.ts" },
    outDir: createTempDir("openclaw-catalog-projections-"),
    dts: false,
    logLevel: "silent",
  });
  try {
    const chunks = bundles.flatMap((bundle) =>
      bundle.chunks.filter((chunk) => chunk.type === "chunk"),
    );
    const modules = chunks.flatMap((chunk) =>
      Object.entries(chunk.modules)
        .filter(([, module]) => module.renderedLength > 0)
        .map(([id]) => id.replaceAll("\\", "/")),
    );
    expect(
      modules.filter((id) =>
        /\/src\/(?:plugins\/(?:management-service|catalog-discovery-runtime)|skills\/discovery\/status)\.ts$/u.test(
          id,
        ),
      ),
    ).toEqual([]);
  } finally {
    for (const bundle of bundles) {
      await bundle[Symbol.asyncDispose]();
    }
  }
});

const workerBuildTargets = [
  ["worker", "worker/worker", "src/worker/worker-deploy-entry.ts"],
  [
    "client-credentials",
    "worker/client-credential.worker",
    "src/worker/worker-deploy-client-credentials.ts",
  ],
  ["code-mode-node", "worker/code-mode-node.worker", "src/agents/code-mode-node.worker.ts"],
  [
    "code-mode-quickjs",
    "worker/code-mode-quickjs.worker",
    "extensions/code-mode-quickjs/src/code-mode.worker.ts",
  ],
  [
    "file-tool-planning",
    "worker/file-tool-planning.worker",
    "src/worker/worker-deploy-file-tool-planning.ts",
  ],
  ["file-tool-read", "worker/file-tool-read.worker", "src/worker/worker-deploy-file-tool-read.ts"],
  ["fs-safe-copy", "worker/fs-safe-copy.worker", "src/infra/fs-safe-copy.worker.ts"],
  [
    "gateway-state-owner-heartbeat",
    "worker/gateway-state-owner-heartbeat.worker",
    "src/infra/gateway-state-owner-heartbeat.worker.ts",
  ],
  [
    "image-processor",
    "worker/image-processor.worker",
    "src/worker/worker-deploy-image-processor.ts",
  ],
  ["sqlite-store", "worker/sqlite-store.worker", "src/worker/worker-deploy-sqlite-store.ts"],
  [
    "sqlite-source-revision",
    "worker/sqlite-source-revision.worker",
    "src/worker/worker-deploy-sqlite-source-revision.ts",
  ],
  ["state-read", "worker/openclaw-state-read.worker", "src/worker/worker-deploy-state-read.ts"],
  [
    "worker-native-lifecycle",
    "worker/worker-native-lifecycle.worker",
    "src/infra/worker-native-lifecycle.worker.ts",
  ],
  ["receiver", "worker/workspace-rsync-receiver", "src/worker/workspace-rsync-receiver.ts"],
  ["github-launcher", "worker/github-exec-launcher", "src/agents/github-exec-launcher.ts"],
  ["service-relay", "worker/service-child-relay", "src/process/supervisor/service-child-relay.ts"],
  [
    "service-group-anchor",
    "worker/service-child-group-anchor",
    "src/process/supervisor/service-child-group-anchor.ts",
  ],
] as const;
const isWorkerBuildConfig = (config: TsdownConfig) =>
  workerBuildTargets.some(([, entry, source]) => hasWorkerEntry(config, entry, source)) ||
  (typeof config.entry === "object" &&
    config.entry !== null &&
    !Array.isArray(config.entry) &&
    Object.keys(config.entry).length > 0 &&
    Object.keys(config.entry).every((name) => name.startsWith("worker/")));

function findWorkerBuildConfig(target: string) {
  const selected = workerBuildTargets.find(([name]) => name === target);
  return selected && configs.find((config) => hasWorkerEntry(config, selected[1], selected[2]));
}

it("keeps independent SQLite worker owners in separate sealed chunks", async () => {
  const selected = findWorkerBuildConfig("sqlite-store");
  expect(selected).toBeDefined();
  const { bundles } = await build({
    ...selected,
    config: false,
    outDir: createTempDir("openclaw-sqlite-chunks-"),
    logLevel: "silent",
  });
  try {
    const chunks = bundles.flatMap((bundle) =>
      bundle.chunks.filter((chunk) => chunk.type === "chunk"),
    );
    const owners = [
      "src/state/openclaw-state.worker.ts",
      "src/state/openclaw-state-db.ts",
      "src/cron/store/dispatch.worker.ts",
      "src/infra/update-run-dispatch.worker.ts",
      "src/plugin-state/plugin-state.worker.ts",
      "src/proxy-capture/store.worker.ts",
    ].map((owner) => {
      const ownerChunk = chunks.find((chunk) =>
        Object.entries(chunk.modules).some(
          ([id, module]) => path.normalize(id) === path.resolve(owner) && module.renderedLength > 0,
        ),
      );
      expect(ownerChunk, owner).toBeDefined();
      return ownerChunk!.fileName;
    });
    expect(new Set(owners).size).toBe(owners.length);
    expect(
      chunks.find((chunk) => chunk.fileName === "worker/sqlite-store.worker.mjs")?.exports,
    ).toEqual(
      expect.arrayContaining(["createSqliteWorkerBackend", "openExistingSqliteWorkerBackend"]),
    );
    for (const chunk of chunks) {
      expect(chunk.fileName.startsWith("worker/")).toBe(true);
      expect(
        chunk.fileName === "worker/sqlite-store.worker.mjs" ||
          WORKER_BUNDLE_CHUNK_PATH_PATTERN.test(chunk.fileName.slice(7)),
      ).toBe(true);
    }
  } finally {
    for (const bundle of bundles) {
      await bundle[Symbol.asyncDispose]();
    }
  }
});

it("rewrites only the changed backend inside the sealed SQLite graph", async () => {
  const root = createTempDir("openclaw-sqlite-delta-");
  const entry = path.join(root, "entry.ts");
  const backend = path.join(root, "backend.ts");
  fs.writeFileSync(entry, 'export const load = () => import("./backend.ts");\n');
  const outputs: Array<Map<string, string>> = [];
  for (const value of [41, 42]) {
    fs.writeFileSync(backend, `export const value = ${value};\n`);
    const { bundles } = await build({
      ...findWorkerBuildConfig("sqlite-store"),
      config: false,
      entry: { "worker/sqlite-store.worker": entry },
      outDir: path.join(root, `output-${value}`),
      logLevel: "silent",
    });
    try {
      outputs.push(
        new Map(
          bundles.flatMap((bundle) =>
            bundle.chunks
              .filter((chunk) => chunk.type === "chunk")
              .map((chunk) => [chunk.fileName, chunk.code] as const),
          ),
        ),
      );
    } finally {
      for (const bundle of bundles) {
        await bundle[Symbol.asyncDispose]();
      }
    }
  }
  const [before, after] = outputs;
  expect(after!.get("worker/sqlite-store.worker.mjs")).toBe(
    before!.get("worker/sqlite-store.worker.mjs"),
  );
  expect([...after!.keys()].toSorted()).toEqual([...before!.keys()].toSorted());
  expect([...after!].filter(([name, code]) => before!.get(name) !== code)).toHaveLength(1);
});

function listBindinglessPackageImports(source: string): string[] {
  const specifiers: string[] = [];
  visitJavaScriptStatements(source, { sourceType: "module", allowHashBang: true }, (statements) => {
    for (const statement of statements) {
      if (
        statement.type === "ImportDeclaration" &&
        statement.specifiers.length === 0 &&
        typeof statement.source.value === "string" &&
        !statement.source.value.startsWith(".") &&
        !isBuiltin(statement.source.value)
      ) {
        specifiers.push(statement.source.value);
      }
    }
  });
  return specifiers;
}

const SERVICE_RELAY_ENTRY = "process/supervisor/service-child-relay";
const HOOK_RELAY_ENTRY = "agents/harness/native-hook-relay-client.worker";

async function buildRelayImports(entryName: string, fixture?: string) {
  const entrySource = standaloneRuntimeProcessBuildEntries[entryName];
  const selected =
    entrySource && configs.find((config) => hasWorkerEntry(config, entryName, entrySource));
  if (!selected) {
    throw new Error("Missing standalone runtime process build config");
  }
  const { bundles } = await build({
    ...selected,
    config: false,
    ...(fixture ? { entry: { [entryName]: fixture } } : {}),
    outDir: fs.realpathSync(createTempDir("openclaw-standalone-helper-")),
    logLevel: "silent",
  });
  try {
    const chunk = bundles
      .flatMap((bundle) => bundle.chunks)
      .find((output) => output.type === "chunk" && output.fileName === `${entryName}.js`);
    if (chunk?.type !== "chunk") {
      throw new Error(`Missing standalone helper chunk: ${entryName}`);
    }
    return { bare: listBindinglessPackageImports(chunk.code), all: chunk.imports };
  } finally {
    for (const bundle of bundles) {
      await bundle[Symbol.asyncDispose]();
    }
  }
}

const FS_SAFE_CALLER_PROBE = `
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire, isBuiltin, registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
const [entry, observer, rootDir, mode, outcome, sealed, bundledNativeAsset, emittedChunksPath] = process.argv.slice(1);
const sealedImports = new Set([
  pathToFileURL(entry).href,
  ...JSON.parse(fs.readFileSync(emittedChunksPath, "utf8")),
  ...(bundledNativeAsset ? [bundledNativeAsset, pathToFileURL(bundledNativeAsset).href] : []),
]);
if (sealed) registerHooks({ resolve(specifier, context, next) {
  const target = specifier.startsWith(".") ? new URL(specifier, context.parentURL).href : specifier;
  if (!isBuiltin(specifier) && !sealedImports.has(target))
    throw new Error("sealed dependency escaped: " + specifier);
  return next(specifier, context);
}});
if (sealed) {
  await assert.rejects(import("p-map"), /sealed dependency escaped: p-map/);
  await assert.rejects(import(new URL("./not-emitted.mjs", pathToFileURL(entry)).href), /sealed dependency escaped:/);
}
const { root, parseJsonWithJson5Fallback, resolvePreferredOpenClawTmpDir, resolveRuntimeProcessEntrypointUrl } = await import(pathToFileURL(entry).href);
if (sealed) {
  assert.deepEqual(parseJsonWithJson5Fallback("{value:'bundled',}"), {value:"bundled"});
  assert.equal(resolvePreferredOpenClawTmpDir({preferredDir:rootDir, tmpdir:()=>rootDir, platform:"linux"}), rootDir);
  assert.equal(resolveRuntimeProcessEntrypointUrl("githubExec").href, new URL("./github-exec-launcher.mjs", pathToFileURL(entry)).href);
  assert.equal(resolveRuntimeProcessEntrypointUrl("serviceChildRelay").href, new URL("./service-child-relay.mjs", pathToFileURL(entry)).href);
}
const { configureFsSafeNative, getFsSafeNativeConfig, FsSafeError } = await import(pathToFileURL(observer).href);
assert.equal(getFsSafeNativeConfig().mode, mode === "configured" ? "off" : mode);
if (mode === "configured") configureFsSafeNative({ mode: "require" });
const scoped = await root(rootDir);
if (outcome === "missing") {
  await assert.rejects(scoped.write("proof.txt", "native proof"), (error) => {
    assert(error instanceof FsSafeError);
    assert.equal(error.code, "helper-unavailable");
    assert.equal(error.cause?.code, "MODULE_NOT_FOUND");
    return true;
  });
  assert.deepEqual(fs.readdirSync(rootDir), []);
} else {
  await scoped.write("proof.txt", "native proof");
  await scoped.create("created.txt", "create proof");
  assert.equal(fs.readFileSync(path.join(rootDir, "proof.txt"), "utf8"), "native proof");
  assert.equal(fs.readFileSync(path.join(rootDir, "created.txt"), "utf8"), "create proof");
}
const loaded = Object.keys(createRequire(import.meta.url).cache).filter((file) =>
  file.endsWith("fs-safe-native.node") || file === bundledNativeAsset);
assert.equal(loaded.length, outcome === "native" ? 1 : 0);
if (loaded.length) assert(loaded[0].startsWith(path.dirname(rootDir) + path.sep));
`;

describe("tsdown config", () => {
  it("coalesces sealed shared utilities without changing their exported identities", async () => {
    const selected = configs.find((config) => hasWorkerEntry(config, "entry", "src/entry.ts"));
    if (!selected) {
      throw new Error("Missing root unified build config");
    }
    const root = fs.realpathSync(createTempDir("openclaw-tsdown-shared-utils-"));
    const sources = [
      "account-enabled",
      "assertion",
      "dedupe-by-key",
      "env-var-candidates",
      "fnv1a",
      "html-escape",
      "largest-fitting-value",
      "levenshtein-distance",
      "map-array-if-changed",
      "markdown-code",
      "node-skill-constraints",
      "path-array-index",
      "positive-duration",
      "regexp",
      "shell-quote",
      "sort-and-limit",
      "star-pattern",
      "string-sample",
      "text/escape-markdown",
      "xml",
    ].map((name) => fileURLToPath(new URL(`../../src/shared/${name}.ts`, import.meta.url)));
    fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
    const entry: Record<string, string> = {};
    const exports = sources.map((source, index) => {
      const file = path.join(root, `leaf${index}.ts`);
      const statement = `export * as utility${index} from ${JSON.stringify(source)};\n`;
      fs.writeFileSync(file, statement);
      entry[`leaf${index}`] = file;
      return statement;
    });
    const common = path.join(root, "common.ts");
    fs.writeFileSync(common, exports.join(""));
    entry.common = common;
    const outDir = path.join(root, "dist");
    const { bundles } = await build({
      ...selected,
      config: false,
      cwd: root,
      entry,
      outDir,
      tsconfig: false,
      dts: false,
      logLevel: "silent",
    });
    try {
      const chunks = bundles.flatMap((bundle) =>
        bundle.chunks.filter((chunk) => chunk.type === "chunk"),
      );
      const shared = chunks.filter((chunk) => chunk.name === "shared-core-utils");
      expect(shared).toHaveLength(1);
      expect(shared[0]!.moduleIds.filter((id) => sources.includes(id)).toSorted()).toEqual(
        sources.toSorted(),
      );
      const runtime = await import(pathToFileURL(path.join(outDir, "common.js")).href);
      for (const [index] of sources.entries()) {
        const leaf = await import(pathToFileURL(path.join(outDir, `leaf${index}.js`)).href);
        expect(leaf[`utility${index}`]).toBe(runtime[`utility${index}`]);
      }
      expect(runtime.utility4.fnv1aUtf16("hello")).toBe(0x4f9f2cab);
      expect(runtime.utility5.escapeHtml("<&")).toBe("&lt;&amp;");
      expect(runtime.utility19.decodeXml("&amp;lt;")).toBe("&lt;");
    } finally {
      for (const bundle of bundles) {
        await bundle[Symbol.asyncDispose]();
      }
    }
  });

  it("emits compact JavaScript alongside TypeScript declarations", async () => {
    const selected = configs.find((config) => config.name === TSDOWN_PACKAGE_CONFIG_GROUP)!;
    const root = fs.realpathSync(createTempDir("openclaw-tsdown-mixed-"));
    materializeNativeCompiler(root);
    fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
    fs.writeFileSync(
      path.join(root, "entry.ts"),
      'export type Value = { value: string };\nexport const value: Value = { value: "ok" };',
    );
    const tsconfig = path.join(root, "tsconfig.json");
    fs.writeFileSync(
      tsconfig,
      JSON.stringify({
        compilerOptions: { module: "NodeNext", target: "ES2023", types: [], skipLibCheck: true },
        files: ["entry.ts"],
      }),
    );
    const { bundles } = await build({
      ...selected,
      config: false,
      cwd: root,
      entry: { entry: "entry.ts" },
      outDir: path.join(root, "dist"),
      tsconfig,
      dts: { tsconfig },
      logLevel: "silent",
    });
    try {
      expect(fs.readFileSync(path.join(root, "dist/entry.d.ts"), "utf8")).toMatch(
        /type Value\s*=/u,
      );
      const runtime = await import(pathToFileURL(path.join(root, "dist/entry.js")).href);
      expect(runtime.value).toEqual({ value: "ok" });
    } finally {
      for (const bundle of bundles) {
        await bundle[Symbol.asyncDispose]();
      }
    }
  });

  it("keeps entries, lazy targets, and utilities with dependencies out of the shared group", async () => {
    const selected = configs.find((config) => hasWorkerEntry(config, "entry", "src/entry.ts"));
    if (!selected) {
      throw new Error("Missing root unified build config");
    }
    const source = (name: string) =>
      fileURLToPath(new URL(`../../src/shared/${name}.ts`, import.meta.url));
    const direct = source("fnv1a");
    const lazy = source("html-escape");
    const staticDependency = source("xml");
    const dynamicDependency = source("shell-quote");
    const root = fs.realpathSync(createTempDir("openclaw-tsdown-shared-boundaries-"));
    fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
    const fixture = path.join(root, "fixture.ts");
    fs.writeFileSync(
      fixture,
      [
        `export * from ${JSON.stringify(direct)};`,
        `export * from ${JSON.stringify(staticDependency)};`,
        `export * from ${JSON.stringify(dynamicDependency)};`,
        `export * from ${JSON.stringify(source("regexp"))};`,
        `export * from ${JSON.stringify(source("assertion"))};`,
        `export const loadHtml = () => import(${JSON.stringify(lazy)});`,
      ].join("\n"),
    );
    const outDir = path.join(root, "dist");
    const { bundles } = await build({
      ...selected,
      config: false,
      cwd: root,
      entry: { fixture, direct },
      outDir,
      tsconfig: false,
      dts: false,
      logLevel: "silent",
      plugins: [
        selected.plugins,
        {
          name: "fixture:future-utility-dependencies",
          transform(code, id) {
            if (id === staticDependency) {
              return `import "node:os";\n${code}`;
            }
            if (id === dynamicDependency) {
              return `${code}\nexport const loadOs = () => import("node:os");`;
            }
            return null;
          },
        },
      ],
    });
    try {
      const chunks = bundles.flatMap((bundle) =>
        bundle.chunks.filter((chunk) => chunk.type === "chunk"),
      );
      const shared = chunks.find((chunk) => chunk.name === "shared-core-utils");
      expect(shared).toBeDefined();
      for (const id of [direct, lazy, staticDependency, dynamicDependency]) {
        expect(shared!.moduleIds).not.toContain(id);
      }
      const runtime = await import(pathToFileURL(path.join(outDir, "fixture.js")).href);
      const directRuntime = await import(pathToFileURL(path.join(outDir, "direct.js")).href);
      expect(runtime.fnv1aUtf16).toBe(directRuntime.fnv1aUtf16);
      expect((await runtime.loadHtml()).escapeHtml("<")).toBe("&lt;");
      expect(runtime.decodeXml("&lt;")).toBe("<");
      expect((await runtime.loadOs()).platform()).toBe(process.platform);
    } finally {
      for (const bundle of bundles) {
        await bundle[Symbol.asyncDispose]();
      }
    }
  });

  it("preserves source positions and ignores module-like text inside strings and functions", () => {
    const source = `// src/owner.ts
const script = \`
// src/string.ts
\`;
function run() {
// src/nested.ts
return script;
}
// src/next.ts
export { run };`;
    const output = createCompactModuleLabelsPlugin().renderChunk(source, {
      fileName: "fixture.js",
    });
    expect(output?.code).toBe(
      source
        .replace("// src/owner.ts", "//!src/owner.ts")
        .replace("// src/next.ts", "//!src/next.ts"),
    );
    expect(output?.code.length).toBe(source.length);
  });

  it("reduces emitted source while preserving names, update origins, and lazy execution", async () => {
    const selected = configs.find((config) => config.name === TSDOWN_UNIFIED_CONFIG_GROUP);
    if (!selected) {
      throw new Error("Missing unified build config");
    }
    const root = fs.realpathSync(createTempDir("openclaw-tsdown-compact-"));
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
    fs.writeFileSync(
      path.join(root, "src/main.ts"),
      'export { PublicFunction, PublicClass, originValue } from "./owner.ts";\n' +
        'export const load = () => import("./lazy.ts");',
    );
    fs.writeFileSync(
      path.join(root, "src/owner.ts"),
      `export const originValue = 7;
export function PublicFunction(longDescriptiveInputValue) {
  const longDescriptiveIncrementedValue = longDescriptiveInputValue + originValue;
  const longDescriptiveMultipliedValue = longDescriptiveIncrementedValue * 3;
  const longDescriptiveReducedValue = longDescriptiveMultipliedValue - longDescriptiveInputValue;
  return [longDescriptiveIncrementedValue, longDescriptiveMultipliedValue, longDescriptiveReducedValue];
}
export class PublicClass {
  method(longDescriptiveMethodArgument) {
    const longDescriptiveMethodResult = PublicFunction(longDescriptiveMethodArgument);
    return longDescriptiveMethodResult.join(":");
  }
}`,
    );
    fs.writeFileSync(
      path.join(root, "src/lazy.ts"),
      'process.env.OPENCLAW_FIXTURE_LAZY_LOADED = "yes"; export const value = 42;',
    );
    const outDir = path.join(root, "dist");
    const { bundles } = await build({
      ...selected,
      config: false,
      cwd: root,
      entry: { fixture: "src/main.ts" },
      outDir,
      tsconfig: false,
      dts: false,
      logLevel: "silent",
      sourcemap: "hidden",
    });
    try {
      const chunks = bundles.flatMap((bundle) =>
        bundle.chunks.filter((chunk) => chunk.type === "chunk"),
      );
      const entry = chunks.find((chunk) => chunk.isEntry);
      expect(entry).toBeDefined();
      expect(entry?.dynamicImports).toHaveLength(1);
      const owner = chunks.find((chunk) => findBundledModuleRegion(chunk.code, "src/owner.ts"));
      expect(owner).toBeDefined();
      expect(owner?.code).toMatch(/\b(?:const|var) originValue\s*=\s*7;/u);
      const beforeFunction = owner!.code.slice(0, owner!.code.indexOf("function PublicFunction("));
      const lines = beforeFunction.split("\n");
      const sourceMap = new SourceMap(
        JSON.parse(fs.readFileSync(path.join(outDir, `${owner!.fileName}.map`), "utf8")),
      );
      expect(sourceMap.findEntry(lines.length - 1, lines.at(-1)!.length)).toMatchObject({
        originalSource: expect.stringContaining("src/owner.ts"),
        originalLine: 1,
      });
      const relocated = path.join(root, "relocated");
      fs.renameSync(outDir, relocated);
      fs.rmSync(path.join(root, "src"), { recursive: true });
      const result = await runNodeFixture(
        [
          "--input-type=module",
          "-e",
          `
import assert from "node:assert/strict";
delete process.env.OPENCLAW_FIXTURE_LAZY_LOADED;
const runtime = await import(${JSON.stringify(pathToFileURL(path.join(relocated, entry!.fileName)).href)});
assert.equal(runtime.PublicFunction.name, "PublicFunction");
assert.equal(runtime.PublicClass.name, "PublicClass");
assert.equal(runtime.originValue, 7);
assert.deepEqual(runtime.PublicFunction(2), [9, 27, 25]);
assert.equal(new runtime.PublicClass().method(2), "9:27:25");
assert.equal(process.env.OPENCLAW_FIXTURE_LAZY_LOADED, undefined);
assert.equal((await runtime.load()).value, 42);
assert.equal(process.env.OPENCLAW_FIXTURE_LAZY_LOADED, "yes");
`,
        ],
        { cwd: relocated, timeout: 30_000 },
      );
      expect(result.error, result.stderr).toBeNull();
      // Bound the source retained by the loader, including the required owner labels.
      expect(
        chunks.reduce((total, chunk) => total + Buffer.byteLength(chunk.code), 0),
      ).toBeLessThan(400);
    } finally {
      for (const bundle of bundles) {
        await bundle[Symbol.asyncDispose]();
      }
    }
  });

  it.each([
    "extensions/openai/setup-api",
    "extensions/openai/capability-catalog",
    "extensions/anthropic/provider-discovery",
  ])(
    "keeps %s inventory chunks local and shares the host SDK across lazy imports",
    async (entryName) => {
      const selected = configs.find((config) =>
        hasWorkerEntry(config, entryName, `${entryName}.ts`),
      );
      expect(selected).toBeDefined();
      const root = fs.realpathSync(createTempDir("openclaw-tsdown-setup-"));
      const sdkSpecifier = "openclaw/plugin-sdk/ssrf-runtime-internal";
      fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
      const dependency = path.join(root, "node_modules/setup-private-dependency");
      fs.mkdirSync(dependency, { recursive: true });
      fs.writeFileSync(path.join(dependency, "package.json"), '{"exports":"./index.js"}');
      fs.writeFileSync(
        path.join(dependency, "index.js"),
        'export const value = "bundled plugin dependency";',
      );
      const entry = path.join(root, "setup-api.ts");
      fs.writeFileSync(
        entry,
        [
          `import { identity } from ${JSON.stringify(sdkSpecifier)};`,
          'export async function probe() { const lazy = await import("./provider.ts"); return [identity, lazy.identity, lazy.value]; }',
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(root, "provider.ts"),
        [
          `export { identity } from ${JSON.stringify(sdkSpecifier)};`,
          'export { value } from "setup-private-dependency";',
        ].join("\n"),
      );
      const { bundles } = await build({
        ...selected,
        config: false,
        cwd: root,
        entry: { [entryName]: entry },
        outDir: path.join(root, "dist"),
        tsconfig: false,
        dts: false,
        logLevel: "silent",
      });
      try {
        const chunks = bundles.flatMap((bundle) =>
          bundle.chunks.filter((chunk) => chunk.type === "chunk"),
        );
        expect(chunks.flatMap((chunk) => chunk.imports)).toContain(sdkSpecifier);
        const privateChunks = chunks.filter((chunk) => !chunk.isEntry);
        expect(privateChunks.length).toBeGreaterThan(0);
        expect(
          privateChunks.every((chunk) =>
            chunk.fileName.startsWith(`${path.dirname(entryName)}/.setup/`),
          ),
        ).toBe(true);
        fs.rmSync(dependency, { recursive: true });
        // No node_modules/openclaw: an installed release has none above it.
        const sdkEntry = "./dist/plugin-sdk/ssrf-runtime-internal.js";
        fs.mkdirSync(path.join(root, "dist/plugin-sdk"), { recursive: true });
        fs.writeFileSync(path.join(root, sdkEntry), "export const identity = Symbol();");
        const script = `
        import assert from "node:assert/strict";
        import { identity } from ${JSON.stringify(sdkEntry)};
        import { probe } from "./dist/${entryName}.js";
        const [direct, lazy, value] = await probe();
        assert.equal(direct, identity);
        assert.equal(lazy, identity);
        assert.equal(value, "bundled plugin dependency");
      `;
        const result = await runNodeFixture(["--input-type=module", "-e", script], {
          cwd: root,
          timeout: 30_000,
        });
        expect(result.error, result.stderr).toBeNull();
      } finally {
        for (const bundle of bundles) {
          await bundle[Symbol.asyncDispose]();
        }
      }
    },
  );

  it.each([false, true])(
    "runs the Docker-selected memory store with only production dependencies (verbose=%s)",
    async (verbose) => {
      vi.stubEnv("OPENCLAW_BUILD_VERBOSE", verbose ? "1" : "0");
      const entryName = "extensions/memory-lancedb/lancedb-store";
      const runtimeEntryName = "extensions/memory-lancedb/lancedb-runtime";
      const defaultConfig = configs.find((config) => config.name === TSDOWN_UNIFIED_CONFIG_GROUP);
      expect(defaultConfig?.entry).not.toHaveProperty(entryName);
      vi.stubEnv(DOCKER_SELECTED_PLUGIN_BUILD_IDS_ENV, "memory-lancedb");
      // Selection is captured during config evaluation; keep the default graph untouched.
      const { default: selectedConfigs } = await importFreshModule<
        typeof import("../../tsdown.config.ts")
      >(import.meta.url, `../../tsdown.config.ts?docker-memory-lancedb=${verbose}`);
      const selected = selectedConfigs.find(
        (config) => config.name === TSDOWN_UNIFIED_CONFIG_GROUP,
      );
      const source = (selected?.entry as Record<string, string> | undefined)?.[entryName];
      const runtimeSource = (selected?.entry as Record<string, string> | undefined)?.[
        runtimeEntryName
      ];
      expect(source).toBeDefined();
      expect(runtimeSource).toBeDefined();
      const root = fs.realpathSync(createTempDir("openclaw-tsdown-memory-"));
      const rootManifest = JSON.parse(fs.readFileSync("package.json", "utf8")) as {
        dependencies: Record<string, string>;
        optionalDependencies?: Record<string, string>;
      };
      const manifest = JSON.parse(
        fs.readFileSync("extensions/memory-lancedb/package.json", "utf8"),
      ) as {
        dependencies: Record<string, string>;
        optionalDependencies: Record<string, string>;
      };
      fs.writeFileSync(path.join(root, "package.json"), JSON.stringify(rootManifest));
      for (const name of collectRuntimeDependencySpecs(rootManifest).keys()) {
        const installed = path.resolve("node_modules", name);
        if (!fs.existsSync(installed)) {
          continue;
        }
        const destination = path.join(root, "node_modules", name);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.symlinkSync(fs.realpathSync(installed), destination, "dir");
      }
      const pluginInstallRoot = path.join(root, "extensions", "memory-lancedb");
      fs.mkdirSync(pluginInstallRoot, { recursive: true });
      fs.writeFileSync(path.join(pluginInstallRoot, "package.json"), JSON.stringify(manifest));
      const pluginDependencies = collectRuntimeDependencySpecs(manifest);
      for (const name of pluginDependencies.keys()) {
        const installed = path.resolve("extensions/memory-lancedb/node_modules", name);
        if (!fs.existsSync(installed)) {
          continue;
        }
        const destination = path.join(pluginInstallRoot, "node_modules", name);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.symlinkSync(fs.realpathSync(installed), destination, "dir");
      }
      const { bundles } = await build({
        ...selected,
        config: false,
        entry: { [entryName]: source!, [runtimeEntryName]: runtimeSource! },
        outDir: path.join(root, "dist"),
        dts: false,
        logLevel: "silent",
      });
      try {
        fs.mkdirSync(path.join(root, "dist-runtime"));
        pruneDockerPluginDist({
          repoRoot: root,
          env: { OPENCLAW_EXTENSIONS: "memory-lancedb" },
        });
        const script = `
          import assert from "node:assert/strict";
          import { registerHooks } from "node:module";
          import path from "node:path";
          import { pathToFileURL } from "node:url";
          const [root, entry, runtimeEntry, bindingsJson] = process.argv.slice(1);
          const bindings = new Set(JSON.parse(bindingsJson));
          const loadedBindings = new Set();
          registerHooks({ resolve(specifier, context, nextResolve) {
            assert(!["@lancedb/lancedb", "@huggingface/transformers", "sharp"].includes(specifier),
              "Unexpected runtime dependency: " + specifier);
            if (bindings.has(specifier)) loadedBindings.add(specifier);
            return nextResolve(specifier, context);
          } });
          const { MemoryDB } = await import(pathToFileURL(entry).href);
          const dbPath = path.join(root, "memory-db");
          let db = new MemoryDB(dbPath, 2);
          try {
            const stored = await db.store("alpha", {
              text: "Bundled memory proof", vector: [1, 0], importance: 0.8, category: "fact"
            });
            assert.equal((await db.search("alpha", [1, 0], 1, 0))[0].entry.id, stored.id);
            assert.deepEqual(await db.search("beta", [1, 0], 1, 0), []);
            db.close();
            db = new MemoryDB(dbPath, 2);
            assert.equal((await db.search("alpha", [1, 0], 1, 0))[0].entry.id, stored.id);
            const { loadLanceDbModule } = await import(pathToFileURL(runtimeEntry).href);
            const connection = await (await loadLanceDbModule()).connect(dbPath);
            const table = await connection.openTable("memories");
            try {
              assert.equal(await table.countRows("agentId = 'alpha'"), 1);
              assert.equal(await table.countRows("agentId = 'beta'"), 0);
            } finally {
              table.close();
              connection.close();
            }
            assert(loadedBindings.size > 0, "Expected a declared native binding");
          } finally {
            db.close();
          }
          console.log("bundled memory store persists and recalls without image dependencies");
        `;
        const result = await runNodeFixture(
          [
            "--input-type=module",
            "-e",
            script,
            root,
            path.join(root, "dist", `${entryName}.js`),
            path.join(root, "dist", `${runtimeEntryName}.js`),
            JSON.stringify(Object.keys(manifest.optionalDependencies)),
          ],
          { cwd: root, timeout: 30_000 },
        );
        expect(result.error, result.stderr).toBeNull();
        expect(result.stdout.trim()).toBe(
          "bundled memory store persists and recalls without image dependencies",
        );
      } finally {
        for (const bundle of bundles) {
          await bundle[Symbol.asyncDispose]();
        }
      }
    },
  );

  it("routes HTML-only mail and advances the cursor through packaged imap-watch", async () => {
    const entryName = "extensions/imap/index";
    const selected = configs.find((config) =>
      hasWorkerEntry(config, entryName, "extensions/imap/index.ts"),
    );
    if (!selected) {
      throw new Error("Missing IMAP build config");
    }
    const root = fs.realpathSync(createTempDir("openclaw-tsdown-imap-"));
    fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
    fs.symlinkSync(fs.realpathSync("node_modules"), path.join(root, "node_modules"), "dir");
    const { bundles } = await build({
      ...selected,
      config: false,
      entry: {
        [entryName]: "extensions/imap/index.ts",
        "plugin-sdk/plugin-state-store-runtime": "src/plugin-sdk/plugin-state-store-runtime.ts",
        "plugin-sdk/plugin-test-api": "src/plugin-sdk/plugin-test-api.ts",
      },
      outDir: path.join(root, "dist"),
      dts: false,
      logLevel: "silent",
    });
    try {
      const result = await runNodeFixture(
        [fileURLToPath(new URL("./imap-packaged-service.test-support.mjs", import.meta.url)), root],
        {
          cwd: root,
          env: { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "state") },
          timeout: 30_000,
        },
      );
      expect(result.error, result.stderr || result.stdout).toBeNull();
    } finally {
      for (const bundle of bundles) {
        await bundle[Symbol.asyncDispose]();
      }
    }
  });

  it.each([
    {
      label: "writable database and session lifecycle outside the archive worker",
      workerEntry: "config/sessions/session-accessor.sqlite-archive.worker",
      siblingEntries: ["plugin-sdk/session-store-runtime"],
      forbidden:
        /\/src\/(?:state\/openclaw-agent-db|.*session-accessor\.sqlite-(?:reclamation|lifecycle-state|entry-store|archive))\.ts$/u,
    },
    {
      label: "gateway state and config outside the plugin preparation worker",
      workerEntry: "plugins/plugin-generation-preparation.worker",
      siblingEntries: [],
      forbidden:
        /\/src\/(?:state\/openclaw-state-(?:context|cache)|config\/(?:config|io)|plugins\/plugin-source-admission-store)\.ts$/u,
    },
  ])("keeps $label bootstrap", async ({ workerEntry, siblingEntries, forbidden }) => {
    const selected = configs.find((config) =>
      siblingEntries.length > 0
        ? config.name === TSDOWN_UNIFIED_CONFIG_GROUP
        : hasWorkerEntry(config, workerEntry, path.resolve("src", workerEntry + ".ts")),
    );
    if (!selected) {
      throw new Error(`Missing worker build config: ${workerEntry}`);
    }
    const entries = selected.entry as Record<string, string>;
    // Include sibling entrypoints where sharing is intentional; otherwise use
    // the standalone graph. Both must keep host lifecycle outside bootstrap.
    const { bundles } = await build({
      ...selected,
      config: false,
      entry: Object.fromEntries(
        [workerEntry, ...siblingEntries].map((name) => [name, entries[name]!]),
      ),
      outDir: fs.realpathSync(createTempDir("openclaw-worker-imports-")),
      dts: false,
      logLevel: "silent",
    });
    try {
      const chunks = new Map(
        bundles.flatMap((bundle) =>
          bundle.chunks
            .filter((chunk) => chunk.type === "chunk")
            .map((chunk) => [chunk.fileName, chunk] as const),
        ),
      );
      const queue = [`${workerEntry}.js`];
      const visited = new Set<string>();
      const modules = new Set<string>();
      for (const name of queue) {
        if (visited.has(name)) {
          continue;
        }
        visited.add(name);
        const chunk = chunks.get(name);
        if (!chunk) {
          throw new Error(`Missing worker chunk: ${name}`);
        }
        for (const [id, module] of Object.entries(chunk.modules)) {
          if (module.renderedLength > 0) {
            modules.add(id.replaceAll("\\", "/"));
          }
        }
        for (const specifier of chunk.imports) {
          const target = specifier.startsWith(".")
            ? path.posix.normalize(path.posix.join(path.posix.dirname(name), specifier))
            : specifier;
          if (chunks.has(target)) {
            queue.push(target);
          }
        }
      }
      expect([...modules].filter((id) => forbidden.test(id))).toEqual([]);
      if (workerEntry === "plugins/plugin-generation-preparation.worker") {
        const diagnostics = [...chunks.values()].filter((chunk) =>
          Object.entries(chunk.modules).some(
            ([id, module]) =>
              module.renderedLength > 0 &&
              id.replaceAll("\\", "/").endsWith("/src/logging/diagnostic-worker-gc-profile.ts"),
          ),
        );
        expect(diagnostics).toHaveLength(1);
        for (const chunk of diagnostics) {
          expect(chunk.fileName).toMatch(/^plugins\/plugin-preparation-.*\.mjs$/u);
          expect(visited.has(chunk.fileName)).toBe(false);
        }
      }
    } finally {
      for (const bundle of bundles) {
        await bundle[Symbol.asyncDispose]();
      }
    }
  });

  it("keeps the database preflight out of the retained Voice Call file check", async () => {
    const selected = configs.find(
      (config) =>
        config.outDir === "dist/state-retention" &&
        hasWorkerEntry(config, "voice-call", "extensions/voice-call/state-retention-api.ts"),
    );
    if (!selected) {
      throw new Error("Missing retained Voice Call build config");
    }
    const { bundles } = await build({
      ...selected,
      config: false,
      outDir: createTempDir("openclaw-retained-voice-call-"),
      logLevel: "silent",
    });
    try {
      const chunks = bundles.flatMap((bundle) =>
        bundle.chunks.filter((file) => file.type === "chunk"),
      );
      expect(chunks.map((chunk) => chunk.fileName)).toEqual(["voice-call.js"]);
      const preflight = Object.entries(chunks[0]!.modules).find(
        ([id]) => path.normalize(id) === path.resolve("src/state/openclaw-database-preflight.ts"),
      );
      expect(preflight?.[1].renderedLength ?? 0).toBe(0);
    } finally {
      for (const bundle of bundles) {
        await bundle[Symbol.asyncDispose]();
      }
    }
  });

  it("builds retained config repairs without plugin runtime or state migration closures", async () => {
    const selected = configs.find((config) => config.outDir === "dist/config-doctor");
    expect(selected?.name).toBe(TSDOWN_UNIFIED_CONFIG_GROUP);
    const entries = selected?.entry ?? {};
    expect(Object.keys(entries)).toContain("discord");
    const root = fs.realpathSync(createTempDir("openclaw-retained-config-doctors-"));
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
    const { bundles } = await build({
      ...selected,
      config: false,
      outDir: root,
      dts: false,
      logLevel: "silent",
      plugins: [
        selected?.plugins,
        {
          name: "test:retained-doctor-gateway-config-boundary",
          moduleParsed({ id, importedIds, dynamicallyImportedIds }) {
            if (id.replaceAll("\\", "/").endsWith("/src/plugin-sdk/gateway-config-runtime.ts")) {
              // Check before tree-shaking and pruning can hide the runtime edge.
              const sessionRun = [...importedIds, ...dynamicallyImportedIds].find((dependency) =>
                dependency.replaceAll("\\", "/").endsWith("/src/gateway/operator-session-run.ts"),
              );
              expect(
                sessionRun,
                "Gateway config facade must not import session execution",
              ).toBeUndefined();
            }
          },
        },
      ],
    });
    try {
      const chunks = new Map(
        bundles.flatMap((bundle) =>
          bundle.chunks
            .filter((chunk) => chunk.type === "chunk")
            .map((chunk) => [chunk.fileName, chunk] as const),
        ),
      );
      // The updater counts every emitted chunk, even ones no repair imports.
      for (const chunk of chunks.values()) {
        expect(chunk.code, chunk.fileName).not.toContain("src/gateway/operator-session-run.ts");
      }
      const queue = Object.keys(entries).map((entry) => `${entry}.js`);
      const visited = new Set<string>();
      const dependencies = JSON.parse(fs.readFileSync("package.json", "utf8")).dependencies;
      while (queue.length) {
        const name = queue.pop()!;
        if (visited.has(name)) {
          continue;
        }
        visited.add(name);
        const chunk = chunks.get(name);
        if (!chunk) {
          throw new Error(`Missing retained config chunk: ${name}`);
        }
        for (const specifier of chunk.imports) {
          const target = specifier.startsWith(".")
            ? path.posix.normalize(path.posix.join(path.posix.dirname(name), specifier))
            : specifier;
          if (chunks.has(target)) {
            queue.push(target);
            continue;
          }
          if (isBuiltin(specifier)) {
            continue;
          }
          const packageName = specifier
            .split("/")
            .slice(0, specifier.startsWith("@") ? 2 : 1)
            .join("/");
          expect(packageName, specifier).not.toBe("@openclaw/ai");
          expect(Object.hasOwn(dependencies, packageName), specifier).toBe(true);
          const destination = path.join(root, "node_modules", packageName);
          if (!fs.existsSync(destination)) {
            fs.mkdirSync(path.dirname(destination), { recursive: true });
            fs.symlinkSync(
              fs.realpathSync(path.join("node_modules", packageName)),
              destination,
              "dir",
            );
          }
        }
        expect(chunk.code).not.toMatch(
          /migrateLegacyState|openPluginStateKeyedStore|openChannelIngressQueue/u,
        );
        const renderedModules = Object.entries(chunk.modules)
          .filter(([, module]) => module.renderedLength > 0)
          .map(([module]) => module.replaceAll("\\", "/"));
        expect(
          renderedModules.filter((module) =>
            /\/(?:packages\/ai|node_modules\/@openclaw\/ai)\//u.test(module),
          ),
        ).toEqual([]);
        expect(
          renderedModules.filter((module) =>
            /\/extensions\/[^/]+\/(?:doctor-contract-api|runtime|index|channel-entry|setup-entry)\.[cm]?[jt]s$/u.test(
              module,
            ),
          ),
        ).toEqual([]);
      }
      const script = `
        import assert from "node:assert/strict";
        import path from "node:path";
        import { pathToFileURL } from "node:url";
        const [root, entriesJson] = process.argv.slice(1);
        const modules = {};
        const historicalListeners = {
          feishu: { port: 3000, host: "127.0.0.1" },
          msteams: { port: 3978, preserveAuthoredActivation: true },
          "nextcloud-talk": { port: 8788, host: "0.0.0.0" },
          telegram: { port: 8787, host: "127.0.0.1" },
        };
        for (const name of JSON.parse(entriesJson)) {
          const mod = await import(pathToFileURL(path.join(root, name + ".js")).href);
          const listener = historicalListeners[name];
          assert.deepEqual(Object.keys(mod).sort(), name === "clickclack"
            ? ["normalizeCompatibilityConfig"]
            : [...(listener ? ["historicalWebhookListener"] : []), "legacyConfigRules", "normalizeCompatibilityConfig", ...(listener ? ["normalizeHistoricalWebhookConfig"] : [])]);
          if (listener) {
            assert.deepEqual(mod.historicalWebhookListener, {
              channelId: name, preserveAuthoredActivation: undefined, ...listener,
            });
          }
          modules[name] = mod;
        }
        const cfg = { channels: { discord: { dm: { enabled: true, policy: "allowlist", allowFrom: ["123"] }, accounts: { work: { dm: { policy: "disabled", allowFrom: ["456"] } } } } }, plugins: { allow: [] } };
        const before = structuredClone(cfg);
        const migrated = modules.discord.normalizeCompatibilityConfig({ cfg }).config;
        assert.deepEqual(cfg, before);
        assert.deepEqual(migrated.channels.discord.dm, { enabled: true });
        assert.equal(migrated.channels.discord.dmPolicy, "allowlist");
        assert.deepEqual(migrated.channels.discord.allowFrom, ["123"]);
        assert.equal(migrated.channels.discord.accounts.work.dmPolicy, "disabled");
        assert.deepEqual(migrated.channels.discord.accounts.work.allowFrom, ["456"]);
        assert.deepEqual(migrated.plugins, { allow: [] });
        for (const name of ["imessage", "msteams"]) {
          const result = modules[name].normalizeCompatibilityConfig({ cfg: { channels: { [name]: { blockStreaming: false } } } });
          assert.equal(result.config.channels[name].streaming.block.enabled, false);
          assert.equal(Object.hasOwn(result.config.channels[name], "blockStreaming"), false);
        }
        console.log("retained config APIs migrate without plugin installation or capability grants");
      `;
      const result = await runNodeFixture(
        ["--input-type=module", "-e", script, root, JSON.stringify(Object.keys(entries))],
        { cwd: root, timeout: 30_000 },
      );
      expect(result.error, result.stderr).toBeNull();
      expect(result.stdout.trim()).toBe(
        "retained config APIs migrate without plugin installation or capability grants",
      );
    } finally {
      for (const bundle of bundles) {
        await bundle[Symbol.asyncDispose]();
      }
    }
  });

  it.each([
    { target: "runtime", entry: "parser" },
    { target: "nested", entry: "extensions/fixture/.setup/parser" },
    { target: "worker", entry: "worker/parser" },
  ])("loads the Bash grammar from the relocated $target package", async ({ target, entry }) => {
    const root = fs.realpathSync(createTempDir("openclaw-bash-parser-"));
    const worker = target === "worker";
    const selected = worker
      ? findWorkerBuildConfig("worker")
      : configs.find((config) => config.name === TSDOWN_UNIFIED_CONFIG_GROUP);
    expect(selected).toBeDefined();
    const outDir = path.join(root, "build");
    const { bundles } = await build({
      ...selected,
      config: false,
      entry: { [entry]: path.resolve("src/infra/command-explainer/tree-sitter-runtime.ts") },
      outDir,
      dts: false,
      logLevel: "silent",
    });
    try {
      const installed = path.join(root, "installed package");
      fs.mkdirSync(installed);
      fs.writeFileSync(path.join(installed, "package.json"), JSON.stringify({ type: "module" }));
      fs.renameSync(outDir, path.join(installed, "dist"));
      const require = createRequire(import.meta.url);
      if (worker) {
        const files = bundles
          .flatMap((bundle) => bundle.chunks.map((chunk) => chunk.fileName))
          .filter((file) => !file.startsWith(".source-module-urls/"));
        expect(files).toContain(`${entry}.mjs`);
        expect(files.length).toBeGreaterThan(1);
        expect(
          files.every(
            (file) =>
              file === `${entry}.mjs` ||
              file === `worker/${WORKER_BUNDLE_WINDOWS_SECURITY_HELPER_PATH}` ||
              Object.values(WORKER_BUNDLE_DARWIN_NATIVE_ARTIFACTS).some(
                (asset) => file === `worker/${asset}`,
              ) ||
              (file.startsWith("worker/") && WORKER_BUNDLE_CHUNK_PATH_PATTERN.test(file.slice(7))),
          ),
        ).toBe(true);
      } else {
        // Install only the engine package. The grammar must come from emitted assets,
        // even when the entrypoint is nested and the whole package has moved.
        const engineRoot = path.dirname(require.resolve("web-tree-sitter"));
        fs.cpSync(engineRoot, path.join(installed, "node_modules/web-tree-sitter"), {
          recursive: true,
        });
        const grammarRoot = path.dirname(require.resolve("tree-sitter-bash/tree-sitter-bash.wasm"));
        for (const [output, source] of [
          ["tree-sitter-bash.wasm", "tree-sitter-bash.wasm"],
          ["tree-sitter-bash.LICENSE", "LICENSE"],
        ] as const) {
          expect(fs.readFileSync(path.join(installed, "dist", output))).toEqual(
            fs.readFileSync(path.join(grammarRoot, source)),
          );
        }
      }
      const result = await runNodeFixture(
        [
          "--input-type=module",
          "--eval",
          `
import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
const entry = pathToFileURL(process.argv[1]);
// A nested fixture must not inherit dependencies from the parent checkout.
const packageRoot = pathToFileURL(process.cwd() + path.sep).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  const resolved = nextResolve(specifier, context);
  if (resolved.url.startsWith("file:") && !resolved.url.startsWith(packageRoot)) {
    throw Object.assign(new Error("Dependency escaped relocated package: " + specifier), { code: "MODULE_NOT_FOUND" });
  }
  return resolved;
} });
assert.throws(() => createRequire(entry).resolve("tree-sitter-bash"), { code: "MODULE_NOT_FOUND" });
const { getBashParserForCommandExplanation } = await import(entry.href);
const parse = await getBashParserForCommandExplanation();
const tree = parse('printf "%s" "$(whoami)" | cat');
try {
  assert.equal(tree.rootNode.hasError, false);
  assert.deepEqual(tree.rootNode.descendantsOfType("command").map(node => node.childForFieldName("name").text), ["printf", "whoami", "cat"]);
} finally {
  tree.delete();
}
console.log("relocated Bash parser works without native grammar package");
`,
          path.join(installed, "dist", `${entry}.${worker ? "mjs" : "js"}`),
        ],
        { cwd: installed, timeout: 30_000 },
      );
      expect(result.error, result.stderr).toBeNull();
      expect(result.stdout.trim()).toBe(
        "relocated Bash parser works without native grammar package",
      );
    } finally {
      for (const bundle of bundles) {
        await bundle[Symbol.asyncDispose]();
      }
    }
  });

  it("highlights from one bundled chunk in a relocated package", async () => {
    const root = fs.realpathSync(createTempDir("openclaw-highlight-package-"));
    const selected = configs.find((config) => config.name === TSDOWN_UNIFIED_CONFIG_GROUP);
    expect(selected).toBeDefined();
    const outDir = path.join(root, "build");
    const entry = "extensions/fixture/highlighter";
    const { bundles } = await build({
      ...selected,
      config: false,
      entry: { [entry]: path.resolve("src/agents/utils/syntax-highlight.ts") },
      outDir,
      dts: false,
      logLevel: "silent",
    });
    try {
      const installed = path.join(root, "installed package");
      fs.mkdirSync(installed);
      fs.writeFileSync(path.join(installed, "package.json"), JSON.stringify({ type: "module" }));
      fs.renameSync(outDir, path.join(installed, "dist"));
      const require = createRequire(import.meta.url);
      expect(fs.readFileSync(path.join(installed, "dist/highlight.js.LICENSE"))).toEqual(
        fs.readFileSync(
          path.join(path.dirname(require.resolve("highlight.js/package.json")), "LICENSE"),
        ),
      );
      const samples = [
        ["typescript", "const answer: number = 42; // done"],
        ["python", "def f(x):\n    return f'{x!r}'"],
        ["bash", 'echo "$(whoami)" | grep -v root'],
        ["json", '{"a": [1, true, null]}'],
        ["rust", "fn main() { let v: Vec<u8> = vec![]; }"],
      ] as const;
      const script = `
import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
const [entryPath, samplesJson] = process.argv.slice(1);
const entry = pathToFileURL(entryPath);
// The relocated package must not reach the source checkout's highlight.js.
const packageRoot = pathToFileURL(process.cwd() + path.sep).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  const resolved = nextResolve(specifier, context);
  if (resolved.url.startsWith("file:") && !resolved.url.startsWith(packageRoot)) {
    throw Object.assign(new Error("Dependency escaped relocated package: " + specifier), { code: "MODULE_NOT_FOUND" });
  }
  return resolved;
} });
assert.throws(() => createRequire(entry).resolve("highlight.js"), { code: "MODULE_NOT_FOUND" });
const { highlight, supportsLanguage } = await import(entry.href);
const theme = new Proxy({}, { get: (_, scope) => (text) => "<" + String(scope) + ">" + text + "</>" });
console.log(JSON.stringify(JSON.parse(samplesJson).map(([language, code]) => [supportsLanguage(language), highlight(code, language, theme)])));
`;
      const result = await runNodeFixture(
        [
          "--input-type=module",
          "--eval",
          script,
          path.join(installed, "dist", `${entry}.js`),
          JSON.stringify(samples),
        ],
        { cwd: installed, timeout: 30_000 },
      );
      expect(result.error, result.stderr).toBeNull();
      const { highlight, supportsLanguage } =
        await import("../../src/agents/utils/syntax-highlight.js");
      const theme = new Proxy(
        {},
        { get: (_, scope) => (text: string) => `<${String(scope)}>${text}</>` },
      );
      const rendered = JSON.parse(result.stdout);
      expect(rendered[0]).toEqual([true, expect.stringContaining("<keyword>const</>")]);
      expect(rendered).toEqual(
        samples.map(([language, code]) => [
          supportsLanguage(language),
          highlight(code, language, theme),
        ]),
      );
    } finally {
      for (const bundle of bundles) {
        await bundle[Symbol.asyncDispose]();
      }
    }
  });

  it("renders session cards with fonts from a relocated package", async () => {
    const root = fs.realpathSync(createTempDir("openclaw-session-card-package-"));
    const selected = configs.find((config) => config.name === TSDOWN_UNIFIED_CONFIG_GROUP);
    expect(selected).toBeDefined();
    const outDir = path.join(root, "build");
    const entry = "gateway/session-card";
    const { bundles } = await build({
      ...selected,
      config: false,
      entry: { [entry]: path.resolve("src/gateway/control-ui-public-session-card-render.ts") },
      outDir,
      dts: false,
      logLevel: "silent",
    });
    try {
      const installed = path.join(root, "installed package");
      fs.mkdirSync(installed);
      fs.writeFileSync(path.join(installed, "package.json"), JSON.stringify({ type: "module" }));
      fs.renameSync(outDir, path.join(installed, "dist"));
      fs.symlinkSync(path.resolve("node_modules"), path.join(installed, "node_modules"), "dir");
      for (const notice of ["Lato-OFL.txt", "InstrumentSerif-OFL.txt", "IBMPlexMono-OFL.txt"]) {
        expect(
          fs.readFileSync(path.join(installed, "dist/assets/session-card", notice), "utf8"),
        ).toContain("SIL OPEN FONT LICENSE");
      }
      const result = await runNodeFixture(
        [
          "--input-type=module",
          "--eval",
          `
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
const { renderPublicSessionCardPng } = await import(pathToFileURL(process.argv[1]).href);
const png = renderPublicSessionCardPng({
  title: "A packaged public session",
  quote: "Render a card after relocating the installed package.",
  agentName: "Claw",
  host: "example.test",
  messageCount: 3,
  status: "Done",
});
assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
assert.equal(png.readUInt32BE(16), 1200);
assert.equal(png.readUInt32BE(20), 630);
console.log("relocated session card renders with bundled fonts");
`,
          path.join(installed, "dist", `${entry}.js`),
        ],
        { cwd: installed, timeout: 30_000 },
      );
      expect(result.error, result.stderr).toBeNull();
      expect(result.stdout.trim()).toBe("relocated session card renders with bundled fonts");
    } finally {
      for (const bundle of bundles) {
        await bundle[Symbol.asyncDispose]();
      }
    }
  });

  it("loads source workers through the relocated runtime loader artifact", async () => {
    const root = fs.realpathSync(createTempDir("openclaw-tsdown-worker-loader-"));
    const loader = "infra/runtime-worker-loader";
    const selected = configs.find((config) =>
      hasWorkerEntry(config, loader, path.resolve(`src/${loader}.mjs`)),
    );
    if (!selected) {
      throw new Error("Missing runtime worker loader build entry");
    }
    const { bundles } = await build({
      ...selected,
      config: false,
      entry: {
        [loader]: path.resolve(`src/${loader}.mjs`),
        "worker-argv": path.resolve("src/infra/runtime-worker-url.ts"),
      },
      outDir: path.join(root, "dist"),
      dts: false,
      logLevel: "silent",
    });
    try {
      fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}\n');
      fs.symlinkSync(path.resolve("node_modules"), path.join(root, "node_modules"), "junction");
      const cwd = path.join(root, "foreign-cwd");
      fs.mkdirSync(cwd);
      const worker = path.join(cwd, "worker.mts");
      fs.writeFileSync(
        worker,
        'import { parentPort } from "node:worker_threads"; enum Answer { value = 42 }; parentPort.postMessage(Answer.value);',
      );
      const result = await runNodeFixture(
        [
          "--input-type=module",
          "--eval",
          `
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
const { resolveRuntimeWorkerThreadExecArgv } = await import(pathToFileURL(process.argv[1]).href);
const url = pathToFileURL(process.argv[2]);
assert.deepEqual(resolveRuntimeWorkerThreadExecArgv(new URL("worker.js", url)), []);
assert.deepEqual(resolveRuntimeWorkerThreadExecArgv(url, "bun"), []);
const worker = new Worker(url, { execArgv: resolveRuntimeWorkerThreadExecArgv(url) });
worker.once("error", error => { throw error; });
worker.once("message", value => { assert.equal(value, 42); console.log("relocated loader ran source worker"); });
`,
          path.join(root, "dist", "worker-argv.js"),
          worker,
        ],
        { cwd, timeout: 10_000 },
      );
      expect(result.error, result.stderr).toBeNull();
      expect(result.stdout.trim()).toBe("relocated loader ran source worker");
    } finally {
      for (const bundle of bundles) {
        await bundle[Symbol.asyncDispose]();
      }
    }
  });

  it.each(["runtime", "worker"])(
    "keeps service relay dependencies inside the emitted %s artifact closure",
    async (target) => {
      const root = fs.realpathSync(createTempDir("openclaw-tsdown-service-relay-"));
      const worker = target === "worker";
      const prefix = worker ? "worker" : "process/supervisor";
      const extension = worker ? "mjs" : "js";
      const relay = `${prefix}/service-child-relay`;
      const anchor = `${prefix}/service-child-group-anchor`;
      const selectedConfigs = worker
        ? [findWorkerBuildConfig("service-relay"), findWorkerBuildConfig("service-group-anchor")]
        : [relay, anchor].map((entry) =>
            configs.find((config) =>
              hasWorkerEntry(config, entry, path.resolve(`src/${entry}.ts`)),
            ),
          );
      const files: string[] = [];
      for (const selected of selectedConfigs) {
        if (!selected) {
          throw new Error(`Missing ${target} service relay build config`);
        }
        const { bundles } = await build({
          ...selected,
          config: false,
          entry: Object.fromEntries(
            Object.entries(selected.entry ?? {}).filter(
              ([name]) => name === relay || name === anchor,
            ),
          ),
          outDir: path.join(root, "dist"),
          clean: false,
          dts: false,
          logLevel: "silent",
        });
        try {
          files.push(
            ...bundles.flatMap((bundle) =>
              bundle.chunks
                .filter((chunk) => !chunk.fileName.startsWith(".source-module-urls/"))
                .map((chunk) => `dist/${chunk.fileName}`),
            ),
          );
        } finally {
          for (const bundle of bundles) {
            await bundle[Symbol.asyncDispose]();
          }
        }
      }
      expect(files).toEqual(
        expect.arrayContaining([`dist/${relay}.${extension}`, `dist/${anchor}.${extension}`]),
      );
      const imports = collectPackageDistImports({
        files,
        readText: (file) => fs.readFileSync(path.join(root, file), "utf8"),
      });
      expect(collectPackageDistImportErrors({ files, imports })).toEqual([]);
      if (!worker) {
        expect(files).toEqual(
          expect.arrayContaining([
            "dist/assets/sqlite-schema/sqlite-agent-catalogs.json",
            "dist/assets/sqlite-schema/sqlite-client-catalogs.json",
            "dist/assets/sqlite-schema/sqlite-daemon-catalogs.json",
            "dist/assets/sqlite-schema/sqlite-memory-catalogs.json",
            "dist/assets/sqlite-schema/sqlite-state-catalogs.json",
          ]),
        );
      }
      if (process.platform !== "win32") {
        if (!worker) {
          fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}\n');
          fs.symlinkSync(path.resolve("node_modules"), path.join(root, "node_modules"), "junction");
        }
        const result = await runNodeFixture(
          [
            path.resolve("test/scripts/service-relay-artifact.test-support.mjs"),
            path.join(root, "dist", `${relay}.${extension}`),
          ],
          { timeout: 15_000 },
        );
        expect(result.error, result.stderr).toBeNull();
        expect(result.stdout.trim()).toBe("emitted relay and anchor completed and retired");
      }
    },
  );

  it.each(["runtime", "worker"])(
    "preserves fs-safe package ownership and policy in relocated %s output",
    async (target) => {
      const temporaryRoot = fs.realpathSync(createTempDir("openclaw-tsdown-fs-safe-"));
      const sourceRoot = path.join(temporaryRoot, "build");
      const relocatedRoot = path.join(temporaryRoot, "relocated");
      fs.mkdirSync(sourceRoot);
      fs.writeFileSync(path.join(sourceRoot, "package.json"), '{"type":"module"}');
      const worker = target === "worker";
      const require = createRequire(import.meta.url);
      const { nativePackages } = worker
        ? { nativePackages: [] }
        : copyFsSafePackageFixture(sourceRoot);
      if (!worker) {
        expect(nativePackages.length).toBeGreaterThan(0);
      }
      const sdkSource = path.resolve("src/plugin-sdk/memory-core-host-engine-fs.ts");
      const observerSource = path.join(sourceRoot, "observer.ts");
      fs.writeFileSync(
        observerSource,
        [
          ...(worker
            ? [
                `import ${JSON.stringify(path.resolve("src/worker/worker-deploy-runtime.ts"))};`,
                `export { parseJsonWithJson5Fallback } from ${JSON.stringify(path.resolve("src/utils/parse-json-compat.ts"))};`,
                `export { resolvePreferredOpenClawTmpDir } from ${JSON.stringify(path.resolve("src/infra/tmp-openclaw-dir.ts"))};`,
                `export { resolveRuntimeProcessEntrypointUrl } from ${JSON.stringify(path.resolve("src/infra/runtime-process-url.ts"))};`,
              ]
            : []),
          `export { root } from ${JSON.stringify(sdkSource)};`,
          `export { configureFsSafeNative, getFsSafeNativeConfig } from ${JSON.stringify(worker ? require.resolve("@openclaw/fs-safe/config") : "@openclaw/fs-safe/config")};`,
          `export { FsSafeError } from ${JSON.stringify(worker ? require.resolve("@openclaw/fs-safe/errors") : "@openclaw/fs-safe/errors")};`,
        ].join("\n"),
      );
      const selected = worker
        ? findWorkerBuildConfig("worker")
        : configs.find((config) => config.name === TSDOWN_UNIFIED_CONFIG_GROUP);
      expect(selected).toBeDefined();
      const { bundles } = await build({
        ...selected,
        config: false,
        entry: worker
          ? { "worker/worker": observerSource }
          : { "plugin-sdk/memory-core-host-engine-fs": sdkSource, observer: observerSource },
        outDir: path.join(sourceRoot, "output"),
        dts: false,
        logLevel: "silent",
      });
      try {
        const chunks = bundles.flatMap((bundle) =>
          bundle.chunks.filter((chunk) => chunk.type === "chunk"),
        );
        if (!worker) {
          const dependencies = JSON.parse(fs.readFileSync("package.json", "utf8")).dependencies;
          const emittedFiles = new Set(chunks.map((chunk) => chunk.fileName));
          // Preserve the copied fs-safe/native owner while providing the other
          // production dependencies imported by the real SDK entrypoint.
          for (const specifier of new Set(
            chunks.flatMap((chunk) => [...chunk.imports, ...chunk.dynamicImports]),
          )) {
            if (isBuiltin(specifier) || specifier.startsWith(".") || emittedFiles.has(specifier)) {
              continue;
            }
            const packageName = specifier
              .split("/")
              .slice(0, specifier.startsWith("@") ? 2 : 1)
              .join("/");
            expect(Object.hasOwn(dependencies, packageName), specifier).toBe(true);
            const destination = path.join(sourceRoot, "node_modules", packageName);
            if (!fs.existsSync(destination)) {
              fs.mkdirSync(path.dirname(destination), { recursive: true });
              fs.symlinkSync(
                fs.realpathSync(path.join("node_modules", packageName)),
                destination,
                "dir",
              );
            }
          }
        }
        fs.renameSync(sourceRoot, relocatedRoot);
        const emittedChunks = worker
          ? chunks.map((chunk) => {
              expect(chunk.fileName).toMatch(/^worker\//u);
              expect(
                chunk.fileName === "worker/worker.mjs" ||
                  WORKER_BUNDLE_CHUNK_PATH_PATTERN.test(chunk.fileName.slice(7)),
              ).toBe(true);
              return pathToFileURL(path.join(relocatedRoot, "output", chunk.fileName)).href;
            })
          : [];
        const emittedChunksPath = path.join(relocatedRoot, "emitted-chunks.json");
        fs.writeFileSync(emittedChunksPath, JSON.stringify(emittedChunks));
        const entry = path.join(
          relocatedRoot,
          worker ? "output/worker/worker.mjs" : "output/plugin-sdk/memory-core-host-engine-fs.js",
        );
        const observer = worker ? entry : path.join(relocatedRoot, "output/observer.js");
        const bundledNativeAsset =
          worker && process.platform === "darwin"
            ? path.join(
                path.dirname(entry),
                WORKER_BUNDLE_DARWIN_NATIVE_ARTIFACTS[
                  process.arch === "arm64" ? "darwin-arm64" : "darwin-x64"
                ],
              )
            : "";
        const probe = async (
          name: string,
          mode: string,
          outcome: string,
          override: NodeJS.ProcessEnv = {},
        ) => {
          const rootDir = path.join(relocatedRoot, name);
          fs.mkdirSync(rootDir);
          const result = await runNodeFixture(
            [
              "--input-type=module",
              "--eval",
              FS_SAFE_CALLER_PROBE,
              entry,
              observer,
              rootDir,
              mode,
              outcome,
              worker ? "sealed" : "",
              bundledNativeAsset,
              emittedChunksPath,
            ],
            {
              cwd: relocatedRoot,
              encoding: "utf8",
              timeout: 30_000,
              env: {
                PATH: process.env.PATH,
                SystemRoot: process.env.SystemRoot,
                WINDIR: process.env.WINDIR,
                HOME: temporaryRoot,
                USERPROFILE: temporaryRoot,
                TMPDIR: temporaryRoot,
                TMP: temporaryRoot,
                TEMP: temporaryRoot,
                ...override,
              },
            },
          );
          expect(result.error, `${name}\n${result.stdout}\n${result.stderr}`).toBeNull();
        };
        // Join every caller before removing its dependency tree, even after a failure.
        const join = async (probes: Promise<void>[]) => {
          const results = await Promise.allSettled(probes);
          const errors = results.flatMap((result) =>
            result.status === "rejected" ? [result.reason] : [],
          );
          if (errors.length) {
            throw new AggregateError(errors, "fs-safe package probes failed");
          }
        };
        if (worker) {
          // Darwin workers require their bundled addon; other hosts retain the fallback.
          const mode = bundledNativeAsset ? "require" : "off";
          const outcome = bundledNativeAsset ? "native" : "fallback";
          await join([
            probe("default", mode, outcome),
            ...["FS_SAFE_NATIVE_MODE", "OPENCLAW_FS_SAFE_NATIVE_MODE"].map((key) =>
              probe(key, mode, outcome, { [key]: "require" }),
            ),
          ]);
        } else {
          await join([
            ...["FS_SAFE_NATIVE_MODE", "OPENCLAW_FS_SAFE_NATIVE_MODE"].map((key) =>
              probe(key, "require", "native", { [key]: "require" }),
            ),
            probe("shared-config", "configured", "native", { FS_SAFE_NATIVE_MODE: "off" }),
            probe("default", "auto", "native"),
          ]);
          for (const nativePackage of nativePackages) {
            fs.rmSync(path.join(relocatedRoot, path.relative(sourceRoot, nativePackage.root)), {
              recursive: true,
            });
          }
          await join([
            probe("missing", "require", "missing", { FS_SAFE_NATIVE_MODE: "require" }),
            ...["off", "auto"].map((mode) =>
              probe(mode, mode, "fallback", { FS_SAFE_NATIVE_MODE: mode }),
            ),
          ]);
        }
      } finally {
        for (const bundle of bundles) {
          await bundle[Symbol.asyncDispose]();
        }
      }
    },
  );

  it.each(
    ["runtime", "declarations", ...workerBuildTargets.map(([target]) => target)].flatMap((target) =>
      [false, true].map((verbose) => ({ target, verbose })),
    ),
  )(
    "preserves dependency package boundaries for $target (verbose=$verbose)",
    async ({ target, verbose }) => {
      vi.stubEnv("OPENCLAW_BUILD_VERBOSE", verbose ? "1" : "0");
      const root = fs.realpathSync(createTempDir("openclaw-tsdown-dependencies-"));
      const declarations = target === "declarations";
      const bundleAll = workerBuildTargets.some(([name]) => name === target);
      const selected = bundleAll
        ? findWorkerBuildConfig(target)
        : configs.find(
            (entry) =>
              entry.name ===
              (declarations ? TSDOWN_UNIFIED_DTS_CONFIG_GROUPS[0] : TSDOWN_UNIFIED_CONFIG_GROUP),
          );
      expect(selected).toBeDefined();
      const packages = [
        "@anthropic-ai/vertex-sdk",
        "@slack/bolt",
        "@slack/web-api",
        "@discordjs/voice",
        "@lancedb/lancedb",
        "@larksuiteoapi/node-sdk",
        "@matrix-org/matrix-sdk-crypto-nodejs",
        "@openclaw/ai",
        "@openclaw/crabline",
        "@openclaw/fs-safe",
        "@vitest/expect",
        "jimp",
        "matrix-js-sdk",
        "prism-media",
        "typescript",
        "vitest",
        "zod",
        ...Object.keys(
          JSON.parse(fs.readFileSync("extensions/memory-lancedb/package.json", "utf8"))
            .optionalDependencies,
        ),
      ];
      // No manifest dependencies: only phantom/transitive copies are resolvable.
      // Automatic manifest externalization must not hide a missing build boundary.
      fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
      const specifiers: string[] = [];
      const expectedImports: string[] = [];
      for (const name of packages) {
        for (const packageName of [name, `${name}-extra`]) {
          const packageRoot = path.join(root, "node_modules", packageName);
          fs.mkdirSync(packageRoot, { recursive: true });
          fs.writeFileSync(
            path.join(packageRoot, "package.json"),
            JSON.stringify({
              name: packageName,
              version: "1.0.0",
              type: "module",
              exports: {
                ".": { types: "./index.d.ts", default: "./index.js" },
                "./subpath": { types: "./index.d.ts", default: "./index.js" },
              },
            }),
          );
          fs.writeFileSync(
            path.join(packageRoot, "index.js"),
            "export const identity = import.meta.url;\n",
          );
          fs.writeFileSync(
            path.join(packageRoot, "index.d.ts"),
            "export interface Identity { value: string }\n",
          );
          const imports = [packageName, `${packageName}/subpath`];
          specifiers.push(...imports);
          if (
            !bundleAll &&
            packageName === name &&
            name !== "@lancedb/lancedb" &&
            name !== "@openclaw/crabline" &&
            (name !== "zod" || declarations)
          ) {
            expectedImports.push(...imports);
          }
        }
      }
      const entry = path.join(root, declarations ? "entry.d.ts" : "entry.ts");
      fs.writeFileSync(
        entry,
        specifiers
          .map(
            (specifier, index) =>
              `export { ${declarations ? "type Identity" : "identity"} as value${index} } from ${JSON.stringify(specifier)};`,
          )
          .join("\n"),
      );
      if (declarations) {
        materializeNativeCompiler(root);
        fs.writeFileSync(
          path.join(root, "tsconfig.json"),
          JSON.stringify({
            compilerOptions: {
              module: "NodeNext",
              target: "ES2023",
              types: [],
              // The fixture checks bundling of authored declarations, not their type surface.
              skipLibCheck: true,
            },
            files: ["entry.d.ts"],
          }),
        );
      }
      const { bundles } = await build({
        ...selected,
        config: false,
        cwd: root,
        entry: bundleAll ? { "worker/entry": entry } : [entry],
        outDir: path.join(root, "dist"),
        tsconfig: declarations ? path.join(root, "tsconfig.json") : false,
        dts: declarations ? { emitDtsOnly: true } : false,
        logLevel: "silent",
      });
      try {
        const imports = bundles.flatMap((bundle) =>
          bundle.chunks.flatMap((chunk) => (chunk.type === "chunk" ? chunk.imports : [])),
        );
        expect(imports.filter((specifier) => !isBuiltin(specifier)).toSorted()).toEqual(
          expectedImports.toSorted(),
        );
      } finally {
        for (const bundle of bundles) {
          await bundle[Symbol.asyncDispose]();
        }
      }
    },
  );

  it("gives every standalone declaration caller one canonical package config", () => {
    for (const packageName of [
      "gateway-client",
      "gateway-protocol",
      "sdk",
      "retry",
      "normalization-core",
      "model-catalog-core",
      "net-policy",
      "media-understanding-common",
      "media-generation-core",
      "media-core",
      "acp-core",
    ]) {
      const manifest = JSON.parse(
        fs.readFileSync(`packages/${packageName}/package.json`, "utf8"),
      ) as { scripts: { build: string }; exports: Record<string, { import: string }> };
      expect(manifest.scripts.build).toContain(`build-workspace-package.mts ${packageName}`);
      const selected = configs.filter((config) => config.outDir === `packages/${packageName}/dist`);
      expect(selected, packageName).toHaveLength(1);
      const sources = Object.values(selected[0]!.entry ?? {});
      for (const entry of Object.values(manifest.exports)) {
        expect(sources).toContain(
          entry.import.replace("./dist/", `packages/${packageName}/src/`).replace(/\.mjs$/u, ".ts"),
        );
      }
      if (packageName === "acp-core") {
        expect(sources).toContain("packages/acp-core/src/error-format.ts");
      }
    }
  });

  it.each([SERVICE_RELAY_ENTRY, HOOK_RELAY_ENTRY])(
    "omits unused fs-safe and proc-safe imports from %s",
    async (entry) => {
      const { bare } = await buildRelayImports(entry);
      expect(bare.filter((id) => /^@openclaw\/(?:fs-safe|proc-safe)\//u.test(id))).toEqual([]);
    },
  );

  it("preserves relay imports with live bindings and third-party side effects", async () => {
    const require = createRequire(import.meta.url);
    for (const dependency of ["@openclaw/fs-safe", "@openclaw/proc-safe"]) {
      expect(require(`${dependency}/package.json`)).toMatchObject({ sideEffects: false });
    }
    const root = fs.realpathSync(createTempDir("openclaw-relay-imports-"));
    fs.symlinkSync(fs.realpathSync("node_modules"), path.join(root, "node_modules"), "dir");
    const entry = path.join(root, "relay.ts");
    fs.writeFileSync(
      entry,
      'import "dotenv/config";\nimport "@openclaw/ai/internal/runtime";\nimport "@openclaw/fs-safe/walk";\nexport { readProcessIdentity } from "@openclaw/proc-safe/identity";\n',
    );
    const { bare, all } = await buildRelayImports(SERVICE_RELAY_ENTRY, entry);
    expect(bare.toSorted()).toEqual(["@openclaw/ai/internal/runtime", "dotenv/config"]);
    expect(all).toContain("@openclaw/proc-safe/identity");
  });

  it("keeps excluded plugins out of the unified graph without dropping host helpers", () => {
    const runtime = configs.find((entry) => entry.name === TSDOWN_UNIFIED_CONFIG_GROUP);
    const entries = runtime?.entry as Record<string, string>;
    const excluded = collectRootPackageExcludedExtensionDirs();
    expect(
      Object.keys(entries).filter(
        (name) => name.startsWith("extensions/") && excluded.has(name.split("/")[1]!),
      ),
    ).toEqual([]);
    expect(entries["plugin-sdk/codex-mcp-projection"]).toBe(
      "src/plugin-sdk/codex-mcp-projection.ts",
    );
    expect(entries["plugin-sdk/codex-session-transcript-runtime"]).toBe(
      "src/plugin-sdk/codex-session-transcript-runtime.ts",
    );
    expect(entries["plugins/public-surface-runtime"]).toBe("src/plugins/public-surface-runtime.ts");
    expect(Object.values(entries)).toEqual(
      expect.arrayContaining([
        "extensions/vault/vault-secret-id.js",
        "extensions/vault/vault-secret-ref-resolver.js",
      ]),
    );
  });

  it("emits every public declaration without private runtime roots", () => {
    const declarationSources = TSDOWN_UNIFIED_DTS_CONFIG_GROUPS.flatMap((name) => {
      const declarationConfig = configs.find((entry) => entry.name === name);
      const dts = declarationConfig?.dts;
      if (!dts || typeof dts !== "object" || !Array.isArray(dts.entry)) {
        return [];
      }
      return dts.entry;
    });

    expect(declarationSources).toEqual(
      expect.arrayContaining([
        "src/index.ts",
        ...publicPluginSdkEntrypoints.map((entry) => `src/plugin-sdk/${entry}.ts`),
        "extensions/anthropic/api.ts",
        "extensions/anthropic/contract-api.ts",
        "extensions/memory-core/api.ts",
        "extensions/memory-core/runtime-api.ts",
      ]),
    );
    expect(
      declarationSources.filter(
        (source) => source.startsWith("src/") && !source.startsWith("src/plugin-sdk/"),
      ),
    ).toEqual(["src/index.ts", "src/runtime-artifacts.ts"]);
    expect(
      declarationSources.filter((source) => source.startsWith("extensions/anthropic/")).toSorted(),
    ).toEqual(["extensions/anthropic/api.ts", "extensions/anthropic/contract-api.ts"]);
    expect(declarationSources.every((source) => /\.[cm]?tsx?$/u.test(source))).toBe(true);
    expect(new Set(declarationSources).size).toBe(declarationSources.length);
  });

  it("keeps public SDK types canonical without emitting private runtime declarations", () => {
    const declarationSources = TSDOWN_PLUGIN_SDK_DTS_CONFIG_GROUPS.flatMap((name) => {
      const dts = configs.find((entry) => entry.name === name)?.dts;
      return dts && typeof dts === "object" && Array.isArray(dts.entry) ? dts.entry : [];
    });
    const publicSources = publicPluginSdkEntrypoints.map((entry) => `src/plugin-sdk/${entry}.ts`);
    expect(declarationSources.toSorted()).toEqual(publicSources.toSorted());
    const runtime = configs.find((entry) => entry.name === TSDOWN_UNIFIED_CONFIG_GROUP);
    expect(runtime?.entry).toHaveProperty(
      "plugin-sdk/tts-runtime",
      "src/plugin-sdk/tts-runtime.ts",
    );
  });

  it("builds self-contained worker deploy executables with every dependency bundled", () => {
    const workerConfigs = Object.fromEntries(
      workerBuildTargets.map(([target, entry, source]) => {
        const config = findWorkerBuildConfig(target);
        expect(config?.entry).toEqual({
          [entry]: source,
          ...(target === "worker"
            ? {
                "worker/worker-chunk-highlight": path.resolve(
                  "node_modules/highlight.js/lib/index.js",
                ),
                "worker/worker-chunk-fs-safe-watch-io": path.resolve(
                  "node_modules/@openclaw/fs-safe/dist/watch-io-worker.js",
                ),
              }
            : {}),
        });
        return [target, config] as const;
      }),
    );
    const {
      worker: workerConfig,
      receiver: receiverConfig,
      "service-relay": relayConfig,
      "service-group-anchor": anchorConfig,
    } = workerConfigs;
    const packageVersion = (
      JSON.parse(fs.readFileSync("package.json", "utf8")) as {
        version: string;
      }
    ).version;
    expect(workerConfig?.define).toEqual({
      WORKER_DEPLOY_BUILD: "true",
      SEALED_RUNTIME_BUILD: "true",
      WORKER_DEPLOY_VERSION: JSON.stringify(packageVersion),
    });
    expect(workerConfig?.alias).toMatchObject({
      bufferutil: WORKER_DEPLOY_OPTIONAL_NATIVE_MODULE_ID,
      "chromium-bidi/lib/cjs/bidiMapper/BidiMapper": WORKER_DEPLOY_OPTIONAL_NATIVE_MODULE_ID,
      "chromium-bidi/lib/cjs/cdp/CdpConnection": WORKER_DEPLOY_OPTIONAL_NATIVE_MODULE_ID,
      "electron/index.js": WORKER_DEPLOY_OPTIONAL_NATIVE_MODULE_ID,
      fsevents: WORKER_DEPLOY_OPTIONAL_NATIVE_MODULE_ID,
      kerberos: WORKER_DEPLOY_OPTIONAL_NATIVE_MODULE_ID,
      "utf-8-validate": WORKER_DEPLOY_OPTIONAL_NATIVE_MODULE_ID,
    });
    expect(workerConfig?.outDir).toBe("dist");
    expect(workerConfig?.shims).toBe(true);
    expect(workerConfig?.plugins).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "openclaw:worker-deploy" })]),
    );
    expect(workerConfig?.outputOptions).toMatchObject({
      codeSplitting: expect.any(Object),
      strictExecutionOrder: true,
      chunkFileNames: "worker/worker-chunk-[hash].mjs",
      assetFileNames: "worker/[name][extname]",
    });
    expect(receiverConfig?.define).toBeUndefined();
    for (const config of [relayConfig, anchorConfig]) {
      expect(config?.define).toEqual({
        WORKER_DEPLOY_BUILD: "true",
        SEALED_RUNTIME_BUILD: "true",
      });
    }
    for (const config of [receiverConfig, relayConfig, anchorConfig]) {
      expect(config?.alias).toBeUndefined();
      expect(config?.plugins).toEqual([
        expect.objectContaining({ name: "openclaw:empty-runtime-chunks" }),
        expect.objectContaining({ name: "openclaw:standalone-source-module-urls" }),
      ]);
      expect(config?.outputOptions).toEqual({ codeSplitting: false });
    }

    const context = {
      format: "es",
      options: {},
      pkgType: "module",
    } as Parameters<OutExtensions>[0];
    for (const config of Object.values(workerConfigs)) {
      expect(config?.dts).toBe(false);
      expect(config?.outDir).toBe("dist");
      expect(config?.shims).toBe(true);
      expect(config?.deps?.onlyBundle).toBe(false);
      expect(config?.deps?.alwaysBundle).toBeTypeOf("function");
      const alwaysBundle = config?.deps?.alwaysBundle;
      if (typeof alwaysBundle !== "function") {
        throw new Error("worker deploy config must define dependency bundling");
      }
      expect(alwaysBundle("json5", undefined)).toBe(true);
      expect(config?.platform).toBe("node");
      expect(config?.outExtensions?.(context)).toEqual({ js: ".mjs", dts: ".d.ts" });
    }
  });

  it("keeps node package artifacts on the declared js and dts extensions", () => {
    const nodePackageConfigs = configs.filter(
      (entry) => entry.fixedExtension === false && !isWorkerBuildConfig(entry),
    );
    expect(nodePackageConfigs).not.toHaveLength(0);

    const context = {
      format: "es",
      options: {},
      pkgType: "module",
    } as Parameters<OutExtensions>[0];

    for (const entry of nodePackageConfigs) {
      expect(entry.outExtensions?.(context)).toEqual({ js: ".js", dts: ".d.ts" });
    }
  });
});
