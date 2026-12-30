import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  collectRuntimeProcessManifestEntries,
  compileDynamicConsumerEdges,
} from "../../config/knip-dynamic-consumers.mjs";
import allExportsKnipConfig from "../../config/knip.all-exports.config.ts";
import knipConfig from "../../config/knip.config.ts";
import scriptExportsKnipConfig from "../../config/knip.scripts-exports.config.ts";
import {
  checkExportScan,
  parseKnipCompactUnusedExportsResult,
} from "../../scripts/check-deadcode-exports.mts";
import { readUpdateCompatibilityInventory } from "../../scripts/lib/update-compat-chunks.mts";
import { vitestWorkerBuildEntries } from "../../scripts/lib/vitest-worker-build-entries.mts";
import { vitestWorkerDeclarationEntries } from "../../scripts/lib/vitest-worker-declarations.mts";
import * as directoryWalk from "../../src/infra/directory-walk.ts";
import {
  runtimeProcessDeployManifest,
  runtimeProcessScriptEntrypoints,
  runtimeProcessToolingEntrypoints,
} from "../../src/infra/runtime-process-manifest.ts";

const fullRootWorkspace = allExportsKnipConfig.workspaces["."];
const fullExtensionWorkspace = allExportsKnipConfig.workspaces["extensions/*"];
const fullUiWorkspace = allExportsKnipConfig.workspaces.ui;
const scriptRootWorkspace = scriptExportsKnipConfig.workspaces["."];
if (!fullRootWorkspace || !fullExtensionWorkspace || !fullUiWorkspace || !scriptRootWorkspace) {
  throw new Error("deadcode Knip configs must define root, extension, and UI workspaces");
}

function expectEntries(entries: readonly string[], required: string[]) {
  expect(entries).toEqual(expect.arrayContaining(required));
}
function replaceFixture(source: string, from: string, to: string) {
  expect(source).toContain(from);
  const replaced = source.replace(from, to);
  expect(replaced).not.toBe(source);
  return replaced;
}
function createDynamicConsumerCompiler() {
  const readFileSync = fs.readFileSync.bind(fs);
  const readFile = vi.spyOn(fs, "readFileSync");
  return (overrides: ReadonlyMap<string, string> = new Map()) => {
    readFile.mockImplementation(
      (file, options) => overrides.get(path.resolve(String(file))) ?? readFileSync(file, options),
    );
    return knipConfig.compilers.mjs("// dynamic consumers", "config/knip-dynamic-consumers.mjs");
  };
}
const isEntry = (entries: readonly string[], file: string) =>
  entries.some((entry) => path.matchesGlob(file, entry.replace(/!$/u, "")));
afterEach(() => vi.restoreAllMocks());

describe("check-deadcode-exports", () => {
  it("models the renderer and path-selected native compiler as executable roots", () => {
    expect(knipConfig.workspaces).toHaveProperty(
      "packages/mermaid-renderer.entry",
      expect.arrayContaining(["src/renderer.ts!", "src/native.ts!", "src/pele.min.ts!"]),
    );
  });

  it("models the PostgreSQL broker fixture only when both consumers exist", () => {
    const compile = createDynamicConsumerCompiler();
    expect(compile()).toContain(
      'import { createSqliteWorkerBackend as __dynamicPgPool_0 } from "../scripts/perf/pg-pool-broker.fixture.mts";',
    );
    for (const [file, from, to] of [
      [
        "scripts/perf/pg-pool-lifecycle.mts",
        'moduleUrl: new URL("./pg-pool-broker.fixture.mts", self),',
        "",
      ],
      ["src/infra/sqlite-store.worker.ts", '"createSqliteWorkerBackend"', '""'],
    ] as const) {
      const removed = replaceFixture(fs.readFileSync(file, "utf8"), from, to);
      expect(compile(new Map([[path.resolve(file), removed]]))).not.toContain(
        "pg-pool-broker.fixture.mts",
      );
    }
  });

  it("models the native system inspector from its generated child import", () => {
    const consumer = path.resolve("scripts/e2e/lib/upgrade-survivor/native-systemd.mjs");
    const source = fs.readFileSync(consumer, "utf8");
    const compile = createDynamicConsumerCompiler();
    const edge =
      /import \{ inspectNativeSystemState as __dynamic\d+_0 \} from "\.\.\/scripts\/e2e\/lib\/upgrade-survivor\/native-systemd-contract\.mjs";/u;
    expect(compile()).toMatch(edge);
    for (const removed of [
      replaceFixture(source, "import { inspectNativeSystemState } from ", ""),
      replaceFixture(
        source,
        'path.join(inspectorRoot, "e2e/lib/upgrade-survivor/native-systemd-contract.mjs")',
        'path.join(inspectorRoot, "e2e/lib/upgrade-survivor/other-contract.mjs")',
      ),
      replaceFixture(
        source,
        'fs.copyFileSync(path.resolve(harness, "../../..", relative), destination);',
        "",
      ),
    ]) {
      expect(compile(new Map([[consumer, removed]]))).not.toMatch(edge);
    }
  });

  it("models both compiled subprocess registries as workspace-relative full-tree roots", () => {
    const buildSources = Object.values(vitestWorkerBuildEntries).map((source) =>
      path.relative(".", source).replaceAll("\\", "/"),
    );
    const declarationSources = Object.values(vitestWorkerDeclarationEntries);
    for (const [workspace, settings] of Object.entries(allExportsKnipConfig.workspaces)) {
      expect(
        settings.entry.filter((entry) => entry.replaceAll("\\", "/").startsWith("../")),
        workspace,
      ).toEqual([]);
      const prefix = workspace === "." ? "" : `${workspace}/`;
      for (const source of [...buildSources, ...declarationSources]) {
        if (source.startsWith(prefix)) {
          expect(settings.entry, `${workspace}: ${source}`).toContain(
            `${source.slice(prefix.length)}!`,
          );
        }
      }
    }
  });

  it("includes every sealed worker build entry in the production scan", () => {
    const entries = knipConfig.workspaces["."].entry;
    for (const { source } of Object.values(runtimeProcessDeployManifest)) {
      expect(entries.includes(`${source}!`), source).toBe(true);
    }
  });

  it("derives generated script and tooling roots from the runtime manifest", () => {
    expectEntries(knipConfig.workspaces["."].entry, [
      "scripts/generate-kysely-types.mts!",
      "scripts/generate-npm-package-lock.worker.mts!",
      "scripts/lib/fs-safe-npm-cli-preload.entry.mjs!",
      "scripts/lib/package-cli-node-probe.entry.mjs!",
      "scripts/lib/package-cli-node-probe.generated.mjs!",
      "scripts/lib/test-selector-source-facts.worker.mts!",
      "src/infra/daemon-runtime-probe.entry.ts!",
      "src/infra/node-runtime-probe.entry.ts!",
    ]);
    expect(knipConfig.workspaces["."].entry).not.toContain(
      "src/gateway/worker-environments/workspace-quiescence-scripts.ts!",
    );
    expect(knipConfig.workspaces["."].entry).not.toContain(
      "src/infra/update-managed-service-handoff.ts!",
    );

    const { packageCliNodeProbe: _packageCliNodeProbe, ...withoutPackageCliNodeProbe } =
      runtimeProcessScriptEntrypoints;
    const withoutScriptDeclaration = collectRuntimeProcessManifestEntries(
      withoutPackageCliNodeProbe,
      runtimeProcessToolingEntrypoints,
    );
    expect(withoutScriptDeclaration).not.toContain("scripts/lib/package-cli-node-probe.entry.mjs");
    expect(withoutScriptDeclaration).not.toContain(
      "scripts/lib/package-cli-node-probe.generated.mjs",
    );
    expect(withoutScriptDeclaration).toContain("src/infra/node-runtime-probe.entry.ts");
    const withoutGeneratedBinding = compileDynamicConsumerEdges(
      "// dynamic consumers",
      "config/knip-dynamic-consumers.mjs",
      withoutPackageCliNodeProbe,
    );
    expect(withoutGeneratedBinding).not.toContain("PACKAGE_CLI_NODE_PROBE_SOURCE");
    expect(withoutGeneratedBinding).toContain("NODE_RUNTIME_PROBE_SOURCE");

    const { npmPackageLock: _npmPackageLock, ...withoutNpmPackageLock } =
      runtimeProcessToolingEntrypoints;
    const withoutToolingDeclaration = collectRuntimeProcessManifestEntries(
      runtimeProcessScriptEntrypoints,
      withoutNpmPackageLock,
    );
    expect(withoutToolingDeclaration).not.toContain("scripts/generate-npm-package-lock.worker.mts");
    expect(withoutToolingDeclaration).toContain(
      "scripts/lib/test-selector-source-facts.worker.mts",
    );
  });

  it("projects the session test consumers", () => {
    const edges = compileDynamicConsumerEdges("", "config/knip-dynamic-consumers.mjs").split("\n");
    const projection = edges.find((edge) => edge.includes("session-projection-work.js"));
    expect(projection).toContain("yieldSessionListBackgroundWork as ");
    const backfill = edges.find((edge) => edge.includes("session-row-transcript-backfill.js"));
    expect(backfill).toContain("backfillSessionRowTranscriptFields as ");
    expectEntries(knipConfig.workspaces["."].entry, ["scripts/bench-control-ui-http-auth.mts!"]);
  });

  it("projects the outbound lazy runtime consumers", () => {
    const edges = compileDynamicConsumerEdges("", "config/knip-dynamic-consumers.mjs").split("\n");
    const gateway = edges.find((edge) => edge.includes("message.gateway.runtime.js"));
    expect(gateway).toContain("callGatewayLeastPrivilege as ");
    expect(gateway).toContain("isGatewayTransportError as ");
    expect(gateway).toContain("randomIdempotencyKey as ");
    expect(gateway).not.toContain("callGateway as ");
  });

  it("keeps the script unused-export scan scoped to real executable roots", () => {
    expectEntries(
      scriptRootWorkspace.entry,
      `.agents/skills/**/scripts/**/*.{js,mjs,cjs,ts,mts,cts}!
.github/actions/setup-node-env/dependency-fingerprint.mjs! apps/android/scripts/build-release-artifacts.ts!
security/opengrep/check-rule-metadata.mjs! skills/create-template/scripts/inventory.mjs!
skills/meme-maker/scripts/meme.mjs!
scripts/check-openclaw-package-tarball.mts! scripts/crabbox-wrapper.mjs! scripts/crabbox-wrapper.mts!
scripts/lib/vitest-resource-reporter.mts! scripts/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts}!
test/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts}! src/plugin-sdk/api-baseline.ts!`.split(/\s+/u),
    );
    expect(scriptRootWorkspace.entry).not.toContain("scripts/**/*.{js,mjs,cjs,ts,mts,cts}!");
    const sourceTestConsumers = [
      "src/scripts/docs-link-audit.test.ts!",
      "src/scripts/ci-changed-scope.contract-fixtures.test.ts!",
      "src/scripts/ci-changed-scope.control-ui.test.ts!",
      "src/scripts/ci-changed-scope.git-owner.test.ts!",
      "src/scripts/ci-changed-scope.native-i18n.test.ts!",
      "src/scripts/ci-changed-scope.test.ts!",
      "src/scripts/ci-changed-scope.windows.test.ts!",
      "src/scripts/ci-ios-screenshot-scope.test.ts!",
      "src/plugins/prune-docker-plugin-dist.test.ts!",
      "src/infra/package-update-activation-lifetime.test.ts!",
    ];
    expectEntries(scriptRootWorkspace.entry, sourceTestConsumers);
    expectEntries(scriptRootWorkspace.project, sourceTestConsumers);
    const bootstrapConsumers = [
      "src/gateway/worker-environments/node-bootstrap-artifact.ts!",
      "src/gateway/worker-environments/node-bootstrap-runtime-chunks.ts!",
    ];
    expectEntries(scriptRootWorkspace.entry, bootstrapConsumers);
    expectEntries(scriptRootWorkspace.project, bootstrapConsumers);
    expect(scriptRootWorkspace.entry).not.toContain("src/**/*.test.ts!");
    expect(
      scriptExportsKnipConfig.ignoreIssues["scripts/lib/vitest-resource-reporter.mts"],
    ).toEqual(["exports"]);
    expect(scriptExportsKnipConfig.ignoreIssues).toHaveProperty("src/**");
    expect(scriptExportsKnipConfig.ignoreIssues).toHaveProperty(
      "scripts/e2e/lib/bundled-plugin-install-uninstall/runtime-smoke.mjs",
    );
    expect(scriptRootWorkspace.vitest).toEqual({
      config: [
        "scripts/control-ui-parity/vitest.config.ts",
        "scripts/control-ui-retention/vitest.config.ts",
      ],
    });
    expect(knipConfig.workspaces["."].vitest).toEqual({
      config: [
        "vitest.config.{js,mjs,ts,cjs,mts,cts}",
        "vitest.{workspace,projects}.{js,mjs,ts,cjs,mts,cts,json}",
        "scripts/control-ui-parity/vitest.config.ts",
        "scripts/control-ui-retention/vitest.config.ts",
        "test/vitest.codex-worker-authority.config.ts",
      ],
    });
  });

  it("models the installer's computed Git reinstall import", () => {
    const file = "scripts/install.sh";
    const source = fs.readFileSync(file, "utf8");
    const compile = knipConfig.compilers.sh;
    expect(knipConfig.workspaces["."].entry).toContain("scripts/install.sh!");
    expect(compile(source, file)).toBe(
      'import { prepareGitReinstall } from "../src/update/git-reinstall.ts";',
    );
    for (const binding of [
      'entry="src/update/git-reinstall.ts"',
      'const { prepareGitReinstall } = await import("./" + helper);',
    ]) {
      expect(compile(replaceFixture(source, binding, ""), file)).toBe("");
    }
  });

  it.each([
    ["sh", "scripts/e2e/lib/upgrade-survivor/run.sh", "readPostCoreSnapshot", "./diagnostics.mjs"],
    [
      "yml",
      ".github/workflows/full-release-validation.yml",
      "resolveReleaseContextIdentity",
      "../../scripts/lib/release-context.mjs",
    ],
    [
      "yml",
      ".github/workflows/full-release-validation.yml",
      "resolveReleaseQualificationScope",
      "../../scripts/full-release-validation-policy.mjs",
    ],
    [
      "yml",
      ".github/workflows/openclaw-release-publish.yml",
      "prefetchPreparedPlugins",
      "../../scripts/openclaw-release-ready.mjs",
    ],
    [
      "yml",
      ".github/workflows/openclaw-stable-main-closeout.yml",
      "verifyReleaseEvidenceChecksum",
      "../../scripts/lib/stable-release-closeout.mjs",
    ],
    [
      "yml",
      ".github/workflows/openclaw-stable-main-closeout.yml",
      "verifyStablePublishRecovery",
      "../../scripts/lib/stable-publish-recovery.mjs",
    ],
  ] as const)("models %s inline imports from %s", (kind, file, symbol, importedFrom) => {
    const source = fs.readFileSync(file, "utf8");
    const compile = knipConfig.compilers[kind];
    for (const workspace of [knipConfig.workspaces["."], fullRootWorkspace, scriptRootWorkspace]) {
      expect(workspace.entry).toContain(`${file}!`);
    }
    expect(compile(source, file)).toContain(`import { ${symbol} } from "${importedFrom}";`);
    const remaining = compile(
      source.replace(new RegExp(`^\\s*(?:import|const) \\{ ${symbol} \\}[^\\n]+\\n`, "mu"), ""),
      file,
    );
    expect(remaining).not.toContain(symbol);
    if (kind === "sh") {
      expect(remaining).toContain('from "../../../lib/release-version.mjs";');
    }
    expect(compile(source, path.join(path.dirname(file), `other.${kind}`))).toBe("");
  });

  it("ignores full validation imports from an unrelated checkout", () => {
    const file = ".github/workflows/full-release-validation.yml";
    const source = replaceFixture(
      fs.readFileSync(file, "utf8"),
      "./workflow/scripts/full-release-validation-policy.mjs",
      "./other/scripts/full-release-validation-policy.mjs",
    );
    expect(knipConfig.compilers.yml(source, file)).not.toContain(
      "resolveReleaseQualificationScope",
    );
  });

  it("models the workflow planner without retaining removed consumers", () => {
    const file = ".github/workflows/plugin-prerelease.yml";
    const source = fs.readFileSync(file, "utf8");
    const compile = knipConfig.compilers.yml;
    const compiled = compile(source, file);
    expect(compiled).toContain('"../../scripts/lib/plugin-prerelease-test-plan.mts"');
    expect(compiled).toContain("planner.resolvePluginPrereleaseExtensionRuntimes");
    const withoutConsumer = replaceFixture(
      source,
      `            if (typeof planner.resolvePluginPrereleaseExtensionRuntimes === "function") {
              resolveExtensionRuntimes = planner.resolvePluginPrereleaseExtensionRuntimes;
            }`,
      "",
    );
    const remaining = compile(withoutConsumer, file);
    expect(remaining).not.toContain("resolvePluginPrereleaseExtensionRuntimes");
    expect(remaining).toContain("planner.assertPluginPrereleaseTestPlanComplete");
    expect(
      compile(
        replaceFixture(source, 'targetPlanPath("plugin-prerelease-test-plan")', '"other"'),
        file,
      ),
    ).not.toContain("plugin-prerelease-test-plan.mts");
  });

  it("models named Solid lazy consumers in every UI loader without retaining a deleted loader", () => {
    const sources: Record<string, string> = {
      "settings-sidebar-lazy.tsx": `import { lazy } from "solid-js";
const SettingsSidebar = lazy(() => import("./settings-sidebar-shell.tsx"), {
  export: "ShellSettingsSidebar",
});`,
      "chat-message-bubble-view.tsx": `import { lazy } from "solid-js";
const Notice = lazy(() => import("./chat-read-aloud-status.tsx"), {
  export: "RecordingApiKeyNotice",
});`,
      "chat-message-bubble-view.test.tsx": `import { lazy } from "solid-js";
lazy(() => import("./test-only.tsx"), { export: "TestOnly" });`,
    };
    const dirs: Record<string, string> = {
      "settings-sidebar-lazy.tsx": path.resolve("ui/src/components"),
      "chat-message-bubble-view.tsx": path.resolve("ui/src/pages/chat/components"),
      "chat-message-bubble-view.test.tsx": path.resolve("ui/src/pages/chat/components"),
    };
    vi.spyOn(directoryWalk, "listDirectoryTreeStrictSync").mockReturnValue(
      Object.keys(sources).map((name) => ({
        relativePath: path.relative(path.resolve("ui/src"), path.join(dirs[name]!, name)),
        dirent: { name, isFile: () => true },
      })) as never,
    );
    const read = vi
      .spyOn(fs, "readFileSync")
      .mockImplementation(((file: string) => sources[path.basename(file)] ?? "") as never);
    const compile = knipConfig.compilers.mjs;
    const compiled = compile("// config", "config/knip-vite-consumers.mjs");
    expect(compiled).toContain(
      'import { ShellSettingsSidebar as __solidLazy0 } from "../ui/src/components/settings-sidebar-shell.tsx";',
    );
    expect(compiled).toContain(
      'from "../ui/src/pages/chat/components/chat-read-aloud-status.tsx";',
    );
    expect(compiled).toContain("import { RecordingApiKeyNotice as __solidLazy");
    expect(compiled).not.toContain("TestOnly");
    read.mockImplementation((() => "const SettingsSidebar = null;") as never);
    expect(compile("// config", "config/knip-vite-consumers.mjs")).not.toContain(
      "ShellSettingsSidebar",
    );
  });

  it("models shared Solid preload consumers without retaining removed or shadowed reads", () => {
    const sharedSource = `import { lazy } from "solid-js";
export const Renderer = lazy(async () => {
  const [ready, renderer, unused] = await Promise.all([
    prepare(), import("./views.tsx"), import("./unused.tsx"),
  ]);
  return renderer;
}, { export: "View" });
const Pane = lazy(Renderer.preload, { export: "Pane" });
async function prepareMenu() {
  const renderer = await Renderer.preload();
  renderer.createWork();
}
function shadowed(Renderer) {
  return lazy(Renderer.preload, { export: "Shadowed" });
}
void prepareMenu();`;
    const sources: Record<string, string> = {
      "shared.tsx": sharedSource,
      "consumer.ts": `import { Renderer as Shared } from "./shared.tsx";
Shared.preload().then(({ Identity, Unused }) => Identity.preload());
Shared.preload().then(({ Replaced }) => { Replaced = replacement; Replaced(); });
async function mutations() {
  const renderer = await Shared.preload();
  renderer.WriteOnly = replacement;
  renderer.Compound += 1;
  ({ value: renderer.PatternWrite } = replacement);
  [renderer.ArrayWrite] = values;
  ({ nested: { value: renderer.DeepWrite } } = replacement);
  ({ [renderer.ReadKey]: target } = replacement);
  renderer[renderer.IndexRead] = replacement;
  [renderer.DefaultWrite = renderer.DefaultRead] = values;
  delete renderer.Deleted;
  type Value = typeof renderer.TypeOnly;
}
void mutations();
function unrelated(lazy) {
  return lazy(Shared.preload, { export: "FakeLazy" });
}
type Loader = typeof Shared;
// Shared.preload().then(({ CommentOnly }) => CommentOnly());`,
    };
    vi.spyOn(directoryWalk, "listDirectoryTreeStrictSync").mockReturnValue(
      Object.keys(sources).map((name) => ({
        relativePath: path.join("components", name),
        dirent: { name, isFile: () => true },
      })) as never,
    );
    const read = vi
      .spyOn(fs, "readFileSync")
      .mockImplementation(((file: string) => sources[path.basename(file)] ?? "") as never);
    const compile = () => knipConfig.compilers.mjs("", "config/knip-vite-consumers.mjs");
    const compiled = compile();
    for (const name of [
      "View",
      "Pane",
      "createWork",
      "Identity",
      "Compound",
      "ReadKey",
      "IndexRead",
      "DefaultRead",
    ]) {
      expect(compiled).toContain(`import { ${name} as __solidLazy`);
    }
    expect(compiled).toContain('from "../ui/src/components/views.tsx";');
    for (const name of [
      "Unused",
      "Shadowed",
      "CommentOnly",
      "unused.tsx",
      "WriteOnly",
      "PatternWrite",
      "ArrayWrite",
      "DeepWrite",
      "DefaultWrite",
      "Deleted",
      "TypeOnly",
      "Replaced",
      "FakeLazy",
    ]) {
      expect(compiled).not.toContain(name);
    }
    const aliasedSource =
      sharedSource
        .replaceAll("Renderer", "Current")
        .replace("export const Current", "const Current") + "\nexport { Current as Renderer };";
    for (const shadow of [
      "",
      'const Renderer = lazy(() => import("./old.tsx"), { export: "LocalOnly" });',
    ]) {
      read.mockImplementation(((file: string) =>
        path.basename(file) === "shared.tsx"
          ? aliasedSource + "\n" + shadow
          : (sources[path.basename(file)] ?? "")) as never);
      expect(compile()).toMatch(
        /import \{ Identity as [^\n]+from "\.\.\/ui\/src\/components\/views\.tsx";/u,
      );
    }
    for (const options of [
      '{ export: "Stale", ...options }',
      '{ export: "Stale", [key]: value }',
      '{ export: "Stale", export: "View" }',
    ]) {
      read.mockImplementation(((file: string) =>
        path.basename(file) === "shared.tsx"
          ? sharedSource.replace('{ export: "View" }', options)
          : (sources[path.basename(file)] ?? "")) as never);
      expect(compile()).not.toContain("Stale as");
    }
    for (const source of [
      sharedSource.replace("async () =>", "async (Promise) =>"),
      sharedSource.replace("prepare(), import", "...prepare(), import"),
      sharedSource.replace("return renderer;", "if (ready) return unused; return renderer;"),
    ]) {
      read.mockImplementation(((file: string) =>
        path.basename(file) === "shared.tsx"
          ? source
          : (sources[path.basename(file)] ?? "")) as never);
      expect(compile()).not.toContain('from "../ui/src/components/views.tsx";');
    }
    read.mockImplementation(((file: string) =>
      (sources[path.basename(file)] ?? "").replace("Identity.preload()", "undefined")) as never);
    expect(compile()).not.toContain("Identity as");
    read.mockImplementation(((file: string) =>
      (sources[path.basename(file)] ?? "").replace("return renderer;", "return unused;")) as never);
    expect(compile()).not.toContain('from "../ui/src/components/views.tsx";');
  });

  it("models only Vite runner members consumed by the build", () => {
    const source = `const { module: routes, dependencies: routeDependencies } = await runnerImport<
  typeof import("./src/app-route-paths.ts")
>(routePath, options);
const offlineShell = { routes: routes.APP_ROUTE_PATHS };`;
    vi.spyOn(fs, "readFileSync").mockReturnValue(source);
    expect(knipConfig.workspaces["."].project).toContain("config/knip-vite-consumers.mjs!");
    const compile = knipConfig.compilers.mjs;
    const compiled = compile("// config", "config/knip-vite-consumers.mjs");
    expect(compiled).toContain(
      'import { APP_ROUTE_PATHS as __vite0_0 } from "../ui/src/app-route-paths.ts";',
    );
    expect(compiled).not.toContain("APP_ROUTE_OFFLINE_PREFIXES");
    expect(compile(source, "config/unrelated.mjs")).toBe(source);
  });

  it("models the script export consumed by Control UI chunking", () => {
    const compile = scriptExportsKnipConfig.compilers.mjs;
    expect(compile("", "config/knip-vite-consumers.mjs")).toContain(
      'import { MARKDOWN_MATH_CHUNK } from "../scripts/lib/control-ui-optional-assets.ts";',
    );
  });

  it("follows only live computed benchmark child launches", () => {
    const archivePath = path.resolve("scripts/perf/archive-worker-churn-measure.ts");
    const sessionCreatePath = path.resolve("scripts/perf/session-create-measure.ts");
    const archiveSource = fs.readFileSync(archivePath, "utf8");
    const sessionCreateSource = fs.readFileSync(sessionCreatePath, "utf8");
    const compile = createDynamicConsumerCompiler();
    const compileWithSources = (archive: string, sessionCreate: string) =>
      compile(
        new Map([
          [archivePath, archive],
          [sessionCreatePath, sessionCreate],
        ]),
      );

    const compiled = compileWithSources(archiveSource, sessionCreateSource);
    expect(compiled).toContain('import "../scripts/perf/archive-worker-churn-preload.mjs";');
    expect(compiled).toContain('import "../scripts/perf/session-create-measure-loader.mjs";');

    const archiveWithoutLaunch = replaceFixture(
      archiveSource,
      '              execArgv: [...(options.execArgv ?? process.execArgv), "--import", preload],',
      `              execArgv: [...(options.execArgv ?? process.execArgv)],
              // "--import", preload remains a decoy after the launch is removed.`,
    );
    const archiveWithDetachedFragments = `${archiveWithoutLaunch}
const preload = pathToFileURL(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "archive-worker-churn-preload.mjs"),
).href;
const options = {};
const unrelatedWorkerOptions = {
  execArgv: [...(options.execArgv ?? process.execArgv), "--import", preload],
};`;
    const withoutArchiveLaunch = compileWithSources(
      archiveWithDetachedFragments,
      sessionCreateSource,
    );
    expect(withoutArchiveLaunch).not.toContain("archive-worker-churn-preload.mjs");
    expect(withoutArchiveLaunch).toContain(
      'import "../scripts/perf/session-create-measure-loader.mjs";',
    );

    const sessionCreateWithoutLaunch = replaceFixture(
      sessionCreateSource,
      `      "--import",
      new URL("./session-create-measure-loader.mjs", import.meta.url).pathname,`,
      `      "--inspect",
      new URL("./session-create-measure-loader.mjs", import.meta.url).pathname,
      // "--import" and the loader path remain decoys after the launch is removed.`,
    );
    const sessionCreateWithDetachedArgs = `${sessionCreateWithoutLaunch}
const unrelatedArgs = [
  "--import",
  new URL("./session-create-measure-loader.mjs", import.meta.url).pathname,
];`;
    const withoutSessionCreateLaunch = compileWithSources(
      archiveSource,
      sessionCreateWithDetachedArgs,
    );
    expect(withoutSessionCreateLaunch).toContain(
      'import "../scripts/perf/archive-worker-churn-preload.mjs";',
    );
    expect(withoutSessionCreateLaunch).not.toContain("session-create-measure-loader.mjs");
  });

  it("models exact generated and module-hook named consumers", () => {
    expect(knipConfig.workspaces["."].project).toContain("config/knip-dynamic-consumers.mjs!");
    const compile = createDynamicConsumerCompiler();
    const compiled = compile();
    const doctorImport =
      /^import \{ addDoctorLegacyIssues as __dynamic\d+_0 \} from "\.\.\/src\/commands\/doctor\/shared\/legacy-config-issues\.js";$/mu;
    for (const imported of [
      /^import \{ runtimeProcessDeployManifest as (__dynamic\d+)_0, runtimeProcessHelperManifest as \1_1, runtimeProcessWorkerDependencies as \1_2 \} from "\.\.\/src\/infra\/runtime-process-manifest\.ts";$/mu,
      /^import \{ gatewayBenchTaskOperation as __dynamic\d+_0 \} from "\.\.\/scripts\/lib\/gateway-bench-worker-messages\.ts";$/mu,
      /^import \{ fetchWithSsrFGuard as __dynamic\d+_0 \} from "\.\.\/extensions\/team-reports\/src\/report-run\.benchmark-fixtures\.test-support\.ts";$/mu,
      doctorImport,
      /^import \{ projectBundleMcpServerCatalog as __dynamic\d+_0 \} from "\.\.\/src\/agents\/agent-bundle-mcp-catalog-projection\.js";$/mu,
      /^import \{ observeNativeMcpProbe as __dynamic\d+_0 \} from "\.\.\/src\/agents\/native-mcp-connect\.js";$/mu,
      /^import \{ r2Task as (__dynamic\d+)_0, r2SearchStart as \1_1, r2SearchMatch as \1_2, r2SearchBuild as \1_3, r2SearchEnd as \1_4, r2PresentCalled as \1_5, r2PresentMiss as \1_6, r2Presentation as \1_7, r2Consume as \1_8, r2Materialized as \1_9 \} from "\.\.\/scripts\/perf\/session-row-churn-probe\.js";$/mu,
      /^import \{ recordTrajectoryFlush as __dynamic\d+_0 \} from "\.\.\/scripts\/perf\/trajectory-flush-preload\.mts";$/mu,
    ]) {
      expect(compiled).toMatch(imported);
    }

    const doctorConsumerPath = path.resolve("src/commands/config-preflight-snapshot.ts");
    const doctorSource = fs.readFileSync(doctorConsumerPath, "utf8");
    const directDoctorConsumer = `const addIssues = (
  await import("./doctor/shared/legacy-config-issues.js")
).addDoctorLegacyIssues;`;
    expect(compile(new Map([[doctorConsumerPath, directDoctorConsumer]]))).toMatch(doctorImport);
    const removed = new Map(
      Object.entries({
        "tsdown.config.ts": `import {
  runtimeProcessDeployManifest,
  runtimeProcessHelperManifest,
  runtimeProcessWorkerDependencies,
} from "./src/infra/runtime-process-manifest.ts";`,
        "scripts/lib/gateway-bench-worker-messages.ts":
          "import { gatewayBenchTaskOperation as benchmarkTaskOperation } from ${JSON.stringify(import.meta.url)};",
        "extensions/team-reports/src/sources/http.ts": "fetchWithSsrFGuard, ",
        "scripts/perf/trajectory-flush-preload.mts":
          "import { recordTrajectoryFlush as __recordTrajectoryFlush } from ${JSON.stringify(import.meta.url)};",
      }).map(([file, consumer]) => [
        path.resolve(file),
        fs.readFileSync(file, "utf8").replaceAll(consumer, ""),
      ]),
    );
    removed.set(
      doctorConsumerPath,
      doctorSource.replaceAll(").addDoctorLegacyIssues", ").consumeLegacyIssues"),
    );
    const withoutConsumers = compile(removed);
    expect(withoutConsumers).not.toContain("runtimeProcessDeployManifest");
    expect(withoutConsumers).not.toContain("runtimeProcessHelperManifest");
    expect(withoutConsumers).not.toContain("runtimeProcessWorkerDependencies");
    expect(withoutConsumers).not.toContain("gatewayBenchTaskOperation");
    expect(withoutConsumers).not.toContain("fetchWithSsrFGuard");
    expect(withoutConsumers).not.toContain("addDoctorLegacyIssues");
    expect(withoutConsumers).not.toContain("recordTrajectoryFlush");
  });

  it("models Codex lazy runtime members only from their live loaders and consumers", () => {
    const consumerPaths = {
      plugin: path.resolve("extensions/codex/src/native-plugin-tool.ts"),
      thread: path.resolve("extensions/codex/src/native-thread-tool.ts"),
      adoption: path.resolve("extensions/codex/src/session-catalog-list-operation.ts"),
      control: path.resolve("extensions/codex/src/session-catalog-control.ts"),
    };
    const sources = new Map(
      Object.values(consumerPaths).map((consumerPath) => [
        consumerPath,
        fs.readFileSync(consumerPath, "utf8"),
      ]),
    );
    const compileWithSources = createDynamicConsumerCompiler();

    const compiled = compileWithSources();
    expect(compiled).toMatch(
      /import \{[^}\n]*\bcodexBindingConnectionSelection as __dynamic\d+_\d+\b[^}\n]*\} from "\.\.\/extensions\/codex\/src\/app-server\/binding-connection\.js";/u,
    );
    expect(compiled).toMatch(
      /import \{[^}\n]*\blistNodeAdoptedSessionEntries as __dynamic\d+_\d+\b[^}\n]*\} from "\.\.\/extensions\/codex\/src\/session-catalog-node-adoption\.js";/u,
    );
    expect(compiled).toMatch(
      /import \{[^}\n]*\bclearSharedCodexAppServerClientAndWait as __dynamic\d+_\d+\b[^}\n]*\} from "\.\.\/extensions\/codex\/src\/app-server\/shared-client\.js";/u,
    );

    const bindingWithoutPluginConsumer = replaceFixture(
      sources.get(consumerPaths.plugin) ?? "",
      "const { codexBindingConnectionSelection, resolveCodexBindingAppServerConnection } =",
      "const { resolveCodexBindingAppServerConnection } =",
    );
    const pluginRemoved = compileWithSources(
      new Map([[consumerPaths.plugin, bindingWithoutPluginConsumer]]),
    );
    expect(pluginRemoved).toContain("codexBindingConnectionSelection as");

    const bindingWithoutThreadConsumer = replaceFixture(
      sources.get(consumerPaths.thread) ?? "",
      "const { codexBindingConnectionSelection, resolveCodexBindingAppServerConnection } =",
      "const { resolveCodexBindingAppServerConnection } =",
    );
    const bothBindingConsumersRemoved = compileWithSources(
      new Map([
        [consumerPaths.plugin, bindingWithoutPluginConsumer],
        [consumerPaths.thread, bindingWithoutThreadConsumer],
      ]),
    );
    expect(bothBindingConsumersRemoved).not.toContain("codexBindingConnectionSelection as");

    const adoptionWithoutLoader = replaceFixture(
      sources.get(consumerPaths.adoption) ?? "",
      `const loadNodeAdoption = createLazyRuntimeModule(
  () => import("./session-catalog-node-adoption.js"),
);`,
      `const loadNodeAdoption = async () => import("./session-catalog-node-adoption.js");`,
    );
    expect(
      compileWithSources(new Map([[consumerPaths.adoption, adoptionWithoutLoader]])),
    ).not.toContain("listNodeAdoptedSessionEntries as");

    const controlWithoutMember = replaceFixture(
      sources.get(consumerPaths.control) ?? "",
      `        const { clearSharedCodexAppServerClientAndWait } = await loadSharedClient();
        await clearSharedCodexAppServerClientAndWait();`,
      `        await loadSharedClient();`,
    );
    const withoutControlMember = compileWithSources(
      new Map([[consumerPaths.control, controlWithoutMember]]),
    );
    expect(withoutControlMember).not.toContain("clearSharedCodexAppServerClientAndWait as");
    expect(withoutControlMember).toContain("runtimeProcessDeployManifest");
  });

  it("models TTS method selectors only through their supplying lazy runtime binder", () => {
    const consumerPath = path.resolve("src/plugins/runtime/index.ts");
    const source = fs.readFileSync(consumerPath, "utf8");
    const compile = createDynamicConsumerCompiler();
    const project = (consumer = source) =>
      compile(new Map([[consumerPath, consumer]]))
        .split("\n")
        .filter((line) => line.endsWith('from "../src/tts/tts.js";'))
        .join("\n");
    const members = [
      "buildTtsSystemPromptHintAsync",
      "textToSpeechStream",
      "textToSpeechTelephony",
    ];
    const compiled = project();
    for (const member of members) {
      expect(compiled).toContain(`${member} as`);
      const selector = `bindTtsRuntime((runtime) => runtime.${member})`;
      expect(project(replaceFixture(source, selector, "otherMethod"))).not.toContain(
        `${member} as`,
      );
    }
    for (const [from, to] of [
      ['import("../../tts/tts.js")', 'import("./other.js")'],
      [
        "createLazyRuntimeMethodBinder(loadTtsRuntime)",
        "createLazyRuntimeMethodBinder(loadTtsRequestRuntime)",
      ],
      ["const bindTtsRuntime =", "// const bindTtsRuntime ="],
    ] as const) {
      expect(project(replaceFixture(source, from, to))).toBe("");
    }
    expect(compiled).not.toContain("prepareTtsRequest as");
  });

  it("models named consumers only through live source imports", () => {
    const compile = createDynamicConsumerCompiler();
    for (const [relative, name] of [
      ["scripts/perf/transcript-broadcast-measure.ts", "installTeamStressTelemetryIpc"],
      ["test/scripts/team-shape-stress.test.ts", "startTeamStressTelemetry"],
      ["scripts/perf/update-doctor-generation-measure.ts", "readUpdatePhysicalDatabaseGenerations"],
    ] as const) {
      const file = path.resolve(relative);
      const source = fs.readFileSync(file, "utf8");
      expect(compile()).toContain(`${name} as __dynamic`);
      const removed = replaceFixture(source, name, "otherConsumer");
      expect(compile(new Map([[file, removed]]))).not.toContain(`${name} as __dynamic`);
    }
  });

  it("models audio caption exports only through their live promise consumers", () => {
    const consumer = path.resolve("src/gateway/server-methods/chat-send-user-turn.ts");
    const source = fs.readFileSync(consumer, "utf8");
    const compile = createDynamicConsumerCompiler();
    const targets = [
      "../src/gateway/talk/session-config.js",
      "../src/media-understanding/audio-preflight.js",
    ];
    const project = (value = source) =>
      compile(new Map([[consumer, value]]))
        .split("\n")
        .filter((line) =>
          targets.some((target) => line.endsWith(`from ${JSON.stringify(target)};`)),
        )
        .join("\n");
    const members = ["resolveLocalRecordingCaptionModel", "transcribeAudioWithCaptions"] as const;
    const projected = project();
    for (const member of members) {
      expect(projected).toContain(`${member} as __dynamic`);
    }
    for (const [member, from, to] of [
      [members[0], 'import("../talk/session-config.js")', 'import("./other-config.js")'],
      [members[0], "resolveLocalRecordingCaptionModel(request.cfg, params.agentId)", "undefined"],
      [
        members[1],
        'import("../../media-understanding/audio-preflight.js")',
        'import("./other-preflight.js")',
      ],
      [members[1], "preflight.transcribeAudioWithCaptions(", "preflight.other("],
    ] as const) {
      const removed = project(replaceFixture(source, from, to));
      expect(removed).not.toContain(`${member} as __dynamic`);
      expect(removed).toContain(`${members.find((other) => other !== member)} as __dynamic`);
    }
  });

  it("resolves promise callback aliases without following shadowed or unrelated bindings", () => {
    const consumer = path.resolve("src/gateway/server-methods/chat-send-user-turn.ts");
    const compile = createDynamicConsumerCompiler();
    const imported =
      'import { createLazyImportLoader as lazy } from "../../shared/lazy-promise.js";';
    const loader =
      'const audio = lazy(() => import("../../media-understanding/audio-preflight.js"));';
    const call = "audio.load().then((preflight) => preflight.transcribeAudioWithCaptions({}));";
    const direct =
      'import("../talk/session-config.js").then(({ resolveLocalRecordingCaptionModel: resolve }) => resolve({}));';
    const project = (source: string) => compile(new Map([[consumer, source]]));
    const live = project(`${imported}\n${loader}\n${call}\n${direct}`);
    expect(live).toContain("resolveLocalRecordingCaptionModel as __dynamic");
    expect(live).toContain("transcribeAudioWithCaptions as __dynamic");

    for (const source of [
      `${imported}\n${loader}\n/* ${call}\n${direct} */\nconst example = ${JSON.stringify(call + direct)};`,
      'import("../talk/session-config.js").then(({ resolveLocalRecordingCaptionModel: resolve }) => undefined);',
      'import("../talk/session-config.js").then(({ resolveLocalRecordingCaptionModel: resolve }) => { function other(resolve) { resolve({}); } });',
      `${imported}\n${loader}\naudio.load().then((preflight) => { function other(preflight) { preflight.transcribeAudioWithCaptions({}); } });`,
      `${imported}\n${loader}\naudio.load().then((preflight) => { preflight = other; preflight.transcribeAudioWithCaptions({}); });`,
      'import("../talk/session-config.js").then(({ resolveLocalRecordingCaptionModel: resolve }) => { resolve = other; resolve({}); });',
      `${imported}\n${loader}\nfunction other(audio) { ${call} }`,
      `${imported}\nfunction other(lazy) { ${loader}\n${call} }`,
      "Promise.resolve({}).then((preflight) => preflight.transcribeAudioWithCaptions({}));",
      'import("../talk/session-config.js").then();',
      `${imported}\n${loader}\naudio.load().then();`,
      `${imported}\nconst audio = lazy(() => import(modulePath));\n${call}`,
      imported.replace("../../shared/lazy-promise.js", "./unrelated.js") + loader + call,
    ]) {
      const projected = project(source);
      expect(projected).not.toContain("resolveLocalRecordingCaptionModel as __dynamic");
      expect(projected).not.toContain("transcribeAudioWithCaptions as __dynamic");
    }
  });

  it("models optional anchor imports only through their bound runtime calls", () => {
    const consumerPath = path.resolve("src/process/supervisor/service-child-group-anchor.ts");
    const source = fs.readFileSync(consumerPath, "utf8");
    const compile = createDynamicConsumerCompiler();
    const members = ["recordNodeWorkerDescendantsReaped", "recordNodeWorkerLineageSettled"];
    const specifier = "../../node-host/node-worker-lineage-completion.js";
    const load = `await import("${specifier}").catch(() => undefined)`;
    const call = (member: string) => `lineageCompletion.${member}(start.cleanupBinding)`;
    const project = (consumer = source) => {
      const compiled = compile(new Map([[consumerPath, consumer]]));
      expect(compiled).toContain("runtimeProcessDeployManifest");
      return compiled
        .split("\n")
        .filter((line) =>
          line.endsWith('from "../src/node-host/node-worker-lineage-completion.js";'),
        )
        .join("\n");
    };

    for (const member of members) {
      expect(project()).toContain(`${member} as`);
      expect(project(source.replaceAll("lineageCompletion", "completion"))).toContain(
        `${member} as`,
      );
      const withoutCall = project(replaceFixture(source, call(member), "false"));
      expect(withoutCall).not.toContain(`${member} as`);
      expect(withoutCall).toContain(`${members.find((other) => other !== member)} as`);
      const retargetedCall = project(replaceFixture(source, call(member), call("otherCompletion")));
      expect(retargetedCall).not.toContain(`${member} as`);
      expect(retargetedCall).toContain("otherCompletion as");
    }
    for (const replacement of ["undefined", 'await import("./other.js").catch(() => undefined)']) {
      expect(project(replaceFixture(source, load, replacement))).toBe("");
    }

    const decoy = `lineageCompletion = owned ? ${load} : undefined;
${members.map(call).join(";\n")};`;
    const withoutImport = replaceFixture(source, load, "undefined");
    expect(
      project(`${withoutImport}\n/* ${decoy} */\nconst text = ${JSON.stringify(decoy)};`),
    ).toBe("");
    expect(
      project(`import type * as lineageWriter from "${specifier}";
let lineageCompletion: typeof lineageWriter | undefined;
/* ${decoy} */
const text = ${JSON.stringify(decoy)};`),
    ).toBe("");

    const withoutCalls = members.reduce(
      (consumer, member) => replaceFixture(consumer, call(member), "false"),
      source,
    );
    const callDecoys = members.map(call).join(";\n");
    expect(
      project(`${withoutCalls}\n/* ${callDecoys} */\nconst text = ${JSON.stringify(callDecoys)};`),
    ).toBe("");
    expect(
      project(`${withoutCalls}
function other(lineageCompletion: typeof lineageWriter) {
  ${callDecoys};
}`),
    ).toBe("");
  });

  it("models boot recovery's Promise.all namespaces only through their bound calls", () => {
    const consumerPath = path.resolve("src/auto-reply/continuation/custody-boot.ts");
    const source = fs.readFileSync(consumerPath, "utf8");
    const compile = createDynamicConsumerCompiler();
    const call = "workAuthority.refuseStaleContinuationWorkAtReplay()";
    const member = "refuseStaleContinuationWorkAtReplay as";
    const project = (consumer = source) => {
      const compiled = compile(new Map([[consumerPath, consumer]]));
      expect(compiled).toContain("runtimeProcessDeployManifest");
      return compiled
        .split("\n")
        .filter((line) =>
          line.endsWith('from "../src/auto-reply/continuation/work-recipient-authority.js";'),
        )
        .join("\n");
    };

    expect(project()).toContain(member);
    expect(project(source.replaceAll("workAuthority", "replayAuthority"))).toContain(member);
    const withoutCall = replaceFixture(source, call, "Promise.resolve()");
    expect(project(withoutCall)).toBe("");
    expect(project(`${withoutCall}\n/* ${call} */\nconst text = ${JSON.stringify(call)};`)).toBe(
      "",
    );
    expect(
      project(`${withoutCall}
function other(workAuthority: { refuseStaleContinuationWorkAtReplay(): void }) {
  ${call};
}`),
    ).toBe("");
    const load = 'import("./work-recipient-authority.js"),';
    expect(project(replaceFixture(source, load, 'import("./other.js"),'))).toBe("");
  });

  it("models the live build fence's concurrent module member reads", () => {
    const consumer = path.resolve("scripts/lib/live-gateway-dist-fence.mts");
    const source = fs.readFileSync(consumer, "utf8");
    const compile = createDynamicConsumerCompiler();
    const edge =
      /import \{[^}\n]*describeManagedGatewayBinding as __dynamic\d+_\d+\b[^}\n]*\} from "\.\.\/src\/daemon\/managed-gateway-bindings\.ts";/u;
    expect(compile()).toMatch(edge);
    const read = "describeManagedGatewayBinding: bindings.describeManagedGatewayBinding,";
    for (const removed of [
      replaceFixture(
        source,
        'import("../../src/daemon/managed-gateway-bindings.ts"),',
        "Promise.resolve({}),",
      ),
      replaceFixture(source, read, "") + `\n// ${read}\nconst example = ${JSON.stringify(read)};`,
    ]) {
      expect(compile(new Map([[consumer, removed]]))).not.toMatch(edge);
    }
  });

  it("models a computed checkout module member only while its binding and call exist", () => {
    const consumerPath = path.resolve(
      ".agents/skills/telegram-e2e-userbot/scripts/published-upgrade-scenario.mjs",
    );
    const consumerSource = fs.readFileSync(consumerPath, "utf8");
    const compile = knipConfig.compilers.mjs;
    const compiled = compile("// dynamic consumers", "config/knip-dynamic-consumers.mjs");
    expect(compiled).toMatch(
      /import \{[^}\n]*\bcreateScenarioCommandEnvironment as __dynamic\d+_\d+\b[^}\n]*\} from "\.\.\/\.agents\/skills\/telegram-e2e-userbot\/scripts\/run-mock-sut-user-e2e\.mjs";/u,
    );

    const compileWithSources = createDynamicConsumerCompiler();
    const compileWithConsumer = (source: string) =>
      compileWithSources(new Map([[consumerPath, source]]));

    const withoutBinding = compileWithConsumer(
      replaceFixture(
        consumerSource,
        'const harness = await import(pathToFileURL(join(scripts, "run-mock-sut-user-e2e.mjs")));',
        "const harness = {};",
      ),
    );
    expect(withoutBinding).not.toContain("run-mock-sut-user-e2e.mjs");

    const withoutCall = compileWithConsumer(
      replaceFixture(
        consumerSource,
        "  const commandEnv = harness.createScenarioCommandEnvironment({",
        '  // harness.createScenarioCommandEnvironment({ is not a call.\n  const mention = "harness.createScenarioCommandEnvironment(";\n  const commandEnv = Object.freeze({',
      ),
    );
    expect(withoutCall).not.toContain("createScenarioCommandEnvironment as");
    expect(withoutCall).toContain("run-mock-sut-user-e2e.mjs");
    expect(withoutCall).toContain("runtimeProcessDeployManifest");
    expect(withoutCall).toContain("observeNativeMcpProbe");
  });

  it("tracks the PR lifetime export through its cached preload consumer", () => {
    const consumerPath = path.resolve("scripts/pr-lib/cache-lifetime.mjs");
    const consumer = fs.readFileSync(consumerPath, "utf8");
    const compileWithSources = createDynamicConsumerCompiler();
    const compile = (source: string) => {
      const output = compileWithSources(new Map([[consumerPath, source]]));
      expect(output).toContain("runtimeProcessDeployManifest");
      return (
        output.match(
          /import \{([^}\n]+)\} from "\.\.\/scripts\/pr-lib\/dependency-lifetime-inherit\.cjs";/u,
        )?.[1] ?? ""
      )
        .split(",")
        .map((binding) => binding.trim().split(/\s+as\s+/u)[0])
        .filter(Boolean);
    };
    expect(compile(consumer)).toEqual(["release"]);
    expect(
      compile(replaceFixture(consumer, ".exports.release(path)", ".exports.other(path)")),
    ).toEqual(["other"]);
    for (const disconnected of [
      replaceFixture(
        consumer,
        "    createRequire(import.meta.url).cache[preload]",
        "    // createRequire(import.meta.url).cache[preload]",
      ),
      replaceFixture(
        consumer,
        ".cache[preload].exports.release(path)",
        ".cache[other].exports.release(path)",
      ),
      replaceFixture(
        consumer,
        '"scripts/pr-lib/dependency-lifetime-inherit.cjs"',
        '"scripts/pr-lib/other.cjs"',
      ),
      replaceFixture(consumer, "    const preload = join(", "    // const preload = join("),
    ]) {
      expect(compile(disconnected)).toEqual([]);
    }
  });

  it("follows PR cache named imports only through their supplying heredoc argument", () => {
    const wrapperPath = path.resolve("scripts/pr");
    const wrapper = fs.readFileSync(wrapperPath, "utf8");
    const expected = [
      "claimCreatedAnchor",
      "collectAndHoldDependencyCache",
      "dependencyCacheRoot",
      "holdDependencyCache",
      "publishDependencyCache",
      "stageDependencyCache",
      "sweepDependencyCaches",
      "privateDependencyDonor",
      "withDependencyCacheLock",
      "recoverDependencyCache",
    ];
    const compileWithSources = createDynamicConsumerCompiler();
    const compile = (source: string) => {
      const output = compileWithSources(new Map([[wrapperPath, source]]));
      expect(output).toContain("runtimeProcessDeployManifest");
      return (
        output.match(
          /import \{([^}\n]+)\} from "\.\.\/scripts\/pr-lib\/cache-lifetime\.mjs";/u,
        )?.[1] ?? ""
      )
        .split(",")
        .map((binding) => binding.trim().split(/\s+as\s+/u)[0])
        .filter(Boolean);
    };
    expect(compile(wrapper)).toEqual(expected);
    expect(compile(replaceFixture(wrapper, "dependencyCacheRoot, ", ""))).toEqual(
      expected.filter((name) => name !== "dependencyCacheRoot"),
    );
    for (const disconnected of [
      replaceFixture(
        wrapper,
        '"$pr_bootstrap_root/scripts/pr-lib/cache-lifetime.mjs" "${pr_bootstrap_revision:-}"',
        '"" "${pr_bootstrap_revision:-}"',
      ),
      replaceFixture(wrapper, "pathToFileURL(process.argv[6])", "pathToFileURL(process.argv[5])"),
      replaceFixture(wrapper, "const { claimCreatedAnchor,", "// const { claimCreatedAnchor,"),
      replaceFixture(
        wrapper,
        '  node --input-type=module - "$1"',
        '  # node --input-type=module - "$1"',
      ),
    ]) {
      expect(compile(disconnected)).toEqual(["recoverDependencyCache"]);
    }
    for (const disconnected of [
      replaceFixture(
        wrapper,
        'node --input-type=module - "$script_parent_dir/pr-lib/cache-lifetime.mjs"',
        'node --input-type=module - ""',
      ),
      replaceFixture(wrapper, "pathToFileURL(process.argv[2])", "pathToFileURL(process.argv[3])"),
      replaceFixture(
        wrapper,
        "const { recoverDependencyCache }",
        "// const { recoverDependencyCache }",
      ),
      replaceFixture(
        wrapper,
        '  node --input-type=module - "$script_parent_dir/pr-lib/cache-lifetime.mjs"',
        '  # node --input-type=module - "$script_parent_dir/pr-lib/cache-lifetime.mjs"',
      ),
      replaceFixture(
        wrapper,
        'import { pathToFileURL } from "node:url";',
        '// import { pathToFileURL } from "node:url";',
      ),
      replaceFixture(wrapper, "<<'EOF_CACHE_RECOVERY'", "<<'EOF_OTHER'"),
    ]) {
      expect(compile(disconnected)).toEqual(
        expected.filter((name) => name !== "recoverDependencyCache"),
      );
    }
  });

  it("removes projected MCP and session-row probe imports with their actual consumers", () => {
    const runtimePath = path.resolve("src/agents/agent-bundle-mcp-runtime.ts");
    const instrumenterPath = path.resolve("scripts/perf/session-row-churn-instrument.mjs");
    const runtime = fs.readFileSync(runtimePath, "utf8");
    const instrumenter = fs.readFileSync(instrumenterPath, "utf8");
    const runtimeWithoutCatalogConsumer = replaceFixture(
      runtime,
      "catalog: { projectBundleMcpServerCatalog },",
      "catalog: {},",
    );
    const instrumenterWithoutTaskConsumer = replaceFixture(
      instrumenter,
      'edit(\n  "src/infra/main-thread-stall.ts"',
      'skip(\n  "src/infra/main-thread-stall.ts"',
    );
    const compiled = createDynamicConsumerCompiler()(
      new Map([
        [runtimePath, runtimeWithoutCatalogConsumer],
        [instrumenterPath, instrumenterWithoutTaskConsumer],
      ]),
    );
    expect(compiled).not.toContain("projectBundleMcpServerCatalog");
    expect(compiled).not.toContain("r2Task");
    expect(compiled).toContain("observeNativeMcpProbe");
    expect(compiled).toContain("r2Materialized");
  });

  it("models only declared materializer and emitted named-import consumers", () => {
    const compile = knipConfig.compilers.mjs;
    const compiled = compile("// dynamic consumers", "config/knip-dynamic-consumers.mjs");
    expect(compiled).toMatch(
      /import \{ materializeRuntimeProcessScriptFile as __dynamic\d+_0, materializeRuntimeProcessScriptFileAsync as __dynamic\d+_1 \} from "\.\.\/src\/infra\/runtime-process-script-file\.ts";/u,
    );
    expect(compiled).toMatch(
      /import \{ resolveRuntimeBootstrapToolingEntrypointUrl as __dynamic\d+_0 \} from "\.\.\/runtime-process-bootstrap\.generated\.mjs";/u,
    );
    expect(compiled).toMatch(
      /import \{ isSqliteWalResetSafeVersion as __dynamic\d+_0 \} from "\.\.\/node-sqlite\.mjs";/u,
    );
    expect(compiled).toMatch(
      /import \{ PACKAGE_CLI_NODE_PROBE_SOURCE as __dynamic\d+_0 \} from "\.\.\/scripts\/lib\/package-cli-node-probe\.generated\.mjs";/u,
    );
    expect(compiled).not.toContain("HANDOFF_SCRIPT");

    const removed = new Map(
      (
        [
          [
            "scripts/generate-runtime-script-assets.mjs",
            'import { materializeRuntimeProcessScriptFile, materializeRuntimeProcessScriptFileAsync } from "./src/infra/runtime-process-script-file.ts";',
            "",
          ],
          [
            "scripts/prepare-git-hooks.mjs",
            'import { resolveRuntimeBootstrapToolingEntrypointUrl } from "../runtime-process-bootstrap.generated.mjs";',
            "",
          ],
          [
            "test/scripts/vitest-worker-artifacts.test.ts",
            'import { isSqliteWalResetSafeVersion as isSafeVersion } from "../../node-sqlite.mjs";\\n',
            "const isSafeVersion = () => true;\\n",
          ],
        ] as const
      ).map(([file, from, to]) => [
        path.resolve(file),
        replaceFixture(fs.readFileSync(file, "utf8"), from, to),
      ]),
    );
    const withoutConsumers = createDynamicConsumerCompiler()(removed);
    expect(withoutConsumers).not.toContain("materializeRuntimeProcessScriptFile");
    expect(withoutConsumers).not.toContain("resolveRuntimeBootstrapToolingEntrypointUrl");
    expect(withoutConsumers).not.toContain("isSqliteWalResetSafeVersion");
    expect(withoutConsumers).toContain("runtimeProcessDeployManifest");
    expect(withoutConsumers).toContain("observeNativeMcpProbe");
  });

  it.each([
    [
      "scripts/docs-link-audit.mjs",
      "./docs-link-audit.mts",
      '{ implementation: "./docs-link-audit.mts" }',
    ],
    [
      "scripts/verify-pr-hosted-gates.mjs",
      "./verify-pr-hosted-gates.mts",
      '{ implementation: "./verify-pr-hosted-gates.mts" }',
    ],
  ] as const)(
    "models literal typed shim %s without treating its implementation exports as entries",
    (file, implementation, literalOptions) => {
      const source = fs.readFileSync(file, "utf8");
      const compile = knipConfig.compilers.mjs;
      const compiled = compile(source, file);
      expect(compiled).toBe(`${source}\nimport ${JSON.stringify(implementation)};`);
      expect(scriptRootWorkspace.entry).toContain(`${file}!`);
      const implementationFile = path.join(path.dirname(file), implementation);
      expect(scriptRootWorkspace.entry).not.toContain(`${implementationFile}!`);
      expect(isEntry(scriptRootWorkspace.project, implementationFile)).toBe(true);

      const withoutImplementation = replaceFixture(source, literalOptions, "{}");
      expect(compile(withoutImplementation, file)).toBe(withoutImplementation);
    },
  );

  function mockUpdaterBindings(origins: { module: string; symbol: string }[]) {
    const inventoryPath = path.resolve("scripts/lib/update-compat-inventory.json");
    const inventory = readUpdateCompatibilityInventory(inventoryPath);
    for (const origin of origins) {
      inventory.releases[0]!.chunks[0]!.exports.push({ exported: origin.symbol, origin });
    }
    const readFileSync = fs.readFileSync.bind(fs);
    vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
      return path.resolve(String(file)) === inventoryPath
        ? JSON.stringify(inventory)
        : readFileSync(file, options);
    });
  }

  it("models retained updater named exports without fabricating private imports", () => {
    mockUpdaterBindings([
      { module: "@openclaw/fs-safe/path", symbol: "isPathInside" },
      { module: "src/infra/boundary-path.ts", symbol: "resolvePathViaExistingAncestorSync$1" },
    ]);
    const manifest = fs.readFileSync("package.json", "utf8");
    const compile = knipConfig.compilers.json;
    const compiled = compile(manifest, "package.json");
    expect(compiled).not.toContain("import { isImmutableManagedServiceUpdateHandoffProcess");
    expect(compiled).toMatch(
      /import \{ isPathInside as __updateCompatibilityConsumer\d+ \} from "@openclaw\/fs-safe\/path";/u,
    );
    expect(compiled).not.toContain('from "./@openclaw/fs-safe/path"');
    expect(compiled).toMatch(
      /import \{ resolvePathViaExistingAncestorSync as __updateCompatibilityConsumer\d+ \} from "\.\/src\/infra\/boundary-path\.ts";/u,
    );
    expect(compiled).toMatch(
      /import \{ isPackageManagerUpdateMode as __updateCompatibilityConsumer\d+ \} from "\.\/src\/cli\/update-cli\/update-command-service-recovery\.ts";/u,
    );
    for (const [module, symbol] of [
      ["src/cli/update-cli/update-command-package.ts", "readPackageUpdateIdentity"],
      [
        "src/infra/update-managed-service-handoff.ts",
        "isCurrentManagedServiceUpdateHandoffProcess",
      ],
      ["src/infra/update-runner-git-target.ts", "readGitTargetSchemaVersions"],
    ]) {
      expect(
        compiled
          .split("\n")
          .some(
            (line) =>
              line.startsWith(`import { ${symbol} as `) && line.endsWith(` from "./${module}";`),
          ),
      ).toBe(false);
      expect(compiled).toContain(`from "./${module}";`);
    }
    expect(compiled).toMatch(
      /import \{ runWithOpenClawStateLeaseWorker as __updateCompatibilityConsumer\d+ \} from "\.\/src\/state\/openclaw-state-lease-worker-operation\.ts";/u,
    );
    const finishAliases = [
      ...compiled.matchAll(
        /import \{ finishUpdateRun as (__updateCompatibilityConsumer\d+) \} from "\.\/src\/infra\/update-run-(?:ledger|write)\.ts";/gu,
      ),
    ].map((match) => match[1]);
    expect(finishAliases).toHaveLength(2);
    expect(new Set(finishAliases).size).toBe(2);
  });

  it("rejects retained updater bindings that are neither exports nor real imports", () => {
    const manifest = fs.readFileSync("package.json", "utf8");
    mockUpdaterBindings([
      {
        module: "src/cli/update-cli/update-command-service-recovery.ts",
        symbol: "missingUpdaterConsumer",
      },
    ]);
    expect(() => knipConfig.compilers.json(manifest, "package.json")).toThrow(
      "Recorded updater binding src/cli/update-cli/update-command-service-recovery.ts:missingUpdaterConsumer is neither a named export nor an imported named binding",
    );
  });

  it("rejects findings from every compact export section and expands symbol lists", () => {
    const output = [
      "Unused exports (2)\nsrc/b.ts: beta, alpha\n/tmp/outside.ts: noise\nC:\\tmp\\outside.ts: noise\nC:outside.ts: noise\n\\\\server\\share\\outside.ts: noise",
      "Unused exported types (1)\nextensions/example/src/types.ts: ExampleType",
      "Unused exported enum members (1)\npackages/example/src/state.ts: Ready",
      "Exports in used namespace (1)\nsrc/namespace.ts: runtimeHelper",
      "Exported types in used namespace (1)\nsrc/namespace.ts: RuntimeType",
      "Unused exported namespace members (1)\nsrc/protocol.ts: Result (v2)",
      "Unused files (1)\nsrc/noise.ts: src/noise.ts",
    ].join("\n\n");
    const entries = [
      "extensions/example/src/types.ts: ExampleType",
      "packages/example/src/state.ts: Ready",
      "src/b.ts: alpha",
      "src/b.ts: beta",
      "src/namespace.ts: runtimeHelper",
      "src/namespace.ts: RuntimeType",
      "src/protocol.ts: Result (v2)",
    ];
    expect(checkExportScan("finding scan", `\n${output}\n`)).toEqual({
      entries,
      message: `finding scan:\nUnused exports are not allowed:\n${entries.map((entry) => `  ${entry}`).join("\n")}\nDelete the exports or model their real production consumers in Knip.`,
      ok: false,
    });
  });

  it.each([
    ["Configuration error: invalid project\n", false],
    ["Unused exports (0)\n", true],
  ] as const)("distinguishes section presence in %s", (output, sawExportSection) => {
    expect(parseKnipCompactUnusedExportsResult(output)).toEqual({
      entries: [],
      sawExportSection,
    });
  });

  it("discards export findings after workspace module resolution failures", () => {
    const errors = [
      "ERROR: Error loading vitest.config.ts (Cannot find module 'vitest/config')",
      "ERROR: Error loading ui/vite.config.ts (Cannot find module 'vite')",
    ].join("\n");
    expect(
      checkExportScan(
        "production unused-export scan",
        `${errors}\nUnused exports (1)\nsrc/config/types.ts: TelegramConfig\n`,
      ),
    ).toEqual({
      ok: false,
      entries: [],
      message: `deadcode production unused-export scan could not resolve workspace modules; export findings would be unreliable and are discarded.
${errors}
Install workspace dependencies in-tree (pnpm install) — on delegated boxes the crabbox wrapper links the hydrated modules dir into the workdir — and rerun.`,
    });
  });
});
