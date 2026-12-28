import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import { pluginPathFailureDiagnostic } from "./discovery-availability.js";
import { discoverConfiguredPluginLoadPaths, discoverOpenClawPlugins } from "./discovery.js";
import { resolveRetainedPluginResources } from "./manifest-backup-resources.js";
import { loadPluginManifestRegistryCore } from "./manifest-registry.js";
import {
  resolvePackageRuntimeExtensionSources,
  resolvePackageSetupSource,
} from "./package-entry-resolution.js";
import { pluginCacheStatSync } from "./plugin-cache-files.js";
import { createPluginCache, resetPluginCache, withPluginCache } from "./plugin-cache.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
  resetPluginCache();
});

it.each([
  "present",
  "missing",
  "missing-parent",
  "directory",
  "unsupported",
  "declaration",
  "test",
] as const)(
  "collects resource declarations only from supported configured file parents (%s)",
  (kind) => {
    const root = tempDirs.make("openclaw-declaration-parent-");
    fs.writeFileSync(
      path.join(root, "openclaw.plugin.json"),
      JSON.stringify({
        id: "declaration-owner",
        configSchema: { type: "object" },
        backupResources: [{ scope: "state", relativePath: "owner/data", disposition: "include" }],
      }),
    );
    const source = path.join(
      kind === "missing-parent" ? path.join(root, "absent") : root,
      kind === "unsupported"
        ? "entry.json"
        : kind === "declaration"
          ? "entry.d.ts"
          : kind === "test"
            ? "entry.test.ts"
            : "entry.ts",
    );
    if (kind === "directory") {
      fs.mkdirSync(source);
    } else if (kind === "present") {
      fs.writeFileSync(source, "throw new Error('must not execute')");
    }
    const result = discoverConfiguredPluginLoadPaths({ loadPaths: [source] });
    expect(result.resourceDeclarations ?? []).toHaveLength(
      kind === "present" || kind === "missing" ? 1 : 0,
    );
    expect(result.candidates).toHaveLength(kind === "present" ? 1 : 0);
    if (kind === "missing") {
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({ code: "configured-plugin-path-unavailable", source }),
      );
    }
  },
);

it.skipIf(process.platform === "win32").each(["root", "manifest"] as const)(
  "does not repair bundled %s permissions during retained declaration inspection",
  (kind) => {
    const root = tempDirs.make("openclaw-declaration-permissions-");
    const bundle = path.join(root, "bundle");
    const plugin = path.join(bundle, "declaration-owner");
    fs.mkdirSync(plugin, { recursive: true });
    const manifest = path.join(plugin, "openclaw.plugin.json");
    const bytes = JSON.stringify({
      id: "declaration-owner",
      configSchema: { type: "object" },
      backupResources: [{ scope: "state", relativePath: "owner/data", disposition: "include" }],
    });
    fs.writeFileSync(manifest, bytes);
    fs.writeFileSync(path.join(plugin, "index.js"), "throw new Error('must not execute')");
    const target = kind === "root" ? plugin : manifest;
    fs.chmodSync(target, 0o777);
    const options = { ...discoveryParams(root), bundledRoot: bundle };
    const result = withPluginCache(
      createPluginCache({ discoveryPermissionPolicy: "preserve" }),
      () => discoverOpenClawPlugins(options),
    );
    expect(result.resourceDeclarations ?? []).toEqual([]);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "plugin-manifest-inspection-failed",
        pluginId: "declaration-owner",
        source: target,
      }),
    );
    expect(fs.statSync(target).mode & 0o777).toBe(0o777);
    expect(fs.readFileSync(manifest, "utf8")).toBe(bytes);
    expect(() =>
      resolveRetainedPluginResources({
        config: { plugins: { enabled: false, load: { paths: [plugin] } } },
        env: {
          ...options.env,
          OPENCLAW_BUNDLED_PLUGINS_DIR: bundle,
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: "0",
          OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1",
        },
        stateDir: options.env.OPENCLAW_STATE_DIR,
      }),
    ).toThrow("Cannot verify retained plugin resources");
    expect(fs.statSync(target).mode & 0o777).toBe(0o777);
    expect(fs.readFileSync(manifest, "utf8")).toBe(bytes);
    const artifact = withArtifactPreservingStateReads(() => discoverOpenClawPlugins(options));
    expect(artifact.candidates).toHaveLength(1);
    expect(artifact.diagnostics).toEqual([]);
    const ordinary = discoverOpenClawPlugins(options);
    expect(ordinary).toBe(artifact);
    expect(ordinary.candidates).toHaveLength(1);
    expect(ordinary.diagnostics).toEqual([]);
    // Ordinary discovery repairs the candidate root; parsing a manifest adds no repair.
    expect(fs.statSync(target).mode & 0o777).toBe(kind === "root" ? 0o755 : 0o777);
  },
);

function discoveryParams(root: string) {
  return {
    workspaceDir: root,
    env: {
      ...process.env,
      OPENCLAW_STATE_DIR: path.join(root, "state"),
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
    },
    installRecords: {},
  };
}

it.skipIf(process.platform === "win32").each([false, true])(
  "applies ignored names to directories, not supported files (symlink=%s)",
  (linked) => {
    const root = tempDirs.make("openclaw-ignored-directory-");
    const directory = path.join(root, "modules");
    fs.mkdirSync(directory);
    const source = path.join(directory, "metrics.disabled.js");
    if (linked) {
      fs.writeFileSync(path.join(directory, "target.js"), "throw new Error('must not execute')");
      fs.symlinkSync("target.js", source);
    } else {
      fs.writeFileSync(source, "throw new Error('must not execute')");
    }
    const ignored = path.join(directory, "old.disabled");
    fs.mkdirSync(ignored);
    fs.writeFileSync(path.join(ignored, "index.js"), "throw new Error('ignored module')");
    fs.symlinkSync("old.disabled", path.join(directory, "alias.disabled"));
    const result = discoverConfiguredPluginLoadPaths({ loadPaths: [directory] });
    expect(result.candidates).toContainEqual(expect.objectContaining({ source }));
    expect(
      result.candidates.every((candidate) => candidate.rootDir === fs.realpathSync(directory)),
    ).toBe(true);
    expect(result.diagnostics).toEqual([]);
  },
);

it.skipIf(process.platform === "win32")(
  "keeps failed link probes strict even when their names resemble ignored directories",
  () => {
    const root = tempDirs.make("openclaw-ignored-probe-");
    const loop = path.join(root, "loop.disabled.js");
    const missing = path.join(root, "missing.disabled.js");
    fs.symlinkSync(path.basename(loop), loop);
    fs.symlinkSync("absent.js", missing);
    const result = discoverConfiguredPluginLoadPaths({ loadPaths: [root] });
    expect(result.candidates).toEqual([]);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "configured-plugin-path-inspection-failed",
        source: loop,
        errorCode: "ELOOP",
      }),
    ]);
  },
);

it.each(["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP", "EIO"])(
  "preserves shared directory inspection outcome %s through the registry",
  (code) => {
    const root = tempDirs.make("openclaw-shared-directory-");
    const extensions = path.join(root, ".openclaw", "extensions");
    fs.mkdirSync(extensions, { recursive: true });
    const readDirectory = fs.readdirSync;
    vi.spyOn(fs, "readdirSync").mockImplementation((target, options) => {
      if (target === extensions) {
        throw Object.assign(new Error("misleading missing path"), { code });
      }
      return readDirectory.call(fs, target, options);
    });
    const params = discoveryParams(root);
    const discovery = discoverOpenClawPlugins(params);
    const registry = loadPluginManifestRegistryCore({ ...params, discovery });
    const incomplete = registry.diagnostics.filter(
      (diagnostic) => diagnostic.code === "plugin-discovery-inspection-failed",
    );
    if (code === "ENOENT" || code === "ENOTDIR") {
      expect(incomplete).toEqual([]);
    } else {
      expect(incomplete).toEqual([
        expect.objectContaining({ source: extensions, errorCode: code }),
      ]);
    }
  },
);

it.skipIf(process.platform === "win32").each(["child", "install", "source"] as const)(
  "preserves an unreadable %s path that existence checks would hide",
  (kind) => {
    const root = tempDirs.make("openclaw-discovery-link-");
    const extensions = path.join(root, ".openclaw", "extensions");
    fs.mkdirSync(extensions, { recursive: true });
    const loop = path.join(kind === "child" ? extensions : root, "loop");
    fs.symlinkSync(loop, loop);
    expect(fs.existsSync(loop)).toBe(false);
    const params = discoveryParams(root);
    const discovery = discoverOpenClawPlugins({
      ...params,
      installRecords:
        kind === "child"
          ? {}
          : {
              fixture: {
                source: "path",
                [kind === "install" ? "installPath" : "sourcePath"]: loop,
              },
            },
    });
    expect(discovery.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "plugin-discovery-inspection-failed",
        source: loop,
        errorCode: "ELOOP",
      }),
    );
  },
);

it.each(["package", "manifest", "entry"] as const)(
  "keeps nonmissing %s read failures when runtime candidate discovery stops",
  (kind) => {
    const root = tempDirs.make("openclaw-discovery-read-");
    const plugin = path.join(root, ".openclaw", "extensions", "fixture");
    fs.mkdirSync(plugin, { recursive: true });
    fs.writeFileSync(
      path.join(plugin, "package.json"),
      JSON.stringify({ openclaw: { extensions: ["./index.js"] } }),
    );
    fs.writeFileSync(
      path.join(plugin, "openclaw.plugin.json"),
      JSON.stringify({ id: "fixture", configSchema: { type: "object" } }),
    );
    if (kind !== "manifest") {
      fs.writeFileSync(path.join(plugin, "index.js"), "throw new Error('must not execute')");
    }
    const failed = path.join(
      plugin,
      kind === "package"
        ? "package.json"
        : kind === "manifest"
          ? "openclaw.plugin.json"
          : "index.js",
    );
    const open = fs.openSync;
    vi.spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
      if (String(target) === failed) {
        throw Object.assign(new Error("synthetic file inspection failure"), { code: "EACCES" });
      }
      return open(target, flags, mode);
    });
    const params = discoveryParams(root);
    const discovery = discoverOpenClawPlugins(params);
    const registry = loadPluginManifestRegistryCore({ ...params, discovery });
    expect(registry.diagnostics).toContainEqual(
      expect.objectContaining({
        code:
          kind === "manifest"
            ? "plugin-manifest-inspection-failed"
            : "plugin-discovery-inspection-failed",
      }),
    );
    if (kind !== "package") {
      expect(discovery.candidates).toEqual([]);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "does not promote an unused archive source failure when the installed plugin is readable",
  async (context) => {
    if (process.getuid?.() === 0) {
      context.skip("Root bypasses directory access permissions.");
      return;
    }
    const root = tempDirs.make("openclaw-unused-archive-");
    const plugin = path.join(root, "installed");
    const archives = path.join(root, "old-archives");
    fs.mkdirSync(plugin);
    fs.mkdirSync(archives);
    fs.writeFileSync(path.join(plugin, "index.js"), "throw new Error('must not execute')");
    fs.writeFileSync(
      path.join(plugin, "openclaw.plugin.json"),
      JSON.stringify({ id: "fixture", configSchema: { type: "object" } }),
    );
    const sourcePath = path.join(archives, "plugin.zip");
    fs.writeFileSync(sourcePath, "old archive");
    const mode = fs.statSync(archives).mode & 0o777;
    fs.chmodSync(archives, 0);
    try {
      await expect(fs.promises.stat(sourcePath)).rejects.toMatchObject({ code: "EACCES" });
      const discovery = discoverOpenClawPlugins({
        ...discoveryParams(root),
        installRecords: { fixture: { source: "archive", installPath: plugin, sourcePath } },
      });
      expect(discovery.candidates).toContainEqual(expect.objectContaining({ rootDir: plugin }));
      expect(
        discovery.diagnostics.filter((item) => item.code === "plugin-discovery-inspection-failed"),
      ).toEqual([]);
    } finally {
      fs.chmodSync(archives, mode);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "reports an uninspectable compiled candidate before treating it as missing output",
  () => {
    const root = tempDirs.make("openclaw-compiled-candidate-");
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src", "entry.ts"), "throw new Error('must not execute')");
    fs.writeFileSync(
      path.join(root, "openclaw.plugin.json"),
      JSON.stringify({ id: "fixture", configSchema: { type: "object" } }),
    );
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ openclaw: { extensions: ["./src/entry.ts"] } }),
    );
    fs.symlinkSync("dist", path.join(root, "dist"));
    expect(fs.existsSync(path.join(root, "dist", "entry.js"))).toBe(false);
    const discovery = discoverOpenClawPlugins({
      ...discoveryParams(root),
      installRecords: { fixture: { source: "archive", installPath: root } },
    });
    expect(discovery.candidates).toEqual([]);
    expect(discovery.diagnostics).toContainEqual(
      expect.objectContaining({ code: "plugin-discovery-inspection-failed", errorCode: "ELOOP" }),
    );
  },
);

it.skipIf(process.platform === "win32").each([
  ["runtime", true],
  ["setup", true],
  ["compiled", true],
  ["runtime", false],
  ["setup", false],
] as const)("preserves the %s probe diagnostic with a later candidate: %s", (kind, hasFallback) => {
  const root = tempDirs.make("openclaw-runtime-fallback-");
  const entry = kind === "compiled" ? "src/entry.ts" : "entry.ts";
  const first = kind === "compiled" ? "dist/entry.js" : "runtime.ts";
  const fallback = kind === "compiled" ? "dist/entry.mjs" : "runtime.js";
  for (const file of [entry, first, fallback]) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  }
  fs.writeFileSync(path.join(root, entry), "source");
  fs.symlinkSync(path.basename(first), path.join(root, first));
  if (hasFallback) {
    fs.writeFileSync(path.join(root, fallback), "fallback");
  }
  const params: Parameters<typeof resolvePackageRuntimeExtensionSources>[0] = {
    packageDir: root,
    extensions: [entry],
    origin: kind === "compiled" ? "global" : "bundled",
    sourceLabel: root,
    rejectHardlinks: kind === "compiled",
    manifest: {
      openclaw:
        kind === "setup"
          ? { setupEntry: entry, runtimeSetupEntry: first }
          : kind === "runtime"
            ? { runtimeExtensions: [first] }
            : {},
    },
    diagnostics: [],
  };
  const resolved =
    kind === "setup"
      ? [resolvePackageSetupSource(params)]
      : resolvePackageRuntimeExtensionSources(params);
  expect(resolved).toEqual(
    hasFallback ? [path.join(root, fallback)] : kind === "setup" ? [null] : [],
  );
  expect(params.diagnostics).toContainEqual(
    expect.objectContaining({
      code: "plugin-discovery-inspection-failed",
      source: path.join(root, first),
      errorCode: "ELOOP",
    }),
  );
});

it
  .skipIf(process.platform === "win32")
  .each(["outside", "directory", "unreadable", "hardlink"] as const)(
  "does not bypass a selected %s entry with a later fallback",
  (kind) => {
    const root = tempDirs.make("openclaw-selected-runtime-");
    const outside = tempDirs.make("openclaw-outside-runtime-");
    const entry = "src/entry.ts";
    const first = kind === "hardlink" ? "dist/entry.js" : "runtime.ts";
    const fallback = kind === "hardlink" ? "dist/entry.mjs" : "runtime.js";
    fs.mkdirSync(path.join(root, "src"));
    fs.mkdirSync(path.dirname(path.join(root, first)), { recursive: true });
    fs.writeFileSync(path.join(root, entry), "source");
    fs.writeFileSync(path.join(root, fallback), "fallback");
    const selected = path.join(root, first);
    if (kind === "directory") {
      fs.mkdirSync(selected);
    } else if (kind === "outside" || kind === "hardlink") {
      const target = path.join(outside, "entry.js");
      fs.writeFileSync(target, "outside");
      if (kind === "outside") {
        fs.symlinkSync(target, selected);
      } else {
        fs.linkSync(target, selected);
      }
    } else {
      fs.writeFileSync(selected, "unreadable");
      const open = fs.openSync;
      vi.spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
        if (String(target) === selected) {
          throw Object.assign(new Error("selected entry is unreadable"), { code: "EACCES" });
        }
        return open(target, flags, mode);
      });
    }
    const params: Parameters<typeof resolvePackageRuntimeExtensionSources>[0] = {
      packageDir: root,
      extensions: [entry],
      origin: kind === "hardlink" ? "global" : "bundled",
      sourceLabel: root,
      rejectHardlinks: kind === "hardlink",
      manifest: { openclaw: kind === "hardlink" ? {} : { runtimeExtensions: [first] } },
      diagnostics: [],
    };
    expect(resolvePackageRuntimeExtensionSources(params)).toEqual([]);
    expect(params.diagnostics).toContainEqual(
      expect.objectContaining({
        message: expect.stringContaining(
          kind === "unreadable" ? "extension entry unreadable" : "extension entry escapes",
        ),
      }),
    );
  },
);

it.each([
  { code: "ENOENT", reason: "configured-plugin-path-unavailable" },
  { code: "EACCES", reason: "configured-plugin-path-inspection-failed" },
  { code: undefined, reason: "configured-plugin-path-inspection-failed" },
])("classifies directory inspection by code $code, not message text", ({ code, reason }) => {
  const root = tempDirs.make("openclaw-directory-failure-");
  const readDirectory = fs.readdirSync;
  vi.spyOn(fs, "readdirSync").mockImplementation((target, options) => {
    if (target === root) {
      throw Object.assign(new Error("ENOENT: misleading message"), { code });
    }
    return readDirectory.call(fs, target, options);
  });
  const result = discoverConfiguredPluginLoadPaths({ loadPaths: [root] });
  expect(result.candidates).toEqual([]);
  expect(result.diagnostics).toEqual([
    expect.objectContaining({ code: reason, configDisposition: "preserve" }),
  ]);
  if (reason === "configured-plugin-path-inspection-failed") {
    expect(result.diagnostics[0]).toMatchObject({
      errorCode: code ?? "UNKNOWN",
      message: expect.stringContaining("misleading message"),
    });
  }
});

it.skipIf(process.platform === "win32").each(["missing", "later", "loop", "loop-only"] as const)(
  "keeps implicit entry outcome %s distinct from failed inspection",
  (kind) => {
    const root = tempDirs.make("openclaw-implicit-entry-");
    const plugin = path.join(root, ".openclaw", "extensions", "fixture");
    fs.mkdirSync(plugin, { recursive: true });
    fs.writeFileSync(
      path.join(plugin, "openclaw.plugin.json"),
      JSON.stringify({ id: "fixture", configSchema: { type: "object" } }),
    );
    if (kind === "later" || kind === "loop") {
      fs.writeFileSync(path.join(plugin, "index.js"), "throw new Error('must not execute')");
    }
    if (kind === "loop" || kind === "loop-only") {
      fs.symlinkSync("index.ts", path.join(plugin, "index.ts"));
    }
    const discovery = discoverOpenClawPlugins(discoveryParams(root));
    const failures = discovery.diagnostics.filter(
      (item) => item.code === "plugin-discovery-inspection-failed",
    );
    if (kind === "loop" || kind === "loop-only") {
      expect(failures).toEqual([
        expect.objectContaining({ errorCode: "ELOOP", source: path.join(plugin, "index.ts") }),
      ]);
      expect(discovery.candidates.map((item) => item.source)).toEqual(
        kind === "loop" ? [path.join(plugin, "index.js")] : [],
      );
    } else {
      expect(failures).toEqual([]);
      expect(discovery.candidates.map((item) => item.source)).toEqual(
        kind === "later" ? [path.join(plugin, "index.js")] : [],
      );
    }
  },
);

it.skipIf(process.platform === "win32")("retains a cached stat failure's ELOOP diagnosis", () => {
  const root = tempDirs.make("openclaw-stat-failure-");
  const loop = path.join(root, "loop");
  fs.symlinkSync(loop, loop);
  expect(pluginCacheStatSync(loop)).toBeNull();
  expect(discoverConfiguredPluginLoadPaths({ loadPaths: [loop] }).diagnostics).toEqual([
    expect.objectContaining({
      code: "configured-plugin-path-inspection-failed",
      errorCode: "ELOOP",
      configDisposition: "preserve",
    }),
  ]);
});

it.each([
  [{}, "openclaw doctor --fix"],
  [{ OPENCLAW_PROFILE: "work" }, "openclaw --profile work doctor --fix"],
  [{ OPENCLAW_PROFILE: "default" }, "openclaw --profile default doctor --fix"],
  [{ OPENCLAW_CONTAINER_HINT: "demo" }, "openclaw --container demo doctor --fix"],
])("keeps the selected CLI context in the plugin path repair hint for %j", (env, command) => {
  const source = path.join(tempDirs.make("openclaw-path-hint-"), "missing-plugin");
  const diagnostic = pluginPathFailureDiagnostic(source, "config", undefined, env);
  expect(diagnostic.message).toContain(`then run \`${command}\`.`);
});
