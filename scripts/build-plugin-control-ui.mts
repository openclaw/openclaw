import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { assertRealOutputRoot } from "./lib/output-root-guard.mjs";
import { resolveRepoRoot } from "./lib/repo-root.mjs";

async function buildBundledPluginControlUi(
  packageDir: string,
  options: { copy?: boolean; repoRoot?: string } = {},
): Promise<void> {
  const rootDir = path.resolve(packageDir);
  const packageManifest = JSON.parse(await fs.readFile(path.join(rootDir, "package.json"), "utf8"));
  if (options.copy) {
    const generatedManifest = JSON.parse(
      await fs.readFile(path.join(rootDir, "dist/openclaw.plugin.json"), "utf8"),
    );
    const repoRoot = options.repoRoot ?? resolveRepoRoot(import.meta.url);
    const pluginDir = path.relative(path.join(repoRoot, "extensions"), rootDir);
    if (!pluginDir || pluginDir.includes(path.sep) || pluginDir.startsWith(".")) {
      throw new Error("Bundled UI copy must run inside one bundled plugin package.");
    }
    const output = path.dirname(generatedManifest.controlUi.entry);
    if (!/^dist\/control-ui\/[a-f0-9]{64}$/u.test(output)) {
      throw new Error("Build the plugin's immutable Control UI assets before copying.");
    }
    assertRealOutputRoot(path.join(repoRoot, "dist"));
    assertRealOutputRoot(path.join(repoRoot, "dist/extensions"));
    assertRealOutputRoot(path.join(repoRoot, "dist/extensions", pluginDir));
    await fs.cp(
      path.join(rootDir, output),
      path.join(repoRoot, "dist/extensions", pluginDir, output),
      { recursive: true },
    );
  } else {
    const { readPluginAuthoringJson } = await import("../src/cli/plugins-authoring-json.js");
    const manifest = readPluginAuthoringJson(path.join(rootDir, "openclaw.plugin.json"), true);
    const { buildPluginControlUi, writePluginBuildManifest } =
      await import("../src/cli/plugins-control-ui-build.js");
    const { controlUiSource } = await import("../src/plugins/manifest-control-ui.js");
    assertRealOutputRoot(path.join(rootDir, "dist"));
    const source = controlUiSource(packageManifest);
    if (!source) {
      throw new Error("Missing package.json openclaw.controlUi browser entrypoint.");
    }
    const controlUi = await buildPluginControlUi({ rootDir, source });
    await writePluginBuildManifest(path.join(rootDir, "dist"), { ...manifest, controlUi });
  }
}

async function prepareBundledSettingsControlUi(repoRoot: string): Promise<void> {
  const { controlUiSource, normalizeManifestControlUi } =
    await import("../src/plugins/manifest-control-ui.js");
  const { copyBundledPluginMetadata } = await import("./copy-bundled-plugin-metadata.mts");
  const { collectSourceCheckoutPluginBuildEntries } =
    await import("./lib/bundled-plugin-build-entries.mjs");
  const { isRecord } = await import("./lib/record-shared.mjs");
  const selected: string[] = [];
  for (const entry of collectSourceCheckoutPluginBuildEntries({ cwd: repoRoot })) {
    if (!isRecord(entry.packageJson) || !controlUiSource(entry.packageJson)) {
      continue;
    }
    const rootDir = path.join(repoRoot, "extensions", entry.id);
    const manifest = JSON.parse(
      await fs.readFile(path.join(rootDir, "openclaw.plugin.json"), "utf8"),
    );
    const declaration = normalizeManifestControlUi(
      manifest.controlUi,
      manifest.channels,
      manifest.id,
    );
    if (!declaration.ok) {
      throw new Error(`Invalid Control UI declaration for ${entry.id}: ${declaration.error}`);
    }
    if (!declaration.value?.settingsViews?.length) {
      continue;
    }
    await buildBundledPluginControlUi(rootDir);
    await buildBundledPluginControlUi(rootDir, { copy: true, repoRoot });
    selected.push(entry.id);
  }
  if (selected.length) {
    copyBundledPluginMetadata({ repoRoot, pluginIds: new Set(selected) });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const packageDir = process.argv[2];
  if (!packageDir) {
    throw new Error("Pass the plugin package directory to build its Control UI assets.");
  }
  if (packageDir === "--prepare-settings") {
    const { withDistArtifactOwnership } = await import("./lib/dist-artifact-ownership.mts");
    const repoRoot = path.resolve(process.argv[3] ?? ".");
    await withDistArtifactOwnership(repoRoot, () => prepareBundledSettingsControlUi(repoRoot));
  } else {
    const copy = process.argv.includes("--copy");
    if (!copy) {
      if (process.env.OPENCLAW_BUNDLED_UI_BUILD_TMP) {
        const tmp = process.env.OPENCLAW_BUNDLED_UI_BUILD_TMP;
        delete process.env.OPENCLAW_BUNDLED_UI_BUILD_TMP;
        process.env.TMPDIR = process.env.TMP = process.env.TEMP = tmp;
        delete process.env.TSX_DISABLE_CACHE;
        const { resolveTsxImport } = await import("./lib/local-check-runtime.mts");
        await import(resolveTsxImport(resolveRepoRoot(import.meta.url)));
      } else {
        await import("./tsx.mjs");
      }
    }
    await buildBundledPluginControlUi(packageDir, { copy });
  }
}
