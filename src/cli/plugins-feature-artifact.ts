import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { create as createArchive } from "tar/raw";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { FsSafeError, root, type Root } from "../infra/fs-safe.js";
import { readPluginControlUiAssets } from "../plugins/control-ui-assets.js";
import { safePluginInstallFileName } from "../plugins/install-paths.js";
import type { PluginDiagnostic } from "../plugins/manifest-types.js";
import { loadPluginManifest, resolvePackageExtensionEntries } from "../plugins/manifest.js";
import {
  resolvePackageRuntimeExtensionSources,
  resolvePackageSetupSource,
  validatePackageExtensionEntriesForInstall,
} from "../plugins/package-entry-resolution.js";
import {
  isTypeScriptPackageEntry,
  PLUGIN_STATE_OPERATION_FILENAME,
  resolveOperationDirectory,
} from "../plugins/package-entrypoints.js";
import { createPluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import { defaultRuntime } from "../runtime.js";
import { shouldSyncSkillPath } from "../skills/loading/skill-paths.js";
import { parseJsonWithJson5Fallback } from "../utils/parse-json-compat.js";
import { throwExpectedCliError } from "./expected-cli-error.js";
import { collectPluginsValidationResult } from "./plugins-authoring-command.js";
import { buildPluginBundle } from "./plugins-build-bundle.js";

export type PluginsPackOptions = { root?: string; out?: string; json?: boolean };

function throwSkillArtifactConflict(relativePath: string): never {
  throwExpectedCliError(
    `Skill path ${JSON.stringify(relativePath)} conflicts with generated plugin files. Move the skill resources to a separate directory or use the regular package-install flow.`,
  );
}

async function readPackageScope(source: Root, directory: string) {
  for (let current = directory; ; current = path.dirname(current)) {
    const manifestPath = path.join(current, "package.json");
    if (await source.exists(manifestPath)) {
      const manifest = await source.readJson(manifestPath);
      const metadata: Record<string, unknown> = isRecord(manifest) ? manifest : {};
      return {
        directory: current,
        type:
          metadata.type === "module" || metadata.type === "commonjs" ? metadata.type : undefined,
        imports: metadata.imports,
      };
    }
    if (current === ".") {
      return { directory: current, type: undefined, imports: undefined };
    }
  }
}

async function packFeaturePlugin(opts: PluginsPackOptions) {
  const rootDir = await fs.realpath(path.resolve(opts.root ?? process.cwd()));
  const validation = await collectPluginsValidationResult({ root: rootDir });
  if (!validation.valid) {
    throwExpectedCliError(validation.errors.join("\n"));
  }
  const source = await root(rootDir, { symlinks: "reject", hardlinks: "reject" });
  const packageManifest = await source.readJson("package.json");
  if (!isRecord(packageManifest) || !isRecord(packageManifest.openclaw)) {
    throwExpectedCliError("Plugin package metadata is missing. Run openclaw plugins build.");
  }
  const extensions = resolvePackageExtensionEntries(packageManifest);
  if (extensions.status !== "ok" || extensions.entries.length !== 1) {
    throwExpectedCliError("Plugin artifacts require exactly one backend entrypoint.");
  }
  const entriesValid = await validatePackageExtensionEntriesForInstall({
    packageDir: rootDir,
    manifest: packageManifest,
    extensions: extensions.entries,
    allowSourceTypeScriptEntries: true,
  });
  if (!entriesValid.ok) {
    throwExpectedCliError(entriesValid.error);
  }
  const diagnostics: PluginDiagnostic[] = [];
  const resolution = {
    packageDir: rootDir,
    manifest: packageManifest,
    origin: "config" as const,
    requireBuiltRuntimeEntry: false,
    sourceLabel: rootDir,
    diagnostics,
  };
  const [entry] = resolvePackageRuntimeExtensionSources({
    ...resolution,
    extensions: extensions.entries,
  });
  const setupEntry = resolvePackageSetupSource(resolution);
  if (!entry || diagnostics.length > 0) {
    throwExpectedCliError(diagnostics.map((diagnostic) => diagnostic.message).join("\n"));
  }
  const loaded = withPluginCache(createPluginCache(), () => loadPluginManifest(rootDir, false));
  if (!loaded.ok) {
    throwExpectedCliError(loaded.error);
  }
  const pluginId = loaded.manifest.id;
  const outputPath = path.resolve(
    opts.out ?? path.join(rootDir, `${safePluginInstallFileName(pluginId)}.tgz`),
  );
  if (!/\.(?:tgz|tar\.gz)$/u.test(outputPath)) {
    throwExpectedCliError("Plugin artifact output must end in .tgz or .tar.gz.");
  }
  const staging = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-plugin-pack-"));
  try {
    await fs.mkdir(path.join(staging, "package"));
    const destination = await root(path.join(staging, "package"), {
      mkdir: true,
      symlinks: "reject",
      hardlinks: "reject",
    });
    await destination.ensureRoot();
    const {
      controlUi: _source,
      runtimeExtensions: _runtime,
      runtimeSetupEntry: _runtimeSetup,
      ...openclaw
    } = packageManifest.openclaw;
    const operationFamily = async (file: string) => {
      const directory = resolveOperationDirectory({ rootDir, source: file });
      const entries = await fs.readdir(directory, { withFileTypes: true });
      const typescript = isTypeScriptPackageEntry(file);
      const files = entries.flatMap((candidate) => {
        const { name } = candidate;
        const stem = PLUGIN_STATE_OPERATION_FILENAME.exec(name)?.[1];
        if (!stem || isTypeScriptPackageEntry(name) !== typescript) {
          return [];
        }
        if (candidate.isSymbolicLink()) {
          throwExpectedCliError(
            `Cannot pack symbolic link ${name}. Build a regular operation file instead.`,
          );
        }
        return candidate.isFile() ? [{ name, stem }] : [];
      });
      return { directory, typescript, files };
    };
    const backend = await operationFamily(entry);
    const setup = setupEntry && (await operationFamily(setupEntry));
    const hasOperations = backend.files.length || (setup && setup.files.length);
    const separateSetup =
      hasOperations &&
      setup &&
      (setup.directory !== backend.directory || setup.typescript !== backend.typescript);
    let outdir = "dist";
    if (
      hasOperations &&
      (separateSetup ||
        loaded.manifest.skills?.some(
          (dir) => path.relative(rootDir, path.resolve(rootDir, dir)).split(path.sep)[0] === "dist",
        ))
    ) {
      outdir = "dist/operations";
      for (let n = 1; await source.exists(outdir); n++) {
        outdir = `dist/operations-${n}`;
      }
    }
    const setupKey = separateSetup ? "setup/setup" : "setup";
    const entryPoints: Record<string, string> = { index: entry };
    if (setupEntry) {
      entryPoints[setupKey] = setupEntry;
    }
    const operations = new Map<string, string>();
    const commonJsScopes = new Set<string>();
    const addOperations = async (
      { directory, files, typescript }: typeof backend,
      outputDirectory: string,
    ) => {
      if (
        files.some(({ name }) => /\.[jt]s$/u.test(name)) &&
        (await readPackageScope(source, path.relative(rootDir, directory) || ".")).type !== "module"
      ) {
        commonJsScopes.add(outputDirectory);
      }
      const sources = new Map<string, string>();
      for (const { name, stem } of files) {
        if (typescript) {
          const previous = sources.get(stem);
          if (previous) {
            throwExpectedCliError(
              `Cannot preserve TypeScript operation selection between ${previous} and ${name}. Build the plugin and pack its compiled JavaScript output instead.`,
            );
          }
          sources.set(stem, name);
        }
        const extension = path.extname(name).replace(/ts$/u, "js");
        const filename = path.join(directory, name);
        const opened = await source.open(path.relative(rootDir, filename));
        await opened.handle.close();
        operations.set(path.posix.join(outputDirectory, `${stem}${extension}`), filename);
      }
    };
    await addOperations(backend, ".");
    if (separateSetup && setup) {
      await addOperations(setup, "setup");
    }
    const backendExtension = commonJsScopes.size ? ".mjs" : ".js";
    const facades = new Map<string, string>();
    const native = new Map<string, Record<string, string>>();
    const isCommonJs = (name: string) =>
      name.endsWith(".cjs") ||
      (name.endsWith(".js") && commonJsScopes.has(path.posix.dirname(name)));
    const addSharedEntry = (name: string, filename: string) => {
      if (name.endsWith(backendExtension)) {
        entryPoints[name.slice(0, -backendExtension.length)] = filename;
      } else {
        entryPoints[name] = filename;
        facades.set(path.join(outdir, `${name}${backendExtension}`), name);
      }
    };
    for (const [name, filename] of operations) {
      if (!isCommonJs(name)) {
        addSharedEntry(name, filename);
        continue;
      }
      const extension = path.posix.extname(name);
      const entries = native.get(extension) ?? {};
      entries[name.slice(0, -extension.length)] = filename;
      native.set(extension, entries);
    }
    const packedPackage = {
      name: packageManifest.name,
      version: packageManifest.version,
      type: "module",
      ...(typeof packageManifest.description === "string"
        ? { description: packageManifest.description }
        : {}),
      ...(typeof packageManifest.license === "string" ? { license: packageManifest.license } : {}),
      ...(isRecord(packageManifest.peerDependencies) &&
      typeof packageManifest.peerDependencies.openclaw === "string"
        ? { peerDependencies: { openclaw: packageManifest.peerDependencies.openclaw } }
        : {}),
      openclaw: {
        ...openclaw,
        extensions: [`./${outdir}/index${backendExtension}`],
        ...(setupEntry ? { setupEntry: `./${outdir}/${setupKey}${backendExtension}` } : {}),
      },
    };
    await destination.create("package.json", `${JSON.stringify(packedPackage, null, 2)}\n`);
    const manifestBytes = await source.readBytes("openclaw.plugin.json");
    const bundle = (entries: Record<string, string>, extension: string, commonJs = false) =>
      buildPluginBundle({
        absWorkingDir: rootDir,
        entryPoints: entries,
        outdir,
        outExtension: { ".js": extension },
        splitting: !commonJs,
        format: commonJs ? "cjs" : "esm",
        platform: "node",
        target: "node22",
        external: ["openclaw", "openclaw/*"],
      });
    let files = await bundle(entryPoints, backendExtension);
    if (native.size) {
      const candidates = [];
      for (const [extension, entries] of native) {
        candidates.push(...(await bundle(entries, extension, true)));
      }
      const seen = new Set<string>();
      const shared = new Set<string>();
      for (const file of [...files, ...candidates]) {
        for (const input of file.inputs) {
          if (seen.has(input)) {
            shared.add(input);
          }
          seen.add(input);
        }
      }
      const independent = [];
      for (const file of candidates) {
        if (!file.inputs.some((input) => shared.has(input))) {
          independent.push(file);
          continue;
        }
        const name = path.relative(path.join(rootDir, outdir), file.path).split(path.sep).join("/");
        const filename = operations.get(name);
        if (!filename) {
          throwExpectedCliError(`Unknown bundled operation ${name}.`);
        }
        addSharedEntry(name, filename);
      }
      if (independent.length !== candidates.length) {
        files = await bundle(entryPoints, backendExtension);
      }
      files.push(...independent);
    }
    for (const file of files) {
      const relativePath = path.relative(rootDir, file.path);
      await destination.mkdir(path.dirname(relativePath));
      await destination.create(relativePath, Buffer.from(file.contents));
      const facade = facades.get(relativePath);
      if (facade) {
        const specifier = JSON.stringify(`./${path.basename(relativePath)}`);
        const body = isCommonJs(facade)
          ? `module.exports = require(${specifier})${file.commonJs ? ".default" : ""};\n`
          : `export * from ${specifier};\n${file.hasDefault ? `export { default } from ${specifier};\n` : ""}`;
        await destination.create(path.join(outdir, facade), body);
      }
    }
    const controlUi = loaded.manifest.controlUi;
    if (controlUi) {
      const { directory, assets, panelIcon, navigationIcon } = await readPluginControlUiAssets(
        rootDir,
        controlUi,
      );
      for (const [name, asset] of assets) {
        const relativePath = path.posix.join(directory, name);
        await destination.mkdir(path.posix.dirname(relativePath));
        await destination.create(relativePath, asset.body);
      }
      for (const icon of [panelIcon, navigationIcon]) {
        if (!icon || (icon === navigationIcon && icon.path === panelIcon?.path)) {
          continue;
        }
        const iconDirectory = path.posix.dirname(icon.path);
        if (iconDirectory !== ".") {
          await destination.mkdir(iconDirectory);
        }
        await destination.create(icon.path, icon.body);
      }
    }
    const skillRoots = new Set(
      (loaded.manifest.skills ?? []).map((directory) =>
        path.relative(rootDir, path.resolve(rootDir, directory)),
      ),
    );
    const relocateDist = skillRoots.has("dist");
    const skillFiles = new Set<string>();
    const stagingRelativePath = path.relative(rootDir, path.dirname(destination.rootReal));
    const skillDirectories = new Set(skillRoots);
    for (const directory of skillDirectories) {
      if (!directory) {
        throwExpectedCliError(
          "Plugin artifact skills must be in a dedicated directory, not the package root. Move the skills or use the regular package-install flow.",
        );
      }
      if (!directory.split(path.sep).every(shouldSyncSkillPath)) {
        throwExpectedCliError(
          `Skill directory ${JSON.stringify(directory)} is inside excluded .git or node_modules content. Move the skills to a dedicated directory.`,
        );
      }
      try {
        await destination.mkdir(directory);
      } catch (error) {
        if (
          error instanceof FsSafeError &&
          (error.code === "not-file" || error.code === "path-alias")
        ) {
          throwSkillArtifactConflict(directory);
        }
        throw error;
      }
      for await (const skillEntry of source.entries(directory)) {
        const relativePath = path.join(directory, skillEntry.name);
        if (relativePath === stagingRelativePath || !shouldSyncSkillPath(relativePath)) {
          continue;
        }
        if (skillEntry.isDirectory) {
          skillDirectories.add(relativePath);
          continue;
        }
        const shared = await destination.exists(relativePath);
        if (relocateDist && relativePath.startsWith(`dist${path.sep}`)) {
          skillFiles.add(relativePath);
        }
        if (shared) {
          const staged = await destination.stat(relativePath);
          if (
            !staged.isFile ||
            !(await source.readBytes(relativePath)).equals(
              await destination.readBytes(relativePath),
            ) ||
            (skillEntry.mode & 0o111) !== (staged.mode & 0o111)
          ) {
            throwSkillArtifactConflict(relativePath);
          }
        } else {
          await destination.copyIn(
            relativePath,
            { root: source, relativePath },
            { overwrite: false, preserveSourceMode: true },
          );
        }
      }
    }
    const scopes = new Set(commonJsScopes);
    const setupModule = [...operations.keys()].some(
      (name) => name.startsWith("setup/") && name.endsWith(".js"),
    );
    if (outdir !== "dist" && backendExtension === ".js") {
      scopes.add(".");
    }
    if (commonJsScopes.has(".") && setupModule) {
      scopes.add("setup");
    }
    for (const directory of scopes) {
      const type = commonJsScopes.has(directory) ? "commonjs" : "module";
      const scope = path.join(outdir, directory);
      const manifestPath = path.join(scope, "package.json");
      if (!(await destination.exists(manifestPath))) {
        await destination.create(manifestPath, JSON.stringify({ type }));
      }
    }
    for (const directory of skillRoots) {
      const sourceScope = await readPackageScope(source, directory);
      const packedScope = await readPackageScope(destination, directory);
      if (
        isRecord(sourceScope.imports) &&
        Object.keys(sourceScope.imports).length > 0 &&
        (sourceScope.directory !== packedScope.directory ||
          JSON.stringify(sourceScope.imports) !== JSON.stringify(packedScope.imports))
      ) {
        throwExpectedCliError(
          `Skill directory ${JSON.stringify(directory)} inherits package imports that are not included in the artifact. Keep their package.json within the declared skill directory or use the regular package-install flow.`,
        );
      }
      if (sourceScope.type !== packedScope.type) {
        if (relocateDist && directory.split(path.sep)[0] === "dist") {
          skillFiles.add(path.join(directory, "package.json"));
        }
        await destination.create(
          path.join(directory, "package.json"),
          `${JSON.stringify({ type: sourceScope.type })}\n`,
        );
      }
    }
    if (skillRoots.size > 0) {
      for (const file of files) {
        if (!file.path.endsWith(".js")) {
          continue;
        }
        const directory = path.dirname(path.relative(rootDir, file.path));
        const expected = commonJsScopes.has(path.relative(outdir, directory) || ".")
          ? "commonjs"
          : "module";
        if (((await readPackageScope(destination, directory)).type ?? "commonjs") !== expected) {
          throwExpectedCliError(
            "Skill package metadata conflicts with the bundled backend module format. Move the skills to a separate directory or use the regular package-install flow.",
          );
        }
      }
    }
    if (relocateDist) {
      let prefix = "packed-skills";
      for (let n = 1; (await source.exists(prefix)) || (await destination.exists(prefix)); n++) {
        prefix = `packed-skills-${n}`;
      }
      for (const directory of skillDirectories) {
        if (directory === "dist" || directory.startsWith(`dist${path.sep}`)) {
          await destination.mkdir(path.join(prefix, directory));
        }
      }
      for (const relativePath of skillFiles) {
        await destination.copyIn(
          path.join(prefix, relativePath),
          { root: destination, relativePath },
          { overwrite: false, preserveSourceMode: true },
        );
      }
      const manifest: unknown = parseJsonWithJson5Fallback(manifestBytes.toString("utf8"));
      if (!isRecord(manifest) || !Array.isArray(manifest.skills)) {
        throwExpectedCliError("Cannot relocate the declared dist skill: expected a skills array.");
      }
      manifest.skills = manifest.skills.map((dir: unknown) => {
        if (typeof dir !== "string") {
          return dir;
        }
        const parts = path.relative(rootDir, path.resolve(rootDir, dir.trim())).split(path.sep);
        return parts[0] === "dist" ? [prefix, ...parts].join("/") : dir;
      });
      await destination.create("openclaw.plugin.json", JSON.stringify(manifest));
      const packed = loadPluginManifest(destination.rootReal, true);
      if (!packed.ok) {
        throwExpectedCliError(`Cannot pack relocated skills: ${packed.error}`);
      }
    } else {
      await destination.create("openclaw.plugin.json", manifestBytes);
    }
    const archive = path.join(staging, "plugin.tgz");
    await createArchive(
      { cwd: staging, file: archive, gzip: true, portable: true, noMtime: true, strict: true },
      ["package"],
    );
    const bytes = await fs.readFile(archive);
    if (bytes.length > 32 * 1024 * 1024) {
      throwExpectedCliError("Plugin artifacts must be at most 32 MiB.");
    }
    const output = await fs.open(outputPath, "wx", 0o600);
    try {
      await fs.writeFile(output, bytes);
      await output.close();
    } catch (error) {
      await output.close().catch(() => undefined);
      await fs.unlink(outputPath).catch(() => undefined);
      throw error;
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return {
      path: outputPath,
      sha256,
      pluginId,
      bytes: bytes.length,
      activation: { action: "plugin_activate_artifact", path: outputPath, sha256 },
    };
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

export async function runPluginsPackCommand(opts: PluginsPackOptions): Promise<void> {
  const receipt = await packFeaturePlugin(opts);
  if (opts.json) {
    defaultRuntime.writeJson(receipt);
    return;
  }
  defaultRuntime.log(
    terminalText`Packed ${receipt.pluginId}: ${receipt.path}\nSHA256: ${receipt.sha256}\nUse plugin_activate_artifact with this path and digest to request activation approval.`,
  );
}
