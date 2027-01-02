import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { buildDiscordActivitySdk } from "../../scripts/build-discord-activity-sdk.mts";
import * as assets from "../../scripts/bundled-plugin-assets.mts";
import * as managedCommands from "../../scripts/lib/managed-child-process.mts";
import * as watch from "../../scripts/run-node-watch-paths.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function fileWriter(root: string) {
  return (name: string, content: unknown) => {
    const target = path.join(root, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content));
  };
}

function pluginAssetFixture(initialScripts: Record<string, unknown> = {}) {
  const rootDir = tempDirs.make("openclaw-plugin-assets-");
  const pluginDir = path.join(rootDir, "extensions", "canvas");
  const write = fileWriter(pluginDir);
  const writePackage = (overrides: Record<string, unknown>) => {
    const assetScripts = {
      build: "node scripts/build-runtime.mjs",
      buildOutputs: ["assets/generated-runtime.js"],
      copy: "node scripts/copy-runtime.mjs",
      ...overrides,
    };
    write("package.json", {
      name: "@openclaw/canvas-plugin",
      openclaw: { assetScripts },
    });
  };
  writePackage(initialScripts);
  write("openclaw.plugin.json", { id: "canvas" });
  return { rootDir, pluginDir, writePackage, write: fileWriter(rootDir) };
}

const readHooks = (rootDir = process.cwd(), options = {}) =>
  assets.readBundledPluginAssetHooks({ phase: "build", rootDir, ...options });
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });

it("creates a missing Discord SDK bundle without rewriting it when unchanged", async () => {
  const rootDir = tempDirs.make("openclaw-discord-sdk-");
  const outputPath = path.join(rootDir, "embedded-app-sdk.mjs");
  const build = vi.fn(async () => ({ outputFiles: [{ text: "export const sdk = true;\n" }] }));

  await expect(buildDiscordActivitySdk({ build, outputPath })).resolves.toBe(true);
  expect(fs.readFileSync(outputPath, "utf8")).toBe("export const sdk = true;\n");

  const initialTime = new Date("2026-07-16T12:00:00.000Z");
  fs.utimesSync(outputPath, initialTime, initialTime);

  await expect(buildDiscordActivitySdk({ build, outputPath })).resolves.toBe(false);
  expect(fs.statSync(outputPath).mtimeMs).toBe(initialTime.getTime());
});

it.each([
  ["extensions/discord/assets/embedded-app-sdk.mjs", false],
  ["extensions/discord/src/activities/http.ts", true],
  ["packages/llm-core/src/types.ts", true],
])("classifies the default watcher path %s", (source, relevant) => {
  expect(watch.isBuildRelevantRunNodePath(source)).toBe(relevant);
  expect(watch.isRestartRelevantRunNodePath(source)).toBe(relevant);
});

it("refreshes generated output metadata without recreating the watcher", async () => {
  const { rootDir, writePackage, write } = pluginAssetFixture({ buildOutputs: undefined });

  const classifier = watch.createRunNodePathClassifier({ rootDir });
  classifier.refreshGeneratedPluginAssetPaths();
  const generatedPath = path.join("extensions", "canvas", "assets", "generated-runtime.js");
  expect(classifier.isRestartRelevantRunNodePath(generatedPath)).toBe(true);

  writePackage({ buildOutputs: ["assets/generated-runtime.js"] });
  classifier.refreshGeneratedPluginAssetPaths();

  expect(classifier.isBuildRelevantRunNodePath(generatedPath)).toBe(false);
  expect(classifier.isRestartRelevantRunNodePath(generatedPath)).toBe(false);

  if (process.platform !== "win32") {
    for (const sourcePath of [
      path.join("extensions", "canvas", "assets\\generated-runtime.js"),
      path.join("extensions", "canvas", "src", "host", "qa\\widget.bundle.js"),
    ]) {
      write(sourcePath, "export {};\n");
      expect(classifier.isBuildRelevantRunNodePath(sourcePath), sourcePath).toBe(true);
      expect(classifier.isRestartRelevantRunNodePath(sourcePath), sourcePath).toBe(true);
    }
  }
});

it("keeps browser manifest producers early while deferring selected isolated hooks", async () => {
  const { rootDir, write } = pluginAssetFixture();
  write("package.json", { name: "openclaw", version: "1.0.0" });
  for (const id of ["isolated", "manifest-writer", "unselected", "untracked"]) {
    const writePlugin = fileWriter(path.join(rootDir, "extensions", id));
    writePlugin("package.json", {
      name: `@fixture/${id}`,
      openclaw: {
        extensions: ["./index.ts"],
        build: { bundledDist: false },
        release: { publishToNpm: true },
        assetScripts: {
          build: "node build.mjs",
          ...(id === "manifest-writer" ? { buildOutputs: ["dist/openclaw.plugin.json"] } : {}),
        },
      },
    });
    writePlugin("openclaw.plugin.json", { id: `${id}-alias` });
    writePlugin("index.ts", "export {};\n");
  }
  git(rootDir, "init", "--quiet");
  git(
    rootDir,
    "add",
    ...["canvas", "isolated", "manifest-writer", "unselected"].map((id) => `extensions/${id}`),
  );
  vi.stubEnv("OPENCLAW_BUNDLED_PLUGIN_BUILD_IDS", "canvas,isolated,manifest-writer");
  vi.stubEnv("OPENCLAW_INTERNAL_DOCKER_BUILD_PLUGIN_IDS", undefined);
  try {
    const readIds = async (deferIsolated = false) =>
      (await readHooks(rootDir, { deferIsolated })).map(({ pluginDir }) =>
        path.basename(pluginDir),
      );
    expect(await readIds(true)).toEqual(["canvas", "manifest-writer", "unselected", "untracked"]);
    const allIds = ["canvas", "isolated", "manifest-writer", "unselected", "untracked"];
    expect(await readIds()).toEqual(allIds);
    expect(
      (await readHooks(rootDir, { plugins: ["isolated-alias"] })).map((hook) => hook.pluginId),
    ).toEqual(["isolated"]);
    vi.stubEnv("OPENCLAW_INTERNAL_DOCKER_BUILD_PLUGIN_IDS", "isolated,manifest-writer");
    expect(await readIds(true)).toEqual(allIds);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("prepares release assets only for plugins present in the built distribution", async () => {
  const { rootDir } = pluginAssetFixture({ package: "node scripts/package-runtime.mjs" });
  await expect(readHooks(rootDir, { phase: "package" })).resolves.toEqual([]);
  fileWriter(rootDir)("dist/extensions/canvas/package.json", { name: "@openclaw/canvas" });
  const hooks = await readHooks(rootDir, { phase: "package" });
  expect(hooks).toMatchObject([{ phase: "package", command: "node scripts/package-runtime.mjs" }]);
});

it("keeps package hook progress off the packager's machine-readable stdout", () => {
  const { rootDir, write } = pluginAssetFixture({ package: "node scripts/package-runtime.mjs" });
  write(
    "extensions/canvas/scripts/package-runtime.mjs",
    'console.log("hook stdout"); console.error("hook stderr");\n',
  );
  const assetsUrl = pathToFileURL(path.resolve("scripts/bundled-plugin-assets.mts")).href;
  const runPackagePhase = () =>
    spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const { runBundledPluginAssetHooks } = await import(${JSON.stringify(assetsUrl)});
await runBundledPluginAssetHooks({ phase: "package", rootDir: ${JSON.stringify(rootDir)} });
process.stdout.write("/out/openclaw.tgz\\n");`,
      ],
      { encoding: "utf8" },
    );

  const skipped = runPackagePhase();
  expect(skipped).toMatchObject({ status: 0, stdout: "/out/openclaw.tgz\n" });
  expect(skipped.stderr).toContain("No bundled plugin asset package hooks; skipping.");

  write("dist/extensions/canvas/package.json", { name: "@openclaw/canvas" });
  const packaged = runPackagePhase();
  expect(packaged).toMatchObject({ status: 0, stdout: "/out/openclaw.tgz\n" });
  expect(packaged.stderr).toContain("[canvas] package: node scripts/package-runtime.mjs");
  expect(packaged.stderr).toContain("hook stdout");
  expect(packaged.stderr).toContain("hook stderr");
});

it("runs UI builds uncached when private temp storage is unavailable", async () => {
  const { rootDir, write } = pluginAssetFixture({
    build: "cd ../.. && node scripts/build-plugin-control-ui.mts extensions/canvas",
  });
  write(
    "scripts/build-plugin-control-ui.mts",
    `import fs from "node:fs";
     fs.writeFileSync("result", process.env.OPENCLAW_BUNDLED_UI_BUILD_TMP ?? "uncached");`,
  );
  const tmp = vi.spyOn(os, "tmpdir").mockReturnValue(path.join(rootDir, "missing"));
  try {
    await assets.runBundledPluginAssetHooks({ phase: "build", rootDir });
    expect(fs.readFileSync(path.join(rootDir, "result"), "utf8")).toBe("uncached");
  } finally {
    tmp.mockRestore();
  }
});

it("dispatches discovered build hooks and propagates their failure", async () => {
  const { rootDir } = pluginAssetFixture({
    build: "cd ../.. && node scripts/build-plugin-control-ui.mts extensions/canvas",
  });
  const failure = Object.assign(new Error("joined timeout"), { code: "ETIMEDOUT" });
  let tmp: string | undefined;
  const run = vi
    .spyOn(managedCommands, "runManagedCommand")
    .mockImplementationOnce(async ({ env }) => {
      tmp = env?.OPENCLAW_BUNDLED_UI_BUILD_TMP;
      expect(tmp && fs.existsSync(tmp)).toBe(true);
      throw failure;
    });
  try {
    await expect(
      assets.runBundledPluginAssetHooks({ phase: "build", rootDir }),
    ).rejects.toMatchObject({
      code: "ETIMEDOUT",
      cause: failure,
    });
    expect(tmp && fs.existsSync(tmp)).toBe(false);
  } finally {
    run.mockRestore();
  }
});

it("rejects a symlinked dist root before running copy hooks", async () => {
  const { rootDir, write } = pluginAssetFixture();
  const targetDir = path.join(rootDir, "live-gateway-dist");
  write("live-gateway-dist/sentinel.js", "keep\n");
  fs.symlinkSync(targetDir, path.join(rootDir, "dist"), "dir");

  await expect(assets.runBundledPluginAssetHooks({ phase: "copy", rootDir })).rejects.toThrow(
    /symbolic link/u,
  );
  expect(fs.readFileSync(path.join(targetDir, "sentinel.js"), "utf8")).toBe("keep\n");
  expect(fs.readlinkSync(path.join(rootDir, "dist"))).toBe(targetDir);
});

it("parses whole-repo check runs and rejects filtered or copy-phase checks", () => {
  expect(assets.parseBundledPluginAssetArgs(["--phase", "build", "--check"])).toEqual({
    check: true,
    phase: "build",
    plugins: [],
  });
  const deferError = "--defer-isolated requires --phase build without --check";
  for (const [args, error] of [
    ["--phase copy --check", "--check requires --phase build"],
    ["--phase build --check --plugin=canvas", "--check cannot be combined with --plugin filters"],
    ["--phase build --check --defer-isolated", deferError],
    ["--phase copy --defer-isolated", deferError],
  ] as const) {
    expect(() => assets.parseBundledPluginAssetArgs(args.split(" "))).toThrow(error);
  }
});

it("requires ignored build outputs as well as fresh committed assets", () => {
  const { rootDir, write } = pluginAssetFixture({
    buildOutputs: ["assets/generated-runtime.js", "dist/browser.js"],
  });
  const generatedPath = "extensions/canvas/assets/generated-runtime.js";
  const browserPath = "extensions/canvas/dist/browser.js";
  write(".gitignore", "dist/\n");
  write(generatedPath, "export const generated = 1;\n");
  git(rootDir, "init", "--quiet");
  git(rootDir, "-c", "user.email=t@t", "-c", "user.name=t", "add", ".");
  git(rootDir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "--quiet", "-m", "init");

  expect(() => assets.listStaleGeneratedPluginAssets({ rootDir })).toThrow(browserPath);
  write(browserPath, "export {};\n");
  expect(assets.listStaleGeneratedPluginAssets({ rootDir })).toEqual([]);

  write(generatedPath, "export const generated = 2;\n");
  expect(assets.listStaleGeneratedPluginAssets({ rootDir })).toEqual([generatedPath]);
});
