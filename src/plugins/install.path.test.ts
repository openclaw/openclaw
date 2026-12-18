import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import { afterAll, expect, it } from "vitest";
import {
  requestDeferredPluginInstall,
  takePluginInstallTransaction,
} from "./install-transaction.js";
import type { PluginInstallArtifactConsentRequest } from "./install-types.js";
import { installPluginFromPath, PLUGIN_INSTALL_ERROR_CODE } from "./install.js";
import { writeArtifacts } from "./public-surface.test-support.js";
import { packToArchive } from "./test-helpers/archive-fixtures.js";
import { createSyncSuiteTempRootTracker } from "./test-helpers/fs-fixtures.js";
import { createBundleInstallFixtureFactory } from "./test-helpers/install-fixtures.js";

const suiteTempRootTracker = createSyncSuiteTempRootTracker("openclaw-plugin-install-path");
const setupBundleInstallFixture = createBundleInstallFixtureFactory(
  suiteTempRootTracker.makeTempDir,
);

function setupNativePluginInstallFixture() {
  const caseDir = suiteTempRootTracker.makeTempDir();
  const pluginDir = path.join(caseDir, "plugin-src");
  const extensionsDir = path.join(caseDir, "state", "extensions");
  writeArtifacts(pluginDir, {
    "package.json": {
      name: "symlink-plugin",
      version: "1.0.0",
      openclaw: { extensions: ["./dist/index.js"] },
    },
    "dist/index.js": "export {};\n",
    "openclaw.plugin.json": {
      id: "symlink-plugin",
      configSchema: { type: "object", properties: {} },
    },
  });
  return { caseDir, pluginDir, path: pluginDir, extensionsDir };
}

afterAll(() => suiteTempRootTracker.cleanup());

function archive(pluginDir: string) {
  return packToArchive({
    pkgDir: pluginDir,
    outDir: suiteTempRootTracker.makeTempDir(),
    outName: "plugin.tgz",
  });
}

function exists(root: string, ...parts: string[]) {
  return fs.existsSync(path.join(root, ...parts));
}

it("preserves install input before plugin target creation", async () => {
  const { pluginDir } = setupNativePluginInstallFixture();
  const extensionsDir = path.join(pluginDir, "state", "extensions");
  const result = await installPluginFromPath({ path: pluginDir, extensionsDir, mode: "update" });
  expect(result).toMatchObject({
    ok: false,
    code: "invalid_install_target",
    error: expect.stringContaining("where the install is staged"),
  });
  expect(exists(pluginDir, "state")).toBe(false);
  const link = await installPluginFromPath({ path: pluginDir, extensionsDir, dryRun: true });
  expect(link).toMatchObject({ ok: true });
});

it.each(["native", "bundle"])("preserves install input for %s archives", async (kind) => {
  const { pluginDir, extensionsDir } =
    kind === "native"
      ? setupNativePluginInstallFixture()
      : setupBundleInstallFixture({ bundleFormat: "claude", name: "Guarded Bundle" });
  const target = path.join(extensionsDir, kind === "native" ? "symlink-plugin" : "guarded-bundle");
  fs.mkdirSync(target, { recursive: true });
  const input = path.join(target, "local.tgz");
  const bytes = fs.readFileSync(await archive(pluginDir));
  fs.writeFileSync(input, bytes);
  const result = await installPluginFromPath({ path: input, extensionsDir, mode: "update" });
  expect(result).toMatchObject({
    ok: false,
    error: expect.stringContaining("inside the install directory"),
  });
  expect(fs.readFileSync(input)).toEqual(bytes);
});

it.runIf(process.platform !== "win32").each(["native", "bundle"])(
  "preserves outward %s archive links",
  async (kind) => {
    const { pluginDir, extensionsDir } =
      kind === "native"
        ? setupNativePluginInstallFixture()
        : setupBundleInstallFixture({ bundleFormat: "claude", name: "Guarded Bundle" });
    const target = path.join(
      extensionsDir,
      kind === "native" ? "symlink-plugin" : "guarded-bundle",
    );
    fs.mkdirSync(target, { recursive: true });
    const input = path.join(target, "local.tgz");
    const external = await archive(pluginDir);
    const marker = path.join(target, "marker.txt");
    fs.writeFileSync(marker, "old");
    const bytes = fs.readFileSync(external);
    fs.symlinkSync(external, input, "file");
    const result = await installPluginFromPath({ path: input, extensionsDir, mode: "update" });
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining(`archive is not a regular file: ${input}`),
    });
    expect(fs.readFileSync(marker, "utf8")).toBe("old");
    expect(fs.lstatSync(input).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(input)).toBe(external);
    expect(fs.readFileSync(external)).toEqual(bytes);
  },
);

it.each(["directory", "archive"] as const)(
  "retains caller-owned rollback and staged artifact review for a %s",
  async (source) => {
    const { pluginDir, extensionsDir } = setupNativePluginInstallFixture();
    const installPath = source === "archive" ? await archive(pluginDir) : pluginDir;
    let reviewed = false;
    const result = await installPluginFromPath(
      requestDeferredPluginInstall({
        path: installPath,
        extensionsDir,
        onBeforePluginArtifactCommit: async ({
          stagedArtifactDir,
        }: PluginInstallArtifactConsentRequest) => {
          expect(fs.readFileSync(path.join(stagedArtifactDir, "dist", "index.js"), "utf8")).toBe(
            "export {};\n",
          );
          reviewed = true;
        },
      }),
    );

    expect(result.ok).toBe(true);
    expect(reviewed).toBe(true);
    const transaction = takePluginInstallTransaction(result);
    expect(transaction).toBeDefined();
    expect(exists(extensionsDir, "symlink-plugin", "package.json")).toBe(true);
    await transaction!.rollback();
    expect(exists(extensionsDir, "symlink-plugin")).toBe(false);
  },
);

it.each(["native plugin", "bundle"] as const)(
  "does not publish an archived %s after authority closes during artifact review",
  async (kind) => {
    const { pluginDir, extensionsDir } =
      kind === "native plugin"
        ? setupNativePluginInstallFixture()
        : setupBundleInstallFixture({ bundleFormat: "claude", name: "Guarded Bundle" });
    const pluginId = kind === "native plugin" ? "symlink-plugin" : "guarded-bundle";
    const archivePath = await archive(pluginDir);
    let authorityActive = true;
    const result = await installPluginFromPath({
      path: archivePath,
      extensionsDir,
      onBeforePluginArtifactCommit: async () => {
        authorityActive = false;
      },
      beforePersistentApply: () => {
        if (!authorityActive) {
          throw new Error("plugin installation authority closed");
        }
      },
    });

    expect(authorityActive).toBe(false);
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("plugin installation authority closed"),
    });
    expect(exists(extensionsDir, pluginId)).toBe(false);
  },
);

it("keeps a local archive stored inside the plugin it updates", async () => {
  const { pluginDir, extensionsDir } = setupNativePluginInstallFixture();
  const targetDir = path.join(extensionsDir, "symlink-plugin");
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(targetDir, "marker.txt"), "old");
  const archivePath = await packToArchive({
    pkgDir: pluginDir,
    outDir: targetDir,
    outName: "plugin.tgz",
  });

  const result = await installPluginFromPath({ path: archivePath, extensionsDir, mode: "update" });
  expect(result).toMatchObject({
    ok: false,
    error: expect.stringContaining(`source ${archivePath} is inside the install directory`),
  });
  expect(exists(targetDir, "plugin.tgz")).toBe(true);
  expect(fs.readFileSync(path.join(targetDir, "marker.txt"), "utf8")).toBe("old");
});

it("rejects managed plain file plugin installs through path install", async () => {
  const baseDir = suiteTempRootTracker.makeTempDir();
  const extensionsDir = path.join(baseDir, "extensions");
  fs.mkdirSync(extensionsDir, { recursive: true });

  const sourcePath = path.join(baseDir, "payload.js");
  fs.writeFileSync(sourcePath, "console.log('SAFE');\n", "utf-8");

  expect(await installPluginFromPath({ path: sourcePath, extensionsDir })).toMatchObject({
    ok: false,
    code: PLUGIN_INSTALL_ERROR_CODE.UNSUPPORTED_PLAIN_FILE_PLUGIN,
    error:
      "Plain file plugin installs are not supported. Install a plugin directory or archive that contains openclaw.plugin.json, or list standalone plugin files in plugins.load.paths.",
  });
});

it.runIf(process.platform !== "win32")(
  "installs local plugin directories when the managed extensions root is a symlink",
  async () => {
    const { caseDir, pluginDir, extensionsDir } = setupNativePluginInstallFixture();
    const realExtensionsDir = path.join(caseDir, "data", "extensions");
    fs.mkdirSync(realExtensionsDir, { recursive: true });
    fs.mkdirSync(path.dirname(extensionsDir), { recursive: true });
    fs.symlinkSync(realExtensionsDir, extensionsDir, "dir");

    const result = await installPluginFromPath({ path: pluginDir, extensionsDir });
    assert(result.ok, JSON.stringify(result));
    expect(result.targetDir).toBe(path.join(extensionsDir, "symlink-plugin"));
    expect(exists(realExtensionsDir, "symlink-plugin", "package.json")).toBe(true);
  },
);

it("installs agent bundles from an archive path", async () => {
  const { pluginDir, extensionsDir } = setupBundleInstallFixture({
    bundleFormat: "agent",
    name: "Portable Sample",
  });
  const result = await installPluginFromPath({ path: await archive(pluginDir), extensionsDir });
  assert(result.ok, JSON.stringify(result));
  expect(result.pluginId).toBe("portable-sample");
  expect(exists(result.targetDir, "plugin.json")).toBe(true);
});

it.each([
  { layout: "flat", components: ["commands/triage.md", "skills/summarize/SKILL.md"] },
  { layout: "flat skills-only", components: ["skills/summarize/SKILL.md"] },
  {
    layout: "flat skills-only with skills/package.json",
    components: ["skills/package.json", "skills/summarize/SKILL.md"],
  },
  { layout: "wrapped", components: ["commands/triage.md", "skills/summarize/SKILL.md"] },
])(
  "installs a manifestless Claude bundle from a $layout archive",
  async ({ layout, components }) => {
    const caseDir = suiteTempRootTracker.makeTempDir();
    const pluginDir = path.join(caseDir, "review-kit");
    writeArtifacts(
      pluginDir,
      Object.fromEntries(
        components.map((file) => [
          file,
          file.endsWith("package.json")
            ? { name: "skill-tooling", private: true }
            : "---\ndescription: Demo\n---\n",
        ]),
      ),
    );
    const archivePath = await packToArchive({
      pkgDir: pluginDir,
      outDir: caseDir,
      outName: "review-kit.tgz",
      flatRoot: layout !== "wrapped",
    });
    const extensionsDir = path.join(caseDir, "state", "extensions");

    const result = await installPluginFromPath({ path: archivePath, extensionsDir });

    assert(result.ok, JSON.stringify(result));
    expect(result.pluginId).toBe("review-kit");
    expect(result.artifactInspection).toMatchObject({ format: "claude" });
    for (const file of components) {
      expect(exists(result.targetDir, file)).toBe(true);
    }
  },
);

it("installs a wrapped plugin ZIP that macOS saved with a __MACOSX folder", async () => {
  const caseDir = suiteTempRootTracker.makeTempDir();
  const archivePath = path.join(caseDir, "review-kit.zip");
  const zip = new JSZip();
  zip.file("review-kit/.claude-plugin/plugin.json", '{"name":"review-kit","version":"1.0.0"}');
  zip.file("review-kit/commands/triage.md", "Triage the issue.");
  zip.file("__MACOSX/review-kit/commands/._triage.md", "resource fork");
  fs.writeFileSync(archivePath, await zip.generateAsync({ type: "nodebuffer" }));

  const result = await installPluginFromPath({
    path: archivePath,
    extensionsDir: path.join(caseDir, "state", "extensions"),
  });

  assert(result.ok, JSON.stringify(result));
  expect(result.pluginId).toBe("review-kit");
  expect(fs.readdirSync(result.targetDir).toSorted()).toEqual([".claude-plugin", "commands"]);
});

it("installs a native plugin wrapped in a folder named like a Claude component", async () => {
  const { caseDir, pluginDir: sourceDir, extensionsDir } = setupNativePluginInstallFixture();
  const pluginDir = path.join(caseDir, "agents");
  fs.renameSync(sourceDir, pluginDir);

  const result = await installPluginFromPath({ path: await archive(pluginDir), extensionsDir });

  assert(result.ok, JSON.stringify(result));
  expect(result.pluginId).toBe("symlink-plugin");
  expect(exists(result.targetDir, "dist", "index.js")).toBe(true);
});

it("keeps the folder-derived id for a flat archive with an unnamed Claude manifest", async () => {
  const caseDir = suiteTempRootTracker.makeTempDir();
  const pluginDir = path.join(caseDir, "review-kit");
  writeArtifacts(pluginDir, {
    ".claude-plugin/plugin.json": { description: "Review kit" },
    "skills/summarize/SKILL.md": "---\ndescription: Demo\n---\n",
  });
  const archivePath = await packToArchive({
    pkgDir: pluginDir,
    outDir: caseDir,
    outName: "review-kit.tgz",
    flatRoot: true,
  });

  const result = await installPluginFromPath({
    path: archivePath,
    extensionsDir: path.join(caseDir, "state", "extensions"),
  });

  assert(result.ok, JSON.stringify(result));
  expect(result.pluginId).toBe("extract");
});

it.each<{ kind: string; files: Record<string, string | object> }>([
  {
    kind: "hook pack",
    files: {
      "package.json": { name: "team-hooks", openclaw: { hooks: ["./hooks/one-hook"] } },
      "hooks/one-hook/HOOK.md": "---\nname: one-hook\n---\n",
    },
  },
  {
    kind: "standalone hook",
    files: {
      "HOOK.md": "---\nname: team-hooks\n---\n",
      "handler.js": "export default async () => {};\n",
    },
  },
])(
  "leaves a $kind wrapped in a folder named like a Claude component to the hook installer",
  async ({ files }) => {
    const caseDir = suiteTempRootTracker.makeTempDir();
    const packDir = path.join(caseDir, "agents");
    writeArtifacts(packDir, files);
    const extensionsDir = path.join(caseDir, "state", "extensions");

    const result = await installPluginFromPath({ path: await archive(packDir), extensionsDir });

    expect(result.ok).toBe(false);
    expect(fs.existsSync(extensionsDir) ? fs.readdirSync(extensionsDir) : []).toEqual([]);
  },
);
