import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after as afterAll, afterEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { extract } from "tar/raw";
import {
  validatePackageExtensionEntriesForInstall,
  resolvePackageRuntimeExtensionSources,
  resolvePackageSetupSource,
} from "../plugins/package-entry-resolution.js";
import { createPluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import { getCachedPluginModuleLoader } from "../plugins/plugin-module-loader-cache.js";
import { buildPluginLoaderAliasMap } from "../plugins/sdk-alias.js";
import { defaultRuntime } from "../runtime.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  collectPluginsValidationResult,
  loadToolPlugin,
  runPluginsBuildCommand,
  runPluginsInitCommand,
} from "./plugins-authoring-command.js";
import {
  createPluginImportFixture,
  unresolvedPluginImportCases,
} from "./plugins-build-bundle.test-support.js";
import { runPluginsPackCommand } from "./plugins-feature-artifact.js";

const originalWriteJson = defaultRuntime.writeJson;
const directories: string[] = [];
let pristineParent: string | undefined;
let pristineFixturePromise: Promise<string> | undefined;
afterEach(async () => {
  defaultRuntime.writeJson = originalWriteJson;
  await Promise.all(
    directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

afterAll(async () => {
  await pristineFixturePromise?.catch(() => undefined);
  if (pristineParent) {
    await fs.rm(pristineParent, { recursive: true, force: true });
  }
});

async function createPristineFixture() {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-feature-pack-seed-"));
  pristineParent = parent;
  const rootDir = path.join(parent, "draft-review");
  await runPluginsInitCommand("draft-review", { directory: rootDir, type: "feature" });
  await fs.symlink(path.resolve("node_modules"), path.join(rootDir, "node_modules"), "dir");
  await build({
    absWorkingDir: rootDir,
    entryPoints: ["src/index.ts"],
    outfile: "dist/index.js",
    bundle: true,
    platform: "node",
    format: "esm",
    external: ["openclaw/*"],
    logLevel: "silent",
  });
  await fs.writeFile(
    path.join(rootDir, "dist/name.cjs"),
    'module.exports = require("node:path").basename("/fixtures/Draft Review");',
  );
  await fs.appendFile(
    path.join(rootDir, "dist/index.js"),
    '\nimport label from "./name.cjs"; if (label !== "Draft Review") throw new Error("CommonJS dependency failed");\n' +
      'const __dirname = "local"; const resourceNames = { __filename: "import.meta.url" }; if (__dirname !== "local" || !resourceNames.__filename) throw new Error("Local resource names failed");\n',
  );
  await runPluginsBuildCommand({ root: rootDir });
  return rootDir;
}

async function fixture() {
  const pristineRoot = await (pristineFixturePromise ??= createPristineFixture());
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-feature-pack-"));
  directories.push(parent);
  const rootDir = path.join(parent, "draft-review");
  await fs.cp(pristineRoot, rootDir, { recursive: true, verbatimSymlinks: true });
  await loadToolPlugin({ rootDir, entryPath: path.join(rootDir, "dist/index.js") });
  return { rootDir, parent };
}

function runCases<T>(
  cases: readonly T[],
  name: (value: T) => string,
  run: (value: T) => Promise<void>,
) {
  for (const value of cases) {
    void it(name(value), () => run(value));
  }
}

function hasMessage(message: string) {
  return (error: unknown) => error instanceof Error && error.message.includes(message);
}

void describe("plugin artifact authoring", () => {
  void it("packs CommonJS dependencies into a self-contained artifact bound to its exact digest", async () => {
    const { rootDir, parent } = await fixture();
    await fs.appendFile(
      path.join(rootDir, "dist/index.js"),
      '\nexport const __openclawCreateRequire = 1; export const createRequire = "author"; export const require = (name) => "local:" + name; export const globalThis = "author-global";\n' +
        'if (__openclawCreateRequire !== 1 || createRequire !== "author" || require("value") !== "local:value" || globalThis !== "author-global") throw new Error("Author bindings changed");\n',
    );
    await fs.appendFile(
      path.join(rootDir, "dist/name.cjs"),
      '\nif (typeof require("openclaw/plugin-sdk/feature-plugin").defineFeaturePlugin !== "function") throw new Error("CommonJS SDK dependency failed");\n',
    );
    const manifestPath = path.join(rootDir, "openclaw.plugin.json");
    const sourceManifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    sourceManifest.skills = ["./skills/demo", "./skills/demo/references"];
    sourceManifest.controlUi.panelIcon = "skills/demo/icon.svg";
    await fs.writeFile(manifestPath, JSON.stringify(sourceManifest));
    const skillFiles = {
      "skills/demo/SKILL.md":
        "---\nname: demo\ndescription: Packed skill\n---\nRead references/guide.md.\n",
      "skills/demo/icon.svg":
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>',
      "skills/demo/references/guide.md": "The skill resource survives packing.\n",
      "skills/demo/scripts/demo.sh": "#!/bin/sh\nprintf 'Packed skill\\n'\n",
      "skills/demo/scripts/helper.js":
        'process.stdout.write(require("node:path").basename("/fixtures/helper-ready"));\n',
    };
    for (const [name, content] of Object.entries(skillFiles)) {
      await fs.mkdir(path.dirname(path.join(rootDir, name)), { recursive: true });
      await fs.writeFile(path.join(rootDir, name), content);
    }
    await fs.writeFile(path.join(rootDir, "skills/package.json"), '{"type":"commonjs"}\n');
    const runHelper = (packageRoot: string) =>
      execFileSync(process.execPath, [path.join(packageRoot, "skills/demo/scripts/helper.js")], {
        encoding: "utf8",
      });
    assert.equal(runHelper(rootDir), "helper-ready");
    await fs.chmod(path.join(rootDir, "skills/demo/scripts/demo.sh"), 0o755);
    await fs.mkdir(path.join(rootDir, "skills/demo/node_modules"));
    await fs.writeFile(path.join(rootDir, "skills/demo/node_modules/local.js"), "local dependency");
    await fs.writeFile(path.join(rootDir, "dist/count.js"), "export const counter = { value: 0 };");
    await fs.writeFile(
      path.join(rootDir, "dist/board-operation-api.js"),
      'import {counter} from "./count.js"; export const update = () => counter.value++;',
    );
    await fs.writeFile(
      path.join(rootDir, "dist/board-operation-api.mjs"),
      'import {counter} from "./count.js"; export const read = () => counter.value;',
    );
    await fs.writeFile(
      path.join(rootDir, "dist/audit-operation-api.cjs"),
      'exports.audit = () => "audit";',
    );
    const jsonOutput: unknown[] = [];
    defaultRuntime.writeJson = (value) => jsonOutput.push(value);
    const archive = path.join(await fs.realpath(rootDir), "draft-review.tgz");
    const tempDir = path.join(rootDir, "skills/demo/references");
    await withEnvAsync({ TMPDIR: tempDir, TEMP: tempDir }, () =>
      runPluginsPackCommand({ root: rootDir, json: true }),
    );
    const bytes = await fs.readFile(archive);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    assert.deepEqual(jsonOutput, [
      {
        path: archive,
        sha256,
        pluginId: "draft-review",
        bytes: bytes.length,
        activation: { action: "plugin_activate_artifact", path: archive, sha256 },
      },
    ]);
    const extracted = path.join(parent, "extracted");
    await fs.mkdir(extracted);
    await extract({ file: archive, cwd: extracted, strict: true });
    const packageRoot = path.join(extracted, "package");
    const load = (name: string) => import(pathToFileURL(path.join(packageRoot, "dist", name)).href);
    (await load("board-operation-api.js")).update();
    assert.equal((await load("board-operation-api.mjs")).read(), 1);
    assert.equal((await load("audit-operation-api.cjs")).default.audit(), "audit");
    const metadata = JSON.parse(await fs.readFile(path.join(packageRoot, "package.json"), "utf8"));
    assert.equal(metadata.dependencies, undefined);
    assert.equal(metadata.scripts, undefined);
    assert.equal(metadata.openclaw.controlUi, undefined);
    await assert.rejects(fs.stat(path.join(packageRoot, "skills/demo/node_modules")), {
      code: "ENOENT",
    });
    const manifest = JSON.parse(
      await fs.readFile(path.join(packageRoot, "openclaw.plugin.json"), "utf8"),
    );
    assert.ok(
      (await fs.readFile(path.join(packageRoot, manifest.controlUi.entry), "utf8")).includes(
        "Draft composer",
      ),
    );
    assert.deepEqual(await collectPluginsValidationResult({ root: packageRoot }), {
      valid: true,
      pluginId: "draft-review",
      errors: [],
    });
    assert.deepEqual(manifest.contracts.tools, ["draft_review_analyze"]);
    assert.deepEqual(manifest.skills, sourceManifest.skills);
    const references = await fs.readdir(path.join(packageRoot, "skills/demo/references"));
    assert.deepEqual(references, ["guide.md"]);
    assert.equal(runHelper(packageRoot), "helper-ready");
    for (const [name, content] of Object.entries(skillFiles)) {
      assert.equal(await fs.readFile(path.join(packageRoot, name), "utf8"), content);
    }
    if (process.platform !== "win32") {
      assert.ok(
        (await fs.stat(path.join(packageRoot, "skills/demo/scripts/demo.sh"))).mode & 0o111,
      );
    }
    const sourceExtracted = path.join(parent, "source-extracted");
    await fs.mkdir(sourceExtracted);
    await extract({ file: archive, cwd: sourceExtracted, strict: true });
    const sourcePackageRoot = path.join(sourceExtracted, "package");
    const sourceEntryPath = path.join(sourcePackageRoot, "dist/index.js");
    const sourceLoaded = withPluginCache(createPluginCache(), () =>
      getCachedPluginModuleLoader({
        modulePath: sourceEntryPath,
        importerUrl: import.meta.url,
        aliasMap: buildPluginLoaderAliasMap(
          sourceEntryPath,
          process.argv[1],
          import.meta.url,
          "src",
        ),
        tryNative: false,
      })(sourceEntryPath),
    );
    assert.partialDeepStrictEqual(sourceLoaded, {
      __openclawCreateRequire: 1,
      createRequire: "author",
      globalThis: "author-global",
      default: { id: "draft-review" },
    });
  });

  runCases(
    [
      { name: "package root", directory: ".", message: /dedicated directory/u },
      { name: "colliding helper", directory: "dist", message: /dist.*index\.js.*conflicts/u },
      { name: "excluded directory", directory: "skills/demo/node_modules", message: /excluded/u },
      {
        name: "directory collision",
        directory: "dist/index.js",
        directoryCollision: true,
        message: /dist.*index\.js.*conflicts/u,
      },
      {
        name: "ancestor directory collision",
        directory: "dist/index.js/helpers",
        directoryCollision: true,
        message: /dist.*index\.js.*conflicts/u,
      },
      {
        name: "inherited import mappings",
        directory: "skills/demo",
        importMap: true,
        message: /package imports.*regular package-install flow/u,
      },
      {
        name: "backend module scope",
        directory: "dist",
        backendScope: true,
        message: /package metadata.*backend module format/u,
      },
    ],
    ({ name }) => `refuses unsafe skill resources: ${name}`,
    async ({
      directory,
      message,
      backendScope = false,
      directoryCollision = false,
      importMap = false,
    }) => {
      const { rootDir, parent } = await fixture();
      const manifestPath = path.join(rootDir, "openclaw.plugin.json");
      const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
      manifest.skills = [directory];
      await fs.writeFile(manifestPath, JSON.stringify(manifest));
      await fs.rename(path.join(rootDir, "dist/index.js"), path.join(rootDir, "dist/backend.mjs"));
      await fs.mkdir(path.join(rootDir, directory), { recursive: true });
      await fs.writeFile(
        path.join(rootDir, directory, "SKILL.md"),
        "---\nname: helper-demo\ndescription: Helper skill\n---\nRun index.js.\n",
      );
      await fs.writeFile(path.join(rootDir, ".env"), "PRIVATE_SETTING=local-only\n");
      const packagePath = path.join(rootDir, "package.json");
      const metadata = JSON.parse(await fs.readFile(packagePath, "utf8"));
      metadata.openclaw.extensions = ["./dist/backend.mjs"];
      if (importMap) {
        metadata.imports = { "#skill-value": "./skills/demo/value.js" };
        await fs.writeFile(
          path.join(rootDir, directory, "value.js"),
          'export const value = "helper-ready";\n',
        );
        await fs.writeFile(
          path.join(rootDir, directory, "helper.js"),
          'import { value } from "#skill-value"; process.stdout.write(value);\n',
        );
      }
      await fs.writeFile(packagePath, JSON.stringify(metadata));
      if (importMap) {
        assert.equal(
          execFileSync(process.execPath, [path.join(rootDir, directory, "helper.js")], {
            encoding: "utf8",
          }),
          "helper-ready",
        );
      }
      await fs.writeFile(
        path.join(rootDir, backendScope || directoryCollision ? "dist/helper.js" : "dist/index.js"),
        'process.stdout.write("skill helper");\n',
      );
      if (backendScope) {
        await fs.writeFile(path.join(rootDir, "dist/package.json"), '{"type":"commonjs"}\n');
      }
      const archive = path.join(parent, "unsafe-skills.tgz");
      await assert.rejects(runPluginsPackCommand({ root: rootDir, out: archive }), {
        humanOutput: message,
      });
      await assert.rejects(fs.stat(archive), { code: "ENOENT" });
      if (importMap) {
        await fs.writeFile(
          path.join(rootDir, directory, "package.json"),
          JSON.stringify({ type: "module", imports: { "#skill-value": "./value.js" } }),
        );
        await runPluginsPackCommand({ root: rootDir, out: archive });
        const extracted = path.join(parent, "import-mapping-extracted");
        await fs.mkdir(extracted);
        await extract({ file: archive, cwd: extracted, strict: true });
        assert.equal(
          execFileSync(
            process.execPath,
            [path.join(extracted, "package", directory, "helper.js")],
            { encoding: "utf8" },
          ),
          "helper-ready",
        );
      }
    },
  );

  runCases(
    [
      {
        id: "inferred-tools",
        filename: "inferred-tools.tgz",
        runtime: false,
        inferred: true,
        setup: true,
      },
      { id: "@author/tools", filename: "@author__tools.tgz", runtime: false, setup: false },
      { id: "runtime-tools", filename: "runtime-tools.tgz", runtime: true, setup: false },
      { id: "setup-tools", filename: "setup-tools.tgz", runtime: true, setup: true },
    ],
    ({ id }) => `packs ${id} with its installed runtime and metadata intact`,
    async ({ id, filename, runtime, setup, inferred = false }) => {
      const parent = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-tool-pack-")),
      );
      directories.push(parent);
      const rootDir = path.join(parent, "project");
      await fs.mkdir(path.join(rootDir, "dist"), { recursive: true });
      await fs.symlink(path.resolve("node_modules"), path.join(rootDir, "node_modules"), "dir");
      const packageManifest = {
        name: id,
        version: "1.0.0",
        type: "module",
        openclaw: {
          extensions: [inferred ? "./src/index.ts" : "./dist/index.js"],
          ...(runtime ? { runtimeExtensions: ["./dist/compiled.js"] } : {}),
          ...(setup
            ? {
                setupEntry: "./dist/setup-source.js",
                ...(runtime ? { runtimeSetupEntry: "./dist/setup-runtime.js" } : {}),
              }
            : {}),
          compat: { pluginApi: ">=2026.5.17" },
        },
      };
      await fs.writeFile(path.join(rootDir, "package.json"), JSON.stringify(packageManifest));
      await fs.writeFile(
        path.join(rootDir, "dist/shared.js"),
        "export const shared = { ready: false };",
      );
      const entry = (
        marker: string,
        sharedPath = "./shared.js",
      ) => `import { defineToolPlugin } from "openclaw/plugin-sdk/tool-plugin";
import { shared } from ${JSON.stringify(sharedPath)}; shared.ready = true;
export default Object.assign(defineToolPlugin({ id: ${JSON.stringify(id)}, name: "Packed tool", description: "Artifact fixture", tools: (tool) => [tool({ name: "artifact_echo", description: "Echo", optional: true, parameters: { type: "object", properties: {} }, execute: async () => ({ ok: true }) })] }), { artifactMarker: ${JSON.stringify(marker)}, shared });`;
      await fs.writeFile(
        path.join(rootDir, "dist/index.js"),
        entry(inferred ? "runtime" : "source"),
      );
      if (inferred) {
        await fs.mkdir(path.join(rootDir, "src"));
        await fs.writeFile(
          path.join(rootDir, "src/index.ts"),
          entry("source", "../dist/shared.js"),
        );
      }
      if (runtime) {
        await fs.writeFile(path.join(rootDir, "dist/compiled.js"), entry("runtime"));
      }
      if (setup) {
        await fs.writeFile(
          path.join(rootDir, "dist/setup-source.js"),
          'import { shared } from "./shared.js"; export default { artifactMarker: "setup-source", shared };',
        );
        await fs.writeFile(
          path.join(rootDir, "dist/setup-runtime.js"),
          'import { shared } from "./shared.js"; export default { artifactMarker: "setup-runtime", shared };',
        );
      }
      await runPluginsBuildCommand({ root: rootDir });
      const sourceManifest = await fs.readFile(path.join(rootDir, "openclaw.plugin.json"));
      const jsonOutput: unknown[] = [];
      defaultRuntime.writeJson = (value) => jsonOutput.push(value);
      await runPluginsPackCommand({ root: rootDir, json: true });
      const archive = path.join(rootDir, filename);
      assert.partialDeepStrictEqual(jsonOutput.at(-1), { pluginId: id, path: archive });
      const extracted = path.join(parent, "extracted");
      await fs.mkdir(extracted);
      await extract({ file: archive, cwd: extracted, strict: true });
      const packageDir = path.join(extracted, "package");
      const manifest = JSON.parse(await fs.readFile(path.join(packageDir, "package.json"), "utf8"));
      assert.deepEqual(
        await fs.readFile(path.join(packageDir, "openclaw.plugin.json")),
        sourceManifest,
      );
      assert.deepEqual(manifest.openclaw.compat, packageManifest.openclaw.compat);
      assert.deepEqual(
        await validatePackageExtensionEntriesForInstall({
          packageDir,
          manifest,
          extensions: manifest.openclaw.extensions,
        }),
        { ok: true },
      );
      const resolution = {
        packageDir,
        manifest,
        origin: "global" as const,
        sourceLabel: packageDir,
        diagnostics: [],
      };
      const [entryPath] = resolvePackageRuntimeExtensionSources({
        ...resolution,
        extensions: manifest.openclaw.extensions,
      });
      const loaded = await loadToolPlugin({ rootDir: packageDir, entryPath: entryPath! });
      assert.partialDeepStrictEqual(loaded.entry, {
        artifactMarker: runtime || inferred ? "runtime" : "source",
      });
      assert.partialDeepStrictEqual(loaded.metadata, {
        id,
        tools: [{ name: "artifact_echo", optional: true }],
      });
      if (setup) {
        const sourceExtracted = path.join(parent, "source-extracted");
        await fs.mkdir(sourceExtracted);
        await extract({ file: archive, cwd: sourceExtracted, strict: true });
        const sourcePackageDir = path.join(sourceExtracted, "package");
        const sourceResolution = {
          ...resolution,
          packageDir: sourcePackageDir,
          sourceLabel: sourcePackageDir,
        };
        const [sourceEntryPath] = resolvePackageRuntimeExtensionSources({
          ...sourceResolution,
          extensions: manifest.openclaw.extensions,
        });
        const setupPath = resolvePackageSetupSource(sourceResolution);
        assert.ok(setupPath);
        withPluginCache(createPluginCache(), () => {
          const load = getCachedPluginModuleLoader({
            modulePath: sourceEntryPath!,
            importerUrl: import.meta.url,
            aliasMap: buildPluginLoaderAliasMap(
              sourceEntryPath!,
              process.argv[1],
              import.meta.url,
              "src",
            ),
            tryNative: false,
          });
          assert.partialDeepStrictEqual(load(sourceEntryPath!), {
            default: { shared: { ready: true } },
          });
          assert.partialDeepStrictEqual(load(setupPath!), {
            default: {
              artifactMarker: runtime ? "setup-runtime" : "setup-source",
              shared: { ready: true },
            },
          });
        });
      }
      const files = await fs.readdir(path.join(packageDir, "dist"));
      assert.deepEqual(
        files.filter((file) => !file.startsWith("chunk-")).toSorted(),
        setup ? ["index.js", "setup.js"] : ["index.js"],
      );
      assert.equal(files.filter((file) => file.startsWith("chunk-")).length, setup ? 1 : 0);
    },
  );

  void it("rejects opaque prebundles with guidance to use the regular package-install flow", async () => {
    const { rootDir, parent } = await fixture();
    const result = await build({
      absWorkingDir: rootDir,
      entryPoints: ["dist/index.js"],
      outfile: "dist/prebundled.js",
      bundle: true,
      platform: "node",
      format: "esm",
      external: ["openclaw/*"],
      write: false,
      logLevel: "silent",
    });
    await fs.writeFile(path.join(rootDir, "dist/index.js"), result.outputFiles[0]!.contents);
    const archive = path.join(parent, "prebundled.tgz");
    await assert.rejects(
      runPluginsPackCommand({ root: rootDir, out: archive }),
      /Indirect calls to "require" will not be bundled[\s\S]*regular package-install flow/u,
    );
    await assert.rejects(fs.stat(archive), { code: "ENOENT" });
  });

  runCases(
    unresolvedPluginImportCases,
    ({ name }) => `rejects unresolved ${name} before producing an artifact`,
    async (testCase) => {
      const {
        file,
        expected = "required dependency",
        diagnostic = "will not be bundled",
      } = testCase;
      const { rootDir, parent } = await fixture();
      const runOriginal = await createPluginImportFixture(
        path.join(rootDir, "dist/runtime"),
        testCase,
      );
      await fs.appendFile(
        path.join(rootDir, "dist/index.js"),
        `\nexport { loadDependency } from "./runtime/${file}";\n`,
      );
      assert.equal(runOriginal(), expected);
      const archive = path.join(parent, "runtime-dependency.tgz");
      await assert.rejects(
        runPluginsPackCommand({ root: rootDir, out: archive }),
        hasMessage(diagnostic),
      );
      await assert.rejects(fs.stat(archive), { code: "ENOENT" });
    },
  );

  void it("packs standard-builder lazy chunks for use without source or dependencies", async () => {
    const { rootDir, parent } = await fixture();
    const metadata = JSON.parse(await fs.readFile(path.join(rootDir, "package.json"), "utf8"));
    const source = path.resolve(rootDir, metadata.openclaw.controlUi);
    await fs.writeFile(
      source,
      'export async function loadPage() { return (await import("./lazy-page.js")).page; }',
    );
    await fs.writeFile(
      path.join(path.dirname(source), "lazy-page.js"),
      'export const page = "Packed page ready";',
    );
    await runPluginsBuildCommand({ root: rootDir });
    const archive = path.join(parent, "lazy-page.tgz");
    await runPluginsPackCommand({ root: rootDir, out: archive });
    const extracted = path.join(parent, "extracted");
    await fs.mkdir(extracted);
    await extract({ file: archive, cwd: extracted, strict: true });
    const packageRoot = path.join(extracted, "package");
    const manifest = JSON.parse(
      await fs.readFile(path.join(packageRoot, "openclaw.plugin.json"), "utf8"),
    );
    const assets = await fs.readdir(path.dirname(path.join(packageRoot, manifest.controlUi.entry)));
    assert.ok(assets.some((name) => name.startsWith("chunk-")));
    const browser = await import(
      pathToFileURL(path.join(packageRoot, manifest.controlUi.entry)).href
    );
    assert.equal(await browser.loadPage(), "Packed page ready");
    await assert.rejects(fs.stat(path.join(packageRoot, "node_modules")), { code: "ENOENT" });
  });

  void it("preserves prebuilt browser dependencies without packing unrelated files", async () => {
    const { rootDir, parent } = await fixture();
    const packagePath = path.join(rootDir, "package.json");
    const metadata = JSON.parse(await fs.readFile(packagePath, "utf8"));
    delete metadata.openclaw.controlUi;
    await fs.writeFile(packagePath, JSON.stringify(metadata));
    const manifestPath = path.join(rootDir, "openclaw.plugin.json");
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    const directory = "dist/control-ui/prebuilt";
    manifest.controlUi = {
      entry: `${directory}/index.js`,
      styles: [`${directory}/theme.css`],
      panelIcon: "panel.svg",
    };
    await fs.writeFile(manifestPath, JSON.stringify(manifest));
    const panelSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>';
    await fs.writeFile(path.join(rootDir, "panel.svg"), panelSvg);
    const files = {
      "index.js":
        'import { prefix } from "./chunks/shared.mjs"; export default { id: "draft-review", async activate() { return prefix + (await import("./chunks/lazy.js")).suffix; } };',
      "chunks/shared.mjs": 'export const prefix = "Prebuilt ";',
      "chunks/lazy.js": 'export const suffix = "ready";',
      "theme.css": '@import "./styles/palette.css"; .prebuilt { color: var(--accent); }',
      "styles/palette.css": ":root { --accent: red; }",
      "index.js.map": "private sourcemap",
      "source.ts": "private source",
      ".hidden.js": "private hidden file",
    };
    for (const [name, content] of Object.entries(files)) {
      const filePath = path.join(rootDir, directory, name);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, content);
    }
    const activate = async (packageRoot: string) => {
      const browser = await import(
        pathToFileURL(path.join(packageRoot, manifest.controlUi.entry)).href
      );
      return browser.default.activate();
    };
    assert.equal(await activate(rootDir), "Prebuilt ready");

    const archive = path.join(parent, "prebuilt.tgz");
    await runPluginsPackCommand({ root: rootDir, out: archive });
    const extracted = path.join(parent, "extracted");
    await fs.mkdir(extracted);
    await extract({ file: archive, cwd: extracted, strict: true });
    const packageRoot = path.join(extracted, "package");
    assert.equal(await activate(packageRoot), "Prebuilt ready");
    assert.equal(await fs.readFile(path.join(packageRoot, "panel.svg"), "utf8"), panelSvg);
    assert.equal(
      await fs.readFile(path.join(packageRoot, directory, "theme.css"), "utf8"),
      files["theme.css"],
    );
    assert.equal(
      await fs.readFile(path.join(packageRoot, directory, "styles/palette.css"), "utf8"),
      files["styles/palette.css"],
    );
    for (const name of ["index.js.map", "source.ts", ".hidden.js"]) {
      await assert.rejects(fs.stat(path.join(packageRoot, directory, name)), {
        code: "ENOENT",
      });
    }
  });

  runCases(
    [
      {
        name: "ES module URL",
        file: "resource.mjs",
        source:
          'import { readFileSync } from "node:fs"; export const resource = readFileSync(new URL("./template.txt", import.meta.url), "utf8");',
      },
      {
        name: "CommonJS directory",
        file: "resource.cjs",
        source:
          'exports.resource = require("node:fs").readFileSync(require("node:path").join(__dirname, "template.txt"), "utf8");',
      },
      {
        name: "CommonJS filename",
        file: "resource.cjs",
        source:
          'exports.resource = require("node:fs").readFileSync(require("node:path").join(require("node:path").dirname(__filename), "template.txt"), "utf8");',
      },
    ],
    ({ name }) => `rejects backend resources located by ${name} before producing an artifact`,
    async ({ file, source }) => {
      const { rootDir, parent } = await fixture();
      const resources = path.join(rootDir, "dist/runtime");
      await fs.mkdir(resources);
      await fs.writeFile(path.join(resources, "template.txt"), "required template");
      await fs.writeFile(path.join(resources, file), source);
      await fs.appendFile(
        path.join(rootDir, "dist/index.js"),
        `\nimport { resource } from "./runtime/${file}"; if (resource !== "required template") throw new Error("Backend resource failed");\n`,
      );
      assert.deepEqual(await collectPluginsValidationResult({ root: rootDir }), {
        valid: true,
        pluginId: "draft-review",
        errors: [],
      });
      const archive = path.join(parent, "runtime-resource.tgz");
      await assert.rejects(
        runPluginsPackCommand({ root: rootDir, out: archive }),
        hasMessage("module-relative runtime files"),
      );
      await assert.rejects(fs.stat(archive), { code: "ENOENT" });
    },
  );

  void it("rejects stale browser source and never overwrites an existing approval artifact", async (t) => {
    const { rootDir, parent } = await fixture();
    const out = path.join(parent, "review.tgz");
    await fs.writeFile(out, "existing review");
    const invalidOutput = runPluginsPackCommand({ root: rootDir, out: `${out}.zip` });
    await assert.rejects(invalidOutput, { humanOutput: /must end in \.tgz or \.tar\.gz/ });
    await assert.rejects(runPluginsPackCommand({ root: rootDir, out }), { code: "EEXIST" });
    assert.equal(await fs.readFile(out, "utf8"), "existing review");
    await fs.unlink(out);
    const writeFile = fs.writeFile;
    const failedWrite = t.mock.method(
      fs,
      "writeFile",
      async (...args: Parameters<typeof fs.writeFile>) => {
        const [file, data, options] = args;
        if (Buffer.isBuffer(data) && data[0] === 0x1f && data[1] === 0x8b) {
          await writeFile(file, data.subarray(0, 16), options);
          throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
        }
        return writeFile(...args);
      },
    );
    await assert.rejects(runPluginsPackCommand({ root: rootDir, out }), { code: "ENOSPC" });
    failedWrite.mock.restore();
    await assert.rejects(fs.stat(out), { code: "ENOENT" });
    await runPluginsPackCommand({ root: rootDir, out });
    await fs.writeFile(path.join(rootDir, "src/control-ui.ts"), "export default null;");
    await assert.rejects(runPluginsPackCommand({ root: rootDir }), hasMessage("missing or stale"));
    await assert.rejects(fs.stat(path.join(rootDir, "draft-review.tgz")), {
      code: "ENOENT",
    });
  });
});
